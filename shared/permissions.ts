// What a role can do. Roles are rows in the database and the PMO edits them
// from the Users & permissions screen. Only this catalogue lives in code.
//
// A role is of one of two kinds. A company role is the person's position in the company (CEO, board member,
// department head, team member...): a person holds one at most. A system role is a responsibility inside the system
// and its projects (PMO admin, project manager, program manager): a person holds as many as they carry.
// What a person may do is everything their roles allow together, so one role never takes away what another gives.

export const PERMISSIONS = [
  { key: 'projects.view_all', group: 'projects' },
  { key: 'projects.create', group: 'projects' },
  { key: 'projects.assign', group: 'projects' },
  { key: 'projects.start_plan', group: 'projects' },
  { key: 'projects.edit_own', group: 'projects' },
  { key: 'projects.edit_all', group: 'projects' },
  { key: 'projects.archive', group: 'projects' },
  { key: 'projects.approve_close', group: 'projects' },
  { key: 'changes.approve', group: 'projects' },
  { key: 'updates.write', group: 'review' },
  { key: 'meeting.run', group: 'review' },
  { key: 'report.view', group: 'review' },
] as const;

// Creating accounts and editing roles is not a permission any role can hold:
// only the owner account (OWNER_EMAIL) does it. See requireOwner on the server.

export type Permission = (typeof PERMISSIONS)[number]['key'];
export const PERMISSION_KEYS: Permission[] = PERMISSIONS.map((p) => p.key);

/** Those who file updates, run the meeting or oversee projects: the Weekly Stand-up and the Dashboard are theirs. A team member reports through their milestones instead. */
export const LEADS_PROJECTS: Permission[] = ['updates.write', 'meeting.run', 'projects.view_all', 'projects.edit_all'];

export const ROLE_KINDS = ['company', 'system'] as const;
export type RoleKind = (typeof ROLE_KINDS)[number];

export const ADMIN_ROLE_ID = 'admin';
/** The role a new account starts with when none is chosen: Team member, a position in the company. */
export const MEMBER_ROLE_ID = 'member';
/** The system role of a project manager. */
export const PM_ROLE_ID = 'pm';
/** The system role of a program manager. */
export const PROGRAM_ROLE_ID = 'program_manager';
/**
 * Portfolio manager in the list of people. It is not a role of the system: a portfolio's manager is the person named
 * on the portfolio (Portfolio, Managers). The line of system roles lists them all the same, under this id: the one a
 * role made by hand with that name would get, which then takes this place.
 */
export const PORTFOLIO_LISTING_ID = 'portfolio-manager';
export const COMPANY_DOMAIN = '@swishhh.net';

/** Shortest password accepted, the same rule as the old Execution Framework tracker. */
export const MIN_PASSWORD = 10;

/** Roles created on first boot. All but Admin can be edited or removed later. */
export const DEFAULT_ROLES: { id: string; name: string; nameAr: string; kind: RoleKind; permissions: Permission[] }[] = [
  { id: ADMIN_ROLE_ID, name: 'PMO admin', nameAr: 'مسؤول PMO', kind: 'system', permissions: PERMISSION_KEYS },
  // The company owner sees everything and hands a project to a department head (by creating it in
  // that department); the head then runs it with a project owner of their choice.
  {
    id: 'company_owner',
    name: 'Company owner',
    nameAr: 'مالك الشركة',
    kind: 'company',
    permissions: ['projects.view_all', 'projects.assign', 'meeting.run', 'report.view'],
  },
  // Only a department head starts projects, and only in the departments they head (Departments tab).
  {
    id: 'dept_head',
    name: 'Department head',
    nameAr: 'رئيس إدارة',
    kind: 'company',
    permissions: ['projects.create', 'projects.edit_own', 'updates.write', 'report.view'],
  },
  {
    id: 'executive',
    name: 'Executive',
    nameAr: 'تنفيذي',
    kind: 'company',
    permissions: ['projects.view_all', 'meeting.run', 'report.view'],
  },
  {
    id: PM_ROLE_ID,
    name: 'Project manager',
    nameAr: 'مدير مشروع',
    kind: 'system',
    // Their own projects only (those they run or work on): the whole portfolio is for the PMO and executives.
    // They start a project from a plan project nobody has started yet, and run it.
    permissions: ['projects.edit_own', 'projects.start_plan', 'updates.write', 'report.view'],
  },
  // Watches the programs given to them in the plan (Portfolio, Managers) and runs projects like a project manager.
  {
    id: 'program_manager',
    name: 'Program manager',
    nameAr: 'مدير برنامج',
    kind: 'system',
    permissions: ['projects.edit_own', 'projects.start_plan', 'updates.write', 'report.view'],
  },
  // A position in the company, like a department head: what someone is when they hold no other (2026-12; a system
  // role before, see memberIsCompanyRole in server/seed.ts).
  { id: MEMBER_ROLE_ID, name: 'Team member', nameAr: 'عضو فريق', kind: 'company', permissions: ['projects.edit_own'] },
];

/** What a person runs today, by the names on the projects, the programs and the portfolios. */
export interface Runs {
  projects: number;
  programs: number;
  portfolios: number;
}

/**
 * Whether a person is listed under a system role in the list of people (Users, the line of system roles): the roles
 * ticked for them, and also whoever does the work today, ticked or not: under Project manager whoever runs a project,
 * under Program manager whoever is named manager of a program, under Portfolio manager whoever is named manager of a
 * portfolio. A department head who runs projects is then found under Department head and Project manager together.
 * Listing only: it gives no permission, and what a person may do is still their roles alone.
 */
export function listedUnder(u: { roleIds: string[] }, roleId: string, runs: Runs): boolean {
  if (u.roleIds.includes(roleId)) return true;
  if (roleId === PM_ROLE_ID) return runs.projects > 0;
  if (roleId === PROGRAM_ROLE_ID) return runs.programs > 0;
  if (roleId === PORTFOLIO_LISTING_ID) return runs.portfolios > 0;
  return false;
}

/** Names (lower case) of the roles that are positions in the company: an existing system is sorted by them once. */
export const COMPANY_ROLE_NAMES = ['ceo', 'chief executive officer', 'board member', 'chairman', 'company general manager', 'general manager', 'department head', 'executive', 'company owner'];
export const COMPANY_ROLE_IDS = ['company_owner', 'dept_head', 'executive'];

/** A comma-separated list of permissions, as the server reads it for one person (all their roles together). */
export function permissionsFromList(list: unknown): Permission[] {
  return normalizePermissions(String(list ?? '').split(',').filter(Boolean));
}

export function normalizePermissions(raw: unknown): Permission[] {
  const list = typeof raw === 'string' ? safeParse(raw) : raw;
  if (!Array.isArray(list)) return [];
  return PERMISSION_KEYS.filter((k) => list.includes(k));
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return [];
  }
}

export function isCompanyEmail(email: string): boolean {
  const e = email.trim().toLowerCase();
  if (!e.endsWith(COMPANY_DOMAIN)) return false;
  const local = e.slice(0, -COMPANY_DOMAIN.length);
  return local.length > 0 && !local.includes('@') && !/\s/.test(local);
}
