import crypto from 'crypto';
import { Router } from 'express';
import type { Request } from 'express';
import { db } from '../db';
import { endSessions, HttpError, SESSION_COOKIE, canManageAccounts, isOwner, issueInvite, requireAccountManager, requirePermission, route } from '../auth';
import { runFollowups } from '../followup';
import { runRecommendations } from '../recommend';
import { mapDepartment, mapQuarter, mapRole, mapTask, mapUser } from '../mappers';
import { date, idParam, optInt, optStr, str } from '../validate';
import type { Meta } from '../../shared/types';
import { addDays, diffDays, todayIso } from '../../shared/dates';
import {
  ADMIN_ROLE_ID,
  COMPANY_DOMAIN,
  PERMISSION_KEYS,
  ROLE_KINDS,
  isCompanyEmail,
  normalizePermissions,
} from '../../shared/permissions';
import type { RoleKind } from '../../shared/permissions';
import { assertHasRole, holders, legacyRole, permissionsOf, readRoles, rolesOfRow, roleListSql, sameRoles, saveRoles, startingRoles, userRow, withAdmin } from '../roles';
import { logActivity } from '../service';
import { directory, linkPeople, mergeName } from '../people';
import { buildBackup } from '../backup';
import { loadHolidays } from '../calendar';
import { appBase, mailDiagnostics, mailEnabled, sendMail, setupEmail, testEmail } from '../mail';
import { syncStaffFromAccount } from '../orgSync';
import { notify } from '../notify';
import { actsFor } from '../delegate';

export const metaRouter = Router();

/** A PMO admin views the app as another person: read-only, to test what they see and can do. */
metaRouter.post(
  '/view-as',
  requirePermission('projects.edit_all'),
  route(async (req, res) => {
    const userId = optInt(req.body?.userId, 'Person');
    if (!userId) throw new HttpError(400, 'Choose the person to view as.');
    if (userId === req.user!.id) throw new HttpError(400, 'Choose someone other than yourself.');
    const { rows } = await db.query('SELECT id, name FROM users WHERE id = $1 AND active = 1', [userId]);
    if (!rows[0]) throw new HttpError(404, 'That account is not active.');
    await db.query('UPDATE sessions SET view_as_user_id = $2 WHERE token = $1', [req.cookies?.[SESSION_COOKIE], userId]);
    await logActivity(db, null, req.user!.id, 'viewas.started', { name: rows[0].name });
    res.json({ ok: true });
  }),
);

metaRouter.post(
  '/view-as/exit',
  route(async (req, res) => {
    await db.query('UPDATE sessions SET view_as_user_id = NULL WHERE token = $1', [req.cookies?.[SESSION_COOKIE]]);
    if (req.realUser) await logActivity(db, null, req.realUser.id, 'viewas.ended', { name: req.user!.name });
    res.json({ ok: true });
  }),
);

metaRouter.get(
  '/meta',
  route(async (req, res) => {
    const [users, departments, quarters, roles, holidays] = await Promise.all([
      db.query(`SELECT u.*, ${roleListSql('u')} FROM users u ORDER BY u.name`),
      db.query('SELECT * FROM departments ORDER BY color_slot, name'),
      db.query('SELECT * FROM quarters ORDER BY year, q'),
      db.query('SELECT * FROM roles ORDER BY protected DESC, created_at, name'),
      loadHolidays(db),
    ]);
    const today = todayIso();
    const qs = quarters.rows.map(mapQuarter);
    const current = qs.find((q) => q.startsOn <= today && q.endsOn >= today) ?? qs[qs.length - 1] ?? null;
    // How my password was last set: by me, or through a setup link someone made.
    const { rows: sec } = await db.query(
      `SELECT u.password_set_at, u.temp_password, l.name AS link_by FROM users u LEFT JOIN users l ON l.id = u.password_link_by WHERE u.id = $1`,
      [req.user!.id],
    );
    const meta: Meta = {
      me: req.user!,
      viewingAs: req.realUser ? { by: req.realUser.name } : null,
      session: crypto.createHash('sha256').update(String(req.cookies?.[SESSION_COOKIE] ?? '')).digest('hex').slice(0, 16),
      myPassword: {
        setAt: sec[0]?.password_set_at ? new Date(sec[0].password_set_at).toISOString() : null,
        viaLinkFrom: sec[0]?.link_by ?? null,
      },
      permissions: [...(req.perms ?? [])],
      isOwner: isOwner(req.user!.email),
      canManageUsers: canManageAccounts(req),
      managesPlan: (await db.query('SELECT TOP (1) x.n FROM (SELECT 1 AS n FROM capabilities WHERE manager_user_id = $1 UNION ALL SELECT 1 FROM dimensions WHERE manager_user_id = $1) x', [req.user!.id])).rows.length > 0,
      actsFor: await actsFor(db, req.user!.id),
      mustChangePassword: Boolean(sec[0]?.temp_password),
      emailSignIn: mailEnabled(),
      roles: roles.rows.map(mapRole),
      users: users.rows.map(mapUser),
      departments: departments.rows.map(mapDepartment),
      quarters: qs,
      currentQuarterId: current?.id ?? null,
      today,
      holidays,
    };
    res.json(meta);
  }),
);

metaRouter.get(
  '/my-work',
  route(async (req, res) => {
    const { rows } = await db.query(
      `SELECT t.*, p.code AS project_code, p.name AS project_name, p.name_ar AS project_name_ar,
              CASE WHEN t.assignee_id = $1 THEN 0 ELSE 1 END AS co_owner
         FROM tasks t JOIN projects p ON p.id = t.project_id
        WHERE (t.assignee_id = $1 OR EXISTS (SELECT 1 FROM task_coowners c WHERE c.task_id = t.id AND c.user_id = $1))
          AND t.kind <> 'summary' AND t.status <> 'cancelled' AND p.archived = 0
        ORDER BY CASE WHEN t.status = 'done' THEN 1 ELSE 0 END, t.end_date, t.id`,
      [req.user!.id],
    );
    res.json(
      rows.map((r) => ({
        ...mapTask(r),
        // Mine as the owner, or only named among the co-owners.
        role: r.co_owner ? 'coOwner' : 'owner',
        projectCode: r.project_code,
        projectName: r.project_name,
        projectNameAr: r.project_name_ar,
      })),
    );
  }),
);

// ---- Users and roles: the owner and the system admins -----------------------------
// No role, not even PMO admin, can add accounts or change permissions. Only
// the owner, and system admins the owner appoints, can. The owner account is
// always active, so this can never lock the system.

const manage = requireAccountManager;

/**
 * Who may touch whom: the owner can change anyone but the owner's protected
 * fields. A system admin cannot change the owner or another system admin, so
 * admins cannot remove each other.
 */
function assertCanTouch(req: Request, target: { email: string; is_system_admin: boolean }) {
  if (isOwner(req.user!.email)) return;
  if (isOwner(target.email)) throw new HttpError(403, 'Only the owner can change the owner account.');
  if (target.is_system_admin) throw new HttpError(403, 'Only the owner can change a system admin account.');
}

/** The account with its roles (company_role_id, and role_list for the system roles). */
async function loadUser(id: number) {
  const row = await userRow(db, id);
  if (!row) throw new HttpError(404, 'User not found.');
  return row;
}

/**
 * A department head starts projects in the departments they head (Departments tab). So that naming someone
 * Department head and giving them a department is enough, they become the head of that department when it has none.
 * Returns the department's name when it happened.
 */
async function linkHeadIfFree(user: { id: number; department_id: number | null; active: boolean }, replace = false): Promise<string | null> {
  if (!user.department_id || !user.active) return null;
  const perms = await permissionsOf(db, user.id);
  // Only someone whose roles start projects in their own department (the PMO and the company owner start them anywhere).
  if (!perms.includes('projects.create') || perms.includes('projects.edit_all') || perms.includes('projects.assign')) return null;
  // Replacing a head that is already there only when the admin asked for it (the "make head" box).
  const { rows } = await db.query(
    `UPDATE departments SET head_user_id = $1 OUTPUT INSERTED.name WHERE id = $2 AND (head_user_id IS NULL OR $3 = 1) AND (head_user_id IS NULL OR head_user_id <> $1)`,
    [user.id, user.department_id, replace],
  );
  return rows[0]?.name ?? null;
}

/**
 * Sends a setup link to the person's own mailbox. The answer says whether it went: on success the link is not
 * given back (it reaches the person only); with no mail set up at all, the admin gets it to pass on by hand.
 */
async function deliverSetupLink(
  req: Request,
  user: { id: number; name: string; email: string },
  invite: { token: string; expires: Date },
  reset: boolean,
): Promise<{ emailed: boolean; mailError?: string; inviteToken?: string }> {
  if (!mailEnabled()) return { emailed: false, inviteToken: invite.token };
  const base = appBase() || `${req.protocol}://${req.get('host')}`;
  const mail = setupEmail({ name: user.name, email: user.email, url: `${base}/#/activate/${invite.token}`, expires: invite.expires, reset, by: req.user!.name });
  try {
    await sendMail(user.email, mail.subject, mail.text, mail.html, { urgent: true });
    await db.query('UPDATE users SET setup_emailed_at = SYSDATETIMEOFFSET() WHERE id = $1', [user.id]);
    await logActivity(db, null, req.user!.id, 'user.setup_emailed', { email: user.email, reset });
    return { emailed: true };
  } catch (e) {
    console.error('[mail] setup link to', user.email, 'failed:', (e as Error).message);
    return { emailed: false, mailError: (e as Error).message };
  }
}

/** The guided tour was finished or skipped: it no longer opens by itself. */
metaRouter.post(
  '/me/tour-done',
  route(async (req, res) => {
    const page = typeof req.body?.page === 'string' && /^[a-z]{2,20}$/.test(req.body.page) ? req.body.page : null;
    if (page) await db.query(`UPDATE users SET tours_seen = JSON_MODIFY(tours_seen, 'append $', $2) WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM OPENJSON(tours_seen) WHERE value = $2)`, [req.user!.id, page]);
    else await db.query('UPDATE users SET tour_done_at = COALESCE(tour_done_at, SYSDATETIMEOFFSET()) WHERE id = $1', [req.user!.id]);
    res.json({ ok: true });
  }),
);

/** A photo as the page sends it: already cut square and made small there. What it is, is read from its first bytes. */
function readPhoto(value: unknown): { data: Buffer; mime: string } {
  const m = typeof value === 'string' ? /^data:image\/[a-z]+;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value) : null;
  const data = m ? Buffer.from(m[1], 'base64') : Buffer.alloc(0);
  const mime =
    data.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg'
    : data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'image/png'
    : data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp'
    : null;
  if (!mime) throw new HttpError(400, 'Choose a JPG, PNG or WebP picture.');
  if (data.length > 400_000) throw new HttpError(400, 'The picture is too large.');
  return { data, mime };
}

/** My own photo: put or replace it, or take it off. Nobody sets another person's. */
metaRouter.post(
  '/me/photo',
  route(async (req, res) => {
    const { data, mime } = readPhoto(req.body?.image);
    await db.tx(async (q) => {
      await q.query('DELETE FROM user_photos WHERE user_id = $1', [req.user!.id]);
      await q.query('INSERT INTO user_photos (user_id, mime, image) VALUES ($1, $2, $3)', [req.user!.id, mime, data]);
      await q.query('UPDATE users SET photo_at = SYSDATETIMEOFFSET() WHERE id = $1', [req.user!.id]);
    });
    res.json({ ok: true });
  }),
);

metaRouter.delete(
  '/me/photo',
  route(async (req, res) => {
    await db.tx(async (q) => {
      await q.query('DELETE FROM user_photos WHERE user_id = $1', [req.user!.id]);
      await q.query('UPDATE users SET photo_at = NULL WHERE id = $1', [req.user!.id]);
    });
    res.json({ ok: true });
  }),
);

/** Anyone signed in may see a colleague's photo. The address carries its version, so the browser may keep it. */
metaRouter.get(
  '/users/:id/photo',
  route(async (req, res) => {
    const id = Number(req.params.id);
    const { rows } = Number.isInteger(id) && id > 0 && id <= 2147483647 ? await db.query('SELECT mime, image FROM user_photos WHERE user_id = $1', [id]) : { rows: [] };
    if (!rows[0]) {
      res.status(404).json({ error: 'No photo.' });
      return;
    }
    res.setHeader('Content-Type', rows[0].mime);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.removeHeader('Pragma');
    res.send(Buffer.from(rows[0].image));
  }),
);

metaRouter.post(
  '/users',
  manage,
  route(async (req, res) => {
    const email = str(req.body?.email, 'Email', 200).toLowerCase();
    if (!isCompanyEmail(email)) throw new HttpError(400, `Use a ${COMPANY_DOMAIN} company email.`);
    const name = str(req.body?.name, 'Name', 120);
    const systemAdmin = req.body?.systemAdmin === true;
    if (systemAdmin && !isOwner(req.user!.email)) throw new HttpError(403, 'Only the owner can appoint a system admin.');
    // A company role (one at most) and system roles. Nothing said: a team member. A system admin is a full PMO
    // admin as well, and so is the owner.
    const adminAccount = isOwner(email) || systemAdmin;
    let roles = await readRoles(db, req.body ?? {}, null);
    if (!roles) {
      const start = adminAccount ? { companyRoleId: null, roleIds: [] } : await startingRoles(db);
      if (!start) throw new HttpError(400, 'Give the person a company role or at least one system role.');
      roles = start;
    }
    if (adminAccount) roles = withAdmin(roles);
    assertHasRole(roles);
    const chosen = roles;
    const exists = await db.query('SELECT 1 FROM users WHERE lower(email) = $1', [email]);
    if (exists.rows.length) throw new HttpError(409, 'Someone already uses that email.');
    const { user, inviteToken } = await db.tx(async (q) => {
      const { rows } = await q.query(
        `INSERT INTO users (email, name, role_id, title, department_id, must_set_password, created_by, is_system_admin)
         OUTPUT INSERTED.id
         VALUES ($1, $2, $3, $4, $5, 1, $6, $7)`,
        [email, name, legacyRole(chosen), optStr(req.body?.title, 'Title', 120), optInt(req.body?.departmentId, 'Department'), req.user!.id, systemAdmin],
      );
      await saveRoles(q, rows[0].id, chosen);
      const invite = await issueInvite(q, rows[0].id, req.user!.id);
      return { user: { ...(await userRow(q, rows[0].id)), invite_expires_at: invite.expires }, inviteToken: invite.token };
    });
    // Before launch the setup email can wait: sent later from the Users page, one by one or to everyone at once.
    const hold = req.body?.sendEmail === false;
    await logActivity(db, null, req.user!.id, 'user.created', { email, roleId: legacyRole(chosen), companyRoleId: chosen.companyRoleId, roleIds: chosen.roleIds, systemAdmin, held: hold });
    const linkedHeadOf = await linkHeadIfFree(user, req.body?.makeHead === true);
    if (linkedHeadOf) await logActivity(db, null, req.user!.id, 'department.head_linked', { email, department: linkedHeadOf });
    await linkPeople();
    // The link goes to the person by email; only its hash is stored.
    if (hold) {
      res.status(201).json({ ...mapUser(user), emailed: false, held: true, linkedHeadOf });
      return;
    }
    const sent = await deliverSetupLink(req, user, { token: inviteToken, expires: user.invite_expires_at }, false);
    res.status(201).json({ ...mapUser(user), ...sent, linkedHeadOf });
  }),
);

/** Every account whose setup email has not gone out yet (held before launch): a fresh link to each, by email. */
metaRouter.post(
  '/users/send-setup-emails',
  manage,
  route(async (req, res) => {
    if (!mailEnabled()) throw new HttpError(400, 'Email is not set up on the server, so nothing can be sent.');
    const { rows } = await db.query(
      `SELECT * FROM users WHERE active = 1 AND must_set_password = 1 AND setup_emailed_at IS NULL ORDER BY name`,
    );
    let sent = 0;
    const failed: string[] = [];
    for (const u of rows) {
      const invite = await issueInvite(db, u.id, req.user!.id);
      const r = await deliverSetupLink(req, u, invite, false);
      if (r.emailed) sent += 1;
      else failed.push(u.name);
    }
    await logActivity(db, null, req.user!.id, 'user.setup_emailed_all', { sent, failed: failed.length });
    res.json({ sent, failed });
  }),
);

/** A new setup link for an account that is not set up yet. The previous link stops working. */
metaRouter.post(
  '/users/:id/invite',
  manage,
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const cur = await loadUser(id);
    assertCanTouch(req, cur);
    if (!cur.must_set_password && !cur.temp_password) throw new HttpError(400, 'This account is already set up. Use Reset password to send a new link.');
    if (!cur.active) throw new HttpError(400, 'Switch the account back on first.');
    // Still on an emailed temporary password: a link replaces it (the link works on an account with no password).
    if (cur.temp_password) {
      await db.query(
        'UPDATE users SET password_hash = NULL, must_set_password = 1, temp_password = 0, temp_password_expires_at = NULL, temp_password_sent_at = NULL WHERE id = $1',
        [id],
      );
      await endSessions(db, id, 'an admin sent a new setup link');
    }
    const invite = await issueInvite(db, id, req.user!.id);
    await logActivity(db, null, req.user!.id, 'user.invite_link', { email: cur.email });
    const sent = await deliverSetupLink(req, cur, invite, false);
    res.json({ ...mapUser({ ...cur, invite_expires_at: invite.expires }), ...sent });
  }),
);

metaRouter.patch(
  '/users/:id',
  manage,
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const cur = await loadUser(id);
    const b = req.body ?? {};
    const owner = isOwner(cur.email);
    // Editing your own name or title is fine; everything else follows the rules.
    if (id !== req.user!.id) assertCanTouch(req, cur);
    const sets: string[] = [];
    const vals: unknown[] = [id];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if ('name' in b) set('name', str(b.name, 'Name', 120));
    // A new sign-in email: a company address nobody else uses. The owner's address is what makes them the owner.
    let emailFrom: string | null = null;
    if ('email' in b) {
      const email = str(b.email, 'Email', 200).toLowerCase();
      if (email !== String(cur.email).toLowerCase()) {
        if (owner) throw new HttpError(400, "The owner's email cannot be changed.");
        if (!isCompanyEmail(email)) throw new HttpError(400, `Use a ${COMPANY_DOMAIN} company email.`);
        const taken = await db.query('SELECT 1 FROM users WHERE LOWER(email) = $1 AND id <> $2', [email, id]);
        if (taken.rows.length) throw new HttpError(409, 'Someone already uses that email.');
        if (isOwner(email)) throw new HttpError(400, "That is the owner's email.");
        set('email', email);
        emailFrom = cur.email;
      }
    }
    if ('title' in b) set('title', optStr(b.title, 'Title', 120));
    if ('aiPaused' in b) set('ai_paused', b.aiPaused === true);
    if ('awayUntil' in b) set('away_until', b.awayUntil ? date(b.awayUntil, 'Away until') : null);
    if ('departmentId' in b) set('department_id', optInt(b.departmentId, 'Department'));
    const nextAdmin: boolean = 'systemAdmin' in b ? b.systemAdmin === true : Boolean(cur.is_system_admin);
    if ('systemAdmin' in b && nextAdmin !== Boolean(cur.is_system_admin)) {
      if (!isOwner(req.user!.email)) throw new HttpError(403, 'Only the owner can appoint or remove a system admin.');
      if (owner) throw new HttpError(400, 'The owner is always a system admin.');
      set('is_system_admin', nextAdmin);
    }
    // Roles: a company role (one at most) and the system roles. The owner and a system admin always keep PMO admin.
    const curRoles = rolesOfRow(cur);
    const asked = await readRoles(db, b, curRoles);
    if (asked && owner && !asked.roleIds.includes(ADMIN_ROLE_ID)) throw new HttpError(400, 'The owner account always keeps the PMO admin role.');
    let nextRoles = asked ?? curRoles;
    if (nextAdmin || owner) nextRoles = withAdmin(nextRoles);
    const rolesChanged = !sameRoles(nextRoles, curRoles);
    if (rolesChanged) {
      // Nobody changes their own roles. The owner apart: nobody else may change the owner's, PMO admin stays theirs
      // whatever they pick, and it already allows everything, so they gain nothing by it.
      if (id === req.user!.id && !owner) throw new HttpError(400, 'You cannot change your own role.');
      assertHasRole(nextRoles);
    }
    const nextActive: boolean = 'active' in b ? Boolean(b.active) : cur.active;
    if ('active' in b && nextActive !== cur.active) {
      if (owner) throw new HttpError(400, 'The owner account cannot be switched off.');
      if (id === req.user!.id) throw new HttpError(400, 'You cannot switch off your own account.');
      set('active', nextActive);
    }
    if (!sets.length && !rolesChanged) throw new HttpError(400, 'Nothing to change.');
    const rows = await db.tx(async (q) => {
      if (sets.length) await q.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, vals);
      if (rolesChanged) await saveRoles(q, id, nextRoles);
      return [await userRow(q, id)];
    });
    if (!nextActive) await endSessions(db, id, 'account switched off');
    await logActivity(db, null, req.user!.id, 'user.updated', {
      email: rows[0].email,
      fields: Object.keys(b),
      ...(emailFrom ? { emailFrom, emailTo: rows[0].email } : {}),
      ...(rolesChanged ? { companyRoleId: nextRoles.companyRoleId, roleIds: nextRoles.roleIds } : {}),
    });
    // The org chart keeps the same name, department and position.
    if ('name' in b || 'departmentId' in b || 'title' in b || emailFrom) await syncStaffFromAccount(db, id, emailFrom);
    if ('name' in b || nextActive) await linkPeople();
    const linkedHeadOf = rolesChanged || 'departmentId' in b || b.makeHead === true ? await linkHeadIfFree(rows[0], b.makeHead === true) : null;
    if (linkedHeadOf) await logActivity(db, null, req.user!.id, 'department.head_linked', { email: cur.email, department: linkedHeadOf });
    res.json({ ...mapUser(rows[0]), linkedHeadOf });
  }),
);

/**
 * What deleting this person would touch: the projects they own and the departments they head (both block it:
 * those need a new owner first), and the open tasks given to them (those become unassigned).
 */
async function footprint(id: number) {
  const [p, d, t] = await Promise.all([
    db.query('SELECT id, code, name FROM projects WHERE manager_id = $1 ORDER BY code', [id]),
    db.query('SELECT id, name FROM departments WHERE head_user_id = $1 ORDER BY name', [id]),
    db.query(`SELECT COUNT(*) AS n FROM tasks WHERE assignee_id = $1 AND status NOT IN ('done', 'cancelled')`, [id]),
  ]);
  return {
    projects: p.rows.map((r) => ({ id: r.id as number, code: r.code as string, name: r.name as string })),
    departments: d.rows.map((r) => ({ id: r.id as number, name: r.name as string })),
    openTasks: t.rows[0].n as number,
  };
}

metaRouter.get(
  '/users/:id/footprint',
  manage,
  route(async (req, res) => {
    const id = idParam(req.params.id);
    await loadUser(id);
    res.json(await footprint(id));
  }),
);

/**
 * Deletes an account for good. Never the owner and never yourself, and a system admin only by the owner. A person
 * who manages projects or heads a department cannot be deleted until those have someone else (deactivating keeps
 * everything and is the way to let someone go for now). Their sessions, notifications and team places go with
 * them. What they did stays in the history without their name, and their open tasks become unassigned (the
 * name written on the task stays, so a new account with that name picks them up again).
 */
metaRouter.delete(
  '/users/:id',
  manage,
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const cur = await loadUser(id);
    if (id === req.user!.id) throw new HttpError(400, 'You cannot delete your own account.');
    if (isOwner(cur.email)) throw new HttpError(403, 'The owner account cannot be deleted.');
    assertCanTouch(req, cur);
    const f = await footprint(id);
    if (f.projects.length || f.departments.length) {
      const parts = [
        f.projects.length ? `manages ${f.projects.length} project${f.projects.length > 1 ? 's' : ''} (${f.projects.map((p) => p.code).join(', ')})` : '',
        f.departments.length ? `heads ${f.departments.length} department${f.departments.length > 1 ? 's' : ''} (${f.departments.map((d) => d.name).join(', ')})` : '',
      ].filter(Boolean);
      throw new HttpError(409, `${cur.name} ${parts.join(' and ')}. Give those to someone else first, or deactivate the account instead.`);
    }
    await db.query('DELETE FROM users WHERE id = $1', [id]);
    await logActivity(db, null, req.user!.id, 'user.deleted', { email: cur.email, name: cur.name, roleId: cur.role_id, tasksUnassigned: f.openTasks });
    res.json({ ok: true });
  }),
);

/** Clears the password and signs the person out. They choose a new one through the setup link returned here. */
metaRouter.post(
  '/users/:id/reset-password',
  manage,
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const cur = await loadUser(id);
    if (id === req.user!.id) throw new HttpError(400, 'Change your own password from your account menu.');
    assertCanTouch(req, cur);
    if (!cur.active) throw new HttpError(400, 'Switch the account back on first.');
    const invite = await db.tx(async (q) => {
      await q.query(
        'UPDATE users SET password_hash = NULL, must_set_password = 1, temp_password = 0, temp_password_expires_at = NULL, temp_password_sent_at = NULL WHERE id = $1',
        [id],
      );
      await endSessions(q, id, 'password reset by an admin');
      return issueInvite(q, id, req.user!.id);
    });
    await logActivity(db, null, req.user!.id, 'user.password_reset', { email: cur.email });
    const sent = await deliverSetupLink(req, cur, invite, true);
    res.json({ ...mapUser({ ...cur, password_hash: null, must_set_password: true, invite_expires_at: invite.expires }), ...sent });
  }),
);

// ---- Mail check ---------------------------------------------------------------------------------
// Sends a test email to the admin's own address and says what the mail server answered, so a wrong password, a
// closed SMTP door or a typo can be told apart from the screen instead of from the server log.

metaRouter.post(
  '/mail/test',
  manage,
  route(async (req, res) => {
    if (!mailEnabled()) throw new HttpError(503, 'Mail is not set up: SMTP_HOST, SMTP_USER and SMTP_PASS are missing on the server.');
    try {
      const mail = testEmail();
      await sendMail(req.user!.email, mail.subject, mail.text, mail.html, { urgent: true });
    } catch (e) {
      // What the mail server said (never the password: the library does not echo it).
      const err = e as Error & { code?: string; responseCode?: number };
      throw new HttpError(502, `The mail server refused: ${[err.code, err.responseCode, err.message].filter(Boolean).join(' ')}. ${mailDiagnostics()}`);
    }
    res.json({ sentTo: req.user!.email });
  }),
);

// ---- Backup -----------------------------------------------------------------
// The whole database as one .sql file, for a copy that lives outside the server.
// Same people as account management: it holds every record in the system.

/**
 * The daily follow-up agent, by hand: { dryRun: true } only shows who would be asked about how many milestones;
 * otherwise it sends now (to the test address in test mode). The PMO only.
 */
metaRouter.post(
  '/followups/run',
  requirePermission('projects.edit_all'),
  route(async (req, res) => {
    // The tests move the day forward to see reminders and escalations build up; nobody else can.
    const today = process.env.ALLOW_TEST_CLOCK === '1' && typeof req.body?.today === 'string' ? date(req.body.today, 'Day') : undefined;
    res.json(await runFollowups({ force: true, dryRun: req.body?.dryRun === true, today }));
  }),
);

/** The weekly AI recommendations, by hand: { dryRun: true } shows what would be recommended, without sending. The PMO only. */
metaRouter.post(
  '/recommendations/run',
  requirePermission('projects.edit_all'),
  route(async (req, res) => {
    const today = process.env.ALLOW_TEST_CLOCK === '1' && typeof req.body?.today === 'string' ? date(req.body.today, 'Day') : undefined;
    res.json(await runRecommendations({ force: true, dryRun: req.body?.dryRun === true, today }));
  }),
);

metaRouter.get(
  '/backup',
  manage,
  route(async (req, res) => {
    const { sql, counts } = await buildBackup();
    await logActivity(db, null, req.user!.id, 'backup.downloaded', { counts });
    res.setHeader('Content-Type', 'application/sql; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="swish-pmo-backup-${todayIso()}.sql"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(sql);
  }),
);

/** When someone last downloaded a backup, so the page can nudge when it is old. */
metaRouter.get(
  '/backup/last',
  manage,
  route(async (_req, res) => {
    const { rows } = await db.query(
      `SELECT TOP (1) a.created_at, a.detail, u.name FROM activity a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.action = 'backup.downloaded' ORDER BY a.created_at DESC`,
    );
    const r = rows[0];
    const detail = typeof r?.detail === 'string' ? JSON.parse(r.detail) : r?.detail;
    res.json(r ? { at: new Date(r.created_at).toISOString(), by: r.name ?? null, counts: detail?.counts ?? null } : null);
  }),
);

// ---- Roles (users.manage) -----------------------------------------------------

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'role'
  );
}

function kindFrom(v: unknown): RoleKind {
  if (!(ROLE_KINDS as readonly string[]).includes(String(v))) throw new HttpError(400, 'A role is a company role or a system role.');
  return v as RoleKind;
}

function permissionsFrom(req: Request) {
  const list = normalizePermissions(req.body?.permissions);
  if (!Array.isArray(req.body?.permissions)) throw new HttpError(400, 'Permissions must be a list.');
  return list.filter((p) => PERMISSION_KEYS.includes(p));
}

metaRouter.post(
  '/roles',
  manage,
  route(async (req, res) => {
    const name = str(req.body?.name, 'Role name', 60);
    let id = slug(name);
    const { rows: taken } = await db.query('SELECT id FROM roles WHERE id LIKE $1', [`${id}%`]);
    if (taken.some((r) => r.id === id)) id = `${id}-${taken.length + 1}`;
    const kind = kindFrom(req.body?.kind ?? 'system');
    const { rows } = await db.query(
      'INSERT INTO roles (id, name, name_ar, permissions, kind) OUTPUT INSERTED.* VALUES ($1, $2, $3, $4, $5)',
      [id, name, optStr(req.body?.nameAr, 'Arabic name', 60) ?? '', JSON.stringify(permissionsFrom(req)), kind],
    );
    await logActivity(db, null, req.user!.id, 'role.created', { id, name, kind });
    res.status(201).json(mapRole(rows[0]));
  }),
);

metaRouter.patch(
  '/roles/:id',
  manage,
  route(async (req, res) => {
    const id = String(req.params.id);
    const { rows: cur } = await db.query('SELECT * FROM roles WHERE id = $1', [id]);
    if (!cur[0]) throw new HttpError(404, 'Role not found.');
    if (cur[0].protected) throw new HttpError(400, 'The PMO admin role always has every permission.');
    const sets: string[] = [];
    const vals: unknown[] = [id];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if ('name' in (req.body ?? {})) set('name', str(req.body.name, 'Role name', 60));
    if ('nameAr' in (req.body ?? {})) set('name_ar', optStr(req.body.nameAr, 'Arabic name', 60) ?? '');
    if ('permissions' in (req.body ?? {})) {
      set('permissions', JSON.stringify(permissionsFrom(req)));
    }
    // A role changes kind with the people who hold it: a company role is one per person, a system role one of several.
    const kind: RoleKind = 'kind' in (req.body ?? {}) ? kindFrom(req.body.kind) : cur[0].kind;
    const kindChanged = kind !== cur[0].kind;
    if (kindChanged) set('kind', kind);
    if (!sets.length) throw new HttpError(400, 'Nothing to change.');
    const rows = await db.tx(async (q) => {
      if (kindChanged && kind === 'company') {
        const { rows: clash } = await q.query(
          `SELECT COUNT(*) AS n FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.role_id = $1 WHERE u.company_role_id IS NOT NULL AND u.company_role_id <> $1`,
          [id],
        );
        if (clash[0].n > 0) throw new HttpError(400, `${clash[0].n} of the people on this role already have a company role, and a person holds one only. Change theirs first.`);
      }
      const { rows: saved } = await q.query(`UPDATE roles SET ${sets.join(', ')} OUTPUT INSERTED.* WHERE id = $1`, vals);
      if (kindChanged && kind === 'company') {
        await q.query('UPDATE u SET company_role_id = $1 FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.role_id = $1', [id]);
        await q.query('DELETE FROM user_roles WHERE role_id = $1', [id]);
      } else if (kindChanged) {
        await q.query('INSERT INTO user_roles (user_id, role_id) SELECT u.id, $1 FROM users u WHERE u.company_role_id = $1 AND NOT EXISTS (SELECT 1 FROM user_roles x WHERE x.user_id = u.id AND x.role_id = $1)', [id]);
        await q.query('UPDATE users SET company_role_id = NULL WHERE company_role_id = $1', [id]);
      }
      // users.role_id, the single role of before, follows for the people moved, by the rule saveRoles keeps: PMO
      // admin, else the company role, else a system role (the one it was, when they still hold it).
      if (kindChanged) {
        await q.query(
          `UPDATE u SET role_id = CASE
                   WHEN EXISTS (SELECT 1 FROM user_roles a WHERE a.user_id = u.id AND a.role_id = $2) THEN $2
                   WHEN u.company_role_id IS NOT NULL THEN u.company_role_id
                   WHEN EXISTS (SELECT 1 FROM user_roles k WHERE k.user_id = u.id AND k.role_id = u.role_id) THEN u.role_id
                   ELSE COALESCE((SELECT MIN(x.role_id) FROM user_roles x WHERE x.user_id = u.id), u.role_id) END
             FROM users u
            WHERE u.company_role_id = $1 OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = $1)`,
          [id, ADMIN_ROLE_ID],
        );
      }
      return saved;
    });
    await logActivity(db, null, req.user!.id, 'role.updated', { id, ...(kindChanged ? { kind } : {}) });
    res.json(mapRole(rows[0]));
  }),
);

metaRouter.delete(
  '/roles/:id',
  manage,
  route(async (req, res) => {
    const id = String(req.params.id);
    const { rows: cur } = await db.query('SELECT protected FROM roles WHERE id = $1', [id]);
    if (!cur[0]) throw new HttpError(404, 'Role not found.');
    if (cur[0].protected) throw new HttpError(400, 'The PMO admin role cannot be removed.');
    const n = await holders(db, id);
    if (n > 0) throw new HttpError(400, `Move the ${n} people on this role to another role first.`);
    await db.query('DELETE FROM roles WHERE id = $1', [id]);
    await logActivity(db, null, req.user!.id, 'role.deleted', { id });
    res.json({ ok: true });
  }),
);

// ---- Directory: every name the plans mention --------------------------------------

metaRouter.get(
  '/directory',
  manage,
  route(async (_req, res) => {
    res.json(await directory(todayIso()));
  }),
);

/** Two spellings of one person become one name everywhere. */
metaRouter.post(
  '/directory/merge',
  manage,
  route(async (req, res) => {
    const from = str(req.body?.from, 'Name to merge', 200);
    const to = str(req.body?.to, 'Name to keep', 200);
    if (from === to) throw new HttpError(400, 'Pick two different names.');
    const changed = await db.tx(async (q) => {
      const n = await mergeName(q, from, to);
      await linkPeople(q);
      return n;
    });
    await logActivity(db, null, req.user!.id, 'directory.merged', { from, to, changed });
    res.json({ changed, directory: await directory(todayIso()) });
  }),
);

/**
 * The head of a department: an account (chosen from the people list), whose name is then also the text the
 * tracker's page showed. A name typed without an account keeps working as plain text.
 */
async function resolveHead(b: any, currentName: string | null): Promise<{ headUserId: number | null; headName: string | null }> {
  if (b?.headUserId !== undefined && b.headUserId !== null && b.headUserId !== '') {
    const id = Number(b.headUserId);
    const { rows } = await db.query('SELECT id, name FROM users WHERE id = $1 AND active = 1', [id]);
    if (!rows[0]) throw new HttpError(400, 'That account does not exist or is switched off.');
    return { headUserId: id, headName: rows[0].name };
  }
  if ('headUserId' in (b ?? {})) return { headUserId: null, headName: optStr(b.headName, 'Head', 120) ?? currentName };
  return { headUserId: null, headName: optStr(b?.headName, 'Head', 120) };
}

metaRouter.post(
  '/departments',
  manage,
  route(async (req, res) => {
    const name = str(req.body?.name, 'Name', 80);
    const code = str(req.body?.code, 'Code', 12).toUpperCase();
    const { headUserId, headName } = await resolveHead(req.body, null);
    const { rows: slotRows } = await db.query('SELECT COUNT(*) AS n FROM departments');
    const { rows } = await db.query(
      'INSERT INTO departments (code, name, name_ar, color_slot, head_name, head_user_id) OUTPUT INSERTED.* VALUES ($1, $2, $3, $4, $5, $6)',
      [code, name, optStr(req.body?.nameAr, 'Arabic name', 80) ?? '', (slotRows[0].n % 8) + 1, headName, headUserId],
    );
    await logActivity(db, null, req.user!.id, 'department.created', { code, name });
    res.status(201).json(mapDepartment(rows[0]));
  }),
);

/** Rename a department, give it an Arabic name, or name its head. The code and colour stay. */
metaRouter.patch(
  '/departments/:id',
  manage,
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const { rows: cur } = await db.query('SELECT * FROM departments WHERE id = $1', [id]);
    if (!cur[0]) throw new HttpError(404, 'Department not found.');
    const b = req.body ?? {};
    const sets: string[] = [];
    const vals: unknown[] = [id];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if ('name' in b) set('name', str(b.name, 'Name', 80));
    if ('nameAr' in b) set('name_ar', optStr(b.nameAr, 'Arabic name', 80) ?? '');
    if ('headUserId' in b || 'headName' in b) {
      const { headUserId, headName } = await resolveHead(b, cur[0].head_name);
      if ('headUserId' in b) set('head_user_id', headUserId);
      set('head_name', headName);
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change.');
    const { rows } = await db.query(`UPDATE departments SET ${sets.join(', ')} OUTPUT INSERTED.* WHERE id = $1`, vals);
    await logActivity(db, null, req.user!.id, 'department.updated', {
      code: cur[0].code,
      from: { name: cur[0].name, nameAr: cur[0].name_ar, head: cur[0].head_name },
      to: { name: rows[0].name, nameAr: rows[0].name_ar, head: rows[0].head_name },
      ...(cur[0].head_user_id !== rows[0].head_user_id ? { headAccountFrom: cur[0].head_user_id, headAccountTo: rows[0].head_user_id } : {}),
    });
    if (rows[0].head_user_id && rows[0].head_user_id !== cur[0].head_user_id) {
      await notify(db, [rows[0].head_user_id], { kind: 'department.head', data: { name: rows[0].name, by: req.user!.name } }, req.user!.id);
    }
    res.json(mapDepartment(rows[0]));
  }),
);

/**
 * Remove a department nobody uses: no project (archived ones too, since their history points at it) and no
 * active account in it. Otherwise it says what to move first. Inactive accounts and staff directory entries lose
 * the department; pending owner requests for it go.
 */
metaRouter.delete(
  '/departments/:id',
  manage,
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const { rows: cur } = await db.query('SELECT * FROM departments WHERE id = $1', [id]);
    if (!cur[0]) throw new HttpError(404, 'Department not found.');
    const { rows: used } = await db.query(
      `SELECT (SELECT COUNT(*) FROM projects WHERE department_id = $1) AS projects,
              (SELECT COUNT(*) FROM users WHERE department_id = $1 AND active = 1) AS people`,
      [id],
    );
    const projects = Number(used[0].projects);
    const people = Number(used[0].people);
    if (projects || people) {
      const what = [projects ? `${projects} project${projects === 1 ? '' : 's'}` : '', people ? `${people} active account${people === 1 ? '' : 's'}` : '']
        .filter(Boolean)
        .join(' and ');
      throw new HttpError(409, `${cur[0].name} still has ${what}. Move them to another department first, then delete it.`);
    }
    await db.tx(async (q) => {
      await q.query('UPDATE users SET department_id = NULL WHERE department_id = $1', [id]);
      await q.query('UPDATE staff SET department_id = NULL WHERE department_id = $1', [id]);
      await q.query('DELETE FROM owner_requests WHERE department_id = $1', [id]);
      await q.query('DELETE FROM departments WHERE id = $1', [id]);
      await logActivity(q, null, req.user!.id, 'department.deleted', { code: cur[0].code, name: cur[0].name });
    });
    res.json({ ok: true });
  }),
);

// ---- Working calendar -------------------------------------------------------------
// Official holidays, kept by the owner and system admins. Friday and Saturday need no rows.
// A holiday of several days (Eid) is added as a range and stored one row a day.

metaRouter.post(
  '/holidays',
  manage,
  route(async (req, res) => {
    const from = date(req.body?.from, 'The first day');
    const to = req.body?.to ? date(req.body.to, 'The last day') : from;
    if (to < from) throw new HttpError(400, 'The last day is before the first.');
    const days = diffDays(from, to) + 1;
    if (days > 31) throw new HttpError(400, 'A holiday can run 31 days at most.');
    const name = str(req.body?.name, 'Name', 80).trim();
    const nameAr = optStr(req.body?.nameAr, 'Arabic name', 80) ?? '';
    await db.tx(async (q) => {
      for (let i = 0; i < days; i++) {
        await q.query(
          `UPDATE holidays SET name = $2, name_ar = $3 WHERE [day] = $1;
           IF @@ROWCOUNT = 0 INSERT INTO holidays ([day], name, name_ar, created_by) VALUES ($1, $2, $3, $4)`,
          [addDays(from, i), name, nameAr, req.user!.id],
        );
      }
      await logActivity(q, null, req.user!.id, 'holiday.added', { name, from, to });
    });
    res.status(201).json(await loadHolidays(db));
  }),
);

/** Remove some days (a whole holiday is its days). */
metaRouter.post(
  '/holidays/remove',
  manage,
  route(async (req, res) => {
    const list: unknown[] = Array.isArray(req.body?.days) ? req.body.days.slice(0, 62) : [];
    const days = list.map((d) => date(d, 'Day'));
    if (!days.length) throw new HttpError(400, 'Pick the days to remove.');
    const { rows } = await db.query('DELETE FROM holidays OUTPUT DELETED.* WHERE [day] IN (SELECT CAST(value AS DATE) FROM OPENJSON($1))', [days]);
    if (rows.length) {
      const sorted = rows.map((r) => r.day as string).sort();
      await logActivity(db, null, req.user!.id, 'holiday.removed', { name: rows[0].name, from: sorted[0], to: sorted[sorted.length - 1] });
    }
    res.json(await loadHolidays(db));
  }),
);

// ---- Activity log ---------------------------------------------------------------
// Every create, change and decision the system records, for the owner and system admins.

metaRouter.get(
  '/audit',
  manage,
  route(async (req, res) => {
    const q = req.query;
    const page = Math.max(1, Number(q.page) || 1);
    const size = 50;
    const where: string[] = [];
    const vals: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      vals.push(v);
      where.push(sql.replace('?', `$${vals.length}`));
    };
    if (typeof q.group === 'string' && /^[a-z_]+$/.test(q.group)) add('a.action LIKE ?', `${q.group}.%`);
    if (typeof q.user === 'string' && /^\d+$/.test(q.user)) add('a.user_id = ?', Number(q.user));
    if (typeof q.project === 'string' && /^\d+$/.test(q.project)) add('a.project_id = ?', Number(q.project));
    if (typeof q.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.from)) add("a.created_at >= TODATETIMEOFFSET(CAST(CAST(? AS DATE) AS DATETIME2), '+03:00')", q.from);
    if (typeof q.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.to)) add("a.created_at < TODATETIMEOFFSET(DATEADD(DAY, 1, CAST(CAST(? AS DATE) AS DATETIME2)), '+03:00')", q.to);
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await db.query(`SELECT COUNT(*) AS n FROM activity a ${w}`, vals)).rows[0].n;
    const { rows } = await db.query(
      `SELECT a.id, a.action, a.detail, a.created_at, a.user_id, a.project_id, u.name AS user_name, p.code AS project_code
         FROM activity a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN projects p ON p.id = a.project_id
         ${w} ORDER BY a.created_at DESC, a.id DESC OFFSET ${(page - 1) * size} ROWS FETCH NEXT ${size} ROWS ONLY`,
      vals,
    );
    const groups = (await db.query("SELECT DISTINCT LEFT(action, CHARINDEX('.', action + '.') - 1) AS g FROM activity ORDER BY 1")).rows.map((r) => r.g);
    res.json({
      total,
      page,
      pages: Math.max(1, Math.ceil(total / size)),
      groups,
      rows: rows.map((r) => ({
        id: r.id,
        action: r.action,
        detail: typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail,
        at: new Date(r.created_at).toISOString(),
        userId: r.user_id,
        userName: r.user_name,
        projectId: r.project_id,
        projectCode: r.project_code,
      })),
    });
  }),
);
