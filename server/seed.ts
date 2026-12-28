// Boot-time seeding: reference data only (departments, quarters, roles, the
// owner account). Projects come from the tracker through `npm run import`.

import { db } from './db';
import { INVITE_DAYS, issueInvite } from './auth';
import { ownerEmails, ownerName } from './ownerEmails';
import { ADMIN_ROLE_ID, COMPANY_DOMAIN, COMPANY_ROLE_IDS, COMPANY_ROLE_NAMES, DEFAULT_ROLES, MEMBER_ROLE_ID, isCompanyEmail } from '../shared/permissions';
import { quarterRange, todayIso } from '../shared/dates';

/** The tracker's categories are the company's own grouping: they become the departments. */
export const DEPARTMENTS: [string, string, string][] = [
  ['TECH', 'Technology', 'التقنية'],
  ['STRAT', 'Strategic', 'استراتيجي'],
  ['SC', 'Supply Chain', 'سلسلة الإمداد'],
  ['OPEX', 'Operational Excellence', 'التميز التشغيلي'],
  ['ERP', 'ERP & Transformation', 'ERP والتحول'],
  ['FIN', 'Finance', 'المالية'],
  ['HR', 'HR', 'الموارد البشرية'],
  ['COST', 'Costing', 'التكاليف'],
  ['CCA', 'Cost Control Audit', 'تدقيق ضبط التكاليف'],
  ['NONE', 'Unassigned', 'غير مصنف'],
  // Added after the tracker import: not one of its categories, but a department of the company. Departments
  // are only inserted when missing, so this appears on the next boot of a running system without touching the rest.
  ['CC', 'Customer Care', 'خدمة العملاء'],
];

export async function seedReference(): Promise<void> {
  for (const [i, [code, name, nameAr]] of DEPARTMENTS.entries()) {
    await db.query(
      'INSERT INTO departments (code, name, name_ar, color_slot) SELECT $1, $2, $3, $4 WHERE NOT EXISTS (SELECT 1 FROM departments WHERE code = $1)',
      [code, name, nameAr, (i % 8) + 1],
    );
  }
  // Three planning years, matching the PMO's 3-year roadmap horizon.
  const year = Number(todayIso().slice(0, 4));
  for (const y of [year - 1, year, year + 1, year + 2]) {
    for (const q of [1, 2, 3, 4]) {
      const { startsOn, endsOn } = quarterRange(y, q);
      await db.query(
        'INSERT INTO quarters (code, year, q, starts_on, ends_on) SELECT $1, $2, $3, $4, $5 WHERE NOT EXISTS (SELECT 1 FROM quarters WHERE code = $1)',
        [`Q${q}-${y}`, y, q, startsOn, endsOn],
      );
    }
  }

  // Roles: the defaults appear once and are the owner's to edit afterwards.
  // Admin is protected and always re-asserted to hold every permission.
  for (const r of DEFAULT_ROLES) {
    const isAdmin = r.id === ADMIN_ROLE_ID;
    await db.query(
      isAdmin
        ? `UPDATE roles SET permissions = $4, protected = 1, kind = $5 WHERE id = $1;
           IF @@ROWCOUNT = 0 INSERT INTO roles (id, name, name_ar, permissions, protected, kind) VALUES ($1, $2, $3, $4, 1, $5)`
        : `INSERT INTO roles (id, name, name_ar, permissions, protected, kind) SELECT $1, $2, $3, $4, 0, $5 WHERE NOT EXISTS (SELECT 1 FROM roles WHERE id = $1)`,
      [r.id, r.name, r.nameAr, JSON.stringify(r.permissions), r.kind],
    );
  }
  await splitRoles();
  await memberIsCompanyRole();

  // Hierarchy change (2026-10): only department heads start projects, so the old Project manager role
  // stops being able to. Done once: after that the owner's edits to roles are left alone.
  const { rows: flag } = await db.query(`INSERT INTO schema_flags (name) OUTPUT INSERTED.name SELECT 'roles-hierarchy-1' WHERE NOT EXISTS (SELECT 1 FROM schema_flags WHERE name = 'roles-hierarchy-1')`);
  if (flag.length) {
    await db.query(
      `UPDATE roles SET permissions = COALESCE((SELECT '[' + STRING_AGG('"' + STRING_ESCAPE(value, 'json') + '"', ',') + ']' FROM OPENJSON(permissions) WHERE value <> 'projects.create'), '[]')
        WHERE id = 'pm'`,
    );
  }
  // Project managers start the plan projects nobody has started yet (2026-11). Done once, like the change above.
  const { rows: planStart } = await db.query(`INSERT INTO schema_flags (name) OUTPUT INSERTED.name SELECT 'pm-start-plan-1' WHERE NOT EXISTS (SELECT 1 FROM schema_flags WHERE name = 'pm-start-plan-1')`);
  if (planStart.length) {
    await db.query(
      `UPDATE roles SET permissions = JSON_MODIFY(permissions, 'append $', 'projects.start_plan')
        WHERE id = 'pm' AND NOT EXISTS (SELECT 1 FROM OPENJSON(permissions) WHERE value = 'projects.start_plan')`,
    );
  }
  // A department head named in the tracker is linked to the account of the same name, once and only when
  // exactly one account has it. After that the Departments tab is where it is chosen.
  const { rows: link } = await db.query(`INSERT INTO schema_flags (name) OUTPUT INSERTED.name SELECT 'dept-head-link-1' WHERE NOT EXISTS (SELECT 1 FROM schema_flags WHERE name = 'dept-head-link-1')`);
  if (link.length) {
    await db.query(
      `UPDATE d SET head_user_id = (SELECT u.id FROM users u WHERE LOWER(LTRIM(RTRIM(u.name))) = LOWER(LTRIM(RTRIM(d.head_name))))
         FROM departments d
        WHERE d.head_user_id IS NULL AND d.head_name IS NOT NULL
          AND (SELECT COUNT(*) FROM users u WHERE LOWER(LTRIM(RTRIM(u.name))) = LOWER(LTRIM(RTRIM(d.head_name)))) = 1`,
    );
  }

  // The owner: a protected PMO admin, added without a password. Nobody sits
  // above the owner to send a setup link, so while the account is not set up,
  // each boot writes a fresh link to the server log (readable only by people
  // with access to the hosting project).
  const owners = ownerEmails();
  if (!owners.length) {
    console.warn("[seed] OWNER_EMAIL is not set. Set it to the owner's @swishhh.net email so someone can sign in.");
    return;
  }
  for (const owner of owners) await seedOwner(owner);
}

/**
 * A person's position in the company and what they do in the system are two things (2026-12). On a system from
 * before, where each person had one role:
 *  - once, the roles that are positions (CEO, board member, chairman, general manager, department head...) are marked
 *    as company roles, and "Company General Manager" is renamed "General Manager". After that the kind of a role is
 *    the PMO's to change (Roles & permissions);
 *  - at every start, a person whose single role of before (users.role_id) is not what this version would have
 *    written for the roles they hold (saveRoles in server/roles.ts: PMO admin if they hold it, else their company
 *    role, else one of their system roles) gets that role and no other: as their company role when it is a
 *    position, among their system roles otherwise. On a system from before that is everyone, and nobody gains or
 *    loses a permission by it. Afterwards it is an account that an older version of the application added or gave
 *    another role, a PMO admin it took the role from included.
 */
async function splitRoles(): Promise<void> {
  await db.tx(async (q) => {
    const { rows: first } = await q.query(`INSERT INTO schema_flags (name) OUTPUT INSERTED.name SELECT 'roles-split-1' WHERE NOT EXISTS (SELECT 1 FROM schema_flags WHERE name = 'roles-split-1')`);
    if (!first.length) return;
    await q.query(
      `UPDATE roles SET kind = 'company'
        WHERE protected = 0 AND (id IN (SELECT value FROM OPENJSON($1)) OR LOWER(LTRIM(RTRIM(name))) IN (SELECT value FROM OPENJSON($2)))`,
      [COMPANY_ROLE_IDS, COMPANY_ROLE_NAMES],
    );
    await q.query(
      `UPDATE roles SET name = 'General Manager',
              name_ar = CASE WHEN LTRIM(RTRIM(name_ar)) = N'' OR (name_ar LIKE N'%عام%' AND name_ar LIKE N'%شرك%') THEN N'المدير العام' ELSE name_ar END
        WHERE LOWER(LTRIM(RTRIM(name))) = 'company general manager'`,
    );
  });
  await db.tx(async (q) => {
    const { rows } = await q.query(
      `SELECT u.id FROM users u
        WHERE 0 = CASE
          WHEN EXISTS (SELECT 1 FROM user_roles a WHERE a.user_id = u.id AND a.role_id = $1) THEN IIF(u.role_id = $1, 1, 0)
          WHEN u.company_role_id IS NOT NULL THEN IIF(u.role_id = u.company_role_id, 1, 0)
          WHEN EXISTS (SELECT 1 FROM user_roles x WHERE x.user_id = u.id AND x.role_id = u.role_id) THEN 1
          ELSE 0 END`,
      [ADMIN_ROLE_ID],
    );
    if (!rows.length) return;
    const ids = rows.map((r) => r.id as number);
    await q.query('DELETE FROM user_roles WHERE user_id IN (SELECT value FROM OPENJSON($1))', [ids]);
    await q.query(
      `UPDATE u SET company_role_id = CASE WHEN r.kind = 'company' THEN u.role_id END
         FROM users u JOIN roles r ON r.id = u.role_id
        WHERE u.id IN (SELECT value FROM OPENJSON($1))`,
      [ids],
    );
    await q.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT u.id, u.role_id FROM users u JOIN roles r ON r.id = u.role_id AND r.kind = 'system'
        WHERE u.id IN (SELECT value FROM OPENJSON($1))`,
      [ids],
    );
    console.log(`[seed] Roles: ${ids.length} account(s) now hold the single role recorded for them (a system from before, or an account an older version added or changed).`);
  });
}

/**
 * Team member is a position in the company, not a responsibility in the system (2026-12): it is chosen under
 * Company role, and the system roles are what a person does in the system (PMO admin, project manager...). Done once, on a
 * system where it is still a system role; after that the kind of the role is the PMO's to change, as for any role.
 *  - Whoever holds it and has no company role gets it as their company role. Their other system roles stay.
 *  - Whoever holds it and already has a company role keeps that one (a person holds one position) and no longer
 *    holds Team member. They are named in the log.
 * users.role_id, the single role of before, follows by the rule saveRoles keeps (PMO admin, else the company role),
 * so the next start leaves these accounts alone.
 */
async function memberIsCompanyRole(): Promise<void> {
  await db.tx(async (q) => {
    const { rows: first } = await q.query(`INSERT INTO schema_flags (name) OUTPUT INSERTED.name SELECT 'member-company-1' WHERE NOT EXISTS (SELECT 1 FROM schema_flags WHERE name = 'member-company-1')`);
    if (!first.length) return;
    const { rows: role } = await q.query(`UPDATE roles SET kind = 'company' OUTPUT INSERTED.id WHERE id = $1 AND kind = 'system'`, [MEMBER_ROLE_ID]);
    if (!role.length) return;
    const { rows: holders } = await q.query(
      'SELECT u.id, u.name, u.company_role_id FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.role_id = $1 ORDER BY u.name',
      [MEMBER_ROLE_ID],
    );
    if (!holders.length) return;
    const ids = holders.map((h) => h.id as number);
    await q.query('UPDATE users SET company_role_id = $1 WHERE company_role_id IS NULL AND id IN (SELECT CAST(value AS INT) FROM OPENJSON($2))', [MEMBER_ROLE_ID, ids]);
    await q.query('DELETE FROM user_roles WHERE role_id = $1', [MEMBER_ROLE_ID]);
    await q.query(
      `UPDATE u SET role_id = CASE WHEN EXISTS (SELECT 1 FROM user_roles a WHERE a.user_id = u.id AND a.role_id = $2) THEN $2 ELSE u.company_role_id END
         FROM users u WHERE u.id IN (SELECT CAST(value AS INT) FROM OPENJSON($1))`,
      [ids, ADMIN_ROLE_ID],
    );
    const kept = holders.filter((h) => h.company_role_id);
    console.log(
      `[seed] Team member is now a company role: ${holders.length - kept.length} account(s) hold it as their company role` +
        (kept.length ? `; ${kept.length} already had a company role, kept it and no longer hold Team member (${kept.map((h) => h.name).join(', ')})` : '') +
        '.',
    );
  });
}

async function seedOwner(owner: string): Promise<void> {
  if (!isCompanyEmail(owner)) {
    console.warn(`[seed] OWNER_EMAIL must be a ${COMPANY_DOMAIN} address. No account was created for ${owner}.`);
    return;
  }
  let { rows } = await db.query(
    `UPDATE users SET role_id = $2, active = 1 OUTPUT INSERTED.id, INSERTED.must_set_password, CAST(0 AS BIT) AS inserted WHERE email = $1`,
    [owner, ADMIN_ROLE_ID],
  );
  if (!rows.length) {
    ({ rows } = await db.query(
      `INSERT INTO users (email, name, role_id, title, must_set_password) OUTPUT INSERTED.id, INSERTED.must_set_password, CAST(1 AS BIT) AS inserted VALUES ($1, $2, $3, 'System owner', 1)`,
      [owner, ownerName(owner), ADMIN_ROLE_ID],
    ));
  }
  // PMO admin is always among the owner's system roles.
  if (rows[0]) {
    await db.query(`INSERT INTO user_roles (user_id, role_id) SELECT $1, $2 WHERE NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = $2)`, [rows[0].id, ADMIN_ROLE_ID]);
  }
  if (rows[0]?.inserted) console.log(`[seed] Added owner ${owner}.`);
  if (rows[0]?.must_set_password) {
    const { token } = await issueInvite(db, rows[0].id, null);
    console.log(`[seed] The owner account ${owner} is not set up yet. Setup link (valid ${INVITE_DAYS} days, one use): ${setupLink(token)}`);
  }
}

/** The full setup link when the public address is known, else the path to append to it. */
export function setupLink(token: string): string {
  const base = (process.env.APP_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '')).replace(/\/$/, '');
  return `${base}/#/activate/${token}`;
}

export async function runSeeds(): Promise<void> {
  await seedReference();
}
