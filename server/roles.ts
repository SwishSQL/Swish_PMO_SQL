// A person's roles and what they allow, in one place. A person holds one company role at most (their position:
// users.company_role_id) and any number of system roles (what they do in the system: user_roles). What they may do
// is the permissions of all of them together, read from the view user_perms.

import type { Queryable } from './db';
import { HttpError } from './auth';
import { hasPermSql, roleColumnsSql, roleListSql } from './visibility';
import { ADMIN_ROLE_ID, MEMBER_ROLE_ID, permissionsFromList } from '../shared/permissions';
import type { Permission, RoleKind } from '../shared/permissions';

export { hasPermSql, roleColumnsSql, roleListSql };

/** A users row with its roles, as mapUser reads it. */
export async function userRow(q: Queryable, id: number): Promise<any | null> {
  const { rows } = await q.query(`SELECT u.*, ${roleListSql('u')} FROM users u WHERE u.id = $1`, [id]);
  return rows[0] ?? null;
}

/** Everything this person may do. */
export async function permissionsOf(q: Queryable, userId: number): Promise<Permission[]> {
  const { rows } = await q.query('SELECT perm FROM user_perms WHERE user_id = $1', [userId]);
  return permissionsFromList(rows.map((r) => r.perm).join(','));
}

/** The active accounts that may do this. */
export async function usersWith(q: Queryable, perm: Permission): Promise<number[]> {
  const { rows } = await q.query(`SELECT u.id FROM users u WHERE u.active = 1 AND ${hasPermSql('u', perm)}`);
  return rows.map((r) => r.id as number);
}

export interface RoleChoice {
  companyRoleId: string | null;
  roleIds: string[];
}

/**
 * Reads the roles asked for an account. `companyRoleId` (one, or null) and `roleIds` (a list) are the two fields.
 * `roleId` is how it was sent before, when a person had one role: it means that role and no other, in the field of
 * its kind.
 * Returns null when the request says nothing about roles.
 */
export async function readRoles(q: Queryable, b: any, current: RoleChoice | null): Promise<RoleChoice | null> {
  const says = 'companyRoleId' in b || 'roleIds' in b || 'roleId' in b;
  if (!says) return null;
  const { rows } = await q.query('SELECT id, kind FROM roles');
  const kinds = new Map<string, RoleKind>(rows.map((r) => [r.id as string, r.kind as RoleKind]));
  const known = (id: unknown): string => {
    const key = String(id ?? '');
    if (!kinds.has(key)) throw new HttpError(400, 'That role does not exist.');
    return key;
  };
  let companyRoleId = current?.companyRoleId ?? null;
  let roleIds = current?.roleIds ?? [];
  if ('roleId' in b && !('companyRoleId' in b) && !('roleIds' in b)) {
    const id = known(b.roleId);
    companyRoleId = kinds.get(id) === 'company' ? id : null;
    roleIds = kinds.get(id) === 'company' ? [] : [id];
  }
  if ('companyRoleId' in b) {
    companyRoleId = b.companyRoleId === null || b.companyRoleId === '' ? null : known(b.companyRoleId);
    if (companyRoleId && kinds.get(companyRoleId) !== 'company') throw new HttpError(400, 'That is a system role, not a company role: tick it under System / project roles.');
  }
  if ('roleIds' in b) {
    if (!Array.isArray(b.roleIds)) throw new HttpError(400, 'System roles must be a list.');
    roleIds = [...new Set((b.roleIds as unknown[]).map(known))];
    const wrong = roleIds.find((id) => kinds.get(id) !== 'system');
    if (wrong) throw new HttpError(400, 'That is a company role: a person holds one, chosen under Company role.');
  }
  return { companyRoleId, roleIds };
}

/** The roles a users row holds now (read with roleListSql). */
export function rolesOfRow(r: { company_role_id?: string | null; role_list?: string | null }): RoleChoice {
  return { companyRoleId: r.company_role_id ?? null, roleIds: r.role_list ? String(r.role_list).split(',') : [] };
}

/** A person with no role at all could do nothing, not even their own tasks. */
export function assertHasRole(c: RoleChoice): void {
  if (!c.companyRoleId && !c.roleIds.length) throw new HttpError(400, 'Give the person a company role or at least one system role.');
}

/** The PMO admin role is always among the roles of the owner and of a system admin. */
export function withAdmin(c: RoleChoice): RoleChoice {
  return c.roleIds.includes(ADMIN_ROLE_ID) ? c : { ...c, roleIds: [ADMIN_ROLE_ID, ...c.roleIds] };
}

/**
 * What a new account starts with when nobody chose: Team member, in the field of that role's kind (a system role,
 * unless the PMO made it a company role). Null when the role is gone.
 */
export async function startingRoles(q: Queryable): Promise<RoleChoice | null> {
  const { rows } = await q.query('SELECT kind FROM roles WHERE id = $1', [MEMBER_ROLE_ID]);
  if (!rows[0]) return null;
  return rows[0].kind === 'company' ? { companyRoleId: MEMBER_ROLE_ID, roleIds: [] } : { companyRoleId: null, roleIds: [MEMBER_ROLE_ID] };
}

/** Writes a person's roles. users.role_id, the single role of before, follows: the company role, else the first system role. */
export async function saveRoles(q: Queryable, userId: number, c: RoleChoice): Promise<void> {
  await q.query('DELETE FROM user_roles WHERE user_id = $1', [userId]);
  for (const id of c.roleIds) await q.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [userId, id]);
  await q.query('UPDATE users SET company_role_id = $2, role_id = $3 WHERE id = $1', [userId, c.companyRoleId, legacyRole(c)]);
}

/** The one role an older version of the application reads. */
export function legacyRole(c: RoleChoice): string {
  if (c.roleIds.includes(ADMIN_ROLE_ID)) return ADMIN_ROLE_ID;
  return c.companyRoleId ?? c.roleIds[0] ?? MEMBER_ROLE_ID;
}

export function sameRoles(a: RoleChoice, b: RoleChoice): boolean {
  return a.companyRoleId === b.companyRoleId && [...a.roleIds].sort().join(',') === [...b.roleIds].sort().join(',');
}

/** How many accounts hold this role, as their company role or among their system roles. */
export async function holders(q: Queryable, roleId: string): Promise<number> {
  const { rows } = await q.query(
    `SELECT COUNT(*) AS n FROM users u WHERE u.company_role_id = $1 OR u.role_id = $1 OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = $1)`,
    [roleId],
  );
  return rows[0].n as number;
}
