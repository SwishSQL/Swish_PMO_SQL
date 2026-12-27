import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { db } from './db';
import type { Queryable } from './db';
import type { Permission, User } from '../shared/types';
import { ADMIN_ROLE_ID, permissionsFromList } from '../shared/permissions';
import { mapUser } from './mappers';
import { isOwnerEmail } from './ownerEmails';
import { managesSql, projectVisibleSql, projectWorkSql, roleColumnsSql, secretOutsiderSql } from './visibility';

export const SESSION_COOKIE = 'pmo_session';
// A session ends this many days after it was last used, and in any case this many after signing in.
const SESSION_DAYS = 14;
const SESSION_MAX_DAYS = 30;
const DAY_MS = 86_400_000;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User;
      perms?: Set<Permission>;
      /** While a PMO admin views the app as someone else: the admin. req.user is then the person viewed as. */
      realUser?: User;
    }
  }
}

/**
 * The owner account is protected: always active, always on the Admin role,
 * so the system can never lock everyone out. Set OWNER_EMAIL on the server (several owners: separate the addresses
 * with commas).
 */
export function isOwner(email: string): boolean {
  return isOwnerEmail(email);
}

export function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 10);
}

export function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

export async function createSession(userId: number): Promise<{ token: string; expires: Date }> {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * DAY_MS);
  await db.query('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)', [token, userId, expires]);
  return { token, expires };
}

// ---- Why a session ended -------------------------------------------------------
// Written to the server log, so a report of "it signed me out" can be answered. A session is named by the start of
// its hash: enough to follow it from sign-in to the refusal, and useless for signing in.

export const sessionRef = (token: string) => crypto.createHash('sha256').update(token).digest('hex').slice(0, 8);
export function logSession(what: string): void {
  console.log(`[session] ${new Date().toISOString()} ${what}`);
}
// An open page goes on asking with an ended session: one line for it, not one a minute.
const refusals = new Set<string>();
function logRefusalOnce(ref: string): boolean {
  if (refusals.has(ref)) return false;
  if (refusals.size > 2000) refusals.clear();
  refusals.add(ref);
  return true;
}

/** Signs the person out everywhere (or everywhere but here), and says why in the log. */
export async function endSessions(q: Queryable, userId: number, why: string, keepToken?: string): Promise<void> {
  const { rowCount } = await q.query('DELETE FROM sessions WHERE user_id = $1 AND token <> $2', [userId, keepToken ?? '']);
  if (rowCount) logSession(`ended user=${userId} count=${rowCount} reason="${why}"`);
}

async function refusedBecause(token: string): Promise<string> {
  try {
    const { rows } = await db.query(
      `SELECT s.user_id, u.active, CASE WHEN s.expires_at > SYSDATETIMEOFFSET() THEN 0 ELSE 1 END AS expired
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1`,
      [token],
    );
    if (!rows[0]) return 'reason="no such session: signed out, password changed or reset, account switched off, or database restored"';
    return `user=${rows[0].user_id} reason="${!rows[0].active ? 'account switched off' : rows[0].expired ? 'expired' : 'unknown'}"`;
  } catch {
    return 'reason="could not be read"';
  }
}

export function sessionCookie(req: Request, expires: Date) {
  return { httpOnly: true, sameSite: 'lax' as const, secure: req.secure, expires };
}

/** Someone still working is not signed out: a session in use is put off, at most once a day, up to its limit. */
async function renewSession(req: Request, res: Response, token: string, created: Date, expires: Date): Promise<void> {
  const next = new Date(Math.min(Date.now() + SESSION_DAYS * DAY_MS, created.getTime() + SESSION_MAX_DAYS * DAY_MS));
  if (next.getTime() - expires.getTime() < DAY_MS) return;
  try {
    await db.query('UPDATE sessions SET expires_at = $2 WHERE token = $1', [token, next]);
    res.cookie(SESSION_COOKIE, token, sessionCookie(req, next));
  } catch (error) {
    // Not renewing is no reason to refuse the request: the next one tries again.
    console.error('[session] could not renew', error);
  }
}

// ---- Invite links ------------------------------------------------------------
// A new or reset account is set up only through a one-time link the admin
// sends the person. Knowing someone's email is not enough to claim the
// account. Only a hash of the token is stored, so a database read does not
// leak working links.

export const INVITE_DAYS = 7;

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Issues a fresh link token for the account. Any earlier link stops working.
 * issuedBy: the admin who will send it (null from the boot log or the command line).
 */
export async function issueInvite(q: Queryable, userId: number, issuedBy: number | null): Promise<{ token: string; expires: Date }> {
  const token = crypto.randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + INVITE_DAYS * 86_400_000);
  await q.query('UPDATE users SET invite_token_hash = $2, invite_expires_at = $3, invite_issued_by = $4 WHERE id = $1', [
    userId,
    hashToken(token),
    expires,
    issuedBy,
  ]);
  return { token, expires };
}

export async function destroySession(token: string): Promise<void> {
  await db.query('DELETE FROM sessions WHERE token = $1', [token]);
}

/** Permissions come from the person's roles as they are now, all of them together, read on every request: a role edit applies at once. */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) {
    // The page asks who is signed in before anyone is: only a refusal of something else is worth a line.
    if (req.path !== '/meta') logSession(`refused path=${req.path} reason="the browser sent no session cookie"`);
    res.status(401).json({ error: 'Sign in to continue.' });
    return;
  }
  // Express 4 does not catch a rejected promise from middleware. Without the
  // catch, one failed session lookup (a database blip) took the process down.
  let rows: any[];
  try {
    ({ rows } = await db.query(
      `SELECT u.*, ${roleColumnsSql('u')}, s.view_as_user_id, s.created_at AS session_created, s.expires_at AS session_expires FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.token = $1 AND s.expires_at > SYSDATETIMEOFFSET() AND u.active = 1`,
      [token],
    ));
  } catch (error) {
    next(error);
    return;
  }
  if (!rows[0]) {
    const ref = sessionRef(token);
    if (logRefusalOnce(ref)) logSession(`refused ref=${ref} path=${req.path} ${await refusedBecause(token)}`);
    res.status(401).json({ error: 'Your session has ended. Sign in again.' });
    return;
  }
  await renewSession(req, res, token, new Date(rows[0].session_created), new Date(rows[0].session_expires));
  // On the temporary password from the first-sign-in email, the person may only choose their own password
  // (and the page may ask who they are, to show that screen). Nothing else is served until they have.
  if (rows[0].temp_password && !['/password', '/meta'].includes(req.path)) {
    res.status(403).json({ error: 'Choose your own password first.', code: 'password_change_required' });
    return;
  }
  req.user = mapUser(rows[0]);
  req.perms = new Set(permissionsFromList(rows[0].perm_list));
  // View as: a PMO admin sees the app exactly as the chosen person does, and nothing can be saved meanwhile.
  const viewAs = rows[0].view_as_user_id as number | null;
  if (viewAs && req.perms.has('projects.edit_all')) {
    let target: any;
    try {
      ({ rows: [target] } = await db.query(
        `SELECT u.*, ${roleColumnsSql('u')} FROM users u WHERE u.id = $1 AND u.active = 1`,
        [viewAs],
      ));
    } catch (error) {
      next(error);
      return;
    }
    if (target) {
      req.realUser = req.user;
      req.user = mapUser(target);
      req.perms = new Set(permissionsFromList(target.perm_list));
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !VIEW_AS_ALLOWED.some((p) => req.path.endsWith(p))) {
        res.status(423).json({ error: `Test mode: you are viewing as ${req.user.name}. Nothing is saved.`, code: 'test_mode' });
        return;
      }
    }
  }
  next();
}

/** What still works while viewing as someone: leaving that view, and signing out. */
const VIEW_AS_ALLOWED = ['/view-as/exit', '/logout'];

export function can(req: Request, perm: Permission): boolean {
  return req.perms?.has(perm) ?? false;
}

/**
 * Accounts and roles: the owner, a system admin the owner appointed, and the PMO (a role with projects.edit_all).
 * Appointing or removing a system admin, and the owner's own account, stay with the owner.
 */
export function canManageAccounts(req: Request): boolean {
  return !!req.user && req.user.active && (isOwner(req.user.email) || req.user.systemAdmin || can(req, 'projects.edit_all'));
}

/** Accounts and roles: the owner and the system admins the owner appointed. */
export function requireAccountManager(req: Request, res: Response, next: NextFunction): void {
  if (!canManageAccounts(req)) {
    res.status(403).json({ error: 'Only the system owner and system admins can manage accounts and permissions.' });
    return;
  }
  next();
}

/** Things only the owner may do, such as appointing system admins. */
export function requireOwner(req: Request, res: Response, next: NextFunction): void {
  if (!req.user || !isOwner(req.user.email)) {
    res.status(403).json({ error: 'Only the system owner can do this.' });
    return;
  }
  next();
}

export function requirePermission(perm: Permission) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!can(req, perm)) {
      res.status(403).json({ error: 'Your role does not allow this action.' });
      return;
    }
    next();
  };
}

/** On the project's team, its manager, or the head of its department. */
async function isOnTeam(userId: number, projectId: number): Promise<boolean> {
  const { rows } = await db.query(`SELECT 1 FROM projects p WHERE p.id = $1 AND ${projectVisibleSql('p', '$2')}`, [projectId, userId]);
  return rows.length > 0;
}

/** The same, without those who are on it only to be kept informed (FYI): they read and change nothing. */
async function worksOnProject(userId: number, projectId: number): Promise<boolean> {
  const { rows } = await db.query(`SELECT 1 FROM projects p WHERE p.id = $1 AND ${projectWorkSql('p', '$2')}`, [projectId, userId]);
  return rows.length > 0;
}

/** The person who owns the project, or heads its department: the two who run it. */
async function runsProject(userId: number, projectId: number): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM projects p WHERE p.id = $1 AND (p.manager_id = $2
        OR EXISTS (SELECT 1 FROM departments d WHERE d.id = p.department_id AND d.head_user_id = $2))`,
    [projectId, userId],
  );
  return rows.length > 0;
}

/** Edit any project, or the ones you manage or belong to. */
export async function canEditProject(req: Request, projectId: number): Promise<boolean> {
  if (can(req, 'projects.edit_all')) return true;
  return can(req, 'projects.edit_own') && worksOnProject(req.user!.id, projectId);
}

/**
 * Decisions about the project itself: who runs it, the team, stage, budget,
 * quarter, dates, and removing phases or milestones. The PMO (edit-all) or the
 * project's own manager. Team members plan tasks and report progress, but
 * cannot hand the project to themselves or quietly remove commitments.
 */
export async function canGovernProject(req: Request, projectId: number): Promise<boolean> {
  if (can(req, 'projects.edit_all')) return true;
  if (!can(req, 'projects.edit_own')) return false;
  if (await runsProject(req.user!.id, projectId)) return true;
  // A program or portfolio manager watches the whole plan of the projects under them.
  const { rows } = await db.query(`SELECT 1 FROM projects p WHERE p.id = $1 AND ${managesSql('p', '$2')}`, [projectId, req.user!.id]);
  return rows.length > 0;
}

/**
 * Whether the person sees the whole plan or only the tasks given to them. The PMO, the viewers of
 * everything (company owner, executives), the project's owner and its department head see all of it;
 * a team member sees, and may change, only their own tasks.
 */
export async function seesWholePlan(req: Request, projectId: number): Promise<boolean> {
  if (can(req, 'projects.view_all') || can(req, 'projects.edit_all')) return true;
  return runsProject(req.user!.id, projectId);
}

/** A task given to this person, as owner or co-owner. */
export async function isMyTask(userId: number, taskId: number): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM tasks t WHERE t.id = $1 AND (t.assignee_id = $2
        OR EXISTS (SELECT 1 FROM task_coowners c WHERE c.task_id = t.id AND c.user_id = $2))`,
    [taskId, userId],
  );
  return rows.length > 0;
}

export async function canViewProject(req: Request, projectId: number): Promise<boolean> {
  if (can(req, 'projects.view_all') || can(req, 'projects.edit_all')) return true;
  return isOnTeam(req.user!.id, projectId);
}

/**
 * A secret project shows its details only to those who run it, work on it or sign it off, and to those who see
 * every project. Anyone else who may open it (a department that receives its outcome, someone on it for
 * information) gets its general timeline. True for a project that is not secret.
 */
export async function seesProjectDetails(req: Request, projectId: number): Promise<boolean> {
  if (can(req, 'projects.view_all') || can(req, 'projects.edit_all')) return true;
  const { rows } = await db.query(`SELECT 1 FROM projects p WHERE p.id = $1 AND ${secretOutsiderSql('p', '$2')}`, [projectId, req.user!.id]);
  return rows.length === 0;
}

/** Whoever may open the project and read what is in it: not someone who sees a secret project from outside. */
export async function canReadProject(req: Request, projectId: number): Promise<boolean> {
  return (await canViewProject(req, projectId)) && (await seesProjectDetails(req, projectId));
}

export function seesAllProjects(req: Request): boolean {
  return can(req, 'projects.view_all') || can(req, 'projects.edit_all');
}

/** Wraps an async route so a thrown error becomes a JSON 500 instead of a hang. */
export function route(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export { ADMIN_ROLE_ID };

/**
 * A project's budget, resources, business case and risk plan: for those who run it (owner, department head) and
 * those who oversee the portfolio. Team members see the rest of the project.
 */
export async function seesProjectInternals(req: Request, projectId: number): Promise<boolean> {
  return can(req, 'projects.view_all') || can(req, 'projects.edit_all') || canGovernProject(req, projectId);
}

/** The project's internal fields blanked, for someone who works on it without running it. */
export function withoutInternals<T extends { budget?: unknown }>(p: T): T {
  return { ...p, budget: null, resources: null, businessCase: null, riskPlan: null };
}
