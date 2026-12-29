import { Router } from 'express';
import type { Request } from 'express';
import { db } from '../db';
import type { Queryable } from '../db';
import { HttpError, can, canEditProject, canReadProject, seesProjectDetails, seesProjectInternals, withoutInternals, canGovernProject, canViewProject, isMyTask, requirePermission, route, seesAllProjects, seesWholePlan } from '../auth';
import { mapDependency, mapMilestoneUpdate, mapNote, mapRisk, mapTask, mapUpdate } from '../mappers';
import { assertKeyStakeholders, assertMilestonesDone, listProjects, loadDetail, logActivity, outlineOf, secretOutsideIds, nextProjectCode, refreshStatus, resync, runProjectIds, setClosureMilestone } from '../service';
import { joinAsAssignee, linkPeople, splitList } from '../people';
import { deciders, notify, accountsNamed } from '../notify';
import { loadCalendar } from '../calendar';
import { STORED_TASK_ASSIGNEE, hasPermSql, projectVisibleSql, secretOutsiderSql, storedTeamRole, taskVisibleSql, teamRoleOf } from '../visibility';
import { permissionsOf } from '../roles';
import { date, idParam, int, oneOf, optDate, optInt, optStr, str } from '../validate';
import { DEFAULT_TEAM_ROLE, HEALTHS, PRIORITIES, PROJECT_ROLES, STAGES, TEAM_ROLES, accessRoleOf, projectRolesOf, rolesFromAccess, stakeholderRoles } from '../../shared/types';
import { LEADS_PROJECTS } from '../../shared/permissions';
import type { Task } from '../../shared/types';
import { createsCycle } from '../../shared/schedule';
import { isBaselined, lockedError, pushSuccessors } from '../plan';
import { addDays, diffDays, todayIso, weekStart } from '../../shared/dates';
import { PROJECT_PHASES } from '../../shared/phases';
import { givesDirectly, hasBeneficiaries, milestoneDateProblems, missingForCreation, planTasks, riskEntries, RISK_LEVELS } from '../../shared/stageRequirements';
import type { PlanTask } from '../../shared/stageRequirements';
import { dropExtras, keyStakeholderIds, readExtras, rolesToKeep, writeExtras } from '../projectExtras';
import { assertNotBlocked, releaseDependents, setDependsOn } from '../projectDeps';
import { planScope } from '../planScope';
import { dropDraft, sendToPmo } from './projectDrafts';
import { chainOf, programInfo, tellApprovers, waitsFor } from '../projectApproval';
import { waitsAt } from '../../shared/approvals';
import { deciders as ownerDeciders } from './owners';

export const projectsRouter = Router();

async function assertCanEdit(req: Request, projectId: number): Promise<void> {
  if (!(await canEditProject(req, projectId))) {
    throw new HttpError(403, 'Only the PMO and this project team can change it.');
  }
}

/**
 * Nobody marks a project finished alone: health Done (with stage Closure) is set by approving a closure request,
 * or directly by those who hold that approval (the PMO admin). Moving to the Closure stage itself is the closing
 * work starting, which the project owner may do.
 */
function assertMayFinish(req: Request, field: 'stage' | 'health', value: unknown, current: string | null): void {
  const finishing = field === 'health' && value === 'done';
  if (finishing && value !== current && !can(req, 'projects.approve_close')) {
    throw new HttpError(403, 'A project is closed only after a PMO admin approves it. Send a closure request from the project.');
  }
}

/** Adding, removing, ordering and linking tasks: the project's owner, its department head and the PMO. */
async function assertCanPlan(req: Request, projectId: number): Promise<void> {
  if (!(await canGovernProject(req, projectId))) {
    throw new HttpError(403, 'Only the project manager (or the PMO) adds, removes, orders and links tasks. You can report on the tasks given to you.');
  }
}

async function assertCanGovern(req: Request, projectId: number, what: string): Promise<void> {
  if (!(await canGovernProject(req, projectId))) {
    throw new HttpError(403, `Only the PMO or this project's manager can change ${what}.`);
  }
}

/** Project fields that only the PMO or the project manager may change, with their labels. */
const GOVERNED: Record<string, string> = {
  managerId: 'the project manager',
  departmentId: 'the department',
  quarterId: 'the quarter',
  priority: 'the priority',
  stage: 'the stage',
  health: 'the health status',
  budget: 'the budget',
  startDate: 'the project dates',
  endDate: 'the project dates',
};

/** A parent must be a row of the same project: otherwise a task could be hung under another project's phase. */
async function assertTaskInProject(taskId: number, projectId: number): Promise<void> {
  const { rows } = await db.query('SELECT 1 FROM tasks WHERE id = $1 AND project_id = $2', [taskId, projectId]);
  if (!rows[0]) throw new HttpError(400, 'That parent is not in this project.');
}

/**
 * The plan's shape: phases hold milestones, and a milestone holds the tasks that lead to it. A phase sits at the top
 * (or inside another phase), a milestone at the top or inside a phase, and a task inside a milestone, or straight
 * inside a phase (the tasks of the work plan stated when the project is created).
 */
const FITS: Record<string, (string | null)[]> = { summary: [null, 'summary'], milestone: [null, 'summary'], task: ['milestone', 'summary'] };
const MISFIT: Record<string, string> = {
  task: 'A task goes inside a milestone or a phase: select one first, then add the task.',
  milestone: 'A milestone goes inside a phase (or at the top of the plan), not inside a task or another milestone.',
  summary: 'A phase goes at the top of the plan, or inside another phase.',
};
async function assertFits(kind: string, parentId: number | null): Promise<void> {
  const parentKind = parentId ? ((await db.query('SELECT kind FROM tasks WHERE id = $1', [parentId])).rows[0]?.kind ?? null) : null;
  if (!FITS[kind]?.includes(parentKind)) throw new HttpError(400, MISFIT[kind] ?? 'That cannot go there.');
}
/** Changing what an item is must leave what is under it in a valid place. */
async function assertChildrenFit(taskId: number, kind: string): Promise<void> {
  const { rows } = await db.query('SELECT kind FROM tasks WHERE parent_id = $1', [taskId]);
  for (const r of rows) {
    if (!FITS[r.kind]?.includes(kind)) throw new HttpError(400, 'What is under this item cannot stay under it as that type. Move it first.');
  }
}

/**
 * The PMO gives work to anyone; a project manager to their project's department, to a department they head themself,
 * or to someone with no department yet (givesDirectly). Anyone else is asked of their department head.
 */
async function assertAssignable(req: Request, projectId: number, assigneeId: number | null): Promise<void> {
  if (!assigneeId || can(req, 'projects.edit_all')) return;
  const { rows } = await db.query(
    `SELECT 1 FROM projects p JOIN users u ON u.id = $2
      WHERE p.id = $1 AND (u.department_id = p.department_id OR u.department_id IS NULL
            OR EXISTS (SELECT 1 FROM departments d WHERE d.id = u.department_id AND d.head_user_id = $3))`,
    [projectId, assigneeId, req.user!.id],
  );
  if (!rows.length) throw new HttpError(400, 'Someone of another department: ask their department head (Owner, Other departments).');
}

async function projectOfTask(taskId: number): Promise<number> {
  const { rows } = await db.query('SELECT project_id FROM tasks WHERE id = $1', [taskId]);
  if (!rows[0]) throw new HttpError(404, 'Task not found.');
  return rows[0].project_id;
}

async function planOf(projectId: number) {
  // The team comes with the plan: giving someone a task puts them on it, and the Team tab must not work from an
  // older list.
  const [tasks, deps, members] = await Promise.all([
    db.query('SELECT * FROM tasks WHERE project_id = $1 ORDER BY sort, id', [projectId]),
    db.query('SELECT * FROM task_dependencies WHERE project_id = $1', [projectId]),
    db.query('SELECT user_id, role FROM project_members WHERE project_id = $1 ORDER BY role, user_id', [projectId]),
  ]);
  const { rows } = await db.query('SELECT start_date, end_date, progress FROM projects WHERE id = $1', [projectId]);
  return {
    tasks: tasks.rows.map(mapTask),
    dependencies: deps.rows.map(mapDependency),
    members: members.rows.map((m) => ({ userId: m.user_id as number, role: teamRoleOf(m.role) })),
    project: { startDate: rows[0].start_date, endDate: rows[0].end_date, progress: rows[0].progress },
  };
}

// ---- Portfolio --------------------------------------------------------------

projectsRouter.get(
  '/projects',
  route(async (req, res) => {
    const quarter = optInt(req.query.quarter, 'Quarter');
    // Everyone sees every milestone of the projects they see; only their own open (the app locks the rest).
    const list = await listProjects(quarter, seesAllProjects(req) ? null : req.user!.id);
    if (can(req, 'projects.view_all') || can(req, 'projects.edit_all')) {
      res.json(list);
      return;
    }
    // The budget of a project shows only to those who run it.
    const runs = await runProjectIds(req.user!.id);
    res.json(list.map((p) => (runs.has(p.id) ? p : withoutInternals(p))));
  }),
);

/** A plan project that exists and has no live project yet. */
async function planNotStarted(initiativeId: number): Promise<boolean> {
  const { rows } = await db.query(
    'SELECT 1 FROM initiatives i WHERE i.id = $1 AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.initiative_id = i.id AND p.archived = 0)',
    [initiativeId],
  );
  return rows.length > 0;
}

/** The PMO's accounts (they approve, and hear about, new projects). */
export async function pmoIds(q: Queryable = db): Promise<number[]> {
  const { rows } = await q.query(`SELECT u.id FROM users u WHERE u.active = 1 AND ${hasPermSql('u', 'projects.edit_all')}`);
  return rows.map((r) => r.id);
}

/** The basics of a new project, before anything about who may start it. */
export function readNewProject(b: any): { name: string; startDate: string; endDate: string; departmentId: number } {
  const name = str(b.name, 'Project name', 160);
  const startDate = date(b.startDate, 'Start date');
  const endDate = date(b.endDate, 'End date');
  if (endDate < startDate) throw new HttpError(400, 'The end date is before the start date.');
  return { name, startDate, endDate, departmentId: int(b.departmentId, 'Department') };
}

/** The departments that receive the outcome, as sent with a new project or a change to one. */
function readBeneficiaries(b: any): { all: boolean; ids: number[] } {
  if (b.departmentIds != null && !Array.isArray(b.departmentIds)) throw new HttpError(400, 'Departments must be a list.');
  const all = b.allDepartments === true;
  const ids = all ? [] : [...new Set<number>((b.departmentIds ?? []).map((x: unknown) => int(x, 'Department')))];
  if (ids.length > 200) throw new HttpError(400, 'Too many departments.');
  return { all, ids };
}

async function saveBeneficiaries(q: Queryable, projectId: number, { all, ids }: { all: boolean; ids: number[] }): Promise<void> {
  await q.query('UPDATE projects SET all_departments = $2 WHERE id = $1', [projectId, all]);
  await q.query('DELETE FROM project_departments WHERE project_id = $1', [projectId]);
  for (const departmentId of ids) {
    const added = await q.query('INSERT INTO project_departments (project_id, department_id) SELECT $1, id FROM departments WHERE id = $2', [projectId, departmentId]);
    if (!added.rowCount) throw new HttpError(400, 'That department does not exist.');
  }
}

/** The key stakeholders picked for a new project, and what each is on it: one role or several. */
function readStakeholders(v: unknown): { userId: number; roles: string[] }[] {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > 200) throw new HttpError(400, 'Key stakeholders must be a list of at most 200 people.');
  return v.map((m: any) => {
    const userId = int(m?.userId, 'Stakeholder');
    if (m?.roles !== undefined && (!Array.isArray(m.roles) || m.roles.some((r: unknown) => !(PROJECT_ROLES as readonly unknown[]).includes(r)))) {
      throw new HttpError(400, `Stakeholder role must be one or several of: ${PROJECT_ROLES.join(', ')}.`);
    }
    if (m?.roles === undefined && m?.role !== undefined) oneOf(m.role, 'Stakeholder role', ['Task assignee', 'FYI'] as const);
    const roles = stakeholderRoles(m);
    // With no role said, a key stakeholder is one: kept informed.
    return { userId, roles: roles.length ? roles : ['Stakeholder'] };
  });
}

/** Who signs the closure off, as a form sends it: accounts among the key stakeholders it names. */
async function readSigners(b: Record<string, any>): Promise<number[]> {
  if (b.signoff == null) return [];
  if (!Array.isArray(b.signoff) || b.signoff.length > 30) throw new HttpError(400, 'At most 30 people sign a closure off.');
  const ids = [...new Set<number>(b.signoff.map((x: unknown) => int(x, 'Person')))];
  await assertKeyStakeholders(db, ids, b.stakeholders);
  return ids;
}

/** The lines of the Risk Register sent with a new project. */
function readRisks(v: unknown): { title: string; level: (typeof RISK_LEVELS)[number]; action: string | null }[] {
  const rows = riskEntries(v);
  if (rows.length > 100) throw new HttpError(400, 'At most 100 risks.');
  return rows.map((r) => ({ title: str(r.title, 'Risk description', 240), level: r.level, action: optStr(r.action, 'Action required', 4000) }));
}

/** The tasks of the work plan sent with a new project: named, dated inside the project, given to an active person or to nobody. */
function readPlanTasks(v: unknown, startDate: string, endDate: string): PlanTask[] {
  if (v != null && !Array.isArray(v)) throw new HttpError(400, 'The tasks of the work plan must be a list.');
  const rows = planTasks(v);
  if (rows.length > 300) throw new HttpError(400, 'At most 300 tasks when a project is created: add the rest in its plan.');
  return rows.map((t) => {
    const name = str(t.name, 'Task name', 200);
    const from = date(t.startDate, `The start date of the task "${name}"`);
    const to = date(t.endDate, `The finish date of the task "${name}"`);
    if (to < from) throw new HttpError(400, `Task "${name}": the finish is before the start.`);
    if (from < startDate || to > endDate) throw new HttpError(400, `Task "${name}" is outside the project dates (${startDate} to ${endDate}).`);
    return { name, startDate: from, endDate: to, assigneeId: t.assigneeId };
  });
}

/**
 * Whoever is given a task of the work plan is an active person. Anyone may be named: someone the creator does not
 * give work to directly is asked of their department head when the project is created (planAsks).
 */
async function assertPlanPeople(b: any): Promise<void> {
  const ids = [...new Set(planTasks(b.tasks).map((t) => t.assigneeId).filter((x): x is number => x !== null))];
  if (!ids.length) return;
  const { rows } = await db.query('SELECT id FROM users WHERE active = 1 AND id IN (SELECT CAST(value AS INT) FROM OPENJSON($1))', [ids]);
  if (rows.length !== ids.length) throw new HttpError(400, 'A task of the work plan is given to someone who has no active account.');
}

/**
 * The people of a new project's work plan whose department head is asked first, each with their department: those
 * the creator does not give work to directly (givesDirectly). Their tasks are created with nobody on them and a
 * request to the head, exactly as when the project manager asks in the plan afterwards (Owner, Other departments).
 * The one who runs the project is never asked for: the project is theirs.
 */
async function planAsks(actorId: number, departmentId: number, managerId: number, planned: PlanTask[]): Promise<Map<number, number>> {
  const asks = new Map<number, number>();
  const ids = [...new Set(planned.map((t) => t.assigneeId).filter((x): x is number => x !== null && x !== managerId))];
  if (!ids.length) return asks;
  const { rows: pmo } = await db.query(`SELECT 1 AS yes FROM users u WHERE u.id = $1 AND ${hasPermSql('u', 'projects.edit_all')}`, [actorId]);
  const giver = { id: actorId, pmo: pmo.length > 0 };
  const { rows } = await db.query(
    `SELECT u.id, u.department_id, d.head_user_id FROM users u JOIN departments d ON d.id = u.department_id
      WHERE u.id IN (SELECT CAST(value AS INT) FROM OPENJSON($1))`,
    [ids],
  );
  for (const u of rows) if (!givesDirectly(giver, departmentId, { id: u.department_id, headUserId: u.head_user_id })) asks.set(u.id, u.department_id);
  return asks;
}

/** Those of these people who can open the project: a notice about one they cannot open would lead nowhere. */
async function whoSees(projectId: number, userIds: number[]): Promise<number[]> {
  if (!userIds.length) return [];
  const { rows } = await db.query(
    `SELECT u.id FROM users u CROSS JOIN projects p
      WHERE p.id = $1 AND u.id IN (SELECT value FROM OPENJSON($2))
        AND (${hasPermSql('u', 'projects.view_all')} OR ${hasPermSql('u', 'projects.edit_all')} OR ${projectVisibleSql('p', 'u.id')})`,
    [projectId, userIds],
  );
  return rows.map((r) => r.id as number);
}

/**
 * Every project has an owner, a department and a sponsor from the start, the departments that receive its outcome,
 * and each stage's required information. legacy: a request made before those were asked (see missingForCreation).
 */
export function assertComplete(b: any, legacy = false, noPlan = false): void {
  if (!String(b.sponsor ?? '').trim()) throw new HttpError(400, 'Name the project sponsor.');
  if (!legacy && !hasBeneficiaries(b)) throw new HttpError(400, 'Choose the department(s) that will receive the outcome.');
  const missing = missingForCreation(b, 'en', legacy, noPlan);
  if (missing.length) throw new HttpError(400, `The project is not complete yet. Still missing: ${missing.map((m) => `${m.phase}: ${m.items.join(', ')}`).join('; ')}.`);
  // A milestone is optional in every stage, but one that is given must sit inside the project's dates.
  const wrong = milestoneDateProblems(b);
  if (wrong.length) throw new HttpError(400, `${wrong.map((m) => `${m.phase}: ${m.items.join('; ')}`).join('. ')}.`);
}

export interface NewProject {
  b: any;
  name: string;
  startDate: string;
  endDate: string;
  departmentId: number;
  depHead: number | null;
  managerId: number;
  /** The plan project it delivers, or (a project of its own) the program it belongs to. */
  initiativeId: number | null;
  dimensionId: number | null;
  /** Who creates it: the one who asked, when the PMO approves a program manager's request. */
  actor: { id: number; name: string };
  /** A project manager started a plan project: the PMO hears. */
  fromPlan: boolean;
  /** Runs first inside the transaction (claims the request being approved, once). */
  before?: (q: Queryable) => Promise<void>;
  after?: (q: Queryable, projectId: number) => Promise<void>;
}

/** Creates a project with its fixed phases and its milestones, then tells the owner, the team and the department head. */
export async function createProject(n: NewProject): Promise<number> {
  const { b, name, startDate, endDate, departmentId, managerId, actor } = n;
  const milestones: { name: string; date: string; phase?: string }[] = Array.isArray(b.milestones) ? b.milestones : [];
  const beneficiaries = readBeneficiaries(b);
  const stakeholders = readStakeholders(b.team);
  const risks = readRisks(b.risks);
  const planned = readPlanTasks(b.tasks, startDate, endDate);
  const secret = b.secret === true;
  const pmTarget = optStr(b.pmTarget, 'Project manager target', 2000);
  const signers = await readSigners(b);
  const asks = await planAsks(actor.id, departmentId, managerId, planned);
  // The tasks that wait for a department head, to tell each head once after the project exists.
  const asked: { taskId: number; name: string; departmentId: number }[] = [];
  const id = await db.tx(async (q) => {
    if (n.before) await n.before(q);
    const code = await nextProjectCode(q);
    const { rows } = await q.query(
      `INSERT INTO projects (code, name, name_ar, description, objective, scope, department_id, manager_id,
          sponsor, quarter_id, priority, stage, start_date, end_date, budget, created_by,
          problem_statement, stakeholders, business_case, resources, risk_plan, deliverables, success_metric, success_target, acceptance_criteria)
       OUTPUT INSERTED.id
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'initiation',$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
      [
        code,
        name,
        optStr(b.nameAr, 'Arabic name', 160),
        optStr(b.description, 'Description'),
        optStr(b.objective, 'Objective'),
        optStr(b.scope, 'Scope'),
        departmentId,
        managerId,
        optStr(b.sponsor, 'Sponsor', 120),
        optInt(b.quarterId, 'Quarter'),
        b.priority ? oneOf(b.priority, 'Priority', PRIORITIES) : 'medium',
        startDate,
        endDate,
        b.budget === '' || b.budget == null ? null : Number(b.budget),
        actor.id,
        ...['problemStatement', 'stakeholders', 'businessCase', 'resources', 'riskPlan', 'deliverables', 'successMetric', 'successTarget', 'acceptanceCriteria'].map((k) => optStr(b[k], k, 4000)),
      ],
    );
    const projectId: number = rows[0].id;
    if (n.initiativeId) {
      const linked = await q.query('UPDATE projects SET initiative_id = $2, dimension_id = NULL WHERE id = $1 AND EXISTS (SELECT 1 FROM initiatives WHERE id = $2)', [projectId, n.initiativeId]);
      if (!((linked as any).rowCount ?? (linked as any).affectedRows)) throw new HttpError(400, 'That plan project does not exist.');
    } else if (n.dimensionId) {
      await q.query('UPDATE projects SET dimension_id = $2 WHERE id = $1', [projectId, n.dimensionId]);
    }
    await q.query(`INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'Project manager')`, [projectId, managerId]);
    // Anyone named at creation is there for the tasks they will be given: a task assignee, who sees the project
    // once a task is theirs. The project manager says otherwise in the Team tab.
    for (const userId of Array.isArray(b.memberIds) ? b.memberIds : []) {
      if (Number(userId) === managerId) continue;
      await q.query(
        `INSERT INTO project_members (project_id, user_id, role) SELECT $1, $2, '${STORED_TASK_ASSIGNEE}'
          WHERE NOT EXISTS (SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2)`,
        [projectId, int(userId, 'Member')],
      );
    }
    // Key stakeholders join the team as what they were picked as. One named without being picked (written by name,
    // by the assistant or an import) joins as a stakeholder: every key stakeholder with an account is on the team.
    const picked = new Set(stakeholders.map((m) => m.userId));
    const named = (await keyStakeholderIds(q, b.stakeholders)).filter((u) => !picked.has(u)).map((userId) => ({ userId, roles: ['Stakeholder'] }));
    for (const m of [...stakeholders, ...named]) {
      if (m.userId === managerId) continue;
      await q.query(
        `INSERT INTO project_members (project_id, user_id, role) SELECT $1, u.id, $3 FROM users u
          WHERE u.id = $2 AND u.active = 1 AND NOT EXISTS (SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2)`,
        [projectId, m.userId, storedTeamRole(accessRoleOf(m.roles))],
      );
    }
    await saveBeneficiaries(q, projectId, beneficiaries);
    const roles = rolesToKeep(stakeholders.filter((m) => m.userId !== managerId));
    if (secret || pmTarget || signers.length || Object.keys(roles).length) await writeExtras(q, projectId, { secret, pmTarget, signoff: signers, roles });
    // The Risk Register is the project manager's: each line is a risk of theirs, its action the mitigation.
    for (const r of risks) {
      await q.query(`INSERT INTO risks (project_id, kind, title, impact, likelihood, owner_id, mitigation) VALUES ($1, 'risk', $2, $3, $3, $4, $5)`, [
        projectId, r.title, r.level, managerId, r.action,
      ]);
    }
    // The fixed phases, in order. Those the creator ticked share the project's window one after the other; the
    // rest stay in the plan, marked Not required, on the first day.
    const wanted = new Set<string>(PROJECT_PHASES);
    const chosen = PROJECT_PHASES.filter((p) => wanted.has(p));
    const span = diffDays(startDate, endDate) + 1;
    let slot = 0;
    let sort = 0;
    const phaseRows: { id: number; name: string; from: string; to: string }[] = [];
    for (const phase of PROJECT_PHASES) {
      const used = wanted.has(phase);
      const from = used ? addDays(startDate, Math.floor((slot * span) / chosen.length)) : startDate;
      const to = used ? addDays(startDate, Math.max(Math.floor(((slot + 1) * span) / chosen.length) - 1, Math.floor((slot * span) / chosen.length))) : startDate;
      if (used) slot += 1;
      const { rows: ph } = await q.query(
        `INSERT INTO tasks (project_id, kind, name, start_date, end_date, sort, not_required) OUTPUT INSERTED.id VALUES ($1, 'summary', $2, $3, $4, $5, $6)`,
        [projectId, phase, from, to, (sort += 10), !used],
      );
      if (used) phaseRows.push({ id: ph[0].id, name: phase, from, to });
    }
    // Each milestone goes inside a phase: the one it names, else the one whose time it falls in, else the last one
    // that has started by then. With no phase ticked it stays at the top of the plan.
    const phaseFor = (pname: unknown, d: string): number | null => {
      if (!phaseRows.length) return null;
      const named = phaseRows.find((p) => p.name === pname);
      if (named) return named.id;
      const inside = phaseRows.find((p) => p.from <= d && d <= p.to);
      if (inside) return inside.id;
      const started = phaseRows.filter((p) => p.from <= d);
      return (started[started.length - 1] ?? phaseRows[0]).id;
    };
    // The work plan reads in the order of its dates, a milestone before the tasks that start on its day. Milestones
    // sent with no work plan (an import, an older request) keep the order they were given in.
    type Item = { m?: { name: string; date: string; phase?: unknown }; t?: PlanTask; at: string };
    const items: Item[] = [
      ...milestones.filter((m) => m?.name?.trim()).map((m) => ({ m, at: date(m.date, 'Milestone date') })),
      ...planned.map((t) => ({ t, at: t.startDate })),
    ];
    if (planned.length) items.sort((a, b2) => (a.at < b2.at ? -1 : a.at > b2.at ? 1 : Number(!!a.t) - Number(!!b2.t)));
    for (const it of items) {
      if (it.m) {
        await q.query(
          `INSERT INTO tasks (project_id, parent_id, kind, name, start_date, end_date, sort) VALUES ($1, $2, 'milestone', $3, $4, $4, $5)`,
          [projectId, phaseFor(it.m.phase, it.at), str(it.m.name, 'Milestone name', 160), it.at, (sort += 10)],
        );
      } else if (it.t) {
        // A task sits in the phase its start falls in; whoever it is given to joins the team for it. Someone whose
        // department head is asked first has it once the head approves: until then nobody is on it.
        const ask = it.t.assigneeId ? asks.get(it.t.assigneeId) : undefined;
        const { rows: made } = await q.query(
          `INSERT INTO tasks (project_id, parent_id, kind, name, start_date, end_date, assignee_id, sort) OUTPUT INSERTED.id VALUES ($1, $2, 'task', $3, $4, $5, $6, $7)`,
          [projectId, phaseFor(undefined, it.t.startDate), it.t.name, it.t.startDate, it.t.endDate, ask ? null : it.t.assigneeId, (sort += 10)],
        );
        if (ask) {
          await q.query(`INSERT INTO owner_requests (task_id, department_id, user_id, requested_by) VALUES ($1, $2, $3, $4)`, [made[0].id, ask, it.t.assigneeId, actor.id]);
          await logActivity(q, projectId, actor.id, 'owner.requested', { taskId: made[0].id, name: it.t.name, departmentId: ask, userId: it.t.assigneeId });
          asked.push({ taskId: made[0].id, name: it.t.name, departmentId: ask });
        } else if (it.t.assigneeId && it.t.assigneeId !== managerId) await joinAsAssignee(q, projectId, it.t.assigneeId);
      }
    }
    await resync(q, projectId);
    await logActivity(q, projectId, actor.id, 'project.created', { code, name });
    if (n.after) await n.after(q, projectId);
    return projectId;
  });
  // The project manager and the team named at creation hear, as anyone added to a team later does, and so does
  // the head of the department the project was started in when they are not on it.
  const { rows: team } = await db.query('SELECT user_id FROM project_members WHERE project_id = $1', [id]);
  const ownerId = team.length ? (await db.query('SELECT manager_id FROM projects WHERE id = $1', [id])).rows[0]?.manager_id ?? null : null;
  await notify(db, [ownerId], { kind: 'project.owner', projectId: id, data: { project: name, by: actor.name } }, actor.id);
  // A named stakeholder gets the stakeholder notice below instead of this one.
  const named = new Set(await accountsNamed(db, String(b.stakeholders ?? '').split(/\s*[,،\n]\s*/).filter(Boolean)));
  // Whoever was given tasks of the work plan hears of them once (the first, and how many more), not of the team.
  const given = new Map<number, string[]>();
  for (const t of planned) if (t.assigneeId && !asks.has(t.assigneeId)) given.set(t.assigneeId, [...(given.get(t.assigneeId) ?? []), t.name]);
  const others = team.map((r) => r.user_id as number).filter((u) => u !== ownerId && !named.has(u) && !given.has(u));
  await notify(db, await whoSees(id, others), { kind: 'team.added', projectId: id, data: { project: name, by: actor.name } }, actor.id);
  for (const [userId, names] of given) {
    const { rows: first } = await db.query(`SELECT TOP (1) id FROM tasks WHERE project_id = $1 AND assignee_id = $2 AND kind = 'task' ORDER BY start_date, sort`, [id, userId]);
    await notify(db, [userId], { kind: 'task.assigned', projectId: id, taskId: first[0]?.id ?? null, data: { name: names.length > 1 ? `${names[0]} (+${names.length - 1})` : names[0], by: actor.name } }, actor.id);
  }
  // Each department head asked for their people hears once: the first task, and how many more wait with it.
  for (const dept of new Set(asked.map((a) => a.departmentId))) {
    const list = asked.filter((a) => a.departmentId === dept);
    const { rows: d } = await db.query('SELECT head_user_id FROM departments WHERE id = $1', [dept]);
    const to = await ownerDeciders({ new_email: null, head_user_id: d[0]?.head_user_id ?? null });
    await notify(db, to, { kind: 'owner.requested', projectId: id, taskId: list[0].taskId, data: { name: list.length > 1 ? `${list[0].name} (+${list.length - 1})` : list[0].name, project: name, by: actor.name } }, actor.id);
  }
  if (n.depHead && !team.some((r) => r.user_id === n.depHead)) {
    await notify(db, [n.depHead], { kind: 'project.assigned', projectId: id, data: { project: name, by: actor.name } }, actor.id);
  }
  if (n.fromPlan) {
    // The PMO hears that a plan project has started, and who runs it.
    await notify(db, (await pmoIds()).filter((u) => u !== n.depHead), { kind: 'project.plan_started', projectId: id, data: { project: name, by: actor.name } }, actor.id);
  }
  await tellSponsorAndStakeholders(id, null, null, b.sponsor, b.stakeholders, actor);
  return id;
}

/**
 * Who may manage a project: an active account that can start projects (a project manager, a department head, the
 * PMO, through any of their roles), or the program manager who asks for it (asker).
 */
export async function assertCanOwn(userId: number, asker?: number): Promise<void> {
  const { rows } = await db.query(
    `SELECT CASE WHEN EXISTS (SELECT 1 FROM departments d WHERE d.head_user_id = u.id) THEN 1 ELSE 0 END AS heads
       FROM users u WHERE u.id = $1 AND u.active = 1`,
    [userId],
  );
  if (!rows[0]) throw new HttpError(400, 'Choose an active person as the project manager.');
  const perms = await permissionsOf(db, userId);
  if (userId !== asker && !rows[0].heads && !['projects.start_plan', 'projects.edit_all', 'projects.create', 'projects.assign'].some((x) => perms.includes(x as any))) {
    throw new HttpError(400, 'The project manager must hold the project manager role, head a department or be the PMO.');
  }
}

projectsRouter.post(
  '/projects',
  route(async (req, res) => {
    const b = req.body ?? {};
    const { name, startDate, endDate, departmentId } = readNewProject(b);
    const { rows: dep } = await db.query('SELECT head_user_id FROM departments WHERE id = $1', [departmentId]);
    if (!dep[0]) throw new HttpError(400, 'That department does not exist.');
    const planInitiative = optInt(b.initiativeId, 'Plan project');
    const me = req.user!.id;
    // Made from a saved draft: the draft goes with the same save, so it is never lost if the creation fails.
    const { draftId: fromDraft, ...asked } = b;
    const draftId = optInt(fromDraft, 'Draft');
    const after = (q: Queryable) => dropDraft(q, draftId, me);

    // A new project is accepted before it exists (shared/approvals.ts). Under the transformation plan: by its
    // program's manager, then its portfolio's, then the PMO. Outside the plan: by the PMO alone. Until then it is a
    // request and shows nowhere as a project. Who may ask is what it always was, and is checked first.
    const programId = optInt(b.programId, 'Program');
    const pmo = can(req, 'projects.edit_all');
    let managerId: number;
    let fromPlan = false;
    // The plan project is one nobody has started, and stays this request's until it is decided.
    let claims = false;
    if (programId) {
      // From a program's page: the PMO, its manager or its portfolio's. It sits in that program: under the plan
      // project chosen, or as a project of its own.
      const pg = await programInfo(programId);
      if (!pg) throw new HttpError(400, 'That program does not exist.');
      if (!pmo && pg.managerId !== me && pg.portfolioManagerId !== me) {
        throw new HttpError(403, 'Only the PMO, or the manager of this program or its portfolio, creates a project under it.');
      }
      if (planInitiative) {
        const { rows: it } = await db.query('SELECT dimension_id FROM initiatives WHERE id = $1', [planInitiative]);
        if (!it[0] || it[0].dimension_id !== programId) throw new HttpError(400, 'That plan project is not in this program.');
        if (!(await planNotStarted(planInitiative))) throw new HttpError(409, 'That plan project has already been started.');
        claims = true;
      }
      // The project manager is optional: the program manager themself, or someone who can run a project.
      managerId = optInt(b.managerId, 'Project manager') ?? me;
      await assertCanOwn(managerId, me);
      assertComplete(b);
      await assertPlanPeople(b);
    } else {
      // Only a department head starts projects, in the departments they head. The company owner starts one in
      // any department, which hands it to that department's head. The PMO can do either.
      const mayStart = pmo || can(req, 'projects.assign') || (can(req, 'projects.create') && dep[0].head_user_id === me);
      // A project manager starts a plan project nobody has started yet, in any department, and runs it.
      fromPlan = !mayStart && can(req, 'projects.start_plan');
      // Someone who is both (a department head who is also a project manager) loses nothing by it: a plan project
      // their own role does not reach is theirs to start as a project manager would, running it themselves.
      if (mayStart && planInitiative && can(req, 'projects.start_plan') && (optInt(b.managerId, 'Project manager') ?? me) === me) {
        const scope = await planScope(req);
        if (scope && !scope.has(planInitiative)) fromPlan = true;
      }
      // A plan project given to a project manager is started by them (or by the PMO, the department head...), not another.
      const assigned = planInitiative ? ((await db.query('SELECT manager_user_id FROM initiatives WHERE id = $1', [planInitiative])).rows[0]?.manager_user_id ?? null) : null;
      if (fromPlan) {
        if (!planInitiative) throw new HttpError(403, 'A project manager starts a project from the plan: choose the plan project it delivers.');
        if (!(await planNotStarted(planInitiative))) throw new HttpError(409, 'That plan project has already been started, or it is not on the plan.');
        if (assigned && assigned !== me) throw new HttpError(403, 'This plan project is given to another project manager to start. Ask the PMO.');
        claims = true;
      } else if (!mayStart) {
        throw new HttpError(403, 'Only the head of a department starts a project, and only in their own department. Ask the department head, or the company owner.');
      }
      // The project manager is whoever the creator names; failing that the one the plan project was given to, and
      // otherwise the creator: whoever starts a project runs it unless they say who does. Someone who may start one
      // but run none (the company owner, who changes nothing) hands it to the department's head.
      const runs = pmo || can(req, 'projects.edit_own');
      managerId = fromPlan ? me : optInt(b.managerId, 'Project manager') ?? assigned ?? (runs ? me : (dep[0].head_user_id ?? me));
      assertComplete(b);
      await assertPlanPeople(b);
      if (planInitiative && !fromPlan) {
        // Starting a plan project: only within this person's portfolios, programs and department; a project
        // manager may start any one nobody has started yet (checked above).
        const scope = await planScope(req);
        if (scope && !scope.has(planInitiative)) throw new HttpError(403, 'That plan project is outside your portfolios, programs and department: ask the PMO or its program manager.');
      }
    }
    const create = () =>
      createProject({ b, name, startDate, endDate, departmentId, depHead: dep[0].head_user_id, managerId, initiativeId: planInitiative ?? null, dimensionId: planInitiative ? null : programId ?? null, actor: req.user!, fromPlan, after });

    // Under the plan: the program it sits in, through its plan project when it delivers one.
    const underProgram = programId ?? (planInitiative ? ((await db.query('SELECT dimension_id FROM initiatives WHERE id = $1', [planInitiative])).rows[0]?.dimension_id ?? null) : null);
    if (planInitiative && !underProgram) throw new HttpError(400, 'That plan project does not exist.');

    if (!underProgram) {
      // Outside the plan the PMO alone accepts it: its own project exists at once.
      if (pmo) return void res.status(201).json(await loadDetail(await create()));
      const sent = await db.tx((q) => sendToPmo(q, { draftId, userId: me, name, payload: { ...asked, managerId } }));
      await logActivity(db, null, me, 'project.requested', { draftId: sent, name });
      await tellApprovers(chainOf(me, { managerId: null, portfolioManagerId: null }, []), 'pmo', { id: sent, source: 'direct', name, program: null, dimensionId: null, by: req.user!.name, byId: me });
      return void res.status(202).json({ requested: true, id: sent, source: 'direct', waitsAt: 'pmo', waitsFor: null });
    }

    const program = await programInfo(underProgram);
    if (!program) throw new HttpError(400, 'That program does not exist.');
    const chain = chainOf(me, program, []);
    const step = waitsAt(chain);
    // The PMO's own project, with no manager of the program or the portfolio to ask, exists at once.
    if (step === 'pmo' && pmo) return void res.status(201).json(await loadDetail(await create()));
    const { rows: dup } = await db.query("SELECT 1 FROM project_requests WHERE status = 'pending' AND lower(name) = lower($1) AND dimension_id = $2", [name, underProgram]);
    if (dup.length) throw new HttpError(409, 'A request for a project with this name is already waiting in this program.');
    if (claims) {
      const { rows: asked2 } = await db.query("SELECT 1 FROM project_requests WHERE status = 'pending' AND initiative_id = $1", [planInitiative]);
      if (asked2.length) throw new HttpError(409, 'That plan project has already been asked for, and the request is waiting.');
    }
    const made = await db.tx(async (q) => {
      const { rows } = await q.query(
        `INSERT INTO project_requests (dimension_id, initiative_id, name, body, requested_by) OUTPUT INSERTED.id VALUES ($1, $2, $3, $4, $5)`,
        [underProgram, planInitiative ?? null, name, JSON.stringify({ ...asked, managerId, approvals: [], claims }), me],
      );
      await after(q);
      return rows;
    });
    await logActivity(db, null, me, 'project.requested', { requestId: made[0].id, name, programId: underProgram });
    await tellApprovers(chain, step, { id: made[0].id, source: 'plan', name, program: program.name, dimensionId: underProgram, by: req.user!.name, byId: me });
    res.status(202).json({ requested: true, id: made[0].id, source: 'plan', waitsAt: step, waitsFor: waitsFor(program, step) });
  }),
);

projectsRouter.get(
  '/projects/:id',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    if (!(await canViewProject(req, id))) throw new HttpError(404, 'Project not found.');
    const detail = await loadDetail(id);
    if (!detail) throw new HttpError(404, 'Project not found.');
    if (!(await seesProjectDetails(req, id))) return void res.json(outlineOf(detail));
    res.json((await seesProjectInternals(req, id)) ? detail : { ...detail, project: withoutInternals(detail.project) });
  }),
);

projectsRouter.patch(
  '/projects/:id',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    await assertCanGovern(req, id, 'the project details');
    const b = req.body ?? {};
    // The details form sends every field on save: only a real change to a governed one needs the manager or the PMO.
    const { rows: curRows } = await db.query('SELECT * FROM projects WHERE id = $1', [id]);
    const cur = curRows[0];
    if (!cur) throw new HttpError(404, 'Project not found.');
    const COLUMN: Record<string, string> = {
      managerId: 'manager_id',
      departmentId: 'department_id',
      quarterId: 'quarter_id',
      priority: 'priority',
      stage: 'stage',
      health: 'health',
      budget: 'budget',
      startDate: 'start_date',
      endDate: 'end_date',
    };
    const norm = (v: unknown) => (v === '' || v === undefined || v === null ? null : String(v));
    const normNum = (v: unknown) => (v === '' || v === undefined || v === null ? null : Number(v));
    const differs = (k: string) =>
      ['managerId', 'departmentId', 'quarterId', 'budget'].includes(k)
        ? normNum(b[k]) !== normNum(cur[COLUMN[k]])
        : norm(b[k]) !== norm(cur[COLUMN[k]]);
    const governed = [...new Set(Object.keys(b).filter((k) => k in GOVERNED && differs(k)).map((k) => GOVERNED[k]))];
    if (governed.length) await assertCanGovern(req, id, governed.join(', '));
    // Health and stage are read from the plan, never typed. The form still sends them: an unchanged value
    // passes. The one manual step is the PMO finishing a project (health Done) or reopening a finished one.
    const finishing = 'health' in b && b.health !== cur.health && (b.health === 'done' || cur.health === 'done');
    if ('stage' in b && b.stage !== cur.stage && !finishing) throw new HttpError(400, 'The stage follows the plan: it moves on as the milestones of each phase are done.');
    if ('health' in b && b.health !== cur.health && !finishing) {
      throw new HttpError(400, 'The health follows the plan: overdue milestones, blockers and progress against the calendar.');
    }
    if ('health' in b) assertMayFinish(req, 'health', b.health, cur.health);
    if (finishing && b.health === 'done') await assertMilestonesDone(db, id);
    // After the baseline, the project's dates, budget, scope and objective change only through an approved change request.
    if (await isBaselined(db, id)) {
      const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '') || null;
      const touched = [
        'startDate' in b && differs('startDate') && 'dates',
        'endDate' in b && differs('endDate') && 'dates',
        'budget' in b && differs('budget') && 'budget',
        'scope' in b && text(b.scope) !== text(cur.scope) && 'scope',
        'objective' in b && text(b.objective) !== text(cur.objective) && 'objective',
      ].filter(Boolean);
      if (touched.length) throw lockedError(`its ${[...new Set(touched)].join(', ')}`);
    }
    const sets: string[] = [];
    const vals: unknown[] = [id];
    const changed: string[] = [];
    const set = (col: string, v: unknown, label: string) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
      changed.push(label);
    };
    if ('name' in b) set('name', str(b.name, 'Project name', 160), 'name');
    if ('nameAr' in b) set('name_ar', optStr(b.nameAr, 'Arabic name', 160), 'Arabic name');
    if ('description' in b) set('description', optStr(b.description, 'Description'), 'description');
    if ('objective' in b) set('objective', optStr(b.objective, 'Objective'), 'objective');
    if ('scope' in b) set('scope', optStr(b.scope, 'Scope'), 'scope');
    if ('sponsor' in b) set('sponsor', optStr(b.sponsor, 'Sponsor', 120), 'sponsor');
    if ('ownerName' in b) set('owner_name', optStr(b.ownerName, 'Owner', 160), 'owner');
    if ('successMetric' in b) set('success_metric', optStr(b.successMetric, 'Success metric', 2000), 'success metric');
    if ('successTarget' in b) {
      const target = optStr(b.successTarget, 'Company target', 2000);
      // The company's minimum is what the project is measured against: once the project exists, the PMO changes it.
      if ((target ?? '') !== (cur.success_target ?? '') && !can(req, 'projects.edit_all')) {
        throw new HttpError(403, 'The company target is the minimum the project is measured against: only the PMO changes it. The project manager target is yours to set.');
      }
      set('success_target', target, 'company target');
    }
    // Kept beside the project's own columns (server/projectExtras.ts).
    const extras = await readExtras(db, id);
    const extraPatch: { secret?: boolean; pmTarget?: string | null } = {};
    if ('pmTarget' in b) {
      const v = optStr(b.pmTarget, 'Project manager target', 2000);
      if ((v ?? '') !== (extras.pmTarget ?? '')) {
        extraPatch.pmTarget = v;
        changed.push('project manager target');
      }
    }
    if ('secret' in b && (b.secret === true) !== extras.secret) {
      extraPatch.secret = b.secret === true;
      changed.push(b.secret === true ? 'secret: on' : 'secret: off');
    }
    const extraChange = Object.keys(extraPatch).length > 0;
    // Every key stakeholder with an account is on the team, and whoever signs the closure off stays one of them.
    let keyNow: number[] | null = null;
    if ('stakeholders' in b) {
      keyNow = await keyStakeholderIds(db, b.stakeholders);
      const gone = extras.signoff.filter((u) => !keyNow!.includes(u));
      if (gone.length) {
        const { rows: who } = await db.query('SELECT name FROM users WHERE id IN (SELECT CAST(value AS INT) FROM OPENJSON($1)) ORDER BY name', [gone]);
        throw new HttpError(400, `${who.map((r) => r.name).join(', ') || 'Someone'} ${gone.length > 1 ? 'sign' : 'signs'} the closure of this project off, so ${gone.length > 1 ? 'they stay' : 'stays'} among its key stakeholders. The PMO names someone else to sign off first (Closure sign-off).`);
      }
    }
    if ('problemStatement' in b) set('problem_statement', optStr(b.problemStatement, 'Problem statement', 4000), 'problem statement');
    if ('stakeholders' in b) set('stakeholders', optStr(b.stakeholders, 'Key stakeholders', 4000), 'key stakeholders');
    if ('businessCase' in b) set('business_case', optStr(b.businessCase, 'Business case', 4000), 'business case');
    if ('resources' in b) set('resources', optStr(b.resources, 'Resource allocation', 4000), 'resource allocation');
    if ('riskPlan' in b) set('risk_plan', optStr(b.riskPlan, 'Risk management strategy', 4000), 'risk management strategy');
    if ('deliverables' in b) set('deliverables', optStr(b.deliverables, 'Key deliverables', 4000), 'key deliverables');
    if ('acceptanceCriteria' in b) set('acceptance_criteria', optStr(b.acceptanceCriteria, 'Acceptance and sign-off', 4000), 'acceptance and sign-off');
    if ('departmentId' in b) set('department_id', int(b.departmentId, 'Department'), 'department');
    if ('managerId' in b) set('manager_id', optInt(b.managerId, 'Project manager'), 'project manager');
    if ('quarterId' in b) set('quarter_id', optInt(b.quarterId, 'Quarter'), 'quarter');
    if ('priority' in b) set('priority', oneOf(b.priority, 'Priority', PRIORITIES), 'priority');
    if ('stage' in b) set('stage', oneOf(b.stage, 'Stage', STAGES), 'stage');
    if ('health' in b) set('health', oneOf(b.health, 'Health', HEALTHS), 'health');
    if ('budget' in b) set('budget', b.budget === '' || b.budget == null ? null : Number(b.budget), 'budget');
    const startDate = 'startDate' in b ? date(b.startDate, 'Start date') : cur.start_date;
    const endDate = 'endDate' in b ? date(b.endDate, 'End date') : cur.end_date;
    // Checked against the date that stays as well: changing only one of them must not cross the other.
    if (endDate < startDate) throw new HttpError(400, 'The end date is before the start date.');
    if ('startDate' in b) set('start_date', startDate, 'start date');
    if ('endDate' in b) set('end_date', endDate, 'end date');
    const beneficiaries = 'departmentIds' in b || 'allDepartments' in b ? readBeneficiaries(b) : null;
    if (beneficiaries) set('all_departments', beneficiaries.all, 'beneficiary departments');
    if (!sets.length && !extraChange) throw new HttpError(400, 'Nothing to change.');
    await db.tx(async (q) => {
      await q.query(`UPDATE projects SET ${[...sets, 'updated_at = SYSDATETIMEOFFSET()'].join(', ')} WHERE id = $1`, vals);
      if (extraChange) await writeExtras(q, id, extraPatch);
      if (beneficiaries) await saveBeneficiaries(q, id, beneficiaries);
      for (const u of keyNow ?? []) {
        await q.query(
          `INSERT INTO project_members (project_id, user_id, role) SELECT $1, $2, 'FYI'
            WHERE NOT EXISTS (SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2)
              AND NOT EXISTS (SELECT 1 FROM projects WHERE id = $1 AND manager_id = $2)`,
          [id, u],
        );
      }
      if ('managerId' in b) {
        // Only the one who runs it is its project manager: whoever ran it before stays on as a team member.
        await q.query(`UPDATE project_members SET role = $3 WHERE project_id = $1 AND role = 'Project manager' AND user_id <> COALESCE($2, 0)`, [id, b.managerId || null, DEFAULT_TEAM_ROLE]);
      }
      if ('managerId' in b && b.managerId) {
        await q.query(
          `UPDATE project_members SET role = 'Project manager' WHERE project_id = $1 AND user_id = $2;
           IF @@ROWCOUNT = 0 INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'Project manager')`,
          [id, b.managerId],
        );
      }
      // Before and after for the calls that matter in the weekly review.
      await logActivity(q, id, req.user!.id, 'project.updated', {
        fields: changed,
        ...('stage' in b && b.stage !== cur.stage ? { stage: b.stage, stageFrom: cur.stage } : {}),
        ...('health' in b && b.health !== cur.health ? { health: b.health, healthFrom: cur.health } : {}),
        ...('managerId' in b && differs('managerId') ? { managerFrom: cur.manager_id, managerTo: b.managerId || null } : {}),
      });
    });
    if ('managerId' in b && Number(b.managerId) && Number(b.managerId) !== cur.manager_id) {
      await notify(db, [Number(b.managerId)], { kind: 'project.owner', projectId: id, data: { project: cur.name, by: req.user!.name } }, req.user!.id);
    }
    // Closed by the PMO: the closure documents are taken as given. Reopened: they are owed again.
    if ('health' in b && b.health !== cur.health && (b.health === 'done' || cur.health === 'done')) {
      await db.tx(async (q) => {
        await setClosureMilestone(q, id, b.health === 'done' ? 'done' : 'todo');
        await resync(q, id);
      });
    }
    if ('health' in b && b.health === 'done' && cur.health !== 'done') await releaseDependents(id, req.user!.id);
    if ('sponsor' in b || 'stakeholders' in b) await tellSponsorAndStakeholders(id, cur.sponsor, cur.stakeholders, 'sponsor' in b ? b.sponsor : cur.sponsor, 'stakeholders' in b ? b.stakeholders : cur.stakeholders, req.user!);
    // New dates, or a finished project reopened: the health is read from the plan again.
    await refreshStatus(db, id);
    res.json(await loadDetail(id));
  }),
);

/** Deleting a project for good, with everything under it. PMO admins only, with a reason that stays in the log. */
projectsRouter.post(
  '/projects/:id/delete',
  requirePermission('projects.edit_all'),
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const reason = str(req.body?.reason, 'Reason', 1000).trim();
    if (reason.length < 5) throw new HttpError(400, 'Give the reason for deleting the project.');
    const { rows } = await db.query(
      `SELECT p.code, p.name, (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.kind = 'milestone') AS milestones FROM projects p WHERE p.id = $1`,
      [id],
    );
    if (!rows[0]) throw new HttpError(404, 'Project not found.');
    await db.tx(async (q) => {
      // The record outlives the project: it is written without a project, so deleting it does not take it along.
      await logActivity(q, null, req.user!.id, 'project.deleted', { code: rows[0].code, name: rows[0].name, milestones: rows[0].milestones, reason });
      await q.query('DELETE FROM projects WHERE id = $1', [id]);
      await dropExtras(q, id);
    });
    res.json({ ok: true });
  }),
);

projectsRouter.post(
  '/projects/:id/archive',
  requirePermission('projects.archive'),
  route(async (req, res) => {
    const id = idParam(req.params.id);
    if (!(await canViewProject(req, id))) throw new HttpError(404, 'Project not found.');
    await db.query('UPDATE projects SET archived = 1, updated_at = SYSDATETIMEOFFSET() WHERE id = $1', [id]);
    await logActivity(db, id, req.user!.id, 'project.archived');
    res.json({ ok: true });
  }),
);

/**
 * The baseline is the plan the project is measured against: the original
 * deadlines (for imported projects, the tracker's). Two ways to set it:
 * - mode 'missing' (default, the project team): fills a baseline only on items
 *   that have none yet, such as tasks added since. Nothing is overwritten.
 * - mode 'all' (the PMO only, with a reason): replaces every baseline with the
 *   current dates. Slips start counting from zero, so it is a recorded decision.
 */
projectsRouter.post(
  '/projects/:id/baseline',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    await assertCanEdit(req, id);
    const mode = oneOf(req.body?.mode ?? 'missing', 'Mode', ['missing', 'all'] as const);
    await assertNotBlocked(id, 'approving its dates');
    if (mode === 'all') {
      if (!can(req, 'projects.edit_all')) {
        throw new HttpError(403, 'Only the PMO can re-baseline a whole project. Ask them, giving the reason.');
      }
      const reason = str(req.body?.reason, 'Reason', 500);
      if (reason.trim().length < 5) throw new HttpError(400, 'Give the reason for re-baselining.');
      await db.tx(async (q) => {
        const { rows } = await q.query(
          `SELECT count(*) AS n FROM tasks
            WHERE project_id = $1
              AND (baseline_start <> start_date OR (baseline_start IS NULL AND start_date IS NOT NULL) OR (baseline_start IS NOT NULL AND start_date IS NULL)
                OR baseline_end <> end_date OR (baseline_end IS NULL AND end_date IS NOT NULL) OR (baseline_end IS NOT NULL AND end_date IS NULL))`,
          [id],
        );
        const { rows: before } = await q.query('SELECT baseline_start, baseline_end FROM projects WHERE id = $1', [id]);
        await q.query('UPDATE tasks SET baseline_start = start_date, baseline_end = end_date WHERE project_id = $1', [id]);
        await q.query(
          'UPDATE projects SET baseline_start = start_date, baseline_end = end_date, updated_at = SYSDATETIMEOFFSET() WHERE id = $1',
          [id],
        );
        await logActivity(q, id, req.user!.id, 'baseline.reset', {
          reason,
          itemsChanged: rows[0].n,
          from: [before[0]?.baseline_start ?? null, before[0]?.baseline_end ?? null],
        });
      });
    } else {
      await db.tx(async (q) => {
        const { rows } = await q.query(
          `UPDATE tasks SET baseline_start = start_date, baseline_end = end_date OUTPUT INSERTED.id
            WHERE project_id = $1 AND baseline_end IS NULL`,
          [id],
        );
        await q.query(
          `UPDATE projects SET baseline_start = start_date, baseline_end = end_date, updated_at = SYSDATETIMEOFFSET()
            WHERE id = $1 AND baseline_end IS NULL`,
          [id],
        );
        await logActivity(q, id, req.user!.id, 'baseline.filled', { items: rows.length });
      });
    }
    res.json(await loadDetail(id));
  }),
);

/**
 * What a person is on this project: one role or several from the fixed list (a team member when nothing is said),
 * and what those let them do, which is what project_members.role holds. The one who runs the project is its
 * Project manager; nobody else can be. A single role named the older way ('Task assignee', 'FYI') is still read.
 */
function rolesFor(m: { userId: number; role?: string; roles?: unknown }, owner: number | null): { stored: string; roles: string[] } {
  if (owner !== null && Number(m.userId) === owner) return { stored: 'Project manager', roles: [] };
  const bad = () => new HttpError(400, `Role must be one or several of: ${PROJECT_ROLES.join(', ')}.`);
  if (m.roles !== undefined) {
    if (!Array.isArray(m.roles) || m.roles.some((r) => !(PROJECT_ROLES as readonly unknown[]).includes(r))) throw bad();
    const roles = projectRolesOf(m.roles);
    if (!roles.length) throw new HttpError(400, `Give each person on the team a role: ${PROJECT_ROLES.join(', ')}.`);
    return { stored: storedTeamRole(accessRoleOf(roles)), roles };
  }
  const role = m.role === 'Member' ? 'Task assignee' : m.role || DEFAULT_TEAM_ROLE;
  if (role === 'Project manager') throw new HttpError(400, 'The project manager is whoever runs the project: change the project manager in Details instead.');
  if ((PROJECT_ROLES as readonly string[]).includes(role)) return { stored: storedTeamRole(accessRoleOf([role])), roles: [role] };
  if (!(TEAM_ROLES as readonly string[]).includes(role)) throw bad();
  // An older role name: kept as it is written, read as the roles it stands for.
  return { stored: storedTeamRole(role), roles: rolesFromAccess(role) };
}

/** The PMO sets which projects this one waits for. */
projectsRouter.put(
  '/projects/:id/depends-on',
  requirePermission('projects.edit_all'),
  route(async (req, res) => {
    const id = idParam(req.params.id);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((x: unknown) => int(x, 'Project')) : [];
    await setDependsOn(id, ids, req.user!.id);
    await logActivity(db, id, req.user!.id, 'project.depends_on', { ids });
    res.json(await loadDetail(id));
  }),
);

projectsRouter.put(
  '/projects/:id/members',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    await assertCanGovern(req, id, 'the team');
    const list: { userId: number; role?: string; roles?: unknown }[] = Array.isArray(req.body?.members) ? req.body.members : [];
    const { rows: was } = await db.query('SELECT user_id FROM project_members WHERE project_id = $1', [id]);
    // Anyone may be on the team: joining gives no work. Giving work across departments goes through a request.
    const { rows: own } = await db.query('SELECT manager_id, stakeholders FROM projects WHERE id = $1', [id]);
    const owner = own[0]?.manager_id ?? null;
    const team = list.map((m) => ({ userId: int(m.userId, 'Member'), ...rolesFor(m, owner) }));
    // The key stakeholders are on the team for as long as the project names them.
    const sent = new Set(team.map((m) => m.userId));
    const left = (await keyStakeholderIds(db, own[0]?.stakeholders)).filter((u) => u !== owner && !sent.has(u));
    if (left.length) {
      const { rows: who } = await db.query('SELECT name FROM users WHERE id IN (SELECT CAST(value AS INT) FROM OPENJSON($1)) ORDER BY name', [left]);
      throw new HttpError(400, `${who.map((r) => r.name).join(', ')} ${left.length > 1 ? 'are key stakeholders' : 'is a key stakeholder'} of this project, so ${left.length > 1 ? 'they stay' : 'stays'} on its team. Take them out of the key stakeholders first (Details).`);
    }
    await db.tx(async (q) => {
      await q.query('DELETE FROM project_members WHERE project_id = $1', [id]);
      for (const m of team) {
        await q.query(
          `INSERT INTO project_members (project_id, user_id, role) SELECT $1, $2, $3
            WHERE NOT EXISTS (SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2)`,
          [id, m.userId, m.stored],
        );
      }
      await writeExtras(q, id, { roles: rolesToKeep(team) });
      await logActivity(q, id, req.user!.id, 'team.updated', { size: list.length });
    });
    const old = new Set(was.map((r) => r.user_id));
    const { rows: pname } = await db.query('SELECT name FROM projects WHERE id = $1', [id]);
    await notify(db, await whoSees(id, list.map((m) => Number(m.userId)).filter((u) => !old.has(u))), { kind: 'team.added', projectId: id, data: { project: pname[0]?.name, by: req.user!.name } }, req.user!.id);
    res.json(await loadDetail(id));
  }),
);

// ---- Plan: tasks and dependencies -------------------------------------------

projectsRouter.post(
  '/projects/:id/tasks',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    await assertCanPlan(req, id);
    const b = req.body ?? {};
    const kind = oneOf(b.kind ?? 'task', 'Kind', ['summary', 'task', 'milestone'] as const);
    const startDate = date(b.startDate, 'Start date');
    const endDate = kind === 'milestone' ? startDate : date(b.endDate ?? b.startDate, 'End date');
    if (endDate < startDate) throw new HttpError(400, 'The finish is before the start.');
    const parentId = optInt(b.parentId, 'Parent');
    if (parentId) {
      await assertTaskInProject(parentId, id);
      const { rows: par } = await db.query('SELECT not_required, name FROM tasks WHERE id = $1', [parentId]);
      if (par[0]?.not_required) throw new HttpError(400, `The phase "${par[0].name}" is marked Not required. Switch it back on to put work in it.`);
    }
    await assertFits(kind, parentId);
    if (kind === 'milestone' && (await isBaselined(db, id))) throw lockedError('a new milestone (a change of scope)');
    const afterId = optInt(b.afterId, 'Position');
    await assertAssignable(req, id, optInt(b.assigneeId, 'Assignee'));
    await db.tx(async (q) => {
      let sort: number;
      if (afterId) {
        const { rows } = await q.query('SELECT sort FROM tasks WHERE id = $1 AND project_id = $2', [afterId, id]);
        sort = (rows[0]?.sort ?? 0) + 1;
        await q.query('UPDATE tasks SET sort = sort + 1 WHERE project_id = $1 AND sort >= $2', [id, sort]);
      } else {
        const { rows } = await q.query('SELECT COALESCE(max(sort), 0) + 10 AS s FROM tasks WHERE project_id = $1', [id]);
        sort = rows[0].s;
      }
      const { rows } = await q.query(
        `INSERT INTO tasks (project_id, parent_id, kind, name, start_date, end_date, assignee_id, sort)
         OUTPUT INSERTED.id VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, parentId, kind, str(b.name, 'Task name', 200), startDate, endDate, optInt(b.assigneeId, 'Assignee'), sort],
      );
      await joinAsAssignee(q, id, optInt(b.assigneeId, 'Assignee'));
      await resync(q, id);
      await logActivity(q, id, req.user!.id, 'task.created', { taskId: rows[0].id, name: b.name, kind });
    });
    res.status(201).json(await planOf(id));
  }),
);

projectsRouter.patch(
  '/tasks/:taskId',
  route(async (req, res) => {
    const taskId = idParam(req.params.taskId);
    const projectId = await projectOfTask(taskId);
    await assertCanEdit(req, projectId);
    const b = req.body ?? {};
    const { rows: cur } = await db.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
    const task: Task = mapTask(cur[0]);
    if (cur[0].system_key) throw new HttpError(400, 'The closure documents milestone follows the closure steps on its own: it is not edited.');
    // The owner plans and assigns. Everyone else reports on the tasks given to them, and on those alone.
    if (!(await canGovernProject(req, projectId))) {
      if (!(await isMyTask(req.user!.id, taskId))) throw new HttpError(403, 'This task is not given to you. Only the project manager changes the tasks of others.');
      // They post updates (status, %, comment, blocker) and may ask to move a date; nothing else of the task.
      const REPORT = new Set(['status', 'progress', 'blocker', 'updateComment', 'startDate', 'endDate', 'changeReason']);
      for (const k of Object.keys(b)) {
        if (REPORT.has(k)) continue;
        if (String(b[k] ?? '') !== String((task as any)[k] ?? '')) {
          throw new HttpError(403, 'Only the project manager changes the details of a task. Post an update, or ask to move the date.');
        }
      }
    }
    // Progress waits while a project this one depends on is still open (the plan itself can be prepared).
    if (('status' in b && b.status !== task.status) || ('progress' in b && Number(b.progress) !== task.progress)) {
      await assertNotBlocked(projectId, 'progress on its milestones');
    }
    if ('assigneeId' in b && Number(b.assigneeId) !== task.assigneeId) {
      await assertAssignable(req, projectId, optInt(b.assigneeId, 'Assignee'));
      // Given directly: a pending request for another owner is no longer needed.
      await db.query(`UPDATE owner_requests SET status = 'cancelled', decided_by = $2, decided_at = SYSDATETIMEOFFSET() WHERE task_id = $1 AND status = 'pending'`, [taskId, req.user!.id]);
    }
    const sets: string[] = [];
    const vals: unknown[] = [taskId];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    const kind = 'kind' in b ? oneOf(b.kind, 'Kind', ['summary', 'task', 'milestone'] as const) : task.kind;
    // Turning a milestone into a plain task would let it be deleted without the manager.
    if (task.kind === 'milestone' && kind !== 'milestone') await assertCanGovern(req, projectId, 'milestones (type)');
    const newParent = 'parentId' in b ? optInt(b.parentId, 'Parent') : task.parentId;
    if (('parentId' in b && newParent !== task.parentId) || kind !== task.kind) await assertFits(kind, newParent);
    if (kind !== task.kind) await assertChildrenFit(taskId, kind);
    if ('kind' in b) set('kind', kind);
    if ('name' in b) set('name', str(b.name, 'Task name', 200));
    let start = 'startDate' in b ? date(b.startDate, 'Start date') : task.startDate;
    let end = 'endDate' in b ? date(b.endDate, 'Finish date') : task.endDate;
    // A milestone is one day: a date given sets both. With no date given (ticking it done, a new %), its dates stay as
    // they are, even an imported one whose start and deadline differ: that is not a move of its deadline. A task
    // turned into a milestone becomes one day.
    if (kind === 'milestone' && ('startDate' in b || 'endDate' in b || kind !== task.kind)) end = start = 'endDate' in b && !('startDate' in b) ? end : start;
    if (end < start) throw new HttpError(400, 'The finish is before the start.');
    const moved = start !== task.startDate || end !== task.endDate;
    // A milestone's deadline is a commitment: moving it needs a reason, and leaves a record the PMO can follow.
    let changeReason: string | null = null;
    if (task.kind === 'milestone' && kind === 'milestone' && end !== task.endDate) {
      changeReason = str(b.changeReason, 'The reason for the new deadline', 500).trim();
      if (changeReason.length < 5) throw new HttpError(400, 'Give the reason for the new deadline.');
    }
    if (task.kind === 'milestone' && (await isBaselined(db, projectId))) {
      if (end !== task.endDate) throw lockedError("a milestone's date");
      if (kind !== 'milestone') throw lockedError('a milestone (turning it into something else)');
      if ('status' in b && b.status === 'cancelled' && task.status !== 'cancelled') throw lockedError('a milestone (cancelling it)');
    }
    const governs = changeReason ? await canGovernProject(req, projectId) : false;
    if (moved) {
      set('start_date', start);
      set('end_date', end);
    }
    // A status report from the owner: a new comment, or a change to status,
    // % complete or blocker. It moves "Latest update", the date the weekly
    // review and the needs-update check read. Moving dates or renaming does not.
    let reported = 'updateComment' in b;
    let progress: number | null = null;
    if ('progress' in b) progress = int(b.progress, 'Progress', 0, 100);
    if ('status' in b) {
      const status = oneOf(b.status, 'Status', ['todo', 'in_progress', 'blocked', 'done', 'cancelled'] as const);
      set('status', status);
      if (status !== task.status) reported = true;
      if (status === 'done' && progress === null) progress = 100;
    }
    if (progress !== null && progress !== task.progress) reported = true;
    if (progress !== null) {
      set('progress', progress);
      // Moving the slider never un-cancels or un-blocks an item.
      if (!('status' in b) && task.status !== 'cancelled' && task.status !== 'blocked') {
        set('status', progress >= 100 ? 'done' : progress > 0 ? 'in_progress' : 'todo');
      }
    }
    if ('assigneeId' in b) set('assignee_id', optInt(b.assigneeId, 'Assignee'));
    if ('notRequired' in b) {
      if (task.kind !== 'summary') throw new HttpError(400, 'Only a phase can be marked Not required.');
      const flag = b.notRequired === true;
      if (flag) {
        const { rows: kids } = await db.query('SELECT count(*) AS n FROM tasks WHERE parent_id = $1', [taskId]);
        if (kids[0].n > 0) throw new HttpError(400, 'This phase has work in it. Move or remove that work before marking it Not required.');
      }
      set('not_required', flag);
    }
    if ('notes' in b) set('notes', optStr(b.notes, 'Notes'));
    if ('ownerName' in b) set('owner_name', optStr(b.ownerName, 'Owner', 160));
    if ('coOwners' in b) set('co_owners', optStr(b.coOwners, 'Co-owners', 300));
    // One co-owner added or removed ({ addCoOwner } / { removeCoOwner }), applied to the list as it is saved now,
    // never to an older copy a screen may still show: a second name never drops the first. Written only if the list
    // has not changed since it was read (two people at once each get their name in).
    const addCo = 'addCoOwner' in b ? optStr(b.addCoOwner, 'Co-owner', 160) : null;
    const removeCo = 'removeCoOwner' in b ? optStr(b.removeCoOwner, 'Co-owner', 160) : null;
    if (addCo || removeCo) {
      for (let tries = 0; ; tries++) {
        const { rows: cur } = await db.query('SELECT co_owners FROM tasks WHERE id = $1', [taskId]);
        const old: string = cur[0]?.co_owners ?? '';
        const list = splitList(old).filter((n) => n !== removeCo);
        if (addCo && !list.includes(addCo)) list.push(addCo);
        const next = list.join(', ');
        if (next.length > 300) throw new HttpError(400, 'Co-owners: the list is too long.');
        if (next === old) break;
        const { rowCount } = await db.query("UPDATE tasks SET co_owners = $2 WHERE id = $1 AND ISNULL(co_owners, N'') = $3", [taskId, next || null, old]);
        if (rowCount > 0) break;
        if (tries >= 4) throw new HttpError(409, 'Someone else is changing the co-owners right now. Try again.');
      }
    }
    if ('responsibleDept' in b) set('responsible_dept', optStr(b.responsibleDept, 'Responsible department', 160));
    if ('escalateTo' in b) set('escalate_to', optStr(b.escalateTo, 'Escalate to', 160));
    if ('blocker' in b) {
      const blocker = optStr(b.blocker, 'Blocker', 1000);
      set('blocker', blocker);
      if ((blocker ?? null) !== (task.blocker ?? null)) reported = true;
    }
    let postedComment: string | null = null;
    if ('updateComment' in b) {
      postedComment = optStr(b.updateComment, 'Update', 4000);
      set('update_comment', postedComment);
      set('update_comment_on', postedComment ? todayIso() : null);
    }
    if (reported) set('last_update_on', todayIso());
    if ('parentId' in b) {
      const parentId = optInt(b.parentId, 'Parent');
      if (parentId === taskId) throw new HttpError(400, 'A task cannot sit under itself.');
      if (parentId) await assertTaskInProject(parentId, projectId);
      if (parentId) {
        // Walk up from the new parent: landing under one's own child would loop.
        let cursor: number | null = parentId;
        while (cursor) {
          if (cursor === taskId) throw new HttpError(400, 'A task cannot sit under one of its own subtasks.');
          const found: { rows: { parent_id: number | null }[] } = await db.query(
            'SELECT parent_id FROM tasks WHERE id = $1',
            [cursor],
          );
          cursor = found.rows[0]?.parent_id ?? null;
        }
        const { rows: par } = await db.query('SELECT not_required, name FROM tasks WHERE id = $1', [parentId]);
        if (par[0]?.not_required) throw new HttpError(400, `The phase "${par[0].name}" is marked Not required. Switch it back on to put work in it.`);
      }
      set('parent_id', parentId);
    }
    // A co-owner added or removed was saved above, on its own.
    if (!sets.length && !addCo && !removeCo) throw new HttpError(400, 'Nothing to change.');
    await db.tx(async (q) => {
      if (sets.length) await q.query(`UPDATE tasks SET ${sets.join(', ')} WHERE id = $1`, vals);
      if ('assigneeId' in b) await joinAsAssignee(q, projectId, optInt(b.assigneeId, 'Assignee'));
      if (changeReason) {
        await q.query(
          `INSERT INTO deadline_changes (task_id, from_date, to_date, reason, requested_by, status, decided_by, decided_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [taskId, task.endDate, end, changeReason, req.user!.id, governs ? 'approved' : 'pending', governs ? req.user!.id : null, governs ? new Date() : null],
        );
        // The original deadline is written once, the first time a milestone moves, and never again.
        await q.query('UPDATE tasks SET baseline_start = COALESCE(baseline_start, $2), baseline_end = COALESCE(baseline_end, $3) WHERE id = $1', [
          taskId,
          task.startDate,
          task.endDate,
        ]);
      }
      if (reported) {
        // One history row per report, holding the state after it.
        await q.query(
          `INSERT INTO milestone_updates (task_id, author_id, status, progress, comment, blocker)
           SELECT id, $2, status, progress, $3, blocker FROM tasks WHERE id = $1`,
          [taskId, req.user!.id, postedComment],
        );
      }
      if (moved) await pushSuccessors(q, projectId, taskId, task.name);
      await resync(q, projectId);
      if (moved || progress !== null) {
        await logActivity(q, projectId, req.user!.id, moved ? 'task.moved' : 'task.progress', {
          taskId,
          name: task.name,
          from: moved ? [task.startDate, task.endDate] : task.progress,
          to: moved ? [start, end] : progress,
        });
      }
    });
    if (changeReason && !governs) {
      await notify(db, await deciders(db, projectId), {
        kind: 'deadline.pending',
        projectId,
        taskId,
        data: { name: task.name, from: task.endDate, to: end, reason: changeReason, by: req.user!.name },
      }, req.user!.id);
    }
    if ('assigneeId' in b && b.assigneeId && Number(b.assigneeId) !== task.assigneeId) {
      await notify(db, [Number(b.assigneeId)], { kind: 'task.assigned', projectId, taskId, data: { name: task.name, by: req.user!.name } }, req.user!.id);
    }
    if ('coOwners' in b || 'addCoOwner' in b || 'removeCoOwner' in b || 'ownerName' in b) {
      const { rows: before } = await db.query('SELECT user_id FROM task_coowners WHERE task_id = $1', [taskId]);
      await db.query('DELETE FROM task_coowners WHERE task_id = $1', [taskId]);
      await linkPeople();
      const { rows: after } = await db.query('SELECT user_id FROM task_coowners WHERE task_id = $1', [taskId]);
      const had = new Set(before.map((r) => r.user_id));
      const added = after.map((r) => r.user_id).filter((u) => !had.has(u));
      if (added.length) await notify(db, added, { kind: 'task.coowner', projectId, taskId, data: { name: task.name, by: req.user!.name } }, req.user!.id);
    }
    const plan = await planOf(projectId);
    res.json(plan);
  }),
);

/** Every update posted on a task, newest first. Whoever may see the project may read its history. */
projectsRouter.get(
  '/tasks/:taskId/updates',
  route(async (req, res) => {
    const taskId = idParam(req.params.taskId);
    const projectId = await projectOfTask(taskId);
    if (!(await canReadProject(req, projectId))) throw new HttpError(404, 'Task not found.');
    if (!(await seesWholePlan(req, projectId)) && !(await isMyTask(req.user!.id, taskId))) throw new HttpError(404, 'Task not found.');
    const { rows } = await db.query('SELECT * FROM milestone_updates WHERE task_id = $1 ORDER BY created_at DESC, id DESC', [taskId]);
    res.json(rows.map(mapMilestoneUpdate));
  }),
);

projectsRouter.delete(
  '/tasks/:taskId',
  route(async (req, res) => {
    const taskId = idParam(req.params.taskId);
    const projectId = await projectOfTask(taskId);
    await assertCanPlan(req, projectId);
    // A phase takes everything under it, and a milestone is a commitment the
    // weekly review tracks: removing either is the manager's or the PMO's call.
    const { rows: cur } = await db.query(
      `SELECT kind, name, code, system_key, (SELECT count(*) FROM tasks c WHERE c.parent_id = t.id) AS children FROM tasks t WHERE id = $1`,
      [taskId],
    );
    if (cur[0].system_key) throw new HttpError(400, 'The closure documents milestone is part of every project and cannot be deleted.');
    if (cur[0].kind === 'milestone' || cur[0].kind === 'summary' || cur[0].children > 0) {
      await assertCanGovern(req, projectId, cur[0].kind === 'milestone' ? 'milestones (delete)' : 'phases (delete)');
    }
    if (await isBaselined(db, projectId)) {
      // Removing a milestone (or a phase holding one) is a change of scope: a change request cancels it instead.
      const { rows: ms } = await db.query(
        `WITH sub AS (SELECT id, kind FROM tasks WHERE id = $1 UNION ALL SELECT t.id, t.kind FROM tasks t JOIN sub ON t.parent_id = sub.id)
         SELECT count(*) AS n FROM sub WHERE kind = 'milestone'`,
        [taskId],
      );
      if (ms[0].n > 0) throw lockedError('a milestone (removing it)');
    }
    await db.tx(async (q) => {
      const { rows } = await q.query(
        `DECLARE @gone TABLE (name NVARCHAR(MAX));
         DELETE FROM tasks OUTPUT DELETED.name INTO @gone WHERE id = $1;
         SELECT name FROM @gone`,
        [taskId],
      );
      await resync(q, projectId);
      await logActivity(q, projectId, req.user!.id, 'task.deleted', { name: rows[0]?.name, kind: cur[0].kind, code: cur[0].code });
    });
    res.json(await planOf(projectId));
  }),
);

projectsRouter.post(
  '/projects/:id/tasks/reorder',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    await assertCanPlan(req, id);
    const ids: number[] = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : [];
    await db.tx(async (q) => {
      let sort = 0;
      for (const taskId of ids) {
        await q.query('UPDATE tasks SET sort = $3 WHERE id = $1 AND project_id = $2', [taskId, id, (sort += 10)]);
      }
    });
    res.json(await planOf(id));
  }),
);

projectsRouter.post(
  '/projects/:id/dependencies',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    await assertCanPlan(req, id);
    const predecessorId = int(req.body?.predecessorId, 'Predecessor');
    const successorId = int(req.body?.successorId, 'Successor');
    const lagDays = optInt(req.body?.lagDays, 'Lag', -365, 365) ?? 0;
    const { rows: owned } = await db.query('SELECT id FROM tasks WHERE project_id = $1 AND id IN (SELECT CAST(value AS INT) FROM OPENJSON($2))', [
      id,
      [predecessorId, successorId],
    ]);
    if (owned.length !== 2) throw new HttpError(400, 'Both tasks must belong to this project.');
    const { rows: existing } = await db.query('SELECT * FROM task_dependencies WHERE project_id = $1', [id]);
    if (createsCycle(existing.map(mapDependency), predecessorId, successorId)) {
      throw new HttpError(400, 'That link would make the tasks wait on each other in a loop.');
    }
    await db.tx(async (q) => {
      await q.query(
        `UPDATE task_dependencies SET lag_days = $4 WHERE predecessor_id = $2 AND successor_id = $3;
         IF @@ROWCOUNT = 0 INSERT INTO task_dependencies (project_id, predecessor_id, successor_id, lag_days) VALUES ($1,$2,$3,$4)`,
        [id, predecessorId, successorId, lagDays],
      );
      await pushSuccessors(q, id, predecessorId, 'a new link');
      await resync(q, id);
      await logActivity(q, id, req.user!.id, 'dependency.added', { predecessorId, successorId });
    });
    res.status(201).json(await planOf(id));
  }),
);

projectsRouter.delete(
  '/dependencies/:depId',
  route(async (req, res) => {
    const depId = idParam(req.params.depId);
    const { rows } = await db.query('SELECT project_id FROM task_dependencies WHERE id = $1', [depId]);
    if (!rows[0]) throw new HttpError(404, 'Link not found.');
    await assertCanPlan(req, rows[0].project_id);
    await db.query('DELETE FROM task_dependencies WHERE id = $1', [depId]);
    res.json(await planOf(rows[0].project_id));
  }),
);

// ---- Milestones across the portfolio -----------------------------------------

/** Every milestone the viewer may see, for the Milestones page and its filters. */
projectsRouter.get(
  '/milestones',
  route(async (req, res) => {
    const visibleTo = seesAllProjects(req) ? null : req.user!.id;
    const { rows } = await db.query(
      `SELECT t.id, t.project_id, t.code, t.name, t.end_date, t.baseline_end, t.status, t.progress,
              t.owner_name, t.co_owners, t.responsible_dept, t.escalate_to, t.blocker, t.last_update_on,
              t.update_comment, t.assignee_id, p.code AS project_code, p.name AS project_name,
              p.name_ar AS project_name_ar, p.department_id, p.health AS project_health,
              (SELECT CAST(min(e.raised_at) AT TIME ZONE 'Arab Standard Time' AS DATE) FROM escalations e WHERE e.task_id = t.id) AS escalated_on,
              (SELECT count(*) FROM escalations e WHERE e.task_id = t.id AND e.resolved_at IS NULL) AS open_escalations,
              (SELECT count(*) FROM deadline_changes c WHERE c.task_id = t.id AND c.status = 'pending') AS pending_changes,
              CASE WHEN ${taskVisibleSql('t', 'p', '$1')} THEN 1 ELSE 0 END AS openable, t.not_required,
              CASE WHEN (t.assignee_id = $2 OR EXISTS (SELECT 1 FROM task_coowners c WHERE c.task_id = t.id AND c.user_id = $2)) THEN 1 ELSE 0 END AS mine
         FROM tasks t JOIN projects p ON p.id = t.project_id
        WHERE t.kind = 'milestone' AND p.archived = 0
          AND ${projectVisibleSql('p', '$1')}
        ORDER BY t.end_date, p.code, t.sort`,
      [visibleTo, req.user!.id],
    );
    // A secret project seen from outside shows when its milestones fall, and nothing of who holds them or how they go.
    const outside = visibleTo === null ? new Set<number>() : await secretOutsideIds(visibleTo);
    for (const r of rows) if (outside.has(r.project_id)) Object.assign(r, { owner_name: null, co_owners: null, responsible_dept: null, escalate_to: null, blocker: null, update_comment: null, assignee_id: null });
    res.json(
      rows.map((r) => ({
        id: r.id,
        projectId: r.project_id,
        projectCode: r.project_code,
        projectName: r.project_name,
        projectNameAr: r.project_name_ar,
        departmentId: r.department_id,
        projectHealth: r.project_health,
        code: r.code,
        name: r.name,
        date: r.end_date,
        baselineDate: r.baseline_end,
        status: r.status,
        progress: r.progress,
        ownerName: r.owner_name,
        coOwners: r.co_owners,
        responsibleDept: r.responsible_dept,
        escalateTo: r.escalate_to,
        blocker: r.blocker,
        lastUpdateOn: r.last_update_on,
        updateComment: r.update_comment,
        assigneeId: r.assignee_id,
        escalatedOn: r.escalated_on ?? null,
        openEscalations: r.open_escalations,
        pendingChanges: r.pending_changes,
        // Seen by all who see the project; opened only by its owner, co-owners and those who run the project.
        openable: Boolean(r.openable) || can(req, 'projects.edit_all'),
        /** Given to the viewer, as owner or co-owner. */
        mine: Boolean(r.mine),
        notRequired: Boolean(r.not_required),
      })),
    );
  }),
);

// ---- Search -----------------------------------------------------------------
// Projects and milestones by name, code or owner, for the Ctrl+K box. Same visibility as the
// portfolio. Arabic letter forms are folded (أ إ آ -> ا, ة -> ه, ى -> ي) and case is ignored, so a
// name is found however it was typed.

const FOLD = (col: string) => `TRANSLATE(LOWER(${col}), N'أإآةى', N'اااهي')`;

projectsRouter.get(
  '/search',
  route(async (req, res) => {
    const raw = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
    if (raw.length < 2) {
      res.json({ projects: [], milestones: [] });
      return;
    }
    const like = `%${raw.toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[\\%_[\]]/g, (c) => `\\${c}`)}%`;
    const visibleTo = seesAllProjects(req) ? null : req.user!.id;
    const scope = projectVisibleSql('p', '$2');
    const [projects, milestones] = await Promise.all([
      db.query(
        `SELECT TOP (6) p.id, p.code, p.name, p.name_ar, p.health, p.department_id, p.archived
           FROM projects p
          WHERE ${scope}
            AND (${FOLD('p.code')} LIKE $1 ESCAPE '\\' OR ${FOLD('p.name')} LIKE $1 ESCAPE '\\' OR ${FOLD("COALESCE(p.name_ar, '')")} LIKE $1 ESCAPE '\\')
          ORDER BY p.archived, CASE WHEN ${FOLD('p.code')} LIKE $1 ESCAPE '\\' THEN 0 ELSE 1 END, p.name`,
        [like, visibleTo],
      ),
      db.query(
        `SELECT TOP (10) t.id, t.project_id, t.code, t.name, t.end_date, t.status, t.owner_name, p.code AS project_code
           FROM tasks t JOIN projects p ON p.id = t.project_id
          WHERE t.kind = 'milestone' AND p.archived = 0 AND ${scope}
            AND ($3 = 1 OR t.assignee_id = $4 OR EXISTS (SELECT 1 FROM task_coowners sc_ WHERE sc_.task_id = t.id AND sc_.user_id = $4))
            AND (${FOLD('t.name')} LIKE $1 ESCAPE '\\' OR ${FOLD("COALESCE(t.code, '')")} LIKE $1 ESCAPE '\\' OR ${FOLD("COALESCE(t.owner_name, '')")} LIKE $1 ESCAPE '\\')
          ORDER BY CASE WHEN t.status IN ('done', 'cancelled') THEN 1 ELSE 0 END, t.end_date`,
        [like, visibleTo, LEADS_PROJECTS.some((x) => can(req, x)), req.user!.id],
      ),
    ]);
    res.json({
      projects: projects.rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        nameAr: r.name_ar,
        health: r.health,
        departmentId: r.department_id,
        archived: r.archived,
      })),
      milestones: milestones.rows.map((r) => ({
        id: r.id,
        projectId: r.project_id,
        projectCode: r.project_code,
        code: r.code,
        name: r.name,
        date: r.end_date,
        status: r.status,
        ownerName: r.owner_name,
      })),
    });
  }),
);

// ---- Weekly status updates --------------------------------------------------

/** The last reported status of each project in each quarter, for the quarterly comparison. */
projectsRouter.get(
  '/updates/health',
  route(async (req, res) => {
    const { rows } = await db.query(
      `SELECT x.project_id, CONVERT(CHAR(10), x.week_start, 23) AS week, x.health
         FROM (SELECT u.project_id, u.week_start, u.health,
                      ROW_NUMBER() OVER (PARTITION BY u.project_id, YEAR(u.week_start), DATEPART(QUARTER, u.week_start) ORDER BY u.week_start DESC) AS rn
                 FROM status_updates u JOIN projects p ON p.id = u.project_id
                WHERE p.archived = 0 AND ${projectVisibleSql('p', '$1')}) x
        WHERE x.rn = 1`,
      [seesAllProjects(req) ? null : req.user!.id],
    );
    res.json(rows.map((r) => ({ projectId: r.project_id, week: r.week, health: r.health })));
  }),
);

projectsRouter.get(
  '/updates',
  route(async (req, res) => {
    // The week's updates are for those who file them, run the meeting or oversee projects, not team members.
    if (!LEADS_PROJECTS.some((p) => can(req, p))) throw new HttpError(403, 'The weekly stand-up is for project managers and the PMO.');
    const week = weekStart(date(req.query.week, 'Week'));
    // Same visibility as the portfolio: without view-all, only your own projects.
    const visibleTo = seesAllProjects(req) ? null : req.user!.id;
    const scope = `AND ($2 IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id = u.project_id AND ${projectVisibleSql('p', '$2')} AND NOT ${secretOutsiderSql('p', '$2')}))`;
    const { rows } = await db.query(`SELECT u.* FROM status_updates u WHERE u.week_start = $1 ${scope}`, [week, visibleTo]);
    const ids = rows.map((r) => r.id);
    const notes = ids.length
      ? (await db.query('SELECT * FROM meeting_notes WHERE update_id IN (SELECT CAST(value AS INT) FROM OPENJSON($1)) ORDER BY created_at', [ids])).rows.map(
          mapNote,
        )
      : [];
    // Last week's updates: the trend, and the fallback a meeting shows for a
    // project whose manager has not filed yet.
    const prev = await db.query(`SELECT u.* FROM status_updates u WHERE u.week_start = $1 ${scope}`, [
      addDays(week, -7),
      visibleTo,
    ]);
    res.json({
      week,
      updates: rows.map((r) => mapUpdate(r, notes.filter((n) => n.updateId === r.id))),
      previous: prev.rows.map((r) => mapUpdate(r)),
    });
  }),
);

projectsRouter.put(
  '/projects/:id/updates/:week',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    if (!can(req, 'updates.write') && !can(req, 'projects.edit_all')) {
      throw new HttpError(403, 'Your role does not allow filing weekly updates.');
    }
    // The weekly update sets the project's health, so it is the manager's (or the PMO's) report.
    if (!(await canGovernProject(req, id))) throw new HttpError(403, 'Only the project manager or the PMO files the weekly update.');
    await assertNotBlocked(id, 'weekly updates');
    const week = weekStart(date(req.params.week, 'Week'));
    const b = req.body ?? {};
    // The health and the % are the plan's own (worked out from its milestones and tasks), never typed.
    await refreshStatus(db, id);
    const { rows: pr } = await db.query('SELECT progress, health FROM projects WHERE id = $1', [id]);
    const progress: number = pr[0]?.progress ?? 0;
    const health: string = pr[0]?.health ?? 'on_track';
    const { rows } = await db.tx(async (q) => {
      const result = await q.query(
        `UPDATE status_updates WITH (UPDLOCK, HOLDLOCK) SET
           health = $3, progress = $4, accomplishments = $5,
           next_steps = $6, blockers = $7, decisions = $8,
           author_id = $9, submitted_at = SYSDATETIMEOFFSET()
         WHERE project_id = $1 AND week_start = $2;
         IF @@ROWCOUNT = 0
           INSERT INTO status_updates (project_id, week_start, health, progress, accomplishments, next_steps, blockers, decisions, author_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);
         SELECT * FROM status_updates WHERE project_id = $1 AND week_start = $2`,
        [
          id,
          week,
          health,
          progress,
          optStr(b.accomplishments, 'Accomplishments') ?? '',
          optStr(b.nextSteps, 'Next steps') ?? '',
          optStr(b.blockers, 'Blockers') ?? '',
          optStr(b.decisions, 'Decisions needed') ?? '',
          req.user!.id,
        ],
      );
      await logActivity(q, id, req.user!.id, 'update.submitted', { week, health, progress });
      return result;
    });
    res.json(mapUpdate(rows[0]));
  }),
);

projectsRouter.post(
  '/updates/:updateId/notes',
  route(async (req, res) => {
    const updateId = idParam(req.params.updateId);
    const kind = oneOf(req.body?.kind ?? 'comment', 'Kind', ['comment', 'decision', 'action'] as const);
    const { rows: u } = await db.query('SELECT project_id FROM status_updates WHERE id = $1', [updateId]);
    if (!u[0]) throw new HttpError(404, 'Update not found.');
    if (!can(req, 'meeting.run') && !(await canEditProject(req, u[0].project_id))) {
      throw new HttpError(403, 'Only people running the review or this project team can add notes.');
    }
    const { rows } = await db.query(
      `INSERT INTO meeting_notes (update_id, project_id, week_start, kind, body, author_id)
       OUTPUT INSERTED.*
       SELECT $1, project_id, week_start, $2, $3, $4 FROM status_updates WHERE id = $1`,
      [updateId, kind, str(req.body?.body, 'Note', 2000), req.user!.id],
    );
    await logActivity(db, u[0].project_id, req.user!.id, `note.${kind}`, { body: rows[0].body });
    res.status(201).json(mapNote(rows[0]));
  }),
);

projectsRouter.delete(
  '/notes/:noteId',
  route(async (req, res) => {
    const noteId = idParam(req.params.noteId);
    const { rows } = await db.query('SELECT author_id FROM meeting_notes WHERE id = $1', [noteId]);
    if (!rows[0]) throw new HttpError(404, 'Note not found.');
    if (rows[0].author_id !== req.user!.id && !can(req, 'meeting.run')) {
      throw new HttpError(403, 'Only the author or the PMO can remove a note.');
    }
    await db.query('DELETE FROM meeting_notes WHERE id = $1', [noteId]);
    res.json({ ok: true });
  }),
);

// ---- Risks and issues -------------------------------------------------------

const LEVELS = ['low', 'medium', 'high'] as const;

/** A project's new sponsor and newly named key stakeholders are told. */
async function tellSponsorAndStakeholders(projectId: number, oldSponsor: string | null, oldStake: string | null, sponsor: unknown, stake: unknown, by: { id: number; name: string }): Promise<void> {
  const split = (s: unknown) => String(s ?? '').split(/\s*[,،\n]\s*/).filter(Boolean);
  const { rows } = await db.query('SELECT code, name FROM projects WHERE id = $1', [projectId]);
  const project = rows[0] ? `${rows[0].code} ${rows[0].name}` : '';
  if (sponsor && String(sponsor).trim() !== String(oldSponsor ?? '').trim()) {
    await notify(db, await accountsNamed(db, [String(sponsor)]), { kind: 'project.sponsor', projectId, data: { project, by: by.name } }, by.id);
  }
  const before = new Set(split(oldStake).map((x) => x.toLowerCase()));
  const added = split(stake).filter((x) => !before.has(x.toLowerCase()));
  // Those given only tasks to come do not see it yet: they hear when a task is theirs.
  if (added.length) await notify(db, await whoSees(projectId, await accountsNamed(db, added)), { kind: 'project.stakeholder', projectId, data: { project, by: by.name } }, by.id);
}

/** The owner given a risk or an issue is told (not when they set it themselves). */
async function tellRiskOwner(projectId: number, risk: { owner_id: number; title: string; kind: string }, by: { id: number; name: string }): Promise<void> {
  const { rows } = await db.query('SELECT code, name FROM projects WHERE id = $1', [projectId]);
  await notify(db, [risk.owner_id], { kind: 'risk.assigned', projectId, data: { name: risk.title, kind: risk.kind, project: rows[0] ? `${rows[0].code} ${rows[0].name}` : '', by: by.name } }, by.id);
}

projectsRouter.post(
  '/projects/:id/risks',
  route(async (req, res) => {
    const id = idParam(req.params.id);
    await assertCanEdit(req, id);
    const b = req.body ?? {};
    const { rows } = await db.query(
      `INSERT INTO risks (project_id, kind, title, impact, likelihood, owner_id, mitigation, due_date)
       OUTPUT INSERTED.* VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        id,
        oneOf(b.kind ?? 'risk', 'Kind', ['risk', 'issue'] as const),
        str(b.title, 'Title', 240),
        oneOf(b.impact ?? 'medium', 'Impact', LEVELS),
        oneOf(b.likelihood ?? 'medium', 'Likelihood', LEVELS),
        optInt(b.ownerId, 'Owner'),
        optStr(b.mitigation, 'Mitigation'),
        optDate(b.dueDate, 'Due date'),
      ],
    );
    await logActivity(db, id, req.user!.id, `${rows[0].kind}.raised`, { title: rows[0].title });
    if (rows[0].owner_id) await tellRiskOwner(id, rows[0], req.user!);
    res.status(201).json(mapRisk(rows[0]));
  }),
);

projectsRouter.patch(
  '/risks/:riskId',
  route(async (req, res) => {
    const riskId = idParam(req.params.riskId);
    const { rows: cur } = await db.query('SELECT project_id, owner_id FROM risks WHERE id = $1', [riskId]);
    if (!cur[0]) throw new HttpError(404, 'Not found.');
    await assertCanEdit(req, cur[0].project_id);
    const b = req.body ?? {};
    const sets: string[] = [];
    const vals: unknown[] = [riskId];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if ('title' in b) set('title', str(b.title, 'Title', 240));
    if ('kind' in b) set('kind', oneOf(b.kind, 'Kind', ['risk', 'issue'] as const));
    if ('impact' in b) set('impact', oneOf(b.impact, 'Impact', LEVELS));
    if ('likelihood' in b) set('likelihood', oneOf(b.likelihood, 'Likelihood', LEVELS));
    if ('status' in b) set('status', oneOf(b.status, 'Status', ['open', 'mitigating', 'closed'] as const));
    if ('ownerId' in b) set('owner_id', optInt(b.ownerId, 'Owner'));
    if ('mitigation' in b) set('mitigation', optStr(b.mitigation, 'Mitigation'));
    if ('dueDate' in b) set('due_date', optDate(b.dueDate, 'Due date'));
    if (!sets.length) throw new HttpError(400, 'Nothing to change.');
    const { rows } = await db.query(`UPDATE risks SET ${sets.join(', ')} OUTPUT INSERTED.* WHERE id = $1`, vals);
    if (rows[0].owner_id && rows[0].owner_id !== cur[0].owner_id) await tellRiskOwner(cur[0].project_id, rows[0], req.user!);
    res.json(mapRisk(rows[0]));
  }),
);

projectsRouter.delete(
  '/risks/:riskId',
  route(async (req, res) => {
    const riskId = idParam(req.params.riskId);
    const { rows } = await db.query('SELECT project_id FROM risks WHERE id = $1', [riskId]);
    if (!rows[0]) throw new HttpError(404, 'Not found.');
    await assertCanEdit(req, rows[0].project_id);
    await db.query('DELETE FROM risks WHERE id = $1', [riskId]);
    res.json({ ok: true });
  }),
);
