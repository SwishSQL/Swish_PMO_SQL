import { secretSql, signerSql } from './projectExtras';

// Who sees what, as SQL. One place, so a project's team, its manager and its department head can never be
// counted differently in two lists.

/** The person in row `u` may do this, through any of their roles (their company role and their system roles). */
export function hasPermSql(u: string, perm: string): string {
  if (!/^[a-z_.]+$/.test(perm)) throw new Error(`Not a permission: ${perm}`);
  return `EXISTS (SELECT 1 FROM user_perms up_ WHERE up_.user_id = ${u}.id AND up_.perm = '${perm}')`;
}

/** A column that goes with a users row `u`: their system roles, as a comma-separated list (mapUser reads it). */
export function roleListSql(u: string): string {
  return `(SELECT STRING_AGG(CAST(ur_.role_id AS NVARCHAR(MAX)), ',') FROM user_roles ur_ WHERE ur_.user_id = ${u}.id) AS role_list`;
}

/** The same, with everything the person may do (perm_list), for the one who is signed in. */
export function roleColumnsSql(u: string): string {
  return `${roleListSql(u)},
          (SELECT STRING_AGG(CAST(up_.perm AS NVARCHAR(MAX)), ',') FROM user_perms up_ WHERE up_.user_id = ${u}.id) AS perm_list`;
}

/**
 * How a person's role on a project is written in project_members.role. A task assignee is written 'Member', as it
 * always was, so an older version of the application reads every team the way it did. Every other role is written
 * as it is named.
 */
export const STORED_TASK_ASSIGNEE = 'Member';
export function storedTeamRole(role: string): string {
  return role === 'Task assignee' ? STORED_TASK_ASSIGNEE : role;
}
export function teamRoleOf(stored: string): string {
  return stored === STORED_TASK_ASSIGNEE ? 'Task assignee' : stored;
}

/**
 * A project is visible to $param when it is null (sees everything), or the person manages it, heads its department,
 * has a task or milestone in it (owner or co-owner), is on its team in any role, or belongs to (or heads) a
 * department that receives its outcome, or is named to sign its closure off. Everyone added to a project sees it,
 * a task owner with no task yet included.
 */
export function projectVisibleSql(p: string, param: string): string {
  return `(${teamSql(p, param, "''")} OR ${beneficiarySql(p, param)} OR ${signerSql(p, param)})`;
}

/**
 * A secret project is seen from outside by $param: they may open it (their department receives its outcome, or they
 * are on it for information) but neither work on it nor sign it off, so only its general timeline is theirs to see.
 * Never true when $param is null (sees everything).
 */
export function secretOutsiderSql(p: string, param: string): string {
  return `(${param} IS NOT NULL AND ${secretSql(p)} AND NOT ${projectWorkSql(p, param)} AND NOT ${signerSql(p, param)})`;
}

/** The person belongs to, or heads, a department the project is for: they are kept informed, and change nothing. */
function beneficiarySql(p: string, param: string): string {
  return `EXISTS (SELECT 1 FROM users bu_ WHERE bu_.id = ${param} AND (
       (${p}.all_departments = 1 AND bu_.department_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM project_departments bd_ JOIN departments bdd_ ON bdd_.id = bd_.department_id
                WHERE bd_.project_id = ${p}.id AND (bd_.department_id = bu_.department_id OR bdd_.head_user_id = bu_.id))))`;
}

/**
 * The same, for changing things in the project: someone who is on it only as FYI reads it and changes nothing.
 */
export function projectWorkSql(p: string, param: string): string {
  return teamSql(p, param, "'Task assignee', 'Member', 'FYI'");
}

function teamSql(p: string, param: string, notRoles: string): string {
  return `(${param} IS NULL OR ${p}.manager_id = ${param}
    OR EXISTS (SELECT 1 FROM project_members pm_ WHERE pm_.project_id = ${p}.id AND pm_.user_id = ${param} AND pm_.role NOT IN (${notRoles}))
    OR EXISTS (SELECT 1 FROM tasks tv_ WHERE tv_.project_id = ${p}.id AND tv_.status <> 'cancelled'
                 AND (tv_.assignee_id = ${param} OR EXISTS (SELECT 1 FROM task_coowners tc2_ WHERE tc2_.task_id = tv_.id AND tc2_.user_id = ${param})))
    OR EXISTS (SELECT 1 FROM departments hd_ WHERE hd_.id = ${p}.department_id AND hd_.head_user_id = ${param})
    OR ${managesSql(p, param)})`;
}

/** The project sits in a program or a portfolio this person manages (they watch it). */
export function managesSql(p: string, param: string): string {
  return `EXISTS (SELECT 1 FROM dimensions md_ JOIN capabilities mc_ ON mc_.id = md_.capability_id
                 WHERE md_.id = COALESCE((SELECT mi_.dimension_id FROM initiatives mi_ WHERE mi_.id = ${p}.initiative_id), ${p}.dimension_id)
                   AND (md_.manager_user_id = ${param} OR mc_.manager_user_id = ${param}))`;
}

/**
 * Inside a visible project, a person sees every task when they run it (its owner, or the head of its
 * department) and otherwise only the tasks given to them, as owner or co-owner.
 */
export function taskVisibleSql(t: string, p: string, param: string): string {
  return `(${param} IS NULL OR ${p}.manager_id = ${param}
    OR EXISTS (SELECT 1 FROM departments hd2_ WHERE hd2_.id = ${p}.department_id AND hd2_.head_user_id = ${param})
    OR ${managesSql(p, param)}
    OR ${t}.assignee_id = ${param}
    OR EXISTS (SELECT 1 FROM task_coowners tc_ WHERE tc_.task_id = ${t}.id AND tc_.user_id = ${param}))`;
}
