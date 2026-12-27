import { db } from './db';
import type { Queryable } from './db';
import { accessRoleOf, projectRolesOf, rolesFromAccess } from '../shared/types';

// What a project carries beyond its own columns, kept without a change to the database's structure: one row of
// app_settings per project (key 'project:<id>', the value as JSON), written only for a project that has any of it.
//  - secret:   outside those who run it, only its general timeline is shared;
//  - pmTarget: the project manager's own, higher target (projects.success_target is the company's minimum);
//  - signoff:  the people named to sign the closure off (key stakeholders);
//  - roles:    the roles of a team member, by user id, when they say more than project_members.role does
//              (that column holds what the roles let the person do: Team member, Member or FYI).
// The row goes when the project is deleted (routes/projects.ts) or has nothing left to say.

export interface ProjectExtras {
  secret: boolean;
  pmTarget: string | null;
  signoff: number[];
  roles: Record<string, string[]>;
}

const NONE: ProjectExtras = { secret: false, pmTarget: null, signoff: [], roles: {} };
const keyOf = (projectId: number) => `project:${projectId}`;
const keySql = (p: string) => `CONCAT(N'project:', ${p}.id)`;

function parse(value: unknown): ProjectExtras {
  try {
    const v = JSON.parse(String(value ?? '{}'));
    return {
      secret: v?.secret === true,
      pmTarget: typeof v?.pmTarget === 'string' && v.pmTarget.trim() ? v.pmTarget : null,
      signoff: Array.isArray(v?.signoff) ? [...new Set<number>(v.signoff.map(Number).filter((n: number) => Number.isInteger(n) && n > 0))] : [],
      roles: Object.fromEntries(
        Object.entries(v?.roles && typeof v.roles === 'object' ? (v.roles as Record<string, unknown>) : {})
          .map(([k, r]) => [k, projectRolesOf(r) as string[]] as const)
          .filter(([k, r]) => /^\d+$/.test(k) && r.length > 0),
      ),
    };
  } catch {
    return { ...NONE, roles: {} };
  }
}

export async function readExtras(q: Queryable, projectId: number): Promise<ProjectExtras> {
  const { rows } = await q.query('SELECT value FROM app_settings WHERE [key] = $1', [keyOf(projectId)]);
  return rows[0] ? parse(rows[0].value) : { ...NONE, roles: {} };
}

/** Changes what is given and keeps the rest. Call inside the transaction of the change it goes with. */
export async function writeExtras(q: Queryable, projectId: number, patch: Partial<ProjectExtras>): Promise<ProjectExtras> {
  const next = { ...(await readExtras(q, projectId)), ...patch };
  const key = keyOf(projectId);
  if (!next.secret && !next.pmTarget && !next.signoff.length && !Object.keys(next.roles).length) {
    await q.query('DELETE FROM app_settings WHERE [key] = $1', [key]);
    return next;
  }
  const value = JSON.stringify({ secret: next.secret, pmTarget: next.pmTarget, signoff: next.signoff, ...(Object.keys(next.roles).length ? { roles: next.roles } : {}) });
  const r = await q.query('UPDATE app_settings SET value = $2 WHERE [key] = $1', [key, value]);
  if (!(r as { rowCount?: number }).rowCount) await q.query('INSERT INTO app_settings ([key], value) VALUES ($1, $2)', [key, value]);
  return next;
}

export async function dropExtras(q: Queryable, projectId: number): Promise<void> {
  await q.query('DELETE FROM app_settings WHERE [key] = $1', [keyOf(projectId)]);
}

/** SQL: the project in row `p` is a secret one. */
export function secretSql(p: string): string {
  return `EXISTS (SELECT 1 FROM app_settings xs_ WHERE xs_.[key] = ${keySql(p)} AND ISJSON(xs_.value) = 1 AND JSON_VALUE(xs_.value, '$.secret') = 'true')`;
}

/** SQL: the person `param` is named to sign off the closure of the project in row `p`. */
export function signerSql(p: string, param: string): string {
  return `EXISTS (SELECT 1 FROM app_settings xg_ CROSS APPLY OPENJSON(CASE WHEN ISJSON(xg_.value) = 1 THEN xg_.value ELSE N'{}' END, '$.signoff') xo_
                 WHERE xg_.[key] = ${keySql(p)} AND TRY_CAST(xo_.value AS INT) = ${param})`;
}

/** The ids of every secret project (there are few). */
export async function secretProjectIds(): Promise<Set<number>> {
  const { rows } = await db.query(`SELECT p.id FROM projects p WHERE ${secretSql('p')}`);
  return new Set(rows.map((r) => r.id as number));
}

/**
 * The roles to keep for a team: only for those whose roles say more than what they may do (someone who is just a
 * team member, a task owner or a stakeholder needs no line here).
 */
export function rolesToKeep(team: { userId: number; roles: readonly string[] }[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const m of team) {
    const roles = projectRolesOf(m.roles);
    const plain = rolesFromAccess(accessRoleOf(roles));
    if (roles.length && roles.join('|') !== plain.join('|')) out[String(m.userId)] = roles;
  }
  return out;
}

/** A team member's roles: as listed, else read from what they may do. */
export function memberRoles(extras: ProjectExtras, userId: number, storedRole: string): string[] {
  const listed = extras.roles[String(userId)];
  const access = storedRole === 'Member' ? 'Task assignee' : storedRole;
  // What they may do was changed since (they ran the project, say): the list no longer describes them.
  return listed?.length && accessRoleOf(listed) === access ? listed : rolesFromAccess(storedRole);
}

/** Names written in a list (the key stakeholders of a project), one by one. */
export const namesIn = (written: unknown): string[] =>
  String(written ?? '')
    .split(/\s*[,،\n]\s*/)
    .map((x) => x.trim())
    .filter(Boolean);

/** The accounts among the key stakeholders a project names: only they can be named to sign its closure off. */
export async function keyStakeholderIds(q: Queryable, written: unknown): Promise<number[]> {
  const want = [...new Set(namesIn(written).map((n) => n.toLowerCase()))];
  if (!want.length) return [];
  const { rows } = await q.query('SELECT id FROM users WHERE active = 1 AND LOWER(name) IN (SELECT value FROM OPENJSON($1)) ORDER BY id', [want]);
  return rows.map((r) => r.id as number);
}
