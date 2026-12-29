import { useState } from 'react';
import { CloudArrowUp, CloudCheck, CloudSlash } from '@phosphor-icons/react';
import type { Initiative, Priority, ProjectDetail, ProjectDraftData, SavedProjectDraft, Stakeholder } from '../../shared/types';
import { PRIORITIES } from '../../shared/types';
import { addDays } from '../../shared/dates';
import { PROJECT_PHASES } from '../../shared/phases';
import { STAGE_FIELDS, hasBeneficiaries, missingForCreation, riskEntries, splitPlan } from '../../shared/stageRequirements';
import type { PlanRow, RiskEntry, StageFieldKey } from '../../shared/stageRequirements';
import { api } from '../api';
import { useApp, useLoad, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import { deptName } from '../lib/format';
import { draftsChanged, dropBackup, readBackup, useProjectDraft } from '../lib/projectDraft';
import { STAGE_KEY, runningDepartment } from '../lib/projectPeople';
import { Dialog, Field } from './ui';
import { DateInput } from './DateInput';
import { SponsorSelect } from './SponsorSelect';
import { DepartmentsPicker } from './DepartmentsPicker';
import { StakeholderPicker, asStakeholder, stakeholderNames, stakeholdersFrom } from './StakeholderPicker';
import { SignoffPick } from './ClosureSignoff';
import { RiskRegister } from './RiskRegister';
import { WorkPlan } from './WorkPlan';
import { RunningDepartment } from './RunningDepartment';
import { LearnMore } from './Tour';
import { SearchSelect } from './SearchSelect';

// A project is created in six slides: who and when, then one slide per lifecycle stage with what that stage must
// state. A slide opens the next only when it is complete; the server checks the same rules. Execution carries the
// work plan (tasks and milestones); Monitoring & Control the company's target and the project manager's own.

/** What a project started from a plan project begins with: its name, its link, and what the workbook says. */
export interface ProjectPreset {
  initiativeId: number;
  /** The project manager the plan project was given to: the owner by default. */
  managerUserId?: number | null;
  name: string;
  description?: string | null;
  objective?: string | null;
  successTarget?: string | null;
  acceptanceCriteria?: string | null;
  /** Everything known about it, for the assistant to start from. */
  context?: string;
}

export function presetFrom(it: { id: number; name: string; outcome: string | null; outcomeKpi: string | null; target: string | null; completionCriteria: string | null; owner: string | null; baseline: string | null; startDate: string | null; targetCompletion: string | null; priority: string | null; type: string | null; managerUserId?: number | null }): ProjectPreset {
  const lines = [
    ['Plan project', it.name],
    ['Type', it.type],
    ['Owner', it.owner],
    ['Priority', it.priority],
    ['Expected outcome', it.outcome],
    ['Completion criteria', it.completionCriteria],
    ['Outcome KPI', it.outcomeKpi],
    ['Baseline', it.baseline],
    ['Target', it.target],
    ['Start', it.startDate],
    ['Target completion', it.targetCompletion],
  ].filter(([, v]) => v && String(v).trim()).map(([k, v]) => `${k}: ${v}`);
  return {
    initiativeId: it.id,
    managerUserId: it.managerUserId ?? null,
    name: it.name,
    description: it.outcome,
    objective: it.outcome,
    successTarget: it.target,
    acceptanceCriteria: it.completionCriteria,
    context: lines.join('\n'),
  };
}

/** A program the project is created in (from its page): its plan projects nobody has started yet. */
export interface ProgramTarget {
  id: number;
  name: string;
  initiatives: Initiative[];
}

const STARTERS = ['projects.start_plan', 'projects.edit_all', 'projects.create', 'projects.assign'] as const;

interface Props {
  onClose: () => void;
  onCreated: (id: number) => void;
  preset?: ProjectPreset;
  program?: ProgramTarget;
  onRequested?: () => void;
  resume?: SavedProjectDraft;
}

/** What the form can open with: a saved draft, or the copy kept on this device (which may have no draft yet). */
type Resume = Omit<SavedProjectDraft, 'id'> & { id: number | null };

const timeOf = (at: number, lang: string) => new Date(at).toLocaleTimeString(lang === 'ar' ? 'ar-KW-u-nu-latn' : 'en-GB', { hour: '2-digit', minute: '2-digit' });

export function NewProjectDialog(props: Props) {
  const { meta } = useApp();
  const { resume, preset, program } = props;
  // What did not reach the server last time, on this device.
  const [backup, setBackup] = useState(() => (meta.viewingAs ? null : readBackup(meta.me.id)));
  const [restored, setRestored] = useState<Resume | null>(() =>
    resume && backup && backup.draftId === resume.id && backup.at > Date.parse(resume.updatedAt) ? { ...resume, data: backup.data } : null,
  );
  // Offered on a new form of the same kind (the same program, the same plan project), never put in by itself.
  const offer =
    !resume && !restored && backup && (backup.data.programId ?? null) === (program?.id ?? null) && (!preset || backup.data.initiativeId === preset.initiativeId) ? backup : null;
  return (
    <NewProjectForm
      key={restored ? 'restored' : 'new'}
      {...props}
      resume={restored ?? resume}
      unsynced={!!restored}
      offer={offer && { name: offer.data.name, at: offer.at }}
      onRestore={() => offer && setRestored({ id: offer.draftId, data: offer.data, planProject: null, program: null, updatedAt: new Date(offer.at).toISOString() })}
      onDiscard={() => {
        dropBackup(meta.me.id);
        setBackup(null);
      }}
    />
  );
}

function NewProjectForm({
  onClose,
  onCreated,
  preset,
  program,
  onRequested,
  resume,
  unsynced,
  offer,
  onRestore,
  onDiscard,
}: Omit<Props, 'resume'> & { resume?: Resume; unsynced: boolean; offer: { name: string; at: number } | null; onRestore: () => void; onDiscard: () => void }) {
  const { meta, quarterId, canCreateIn, can, userCan } = useApp();
  const { t, lang } = useT();
  const toast = useToast();
  // A new project is accepted before it exists: under the plan by the program's manager, the portfolio's, then the
  // PMO; outside the plan by the PMO alone. Only the PMO's own is created at once (when no manager is to be asked:
  // the server says which it was).
  const asks = !can('projects.edit_all');
  // A project manager (no department to start projects in) starts one from a plan project nobody has started yet,
  // in any department, and runs it.
  const planOnly = !program && !meta.departments.some((d) => canCreateIn(d.id)) && can('projects.start_plan');
  const open = useLoad(() => (planOnly && !preset ? api.get<(Initiative & { portfolio: string; program: string })[]>('/api/transformation/open') : Promise.resolve([])), [planOnly, !!preset]);
  const kept = resume?.data;
  const [picked, setPicked] = useState<ProjectPreset | undefined>(kept ? (kept.initiativeId ? { initiativeId: kept.initiativeId, name: resume.planProject ?? kept.name } : undefined) : preset);
  // Only the departments this person may start a project in.
  const allowed = planOnly || program ? meta.departments : meta.departments.filter((d) => canCreateIn(d.id));
  const allowedIds = allowed.map((d) => d.id);
  // Whoever creates a project is its project manager unless they choose someone else (a plan project keeps the one
  // it was given to). Someone who may start a project but run none (the company owner, who changes nothing) names
  // one. The project's department is the project manager's.
  const runs = can('projects.edit_all') || can('projects.edit_own');
  const pmDefault = planOnly || program ? meta.me.id : (preset?.managerUserId ?? (runs ? meta.me.id : 0));
  const deptOfUser = (userId: number) => meta.users.find((u) => u.id === userId)?.departmentId ?? null;
  const deptFor = (managerId: number) => (managerId ? runningDepartment(deptOfUser(managerId), meta.me.departmentId, allowedIds) : 0);
  // A head of several departments says which of theirs it is.
  const headsSeveral = !planOnly && !program && !can('projects.edit_all') && !can('projects.assign') && allowed.length > 1;
  const quarter = meta.quarters.find((q) => q.id === quarterId);
  // A draft may name a department or a project manager that is no longer there to choose: the first slide opens and says so.
  const lostDept = !!kept?.departmentId && !allowedIds.includes(kept.departmentId);
  const lostOwner = !!kept?.managerId && !meta.users.some((u) => u.id === kept.managerId && u.active);
  const startManager = planOnly ? meta.me.id : kept?.managerId && !lostOwner ? kept.managerId : pmDefault;
  const [step, setStep] = useState(lostDept || lostOwner ? 0 : (kept?.step ?? 0));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: kept?.name ?? preset?.name ?? '',
    managerId: startManager,
    departmentId: kept?.departmentId && !lostDept ? kept.departmentId : deptFor(startManager),
    departmentIds: kept?.departmentIds ?? ([] as number[]),
    allDepartments: kept?.allDepartments ?? false,
    sponsor: kept?.sponsor ?? '',
    priority: kept?.priority ?? ('medium' as Priority),
    quarterId: kept ? kept.quarterId : (quarterId ?? null),
    description: kept?.description ?? preset?.description ?? '',
    startDate: kept ? kept.startDate : quarter && quarter.startsOn > meta.today ? quarter.startsOn : meta.today,
    endDate: kept ? kept.endDate : (quarter?.endsOn ?? addDays(meta.today, 60)),
  });
  const [stage, setStage] = useState<Record<StageFieldKey, string>>(
    Object.fromEntries(Object.values(STAGE_FIELDS).flatMap((fs) => fs.map((f) => [f.key, kept?.stage[f.key] ?? (preset as Record<string, unknown> | undefined)?.[f.key] ?? '']))) as Record<StageFieldKey, string>,
  );
  // Key stakeholders: people picked with what each is, and names with no account (an older draft).
  const [stake, setStake] = useState<{ team: Stakeholder[]; names: string[] }>(() => {
    const had = (kept?.team ?? []).map(asStakeholder);
    const written = stakeholdersFrom(kept?.stage.stakeholders ?? '', meta.users, had);
    return had.length ? { team: had, names: written.names } : written;
  });
  // Who signs the closure off: some of the key stakeholders picked above, and nobody else.
  const [signers, setSigners] = useState<number[]>(() => kept?.signoff ?? []);
  const signoff = signers.filter((id) => stake.team.some((m) => m.userId === id));
  // An older draft states a risk management strategy instead: it starts the register, so nothing typed is lost.
  const [risks, setRisks] = useState<RiskEntry[]>(() =>
    kept?.risks?.length ? kept.risks : kept?.stage.riskPlan?.trim() ? [{ title: kept.stage.riskPlan.trim().slice(0, 240), level: 'medium', action: '' }] : [],
  );
  // The work plan, and whether the project is a secret one (only its general timeline is shared outside it).
  const [plan, setPlan] = useState<PlanRow[]>(() => kept?.plan ?? []);
  const [secret, setSecret] = useState(kept?.secret ?? false);
  const stakeholders = stakeholderNames(stake.team, stake.names, (userId) => meta.users.find((u) => u.id === userId)?.name);

  const draftData: ProjectDraftData = {
    ...form,
    departmentId: form.departmentId || null,
    managerId: form.managerId || null,
    stage: { ...stage, stakeholders },
    team: stake.team,
    risks,
    plan,
    secret,
    signoff,
    initiativeId: picked?.initiativeId ?? null,
    programId: program?.id ?? null,
    step,
  };
  const draft = useProjectDraft(draftData, resume?.id ?? null, setError, { unsynced, hold: !!offer });
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const chooseManager = (managerId: number) => setForm((f) => ({ ...f, managerId, departmentId: deptFor(managerId) }));

  const choosePlan = (id: number) => {
    const it = (program?.initiatives ?? open.data ?? []).find((x) => x.id === id);
    const p = it ? presetFrom(it) : undefined;
    setPicked(p);
    if (!p) return;
    setForm((f) => ({ ...f, name: p.name, description: p.description ?? f.description }));
    setStage((s) => ({ ...s, ...Object.fromEntries(Object.keys(s).filter((k) => (p as unknown as Record<string, unknown>)[k]).map((k) => [k, (p as unknown as Record<string, string>)[k]])) }));
  };
  // The plan project of a draft may have been started by someone else since: another one is chosen.
  const pickList = program ? program.initiatives : planOnly && !preset ? open.data : null;
  const taken = !!resume && !!picked && !!pickList && !pickList.some((i) => i.id === picked.initiativeId);
  const takenOption = taken && <option value={picked.initiativeId}>{picked.name}</option>;
  const body = {
    ...form,
    ...stage,
    stakeholders,
    team: stake.team,
    risks: riskEntries(risks),
    ...splitPlan(plan, form.startDate, form.endDate, secret),
    secret,
    signoff,
    phases: [...PROJECT_PHASES],
    ...(picked ? { initiativeId: picked.initiativeId } : {}),
    ...(program ? { programId: program.id } : {}),
  };
  const missing = missingForCreation(body, lang === 'ar' ? 'ar' : 'en');
  const basicsOk =
    (!planOnly || !!picked) && !taken && form.name.trim().length > 0 && form.managerId > 0 && form.departmentId > 0 && hasBeneficiaries(form) && !!form.sponsor.trim() && !!form.startDate && !!form.endDate && form.endDate >= form.startDate;
  const phaseOf = (i: number) => PROJECT_PHASES[i - 1];
  const slideMissing = (i: number) => (i === 0 ? (basicsOk ? [] : [t('stageBasicsMissing')]) : missing.filter((m) => m.phase === phaseOf(i)).flatMap((m) => m.items));
  const labels = [t('basics'), ...PROJECT_PHASES.map((p) => t(`stage_${STAGE_KEY[p]}` as never))];
  const last = labels.length - 1;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const draftId = await draft.stop();
      const detail = await api.post<ProjectDetail | { requested: true; id: number; waitsFor: string | null }>('/api/projects', { ...body, ...(draftId ? { draftId } : {}) });
      if (!offer) dropBackup(meta.me.id);
      if ('requested' in detail) {
        // Not a project yet: it waits for whoever accepts it first.
        draftsChanged();
        toast(t('prSentTo', { who: detail.waitsFor ?? t('prPmo') }));
        (onRequested ?? onClose)();
        return;
      }
      if (draftId) draftsChanged();
      onCreated(detail.project.id);
    } catch (e) {
      draft.goOn();
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const here = slideMissing(step);
  const StateIcon = draft.status === 'local' ? CloudSlash : draft.status === 'saving' ? CloudArrowUp : CloudCheck;

  return (
    <Dialog
      title={program ? t('prNewIn', { name: program.name }) : t('newProject')}
      onClose={() => {
        if (draft.kept()) toast(t('draftKept'));
        onClose();
      }}
      unsaved={{ dirty: draft.dirty && !busy, label: form.name.trim() || t('newProject'), save: draft.save, discard: draft.discard }}
      width={800}
      footer={
        <>
          <LearnMore page="newproject" />
          <span className="np-foot-note">
            {(error || (here.length > 0 && step > 0)) && (
              <span className="field-error" role="alert">
                {error ?? `${t('stillNeeded')}: ${here.join(', ')}`}
              </span>
            )}
            {draft.status !== 'idle' && (
              <span className="draft-state" data-state={draft.status} role="status">
                <StateIcon size={14} aria-hidden />
                {draft.status === 'saving' ? t('draftSaving') : draft.status === 'local' ? t('draftLocalOnly') : t('draftAutoSaved', { time: timeOf(draft.savedAt ?? Date.now(), lang) })}
              </span>
            )}
          </span>
          <button className="btn" disabled={busy || draft.saving || !form.name.trim()} title={form.name.trim() ? undefined : t('draftNeedsName')} onClick={async () => (await draft.save()) && onClose()}>
            {t('draftSave')}
          </button>
          {step > 0 && (
            <button className="btn" onClick={() => setStep(step - 1)}>
              {t('back')}
            </button>
          )}
          {step < last ? (
            <button className="btn btn-primary" disabled={here.length > 0} onClick={() => setStep(step + 1)}>
              {t('next')}
            </button>
          ) : (
            <button className="btn btn-primary" disabled={missing.length > 0 || !basicsOk || busy || draft.saving} title={asks ? t(program || picked ? 'prApprovalHint' : 'prPmoHint') : undefined} onClick={create}>
              {asks ? t('prSend') : t('createProject')}
            </button>
          )}
        </>
      }
    >
      {offer && (
        <div className="np-restore" role="status">
          <span>{t('backupFound', { time: timeOf(offer.at, lang), name: offer.name || t('newProject') })}</span>
          <button type="button" className="btn btn-sm btn-primary" onClick={onRestore}>
            {t('backupRestore')}
          </button>
          <button type="button" className="btn btn-sm" onClick={onDiscard}>
            {t('backupDiscard')}
          </button>
        </div>
      )}
      {unsynced && <p className="np-restore">{t('backupRestored')}</p>}
      <ol className="stages" style={{ listStyle: 'none', padding: 0, margin: '0 0 22px', gridTemplateColumns: `repeat(${labels.length}, 1fr)` }}>
        {labels.map((l, i) => (
          <li key={l} className="stage" data-state={i < step ? 'past' : i === step ? 'current' : 'future'}>
            <i />
            {i + 1}. {l}
          </li>
        ))}
      </ol>

      {step === 0 && (
        <div className="form-grid">
          {(lostDept || lostOwner) && (
            <div className="field span-2" role="status">
              <em className="hint hint-warn">{t('draftCheckBasics')}</em>
            </div>
          )}
          {program && (
            <Field label={t('planProject')} hint={asks ? t('prApprovalHint') : undefined} warn={taken ? t('draftPlanTaken') : null} className="span-2">
              <select className="select" value={picked?.initiativeId ?? ''} onChange={(e) => (e.target.value ? choosePlan(Number(e.target.value)) : setPicked(undefined))}>
                <option value="">{t('planProgramOnly', { name: program.name })}</option>
                {takenOption}
                {program.initiatives.map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {planOnly && !preset && (
            <Field label={`${t('planPick')} *`} hint={open.data && !open.data.length ? t('planPickEmpty') : t('planPickHint')} warn={taken ? t('draftPlanTaken') : null} className="span-2">
              <select className="select" value={picked?.initiativeId ?? ''} onChange={(e) => choosePlan(Number(e.target.value))}>
                <option value="">{t('planPickNone')}</option>
                {takenOption}
                {(open.data ?? []).map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.name} · {it.program}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label={t('name')} className="span-2">
            <input className="input" value={form.name} onChange={(e) => set('name', e.target.value)} maxLength={160} />
          </Field>
          <Field label={t('manager')} className="np-manager" hint={planOnly ? t('ownerIsYou') : program ? t('prOwnerHint') : runs ? t('ownerPickHint') : undefined}>
            <SearchSelect people className="select" value={form.managerId || ''} disabled={planOnly} onChange={(e) => chooseManager(Number(e.target.value))}>
              {!form.managerId && <option value="">{t('np_chooseManager')}</option>}
              {meta.users
                // From a program: someone who can run it (a project manager, a department head, the PMO), or the program manager.
                .filter((u) => u.active && (!program || u.id === meta.me.id || meta.departments.some((d) => d.headUserId === u.id) || STARTERS.some((p) => userCan(u, p))))
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
            </SearchSelect>
          </Field>
          <Field label={t('sponsor')} className="np-sponsor" hint={t('np_sponsorHint')}>
            <SponsorSelect value={form.sponsor} onChange={(v) => set('sponsor', v)} />
          </Field>
          <RunningDepartment managerId={form.managerId} value={form.departmentId} allowed={allowed} choose={headsSeveral} onChange={(id) => set('departmentId', id)} />
          <div className="field span-2 np-departments">
            <span>{t('np_beneficiaries')} *</span>
            <DepartmentsPicker ids={form.departmentIds} all={form.allDepartments} onChange={(departmentIds, allDepartments) => setForm((f) => ({ ...f, departmentIds, allDepartments }))} />
            <em className="hint">
              {t('np_beneficiariesHint')} {t('np_beneficiariesSee')}
            </em>
          </div>
          <Field label={t('priority')}>
            <select className="select" value={form.priority} onChange={(e) => set('priority', e.target.value as Priority)}>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {t(`priority_${p}`)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('quarter')}>
            <select className="select" value={form.quarterId ?? ''} onChange={(e) => set('quarterId', e.target.value ? Number(e.target.value) : null)}>
              {meta.quarters.map((q) => (
                <option key={q.id} value={q.id}>
                  Q{q.q} {q.year}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('start')} className="np-start">
            <DateInput value={form.startDate} onChange={(e) => set('startDate', e.target.value)} />
          </Field>
          <Field label={t('finish')}>
            <DateInput value={form.endDate} min={form.startDate} onChange={(e) => set('endDate', e.target.value)} />
          </Field>
          <Field label={t('description')} className="span-2">
            <textarea className="textarea" value={form.description} onChange={(e) => set('description', e.target.value)} />
          </Field>
        </div>
      )}

      {step > 0 &&
        (() => {
          const phase = phaseOf(step);
          return (
            <div className="form-grid">
              <p className="muted span-2" style={{ margin: 0, fontSize: 13 }}>
                {t(`stageHint_${STAGE_KEY[phase]}` as never)}
              </p>
              {phase === 'Monitoring & Control' && (
                <div className="span-2 kpi-head">
                  <strong>{t('kpi_targets')}</strong>
                  <span className="muted">{t('kpi_targetsHint')}</span>
                </div>
              )}
              {STAGE_FIELDS[phase].map((f) => {
                const label = `${lang === 'ar' ? f.ar : f.en}${f.optional ? '' : ' *'}`;
                const hint = lang === 'ar' ? f.hintAr : f.hintEn;
                // Not a <label>: it holds several controls of its own.
                if (f.key === 'stakeholders')
                  return (
                    <div key={f.key} className="field span-2">
                      <span>{label}</span>
                      <em className="hint">{hint}</em>
                      <StakeholderPicker team={stake.team} names={stake.names} managerId={form.managerId} onChange={(team, names) => setStake({ team, names })} />
                    </div>
                  );
                // The two targets sit side by side: what the company requires, and what the project manager aims for.
                if (f.key === 'successTarget' || f.key === 'pmTarget')
                  return (
                    <Field key={f.key} label={label} hint={hint} className={`kpi-target kpi-${f.key === 'pmTarget' ? 'pm' : 'company'}`}>
                      <textarea className="textarea" rows={2} dir="auto" maxLength={2000} value={stage[f.key]} onChange={(e) => setStage({ ...stage, [f.key]: e.target.value })} />
                    </Field>
                  );
                return (
                  <Field key={f.key} label={label} hint={hint} className={f.number ? undefined : 'span-2'}>
                    {f.number ? (
                      <input className="input num" inputMode="decimal" value={stage[f.key]} onChange={(e) => setStage({ ...stage, [f.key]: e.target.value })} />
                    ) : (
                      <textarea className="textarea" dir="auto" value={stage[f.key]} onChange={(e) => setStage({ ...stage, [f.key]: e.target.value })} />
                    )}
                  </Field>
                );
              })}
              {phase === 'Planning' && (
                <div className="span-2">
                  <RiskRegister risks={risks} onChange={setRisks} />
                </div>
              )}
              {phase === 'Closure' && <SignoffPick people={stake.team.map((m) => m.userId)} value={signoff} onChange={setSigners} />}
              {phase === 'Execution' && (
                <div className="span-2">
                  <WorkPlan rows={plan} onChange={setPlan} secret={secret} onSecret={setSecret} startDate={form.startDate} endDate={form.endDate} departmentId={form.departmentId} />
                </div>
              )}
            </div>
          );
        })()}
    </Dialog>
  );
}
