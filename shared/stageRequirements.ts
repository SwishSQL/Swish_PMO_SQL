import { PROJECT_PHASES } from './phases';
import type { ProjectPhase } from './phases';

// What a new project must state before it can be created: the same rules for the form, the server and the AI
// assistant. The basics name the departments that receive the outcome; each stage has its fields; Planning has the
// Risk Register, with at least one risk; Execution has the work plan, with at least one task (a secret project may
// state its Start and End milestones alone). Monitoring & Control states the company's target (the least the project
// is measured against) and, if they wish, the project manager's own higher target.

export type StageFieldKey =
  | 'objective'
  | 'problemStatement'
  | 'scope'
  | 'stakeholders'
  | 'businessCase'
  | 'budget'
  | 'resources'
  | 'deliverables'
  | 'successTarget'
  | 'pmTarget'
  | 'acceptanceCriteria';

export interface StageField {
  key: StageFieldKey;
  en: string;
  ar: string;
  hintEn: string;
  hintAr: string;
  number?: boolean;
  /** Not asked for: the project is complete without it. */
  optional?: boolean;
  /** The least number of characters that counts as filled (3 unless said): a target may be as short as "6%". */
  min?: number;
}

export const STAGE_FIELDS: Record<ProjectPhase, StageField[]> = {
  Initiation: [
    { key: 'objective', en: 'Goal', ar: 'الهدف', hintEn: 'What the project must achieve.', hintAr: 'ما يجب أن يحققه المشروع.' },
    { key: 'problemStatement', en: 'Problem statement', ar: 'المشكلة', hintEn: 'The problem or opportunity it addresses.', hintAr: 'المشكلة أو الفرصة التي يعالجها.' },
    { key: 'scope', en: 'High-level scope', ar: 'النطاق العام', hintEn: 'What is in, and what is out.', hintAr: 'ما يشمله المشروع وما لا يشمله.' },
    { key: 'stakeholders', en: 'Key stakeholders', ar: 'أصحاب المصلحة', hintEn: 'Who takes part, and who is kept informed.', hintAr: 'من يشارك في التنفيذ، ومن يُطلع على المشروع.' },
    { key: 'businessCase', en: 'Business case', ar: 'دراسة الجدوى', hintEn: 'Why it is worth doing: benefits against costs.', hintAr: 'لماذا يستحق التنفيذ: الفوائد مقابل التكلفة.' },
  ],
  Planning: [
    { key: 'budget', en: 'Budget estimate (KWD)', ar: 'الميزانية التقديرية (د.ك)', hintEn: 'The estimated cost; 0 if none.', hintAr: 'التكلفة التقديرية؛ 0 إن لم توجد.', number: true },
    { key: 'resources', en: 'Resource allocation', ar: 'توزيع الموارد', hintEn: 'People, teams, systems and suppliers needed.', hintAr: 'الأشخاص والفرق والأنظمة والموردون المطلوبون.' },
  ],
  Execution: [
    { key: 'deliverables', en: 'Key deliverables', ar: 'المخرجات الرئيسية', hintEn: 'What will be built or delivered.', hintAr: 'ما سيتم بناؤه أو تسليمه.' },
  ],
  'Monitoring & Control': [
    { key: 'successTarget', en: 'Company target (minimum)', ar: 'هدف الشركة (الحد الأدنى)', hintEn: 'The least the company requires for the project to succeed, as a rate or a figure (6%, 3 million). The project is measured against it.', hintAr: 'الحد الأدنى الذي تطلبه الشركة لنجاح المشروع، نسبة أو رقمًا (6%، 3 ملايين). يُحاسب المشروع عليه.', min: 1 },
    { key: 'pmTarget', en: 'Project manager target', ar: 'هدف مدير المشروع', hintEn: 'Optional: a higher target the project manager aims for (10%, 5 million). Reaching it is an extra achievement; missing it is not a failure once the company target is met.', hintAr: 'اختياري: هدف أعلى يسعى إليه مدير المشروع (10%، 5 ملايين). تحقيقه إنجاز إضافي، وعدم بلوغه ليس إخفاقًا ما دام هدف الشركة قد تحقق.', optional: true, min: 1 },
  ],
  Closure: [
    { key: 'acceptanceCriteria', en: 'Acceptance and sign-off', ar: 'معايير القبول والاعتماد', hintEn: 'What must be true to accept the project, and who signs it off.', hintAr: 'شروط قبول المشروع، ومن يعتمده.' },
  ],
};

export const STAGE_FIELD_KEYS = Object.values(STAGE_FIELDS).flatMap((fs) => fs.map((f) => f.key));

/** The minimum KPIs for success: no longer asked, the two targets say it; projects that state them keep them. */
export const SUCCESS_METRIC_FIELD = { key: 'successMetric', en: 'Minimum KPIs for project success', ar: 'الحد الأدنى من مؤشرات الأداء لنجاح المشروع' } as const;

/** The PMO's risk management strategy: no longer asked of the project manager; projects that have one keep it. */
export const RISK_PLAN_FIELD = { key: 'riskPlan', en: 'Risk management strategy', ar: 'إدارة المخاطر' } as const;

// ---- Risk Register ------------------------------------------------------------

export const RISK_LEVELS = ['low', 'medium', 'high'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

/** One line of a new project's Risk Register. */
export interface RiskEntry {
  title: string;
  level: RiskLevel;
  action: string;
}

/** The lines something was written on, trimmed; an empty line of the form counts for nothing. */
export function riskEntries(v: unknown): RiskEntry[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((r: any) => ({
      title: typeof r?.title === 'string' ? r.title.trim() : '',
      level: (RISK_LEVELS as readonly string[]).includes(r?.level) ? (r.level as RiskLevel) : 'medium',
      action: typeof r?.action === 'string' ? r.action.trim() : '',
    }))
    .filter((r) => r.title || r.action);
}

function riskProblems(v: unknown, lang: 'en' | 'ar'): string[] {
  const rows = riskEntries(v);
  if (!rows.length) return [lang === 'ar' ? 'سجل المخاطر: أضف خطرًا واحدًا على الأقل' : 'Risk Register: add at least one risk'];
  return rows.some((r) => r.title.length < 3 || r.action.length < 3)
    ? [lang === 'ar' ? 'سجل المخاطر: لكل خطر وصف وإجراء مطلوب' : 'Risk Register: every risk needs a description and an action']
    : [];
}

// ---- Work plan ------------------------------------------------------------------

/** The milestone every work plan opens with, on the project's start date; a secret project also states its End. */
export const START_MILESTONE = 'Start';
export const END_MILESTONE = 'End';

/** One task of a new project's work plan. Its duration is its working days from start to finish. */
export interface PlanTask {
  name: string;
  startDate: string;
  endDate: string;
  assigneeId: number | null;
}

/** One milestone of a new project's work plan: a day, no duration. */
export interface PlanMilestone {
  name: string;
  date: string;
}

/** One line of the work plan as the form holds it, in the order it was typed: a task, or a milestone (one day). */
export interface PlanRow {
  kind: 'task' | 'milestone';
  name: string;
  startDate: string;
  endDate: string;
  assigneeId: number | null;
}

/**
 * The work plan as it is sent with a new project: its tasks, and its milestones opened by Start on the project's
 * first day (a secret project closes with End on its last).
 */
export function splitPlan(rows: PlanRow[] | undefined, startDate: string, endDate: string, secret: boolean): { tasks: PlanTask[]; milestones: PlanMilestone[] } {
  const list = Array.isArray(rows) ? rows : [];
  return {
    tasks: list.filter((r) => r.kind === 'task').map((r) => ({ name: r.name, startDate: r.startDate, endDate: r.endDate, assigneeId: r.assigneeId })),
    milestones: [
      ...(startDate ? [{ name: START_MILESTONE, date: startDate }] : []),
      ...list.filter((r) => r.kind === 'milestone' && r.name.trim()).map((r) => ({ name: r.name.trim(), date: r.startDate })),
      ...(secret && endDate ? [{ name: END_MILESTONE, date: endDate }] : []),
    ],
  };
}

/**
 * Whether someone gives a person work directly, or has to ask that person's department head first. Directly: the PMO
 * to anyone; anyone to the people of the project's own department, to the people of a department they head
 * themself, and to someone with no department (there is no head to ask).
 */
export function givesDirectly(giver: { id: number; pmo: boolean }, projectDepartmentId: number | null, theirs: { id: number; headUserId: number | null } | null): boolean {
  return giver.pmo || !theirs || theirs.id === projectDepartmentId || theirs.headUserId === giver.id;
}

const isoOf = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');

/** The tasks something was written on; an empty line of the form counts for nothing. */
export function planTasks(v: unknown): PlanTask[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((r: any) => ({
      name: typeof r?.name === 'string' ? r.name.trim() : '',
      startDate: isoOf(r?.startDate),
      endDate: isoOf(r?.endDate),
      assigneeId: Number.isInteger(Number(r?.assigneeId)) && Number(r?.assigneeId) > 0 ? Number(r.assigneeId) : null,
    }))
    .filter((r) => r.name || r.assigneeId);
}

/** The milestones that were named. */
export function planMilestones(v: unknown): PlanMilestone[] {
  if (!Array.isArray(v)) return [];
  return v.map((r: any) => ({ name: typeof r?.name === 'string' ? r.name.trim() : '', date: isoOf(r?.date) })).filter((r) => r.name);
}

/**
 * What the work plan still lacks: one task at least (none is asked of a secret project), every task named and dated
 * inside the project's dates, every milestone dated inside them.
 */
export function workPlanProblems(b: NewProjectInput, lang: 'en' | 'ar' = 'en'): string[] {
  const ar = lang === 'ar';
  const start = isoOf(b.startDate);
  const end = isoOf(b.endDate);
  const tasks = planTasks(b.tasks);
  const out: string[] = [];
  if (!tasks.length && b.secret !== true) out.push(ar ? 'خطة العمل: أضف مهمة واحدة على الأقل' : 'Work plan: add at least one task');
  const outside = (d: string) => (start && d < start) || (end && d > end);
  for (const t of tasks) {
    const name = t.name || (ar ? 'مهمة بلا اسم' : 'a task with no name');
    if (t.name.length < 2) out.push(ar ? 'خطة العمل: لكل مهمة اسم' : 'Work plan: every task needs a name');
    else if (!t.startDate || !t.endDate) out.push(ar ? `المهمة "${name}": حدّد تاريخ البداية والمدة` : `Task "${name}": set its start date and duration`);
    else if (t.endDate < t.startDate) out.push(ar ? `المهمة "${name}": النهاية قبل البداية` : `Task "${name}": the finish is before the start`);
    else if (outside(t.startDate) || outside(t.endDate))
      out.push(ar ? `المهمة "${name}" خارج تواريخ المشروع (${start} إلى ${end})` : `Task "${name}" is outside the project dates (${start} to ${end})`);
  }
  // A milestone that names its stage is checked with that stage (milestoneDateProblems).
  for (const m of Array.isArray(b.milestones) ? b.milestones : []) {
    if (m?.phase || typeof m?.name !== 'string' || !m.name.trim()) continue;
    const name = m.name.trim();
    const d = isoOf(m.date);
    if (!d) out.push(ar ? `المحطة "${name}" بدون تاريخ` : `Milestone "${name}" has no date`);
    else if (outside(d)) out.push(ar ? `المحطة "${name}" خارج تواريخ المشروع (${start} إلى ${end})` : `Milestone "${name}" is outside the project dates (${start} to ${end})`);
  }
  return [...new Set(out)];
}

// ---- What is missing ----------------------------------------------------------

export interface NewProjectInput {
  startDate?: unknown;
  endDate?: unknown;
  milestones?: { name?: unknown; date?: unknown; phase?: unknown }[];
  tasks?: unknown;
  /** A secret project: its tasks are not asked for. */
  secret?: unknown;
  /** Who signs the closure off (accounts among the key stakeholders). A form sends the list; an import sends none. */
  signoff?: unknown;
  [key: string]: unknown;
}

/** Asked for by the forms: who signs the closure off, from the key stakeholders. */
export const SIGNOFF_FIELD = { en: 'Closure sign-off: choose who signs it off, from the key stakeholders', ar: 'اعتماد الإغلاق: اختر من يعتمده من أصحاب المصلحة الرئيسيين' };

const filled = (v: unknown, number?: boolean, min = 3) =>
  number ? v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0 : typeof v === 'string' && v.trim().length >= min;

/** Whether the departments that receive the outcome are named: one, several, or all of them. */
export function hasBeneficiaries(b: { allDepartments?: unknown; departmentIds?: unknown }): boolean {
  return b.allDepartments === true || (Array.isArray(b.departmentIds) && b.departmentIds.length > 0);
}

/**
 * What is still missing, stage by stage, in the language asked for; empty when the project may be created.
 * legacy: a request made before the Risk Register, which states a risk management strategy instead.
 * noPlan: a request made before the work plan was asked for.
 */
export function missingForCreation(b: NewProjectInput, lang: 'en' | 'ar' = 'en', legacy = false, noPlan = false): { phase: ProjectPhase; items: string[] }[] {
  const out: { phase: ProjectPhase; items: string[] }[] = [];
  for (const phase of PROJECT_PHASES) {
    const items = STAGE_FIELDS[phase].filter((f) => !f.optional && !filled(b[f.key], f.number, f.min)).map((f) => (lang === 'ar' ? f.ar : f.en));
    if (phase === 'Planning') {
      if (!legacy) items.push(...riskProblems(b.risks, lang));
      else if (!filled(b.riskPlan)) items.push(RISK_PLAN_FIELD[lang]);
    }
    if (phase === 'Execution' && !noPlan) items.push(...workPlanProblems(b, lang));
    if (phase === 'Closure' && Array.isArray(b.signoff) && !b.signoff.length) items.push(SIGNOFF_FIELD[lang]);
    if (items.length) out.push({ phase, items });
  }
  return out;
}

/**
 * Milestones are optional, but one that is named must have a real date inside the project's dates. Says which one
 * and why, stage by stage; empty when every named milestone is fine.
 */
export function milestoneDateProblems(b: NewProjectInput, lang: 'en' | 'ar' = 'en'): { phase: ProjectPhase; items: string[] }[] {
  const start = typeof b.startDate === 'string' ? b.startDate : '';
  const end = typeof b.endDate === 'string' ? b.endDate : '';
  const ms = Array.isArray(b.milestones) ? b.milestones : [];
  const out: { phase: ProjectPhase; items: string[] }[] = [];
  for (const phase of PROJECT_PHASES) {
    const items: string[] = [];
    for (const m of ms) {
      if (m?.phase !== phase || typeof m.name !== 'string' || !m.name.trim()) continue;
      const name = m.name.trim();
      const d = typeof m.date === 'string' ? m.date : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) items.push(lang === 'ar' ? `المرحلة "${name}" بدون تاريخ: اختر تاريخًا أو احذفها` : `Milestone "${name}" has no date: set one or remove it`);
      else if ((start && d < start) || (end && d > end))
        items.push(
          lang === 'ar'
            ? `المرحلة "${name}" تاريخها ${d} خارج تواريخ المشروع (${start} إلى ${end}): غيّر التاريخ أو احذفها`
            : `Milestone "${name}" is dated ${d}, outside the project dates (${start} to ${end}): change its date or remove it`,
        );
    }
    if (items.length) out.push({ phase, items });
  }
  return out;
}
