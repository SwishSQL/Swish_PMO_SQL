import { PROJECT_PHASES } from './phases';
import type { ProjectPhase } from './phases';

// What a new project must state before it can be created: the same rules for the form, the server and the AI
// assistant. The basics name the departments that receive the outcome; each stage has its fields; Planning has the
// Risk Register, with at least one risk. Milestones are planned after creation, in the Plan tab. (The server still
// takes milestones sent with a new project, from an import or an older request; see milestoneDateProblems.)

export type StageFieldKey =
  | 'objective'
  | 'problemStatement'
  | 'scope'
  | 'stakeholders'
  | 'businessCase'
  | 'budget'
  | 'resources'
  | 'deliverables'
  | 'successMetric'
  | 'successTarget'
  | 'acceptanceCriteria';

export interface StageField {
  key: StageFieldKey;
  en: string;
  ar: string;
  hintEn: string;
  hintAr: string;
  number?: boolean;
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
    { key: 'successMetric', en: 'KPIs', ar: 'مؤشرات الأداء', hintEn: 'How progress and success are measured.', hintAr: 'كيف يُقاس التقدم والنجاح.' },
    { key: 'successTarget', en: 'KPI targets', ar: 'مستهدفات المؤشرات', hintEn: 'The value each KPI must reach.', hintAr: 'القيمة المستهدفة لكل مؤشر.' },
  ],
  Closure: [
    { key: 'acceptanceCriteria', en: 'Acceptance and sign-off', ar: 'معايير القبول والاعتماد', hintEn: 'What must be true to accept the project, and who signs it off.', hintAr: 'شروط قبول المشروع، ومن يعتمده.' },
  ],
};

export const STAGE_FIELD_KEYS = Object.values(STAGE_FIELDS).flatMap((fs) => fs.map((f) => f.key));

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

// ---- What is missing ----------------------------------------------------------

export interface NewProjectInput {
  startDate?: unknown;
  endDate?: unknown;
  milestones?: { name?: unknown; date?: unknown; phase?: unknown }[];
  [key: string]: unknown;
}

const filled = (v: unknown, number?: boolean) =>
  number ? v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0 : typeof v === 'string' && v.trim().length >= 3;

/** Whether the departments that receive the outcome are named: one, several, or all of them. */
export function hasBeneficiaries(b: { allDepartments?: unknown; departmentIds?: unknown }): boolean {
  return b.allDepartments === true || (Array.isArray(b.departmentIds) && b.departmentIds.length > 0);
}

/**
 * What is still missing, stage by stage, in the language asked for; empty when the project may be created.
 * legacy: a request made before the Risk Register, which states a risk management strategy instead.
 */
export function missingForCreation(b: NewProjectInput, lang: 'en' | 'ar' = 'en', legacy = false): { phase: ProjectPhase; items: string[] }[] {
  const out: { phase: ProjectPhase; items: string[] }[] = [];
  for (const phase of PROJECT_PHASES) {
    const items = STAGE_FIELDS[phase].filter((f) => !filled(b[f.key], f.number)).map((f) => (lang === 'ar' ? f.ar : f.en));
    if (phase === 'Planning') {
      if (!legacy) items.push(...riskProblems(b.risks, lang));
      else if (!filled(b.riskPlan)) items.push(RISK_PLAN_FIELD[lang]);
    }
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
