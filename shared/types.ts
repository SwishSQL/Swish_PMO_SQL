// Shapes shared by the API and the client. Dates travel as ISO 'YYYY-MM-DD'
// strings: a project plan is a calendar, not a timeline of instants, so time
// zones must never shift a milestone by a day.

import type { PlanRow, RiskEntry } from './stageRequirements';
import type { Permission, RoleKind } from './permissions';
import type { Holiday } from './calendar';
export type { Permission, RoleKind } from './permissions';
export type { Holiday } from './calendar';

export type Health = 'not_started' | 'on_track' | 'at_risk' | 'off_track' | 'done';
/** The five stages of the project lifecycle. A finished project is in Closure with health Done (set by approving its closure). */
export type Stage = 'initiation' | 'planning' | 'execution' | 'monitoring' | 'closure';
export type Priority = 'critical' | 'high' | 'medium' | 'low';
export type TaskKind = 'summary' | 'task' | 'milestone';
export type TaskStatus = 'todo' | 'in_progress' | 'blocked' | 'done' | 'cancelled';
export type RiskKind = 'risk' | 'issue';
export type Level = 'low' | 'medium' | 'high';
export type RiskStatus = 'open' | 'mitigating' | 'closed';
export type NoteKind = 'comment' | 'decision' | 'action' | 'blocker' | 'decision_needed';

export const HEALTHS: Health[] = ['on_track', 'at_risk', 'off_track', 'not_started', 'done'];
export const STAGES: Stage[] = ['initiation', 'planning', 'execution', 'monitoring', 'closure'];
export const PRIORITIES: Priority[] = ['critical', 'high', 'medium', 'low'];

export interface User {
  id: number;
  email: string;
  name: string;
  /** Their position in the company (CEO, department head...): one at most. */
  companyRoleId: string | null;
  /** What they do in the system and its projects (project manager, program manager...): as many as they carry. */
  roleIds: string[];
  title: string | null;
  departmentId: number | null;
  active: boolean;
  /** Added (or reset) by an admin and not set up yet: waits for the person to open their setup link. */
  pending: boolean;
  /** When the current setup link stops working (pending accounts only). */
  inviteExpiresAt: string | null;
  /** False while the setup email has not gone out (held until launch). */
  setupEmailed?: boolean;
  /** The admin who made the current setup link (pending accounts only). */
  inviteIssuedBy: number | null;
  lastLoginAt: string | null;
  /** The protected owner account (OWNER_EMAIL). */
  owner: boolean;
  /** Manages accounts and permissions, like the owner. The owner always is one. */
  systemAdmin: boolean;
  /** The AI project manager does not remind them (set by the PMO). */
  aiPaused?: boolean;
  /** Their photo's version, when they have one: it is served at /api/users/<id>/photo. */
  photo?: number | null;
  /** Finished or skipped the guided tour. */
  tourDone?: boolean;
  /** Page tours finished or skipped. */
  toursSeen?: string[];
  /** On leave until this day: no reminders. */
  awayUntil?: string | null;
}

export interface RoleDef {
  id: string;
  name: string;
  nameAr: string;
  /** A position in the company (one per person) or a responsibility in the system (several per person). */
  kind: RoleKind;
  permissions: Permission[];
  protected: boolean;
}

/** What the project assistant proposes: reviewed and edited by the person, then sent to the normal creation. */
/** A key stakeholder of a new project and what they are on it: one role or several (PROJECT_ROLES). */
export interface Stakeholder {
  userId: number;
  roles: string[];
}

export interface ProjectDraft {
  name: string;
  /** The department that runs it: the project manager's. */
  departmentId: number;
  /** The departments that receive the outcome, unless it is all of them. */
  departmentIds: number[];
  allDepartments: boolean;
  /** 0 when not named: the person creating the project then manages it. */
  ownerId: number;
  sponsor: string;
  priority: Priority;
  objective: string;
  scope: string;
  /** What each stage must state before the project is created (shared/stageRequirements.ts). */
  problemStatement: string;
  stakeholders: string;
  businessCase: string;
  budget: string;
  resources: string;
  /** The Risk Register. */
  risks: RiskEntry[];
  deliverables: string;
  successTarget: string;
  /** The project manager's own, higher target (optional); successTarget is the company's minimum. */
  pmTarget?: string;
  /** The work plan, as the form holds it. */
  plan?: PlanRow[];
  /** A secret project: only its general timeline is shared outside those who run it. */
  secret?: boolean;
  acceptanceCriteria: string;
  startDate: string;
  endDate: string;
  /** The fixed phases the project needs (shared/phases.ts); the others are created marked Not required. */
  phases: string[];
}

/** The New project form as far as it was filled (server/routes/projectDrafts.ts). Only the name is always there. */
export interface ProjectDraftData {
  name: string;
  departmentId: number | null;
  departmentIds: number[];
  allDepartments: boolean;
  team: Stakeholder[];
  risks: RiskEntry[];
  managerId: number | null;
  sponsor: string;
  priority: Priority;
  quarterId: number | null;
  description: string;
  startDate: string;
  endDate: string;
  /** What each stage must state, by field (shared/stageRequirements.ts). */
  stage: Record<string, string>;
  /** The work plan (the Execution slide), in the order it was typed: tasks, and the milestones added to the Start one. */
  plan?: PlanRow[];
  secret?: boolean;
  /** Who signs the closure off, picked from the key stakeholders. */
  signoff?: number[];
  /** The plan project it delivers, and the program it is created in, when it was started from one. */
  initiativeId: number | null;
  programId: number | null;
  /** The slide of the form the person was on. */
  step: number;
}

/** A draft in "My drafts": the person's own, never anyone else's. */
export interface SavedProjectDraft {
  id: number;
  data: ProjectDraftData;
  planProject: string | null;
  program: string | null;
  updatedAt: string;
  /** Sent to the PMO (a project outside the plan): waiting, or rejected with the reason. null: an ordinary draft. */
  request?: DraftRequestState | null;
}

/** Where a draft sent to the PMO stands. */
export interface DraftRequestState {
  status: 'pending' | 'rejected';
  sentAt: string;
  note: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
}

/** One turn of the assistant: what it says, what it decided itself, the whole draft, and what is still missing. */
export interface DraftAnswer {
  reply: string;
  /** What is still needed for a complete project, as questions to the person. Empty when nothing is. */
  questions: string[];
  assumptions: string[];
  draft: ProjectDraft;
  missing: ('name' | 'department' | 'dates')[];
}

/** A project of the transformation plan, with the columns of the PMO's workbook. */
export interface Initiative {
  id: number;
  dimensionId: number;
  name: string;
  type: string | null;
  status: string | null;
  priority: string | null;
  owner: string | null;
  outcome: string | null;
  completionCriteria: string | null;
  outcomeKpi: string | null;
  baseline: string | null;
  target: string | null;
  startDate: string | null;
  targetCompletion: string | null;
  parentInitiative: string | null;
  dependency: string | null;
  /** The projects of the system linked to it (those this person can see). */
  projectIds: number[];
  /** The project manager assigned to start it, while it has not started (null: anyone who may start plan projects). */
  managerUserId: number | null;
}

export interface Dimension {
  id: number;
  capabilityId: number;
  name: string;
  /** The program manager (watches the projects of this program). */
  managerUserId: number | null;
  /** Projects of their own linked to the program directly, delivering none of its plan projects (those this person can see). */
  projectIds: number[];
  initiatives: Initiative[];
}

export interface Capability {
  id: number;
  name: string;
  /** The portfolio manager (watches the projects of this portfolio). */
  managerUserId: number | null;
  dimensions: Dimension[];
}

/**
 * A new project waiting to be accepted, or decided. Under the plan ('plan'): by its program's manager, then its
 * portfolio's, then the PMO. Outside the plan ('direct'): by the PMO alone. It is a project only once the PMO accepts.
 */
export interface ProjectRequest {
  /** 'plan': a request of its own. 'direct': kept in the draft of the one who asked (its id is the draft's). */
  source: 'plan' | 'direct';
  id: number;
  dimensionId: number | null;
  initiativeId: number | null;
  name: string;
  program: string | null;
  portfolio: string | null;
  planProject: string | null;
  /** While it waits: at which step, for whom (a name; null for the PMO), and whether that is the person reading. */
  waitsAt: 'program' | 'portfolio' | 'pmo' | null;
  waitsFor: string | null;
  mine: boolean;
  /** It is the reader's only in the CEO's place (named to approve for the CEO): they accept it, they do not reject it. */
  onBehalf?: boolean;
  /** Its way: the steps accepted (by whom), the one it waits at (for whom) and those still ahead. */
  steps: { step: 'program' | 'portfolio' | 'pmo'; state: 'done' | 'now' | 'next'; name: string | null; onBehalfOf?: string }[];
  departmentId: number | null;
  managerId: number | null;
  sponsor: string | null;
  startDate: string | null;
  endDate: string | null;
  description: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'withdrawn';
  note: string | null;
  /** The project created when it was approved. */
  projectId: number | null;
  requestedBy: number;
  requestedByName: string;
  decidedByName: string | null;
  createdAt: string;
  decidedAt: string | null;
}

/** A project of the system and the plan project it is linked to (null until the PMO links it). */
export interface PlanLink {
  projectId: number;
  code: string;
  name: string;
  departmentId: number;
  initiativeId: number | null;
  /** The program it belongs to directly, when it delivers no plan project. */
  dimensionId: number | null;
}

/** What a change request proposes. Applied by the system when it is finally approved. */
export interface ProposedChanges {
  startDate?: string;
  endDate?: string;
  /** null clears the budget. */
  budget?: number | null;
  scope?: string;
  objective?: string;
  /** Existing milestones: a new deadline, or cancelled. */
  milestones?: { taskId: number; action: 'move' | 'cancel'; to?: string }[];
  /** New milestones, inside a phase (or at the top of the plan). */
  newMilestones?: { name: string; date: string; parentId: number | null }[];
}

export type ChangeArea = 'scope' | 'cost' | 'schedule';
export type ChangeStatus = 'pending' | 'on_hold' | 'approved' | 'rejected' | 'withdrawn';

/** A change request and its place in the change log. */
export interface ChangeRequest {
  id: number;
  projectId: number;
  /** CR-001, CR-002... within the project. */
  code: string;
  requestedBy: number | null;
  requestedByName: string | null;
  requestedAt: string;
  areas: ChangeArea[];
  description: string;
  reason: string;
  actions: string;
  actionsDate: string | null;
  changes: ProposedChanges;
  /** The milestone the request is about (its own column in the change log). */
  milestoneId: number | null;
  milestoneName: string | null;
  /** The values the change replaces, as they were when it was asked for. */
  before: { startDate?: string; endDate?: string; budget?: number | null; scope?: string | null; objective?: string | null; milestones?: { taskId: number; name: string; date: string }[] };
  status: ChangeStatus;
  /** Who it waits for while pending or on hold: the head of the department, then the PMO. */
  stage: 'head' | 'pmo';
  headBy: number | null;
  headByName: string | null;
  headAt: string | null;
  headNote: string | null;
  /** Why the head's approval was not needed (asked by the head, or the department has none). */
  headSkipped: string | null;
  decidedBy: number | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  /** What the system changed when it was approved, in words. */
  applied: string[] | null;
  progress: string;
  completionDate: string | null;
  notes: string;
}

/** A request to close a project, and what became of it. */
export interface ClosureRequest {
  id: number;
  status: 'pending' | 'approved' | 'rejected';
  note: string;
  requestedBy: number | null;
  requestedByName: string | null;
  createdAt: string;
  decidedBy: number | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  /** The Delivery Document that came with the request: a link, a file kept in the system, or both. */
  deliveryUrl: string | null;
  deliveryFileName: string | null;
  /** The two documents a project cannot close without. */
  reportFileName: string | null;
  checklistFileName: string | null;
  /** The people who must sign the closure off, and what each has said so far. */
  signoffs: ClosureSignoff[];
}

export interface ClosureSignoff {
  userId: number;
  name: string;
  decision: 'approve' | 'reject' | null;
  at: string | null;
  note: string | null;
  /** Signed in this person's place (the CEO's) by the one named to approve for them. */
  by?: string | null;
}

export interface Department {
  id: number;
  code: string;
  name: string;
  nameAr: string;
  colorSlot: number;
  /** The department's head, as the old tracker's Departments page kept it. */
  headName: string | null;
  /** The account that heads it: may start projects there and governs all of them. */
  headUserId: number | null;
}

export interface Quarter {
  id: number;
  code: string;
  year: number;
  q: number;
  startsOn: string;
  endsOn: string;
}

export interface ProjectSummary {
  /** The AI project manager follows this project up. */
  aiPmEnabled?: boolean;
  aiPmSince?: string | null;
  id: number;
  /** Open projects it waits for before it may start (empty when free). */
  blockedBy?: { id: number; code: string; name: string }[];
  /** The project of the transformation plan this project delivers (Capability > Dimension > plan project). */
  initiativeId: number | null;
  /** The program it belongs to directly, when it delivers no plan project of it (a project of its own). */
  dimensionId: number | null;
  code: string;
  name: string;
  nameAr: string | null;
  departmentId: number;
  managerId: number | null;
  /** Linked user's name, else the owner's name as written in the tracker. */
  managerName: string | null;
  sponsor: string | null;
  quarterId: number | null;
  priority: Priority;
  stage: Stage;
  health: Health;
  startDate: string;
  endDate: string;
  baselineEnd: string | null;
  /** The committed finish: the latest baseline date of its items (else the project's own baseline). */
  baselineFinish: string | null;
  /** Days the baselined items now finish after (+) or before (-) that; null without a baseline. */
  baselineSlip: number | null;
  progress: number;
  /** The day its closure was approved; null while open, or when it was closed before the system recorded it. */
  closedOn: string | null;
  budget: number | null;
  milestones: MilestoneLite[];
  /** The earliest open blocker and the latest milestone comment, from the tracker. */
  blocker: string | null;
  lastComment: string | null;
  lastUpdateWeek: string | null;
  openRisks: number;
  /** A secret project: outside those who run it, only its general timeline is shared. */
  secret?: boolean;
}

export interface MilestoneLite {
  id: number;
  name: string;
  date: string;
  baselineDate: string | null;
  done: boolean;
}

export interface Project extends ProjectSummary {
  /** The departments that receive the outcome, unless it is all of them. */
  departmentIds: number[];
  allDepartments: boolean;
  description: string | null;
  objective: string | null;
  scope: string | null;
  baselineStart: string | null;
  gate: string | null;
  successMetric: string | null;
  successTarget: string | null;
  /** The project manager's own, higher target; successTarget is the company's minimum, which the project is measured against. */
  pmTarget: string | null;
  /** The accounts among the key stakeholders: only they can be named to sign the closure off. */
  keyStakeholders: number[];
  /** The people the PMO named to sign the closure off. */
  signoff: number[];
  problemStatement: string | null;
  stakeholders: string | null;
  businessCase: string | null;
  resources: string | null;
  riskPlan: string | null;
  deliverables: string | null;
  acceptanceCriteria: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: number;
  /** A milestone the system keeps in every plan: 'closure_docs' (the documents that prove the project is done). */
  systemKey?: string | null;
  projectId: number;
  parentId: number | null;
  kind: TaskKind;
  /** Tracker milestone code such as ERPFIN1-01. */
  code: string | null;
  name: string;
  startDate: string;
  endDate: string;
  baselineStart: string | null;
  baselineEnd: string | null;
  progress: number;
  status: TaskStatus;
  assigneeId: number | null;
  sort: number;
  notes: string | null;
  ownerName: string | null;
  coOwners: string | null;
  responsibleDept: string | null;
  escalateTo: string | null;
  blocker: string | null;
  dependencyType: string | null;
  lastUpdateOn: string | null;
  updateComment: string | null;
  stream: string | null;
  /** A phase the project does not need: it stays in the plan, marked, so every project reads the same way. */
  notRequired: boolean;
}

export interface Dependency {
  id: number;
  predecessorId: number;
  successorId: number;
  lagDays: number;
}

export interface Member {
  userId: number;
  /** What they may do on the project: Project manager, Team member, Task assignee or FYI (accessRoleOf their roles). */
  role: string;
  /** What they are on the project, one role or several (PROJECT_ROLES). Empty for the project manager. */
  roles: string[];
}

export interface StatusUpdate {
  id: number;
  projectId: number;
  weekStart: string;
  health: Health;
  progress: number;
  accomplishments: string;
  nextSteps: string;
  blockers: string;
  decisions: string;
  authorId: number | null;
  submittedAt: string;
  notes: MeetingNote[];
}

export interface MeetingNote {
  id: number;
  updateId: number | null;
  kind: NoteKind;
  body: string;
  authorId: number | null;
  createdAt: string;
  projectId: number | null;
  week: string | null;
  /** An action's owner and due date; done once it is closed. */
  ownerId: number | null;
  dueDate: string | null;
  doneAt: string | null;
  ownerName?: string | null;
  authorName?: string | null;
}

export interface Risk {
  id: number;
  projectId: number;
  kind: RiskKind;
  title: string;
  impact: Level;
  likelihood: Level;
  status: RiskStatus;
  ownerId: number | null;
  mitigation: string | null;
  dueDate: string | null;
  createdAt: string;
}

export interface Activity {
  id: number;
  projectId: number | null;
  userId: number | null;
  action: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

/** A project another one waits for. */
/** Engagement & delivery insights for one person (the PMO sees all of it; each person sees label and tip). */
export interface PersonInsight {
  userId: number;
  name: string;
  title: string | null;
  department: string | null;
  /** Open milestones given to them now. */
  load: number;
  /** Milestones due in the period. */
  items: number;
  onTimePct: number;
  updatesOnTimePct: number;
  /** Average days from a reminder or escalation to their next update; null when none reached them. */
  replyDays: number | null;
  delayCausedDays: number;
  score: number | null;
  label: 'strong' | 'on_track' | 'attention' | 'not_enough';
  tip: 'deadlines' | 'updates' | 'replies' | 'dependencies' | null;
  summary: string;
}

/** One thing the AI project manager did on a project. */
export interface AiPmEntry {
  id: number;
  taskId: number | null;
  action: 'reminder' | 'escalation' | 'weekly_draft' | string;
  message: string;
  createdAt: string;
}

export interface ProjectLink {
  id: number;
  code: string;
  name: string;
  endDate: string;
  /** Not closed yet (and not archived). */
  open: boolean;
  /** The waiting project had already started when linked: shown, not frozen. */
  startedBefore: boolean;
}

export interface ProjectDetail {
  project: Project;
  /** The projects this one waits for (set by the PMO). */
  dependsOn: ProjectLink[];
  members: Member[];
  tasks: Task[];
  dependencies: Dependency[];
  updates: StatusUpdate[];
  risks: Risk[];
  activity: Activity[];
  /** Everything noted in the weekly meetings, oldest first. */
  meetingNotes: MeetingNote[];
  /** The latest request to close this project, if there ever was one. */
  closure: ClosureRequest | null;
  /** A secret project seen from outside: only its general timeline is here. */
  restricted?: boolean;
}

/** One milestone on the portfolio-wide Milestones page. */
export interface MilestoneRow {
  id: number;
  projectId: number;
  projectCode: string;
  projectName: string;
  projectNameAr: string | null;
  departmentId: number;
  projectHealth: Health;
  code: string | null;
  name: string;
  date: string;
  baselineDate: string | null;
  status: TaskStatus;
  progress: number;
  ownerName: string | null;
  coOwners: string | null;
  responsibleDept: string | null;
  escalateTo: string | null;
  blocker: string | null;
  lastUpdateOn: string | null;
  updateComment: string | null;
  assigneeId: number | null;
  /** The day the first escalation was raised, if any. */
  escalatedOn: string | null;
  openEscalations: number;
  /** Deadline changes waiting for the project manager or the PMO. */
  pendingChanges: number;
  /** False when this person may see the milestone but not open it (not theirs). */
  openable?: boolean;
  /** Given to the viewer, as owner or co-owner. */
  mine?: boolean;
  notRequired?: boolean;
}

/** One report posted on a task or milestone: the state after it, and what was said. */
export interface MilestoneUpdate {
  id: number;
  taskId: number;
  /** Null for the row the tracker import left behind. */
  authorId: number | null;
  createdAt: string;
  status: TaskStatus;
  progress: number;
  comment: string | null;
  blocker: string | null;
}

/** A move of a milestone's deadline, and why. */
export interface DeadlineChange {
  id: number;
  taskId: number;
  fromDate: string;
  toDate: string;
  reason: string;
  requestedBy: number | null;
  requestedAt: string;
  status: 'pending' | 'approved' | 'rejected';
  decidedBy: number | null;
  decidedAt: string | null;
  /** Moved along by a predecessor, not asked for by a person. */
  automatic: boolean;
}

/** One step up the escalation ladder on a milestone. */
export interface Escalation {
  id: number;
  taskId: number;
  level: number;
  raisedBy: number | null;
  toName: string;
  note: string | null;
  raisedAt: string;
  resolvedAt: string | null;
  resolvedBy: number | null;
  /** The steps it went past because nobody is assigned to them. */
  skipped: number[];
}

/** A name the plans mention: a person, a team or role, or an outside party. */
export interface DirectoryEntry {
  name: string;
  kind: 'person' | 'team' | 'external';
  projects: number;
  sponsored: number;
  milestones: number;
  openMilestones: number;
  overdue: number;
  coOwned: number;
  escalations: number;
  userId: number | null;
}

export interface Meta {
  me: User;
  /** Set while a PMO admin views the app as "me": the admin's name. Nothing is saved meanwhile. */
  viewingAs?: { by: string } | null;
  /** This sign-in, as an opaque marker (the pop-up opens afresh on a new sign-in). */
  session?: string;
  /** When my password was last set, and the admin whose setup link set it (null: I changed it myself). */
  myPassword: { setAt: string | null; viaLinkFrom: string | null };
  permissions: Permission[];
  isOwner: boolean;
  /** True while the person is still on the temporary password they were emailed: they must choose their own. */
  mustChangePassword: boolean;
  /** Whether the server can send the first-sign-in email (mail settings present). */
  emailSignIn: boolean;
  /** Owner or system admin: may add accounts and edit roles. */
  canManageUsers: boolean;
  /** Manages a portfolio or a program of the transformation plan (watches its projects). */
  managesPlan: boolean;
  /** The CEO, when I am the one named to approve in their place (what waits for the CEO is mine to approve too). */
  actsFor?: { id: number; name: string } | null;
  roles: RoleDef[];
  users: User[];
  departments: Department[];
  quarters: Quarter[];
  currentQuarterId: number | null;
  today: string;
  /** Official holidays, oldest first (the weekend is Friday and Saturday without rows). */
  holidays: Holiday[];
}

/**
 * What a person is on one project, whatever their role in the company. The project manager runs it and is never
 * picked here. Everyone added is given one role or several, and sees the project:
 *   Team member            takes part in delivering the project.
 *   Subject matter expert  advises in their field.
 *   Stakeholder            is kept informed of the project, its updates and its results (for information).
 *   Reviewer               reviews what is delivered before it is accepted.
 *   Task owner             answers for the tasks given to them.
 */
export const PROJECT_ROLES = ['Team member', 'Subject matter expert', 'Stakeholder', 'Reviewer', 'Task owner'] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];
/**
 * What the roles of a person let them do, which is what project_members.role holds:
 *   Team member    works on the project;
 *   Task assignee  works on the tasks given to them;
 *   FYI            reads the project and changes nothing in it.
 */
export const ACCESS_ROLES = ['Team member', 'Task assignee', 'FYI'] as const;
/** Roles given before these: kept where they are already set, no longer offered. */
export const LEGACY_TEAM_ROLES = ['Team lead', 'Subject matter expert', 'Stakeholder / Reviewer', 'PMO coordinator'] as const;
export const TEAM_ROLES = ['Project manager', ...ACCESS_ROLES, ...LEGACY_TEAM_ROLES] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];
/** The access of someone added without a role being said. */
export const DEFAULT_TEAM_ROLE: TeamRole = 'Team member';
/** Works only on the tasks given to them. 'Member' is what it was called before, and how the database still writes it. */
export const TASK_ONLY_ROLES: readonly string[] = ['Task assignee', 'Member'];
/** Sees the project and changes nothing in it. */
export const READ_ONLY_TEAM_ROLE: TeamRole = 'FYI';

/** The roles in a list, each once, in the order they are offered; anything else is left out. */
export function projectRolesOf(v: unknown): ProjectRole[] {
  const given = Array.isArray(v) ? v : [];
  return PROJECT_ROLES.filter((r) => given.includes(r));
}

/** What a set of roles lets a person do on the project. Someone who is only a stakeholder is kept informed. */
export function accessRoleOf(roles: readonly string[]): (typeof ACCESS_ROLES)[number] {
  if (roles.includes('Team member') || roles.includes('Subject matter expert') || roles.includes('Reviewer')) return 'Team member';
  if (roles.includes('Task owner')) return 'Task assignee';
  return 'FYI';
}

/** The roles of someone whose roles were never listed: read from what they may do (and from the older role names). */
export function rolesFromAccess(role: string | null | undefined): ProjectRole[] {
  switch (role) {
    case 'Project manager':
      return [];
    case 'Member':
    case 'Task assignee':
      return ['Task owner'];
    case 'FYI':
      return ['Stakeholder'];
    case 'Subject matter expert':
      return ['Subject matter expert'];
    case 'Stakeholder / Reviewer':
      return ['Stakeholder', 'Reviewer'];
    default:
      return ['Team member'];
  }
}

/** The roles of a picked stakeholder, also one saved before a person could hold several. */
export function stakeholderRoles(m: { roles?: unknown; role?: unknown } | null | undefined): ProjectRole[] {
  const listed = projectRolesOf(m?.roles);
  if (listed.length) return listed;
  return typeof m?.role === 'string' && m.role ? rolesFromAccess(m.role) : [];
}

/** Every role a person holds, their company role first. */
export function rolesOf(u: { companyRoleId: string | null; roleIds: string[] }): string[] {
  return [...(u.companyRoleId ? [u.companyRoleId] : []), ...u.roleIds];
}

/** One step of a project's escalation ladder: project manager, department head (or initiative owner), PMO, executives. */
export interface EscalationStep {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  role: 'pm' | 'program' | 'portfolio' | 'pmo' | 'ibe' | 'ceo';
  /** Who it goes to, as shown and recorded. */
  name: string;
  /** False when nobody on this step has an account: they would not be told. */
  hasAccount: boolean;
}

/** Something waiting for this person to act on, shown in the "Needs your action" pop-up. */
/** Someone in the staff directory (the org chart), with or without an account. */
export interface StaffMember {
  id: number;
  empNo: string | null;
  name: string;
  email: string | null;
  departmentId: number | null;
  position: string | null;
  /** Their direct manager, in the directory. */
  managerId: number | null;
  /** The account with the same email, if any. */
  userId: number | null;
  active: boolean;
  /** On the Board of Directors: their title there (Chairman of the Board, Board Member), and their order. */
  boardTitle: string | null;
  boardRank: number | null;
}

/** A request for an owner from outside the project's department, waiting for that department (or a system admin). */
export interface OwnerRequest {
  id: number;
  taskId: number;
  taskName: string;
  projectId: number;
  projectCode: string;
  projectName: string;
  departmentId: number;
  departmentName: string;
  /** department: its head picks; person: their head approves; new: a system admin creates the account. */
  kind: 'department' | 'person' | 'new';
  userId: number | null;
  userName: string | null;
  newEmail: string | null;
  requestedBy: string | null;
  requestedAt: string;
  status: 'pending' | 'approved' | 'declined' | 'cancelled';
  note: string | null;
  /** In the inbox: the people of that department the head may pick. */
  candidates?: { id: number; name: string }[];
}

export interface MyAction {
  /** Stable per item and state: a new level or a new count is a new key, so it shows again. */
  key: string;
  kind: 'escalation' | 'date_change' | 'change_request' | 'closure' | 'baseline' | 'due' | 'no_owner' | 'owner_request' | 'project_request' | 'can_start' | 'mention' | 'note';
  projectId: number;
  projectCode: string;
  /** The project's name, when the title is something else (a task, a request). */
  projectName?: string;
  taskId?: number;
  title: string;
  /** What was written with it: the note of an escalation, the reason of a date move. */
  detail?: string;
  /** An escalation: who the task is given to. */
  owner?: string;
  level?: number;
  /** Working days the escalation has waited. */
  days?: number;
  date?: string;
  count?: number;
  /** A new project to accept: the program whose page shows it (none: the PMO's Follow-up). */
  programId?: number;
  /** A baseline item: the plan has never been baselined. */
  first?: boolean;
  /** A mention: the notification it comes from (read when opened), who wrote and what. */
  noteId?: number;
  /** A notice: the notification it shows (its kind and data). */
  noteKind?: string;
  noteData?: Record<string, unknown>;
  by?: string;
  excerpt?: string;
}

/** Working days a request may wait: a reminder, then the step above is told, then the last step. */
export interface RequestSla {
  remind: number;
  escalate: number;
  final: number;
}

/** A request waiting for someone's decision, on the PMO's Follow-up page and in My requests. */
export interface FollowUpRequest {
  kind: 'change' | 'deadline' | 'closure';
  id: number;
  code: string;
  title: string;
  projectId: number;
  projectCode: string;
  projectName: string;
  departmentId: number;
  taskId: number | null;
  requestedBy: number | null;
  requestedByName: string | null;
  requestedAt: string;
  /** Where it waits: 'head' (department head), 'pmo', or 'pm' (the project manager, for a deadline move). */
  stage: 'head' | 'pmo' | 'pm';
  onHold: boolean;
  waitingFor: string;
  waitingSince: string;
  /** Working days waited at this step. */
  days: number;
  state: 'on_time' | 'reminded' | 'escalated' | 'final';
  /** Who has been told because it waited too long (null while on time or only reminded). */
  escalatedTo: string | null;
}

export interface FollowUpEscalation {
  id: number;
  taskId: number;
  taskName: string;
  taskCode: string;
  dueDate: string;
  projectId: number;
  projectCode: string;
  projectName: string;
  departmentId: number;
  level: number;
  toName: string;
  note: string | null;
  raisedAt: string;
  days: number;
}

export interface FollowUp {
  sla: RequestSla;
  requests: FollowUpRequest[];
  escalations: FollowUpEscalation[];
}
