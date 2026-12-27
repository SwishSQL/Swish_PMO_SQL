import { useEffect, useRef, useState } from 'react';
import { CloudCheck, CloudSlash, PaperPlaneRight, Sparkle, Warning } from '@phosphor-icons/react';
import type { DraftAnswer, ProjectDetail, ProjectDraft, Stakeholder } from '../../shared/types';
import { PRIORITIES } from '../../shared/types';
import { api } from '../api';
import { useApp, useToast } from '../lib/app';
import { useT } from '../lib/i18n';
import { draftsChanged, dropBackup, readBackup, useProjectDraft } from '../lib/projectDraft';
import { runningDepartment } from '../lib/projectPeople';
import { confirmLeave } from '../lib/unsaved';
import { STAGE_KEY } from '../lib/projectPeople';
import { Dialog, Field } from './ui';
import { PROJECT_PHASES } from '../../shared/phases';
import { STAGE_FIELDS, STAGE_FIELD_KEYS, hasBeneficiaries, missingForCreation, riskEntries, splitPlan } from '../../shared/stageRequirements';
import { DateInput } from './DateInput';
import type { ProjectPreset } from './NewProject';
import { SponsorSelect } from './SponsorSelect';
import { DepartmentsPicker } from './DepartmentsPicker';
import { StakeholderPicker, stakeholderNames, stakeholdersFrom } from './StakeholderPicker';
import { RiskRegister } from './RiskRegister';
import { WorkPlan } from './WorkPlan';
import { SignoffPick } from './ClosureSignoff';
import { RunningDepartment } from './RunningDepartment';
import { SearchSelect } from './SearchSelect';

interface Turn {
  role: 'user' | 'assistant';
  content: string;
  /** The assistant's questions about what is still missing, shown as a list under its reply. */
  questions?: string[];
}

const EMPTY: ProjectDraft = {
  name: '',
  departmentId: 0,
  departmentIds: [],
  allDepartments: false,
  ownerId: 0,
  sponsor: '',
  priority: 'medium',
  objective: '',
  scope: '',
  problemStatement: '',
  stakeholders: '',
  businessCase: '',
  budget: '',
  resources: '',
  risks: [],
  deliverables: '',
  successMetric: '',
  successTarget: '',
  pmTarget: '',
  plan: [],
  secret: false,
  acceptanceCriteria: '',
  startDate: '',
  endDate: '',
  phases: [...PROJECT_PHASES],
};

/**
 * Starting a project by chatting: the person says what it is, the assistant fills in a draft beside the chat
 * (name, project manager, beneficiaries, dates, risks), and every field stays editable. Nothing exists until the person
 * presses Create, which goes through the normal creation with the normal rules.
 */
export function AiProjectDialog({ onClose, onCreated, preset }: { onClose: () => void; onCreated: (id: number) => void; preset?: ProjectPreset }) {
  const { meta, quarterId, canCreateIn, can } = useApp();
  const { t, lang } = useT();
  const toast = useToast();
  // A project manager starts a plan project in any department, and runs it.
  const planOnly = !meta.departments.some((d) => canCreateIn(d.id)) && can('projects.start_plan');
  const allowed = planOnly ? meta.departments : meta.departments.filter((d) => canCreateIn(d.id));
  const runs = can('projects.edit_all') || can('projects.edit_own');
  const allowedIds = allowed.map((d) => d.id);
  const headsSeveral = !planOnly && !can('projects.edit_all') && !can('projects.assign') && allowed.length > 1;
  const deptFor = (managerId: number) =>
    managerId ? runningDepartment(meta.users.find((u) => u.id === managerId)?.departmentId, meta.me.departmentId, allowedIds) : 0;
  const nameOf = (userId: number) => meta.users.find((u) => u.id === userId)?.name;
  const [turns, setTurns] = useState<Turn[]>([]);
  // Whoever creates a project is its project manager unless they name someone else (a plan project keeps the one
  // it was given to). Someone who may start a project but run none names one.
  const [draft, setDraft] = useState<ProjectDraft>(() => {
    const ownerId = planOnly ? meta.me.id : (preset?.managerUserId ?? (runs ? meta.me.id : 0));
    const mine = { ...EMPTY, ownerId, departmentId: deptFor(ownerId) };
    return preset
      ? {
          ...mine,
          name: preset.name,
          objective: preset.objective ?? '',
          successMetric: preset.successMetric ?? '',
          successTarget: preset.successTarget ?? '',
          acceptanceCriteria: preset.acceptanceCriteria ?? '',
        }
      : mine;
  });
  // Key stakeholders: people picked with what each is, and names with no account.
  const [stake, setStake] = useState<{ team: Stakeholder[]; names: string[] }>({ team: [], names: [] });
  const stakeholders = stakeholderNames(stake.team, stake.names, nameOf);
  // Who signs the closure off: some of the key stakeholders picked, and nobody else.
  const [signers, setSigners] = useState<number[]>([]);
  const signoff = signers.filter((id) => stake.team.some((m) => m.userId === id));
  // An earlier copy kept on this device is the form's to offer back: this is not to write over it.
  const [heldCopy] = useState(() => !!readBackup(meta.me.id));
  const [assumptions, setAssumptions] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Saved on its own as it takes shape; it opens again in the form: the project as drafted, without the chat.
  const later = useProjectDraft(
    {
      name: draft.name,
      departmentId: draft.departmentId || null,
      departmentIds: draft.departmentIds,
      allDepartments: draft.allDepartments,
      team: stake.team,
      risks: draft.risks,
      managerId: draft.ownerId || null,
      sponsor: draft.sponsor,
      priority: draft.priority,
      quarterId: quarterId ?? null,
      description: '',
      startDate: draft.startDate,
      endDate: draft.endDate,
      stage: { ...Object.fromEntries(STAGE_FIELD_KEYS.map((k) => [k, draft[k] ?? ''])), stakeholders },
      plan: draft.plan ?? [],
      secret: !!draft.secret,
      signoff,
      initiativeId: preset?.initiativeId ?? null,
      programId: null,
      step: 0,
    },
    null,
    setError,
    { hold: heldCopy },
  );
  const logRef = useRef<HTMLDivElement>(null);
  // Seconds waited on the current answer, shown in the chat so the wait is never a silent spinner.
  const [waited, setWaited] = useState(0);
  useEffect(() => {
    if (!busy) return;
    setWaited(0);
    const timer = window.setInterval(() => setWaited((w) => w + 1), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);
  const set = <K extends keyof ProjectDraft>(k: K, v: ProjectDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: 'smooth' });
  }, [turns.length, busy]);

  const send = async (said: string) => {
    const content = said.trim();
    if (!content || busy) return;
    const next: Turn[] = [...turns, { role: 'user', content }];
    setTurns(next);
    setText('');
    setBusy(true);
    setError(null);
    try {
      // The draft as it stands now goes along, so the person's own edits are respected.
      // The questions travel back inside the assistant's turn, so it remembers what it already asked.
      const messages = next.map((m) => ({
        role: m.role,
        content: m.questions?.length ? [m.content, ...m.questions.map((q) => `- ${q}`)].join('\n') : m.content,
      }));
      const a = await api.post<DraftAnswer>('/api/ai/project-draft', { messages, draft: { ...draft, stakeholders } });
      // What was filled in for them stays unless the assistant was told otherwise; the department follows the manager.
      const ownerId = planOnly ? meta.me.id : a.draft.ownerId || draft.ownerId;
      // The work plan, the secret mark and the project manager's own target are the person's: the assistant leaves them.
      setDraft((d) => ({ ...a.draft, plan: d.plan, secret: d.secret, pmTarget: d.pmTarget, ownerId, departmentId: ownerId === draft.ownerId && draft.departmentId ? draft.departmentId : deptFor(ownerId) }));
      setStake((had) => stakeholdersFrom(a.draft.stakeholders, meta.users, had.team));
      setAssumptions(a.assumptions);
      if (a.reply || a.questions.length) setTurns((tt) => [...tt, { role: 'assistant', content: a.reply || t('aiNeedMore'), questions: a.questions }]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // From a plan project: the assistant is told what the workbook says, once, and drafts from there.
  const seeded = useRef(false);
  useEffect(() => {
    if (!preset || seeded.current) return;
    seeded.current = true;
    void send(`${t('aiFromPlan', { name: preset.name })}\n\n${preset.context ?? ''}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const datesOk = Boolean(draft.startDate && draft.endDate && draft.endDate >= draft.startDate);
  // What a complete project still lacks, by the same rules as the server, so nothing is missed even if the
  // assistant forgets to ask; Create opens only when nothing is.
  const planned = splitPlan(draft.plan, draft.startDate, draft.endDate, !!draft.secret);
  const stageMissing = missingForCreation({ ...draft, ...planned, stakeholders, signoff }, lang === 'ar' ? 'ar' : 'en');
  const stillNeeded = [
    !draft.name.trim() && t('name'),
    !draft.ownerId && t('manager'),
    draft.ownerId > 0 && !draft.departmentId && t('np_runDept'),
    !hasBeneficiaries(draft) && t('np_beneficiaries'),
    !datesOk && `${t('start')} / ${t('finish')}`,
    !draft.sponsor.trim() && t('sponsor'),
    ...stageMissing.map((m) => `${t(`stage_${STAGE_KEY[m.phase]}` as never)}: ${m.items.join(', ')}`),
  ].filter(Boolean) as string[];

  const close = () => {
    if (later.kept()) toast(t('draftKept'));
    onClose();
  };

  const create = async () => {
    setCreating(true);
    setError(null);
    try {
      const draftId = await later.stop();
      const detail = await api.post<ProjectDetail>('/api/projects', {
        ...draft,
        ...planned,
        secret: !!draft.secret,
        signoff,
        stakeholders,
        team: stake.team,
        risks: riskEntries(draft.risks),
        // The draft calls the project manager ownerId; the normal creation calls it managerId.
        managerId: draft.ownerId,
        quarterId: quarterId ?? null,
        ...(preset ? { initiativeId: preset.initiativeId } : {}),
        ...(draftId ? { draftId } : {}),
      });
      if (!heldCopy) dropBackup(meta.me.id);
      if (draftId) draftsChanged();
      onCreated(detail.project.id);
    } catch (e) {
      later.goOn();
      setError((e as Error).message);
      setCreating(false);
    }
  };

  const examples = [t('aiExample1'), t('aiExample2'), t('aiExample3')];
  const started = turns.length > 0;

  return (
    <Dialog
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Sparkle size={20} weight="fill" aria-hidden /> {t('aiTitle')}
        </span>
      }
      onClose={close}
      unsaved={{ dirty: (later.dirty || !!text.trim()) && !creating, label: draft.name.trim() || t('aiTitle'), save: later.save, discard: later.discard }}
      width={1080}
      footer={
        <>
          <span className="np-foot-note">
            {error && (
              <span className="field-error" role="alert">
                {error}
              </span>
            )}
            {(later.status === 'saved' || later.status === 'local') && (
              <span className="draft-state" data-state={later.status} role="status">
                {later.status === 'local' ? <CloudSlash size={14} aria-hidden /> : <CloudCheck size={14} aria-hidden />}
                {later.status === 'local' ? t('draftLocalOnly') : t('draftAutoSaved', { time: new Date(later.savedAt ?? Date.now()).toLocaleTimeString(lang === 'ar' ? 'ar-KW-u-nu-latn' : 'en-GB', { hour: '2-digit', minute: '2-digit' }) })}
              </span>
            )}
          </span>
          <button className="btn" onClick={async () => (await confirmLeave()) && close()}>
            {t('cancel')}
          </button>
          <button className="btn" disabled={busy || creating || later.saving || !draft.name.trim()} title={draft.name.trim() ? undefined : t('draftNeedsName')} onClick={async () => (await later.save()) && onClose()}>
            {t('draftSave')}
          </button>
          <button className="btn btn-primary" disabled={stillNeeded.length > 0 || creating || busy || later.saving} onClick={create}>
            {t('aiCreateProject')}
          </button>
        </>
      }
    >
      <div className="ai-grid">
        <section className="ai-chat" aria-label={t('aiChat')}>
          <div className="ai-log" ref={logRef} aria-live="polite">
            {!started && (
              <div className="ai-intro">
                <p>{t('aiIntro')}</p>
                <div className="ai-examples">
                  {examples.map((x) => (
                    <button key={x} className="chip" onClick={() => setText(x)}>
                      {x}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {turns.map((m, i) => (
              <div key={i} className={`ai-msg ${m.role}`} dir="auto">
                {/* A pasted plan can be pages long: the chat shows its start, the assistant read all of it. */}
                {m.role === 'user' && m.content.length > 600 ? `${m.content.slice(0, 400).trim()}…
(${t('aiPasted', { n: m.content.length })})` : m.content}
                {m.questions && m.questions.length > 0 && (
                  <ol className="ai-questions">
                    {m.questions.map((q, j) => (
                      <li key={j}>{q}</li>
                    ))}
                  </ol>
                )}
              </div>
            ))}
            {busy && (
              <div className="ai-msg assistant ai-busy">
                {t('aiThinking')} <span className="num">{waited > 0 ? `${waited}s` : ''}</span>
              </div>
            )}
          </div>
          <form
            className="ai-input"
            onSubmit={(e) => {
              e.preventDefault();
              send(text);
            }}
          >
            <textarea
              className="input"
              rows={2}
              value={text}
              dir="auto"
              placeholder={started ? t('aiFollowUp') : t('aiPlaceholder')}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  send(text);
                }
              }}
              aria-label={t('aiChat')}
            />
            <button className="btn btn-primary btn-icon" type="submit" disabled={busy || !text.trim()} aria-label={t('aiSend')} title={t('aiSend')}>
              <PaperPlaneRight size={18} weight="fill" style={{ transform: lang === 'ar' ? 'scaleX(-1)' : undefined }} />
            </button>
          </form>
        </section>

        <section className="ai-draft" aria-label={t('aiDraft')}>
          <div className="ai-draft-head">
            <strong>{t('aiDraft')}</strong>
            <span className="muted">{t('aiReviewHint')}</span>
          </div>
          {started && (
            <div className={`ai-needed ${stillNeeded.length ? '' : 'done'}`} role="status">
              {stillNeeded.length ? (
                <>
                  <strong>{t('aiStillNeeded')}</strong> {stillNeeded.join(' · ')}
                </>
              ) : (
                <strong>{t('aiComplete')}</strong>
              )}
            </div>
          )}
          {assumptions.length > 0 && (
            <ul className="ai-assumptions">
              {assumptions.map((a, i) => (
                <li key={i}>
                  <Warning size={14} aria-hidden /> <span dir="auto">{a}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="form-grid">
            <Field label={t('name')} className="span-2">
              <input className="input" value={draft.name} onChange={(e) => set('name', e.target.value)} maxLength={160} dir="auto" />
            </Field>
            <Field label={t('manager')} hint={planOnly ? t('ownerIsYou') : runs ? t('aiOwnerHint') : undefined}>
              <SearchSelect
                people
                className="select"
                value={draft.ownerId || ''}
                disabled={planOnly}
                onChange={(e) => setDraft((d) => ({ ...d, ownerId: Number(e.target.value), departmentId: deptFor(Number(e.target.value)) }))}
              >
                {!draft.ownerId && <option value="">{t('np_chooseManager')}</option>}
                {meta.users
                  .filter((u) => u.active)
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
              </SearchSelect>
            </Field>
            <Field label={t('sponsor')} hint={t('np_sponsorHint')}>
              <SponsorSelect value={draft.sponsor} onChange={(v) => set('sponsor', v)} />
            </Field>
            <RunningDepartment managerId={draft.ownerId} value={draft.departmentId} allowed={allowed} choose={headsSeveral} onChange={(id) => set('departmentId', id)} />
            <div className="field span-2">
              <span>{t('np_beneficiaries')} *</span>
              <DepartmentsPicker ids={draft.departmentIds} all={draft.allDepartments} onChange={(departmentIds, allDepartments) => setDraft((d) => ({ ...d, departmentIds, allDepartments }))} />
              <em className="hint">
                {t('np_beneficiariesHint')} {t('np_beneficiariesSee')}
              </em>
            </div>
            <Field label={t('start')}>
              <DateInput className="input" value={draft.startDate} onChange={(e) => set('startDate', e.target.value)} />
            </Field>
            <Field label={t('finish')} warn={draft.startDate && draft.endDate && draft.endDate < draft.startDate ? t('aiEndBeforeStart') : null}>
              <DateInput className="input" value={draft.endDate} min={draft.startDate || undefined} onChange={(e) => set('endDate', e.target.value)} />
            </Field>
            <Field label={t('priority')}>
              <select className="select" value={draft.priority} onChange={(e) => set('priority', e.target.value as ProjectDraft['priority'])}>
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {t(`priority_${p}`)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('objective')} className="span-2">
              <textarea className="input" rows={2} value={draft.objective} onChange={(e) => set('objective', e.target.value)} dir="auto" />
            </Field>
          </div>

          <div className="form-grid" style={{ marginTop: 14 }}>
            {PROJECT_PHASES.map((phase) => (
              <div key={phase} className="span-2" style={{ display: 'grid', gap: 10 }}>
                <strong style={{ fontSize: 13 }}>{t(`stage_${STAGE_KEY[phase]}` as never)}</strong>
                {STAGE_FIELDS[phase].map((f) => {
                  const label = `${lang === 'ar' ? f.ar : f.en}${f.optional ? '' : ' *'}`;
                  // Not a <label>: it holds several controls of its own.
                  if (f.key === 'stakeholders')
                    return (
                      <div key={f.key} className="field">
                        <span>{label}</span>
                        <StakeholderPicker team={stake.team} names={stake.names} managerId={draft.ownerId} onChange={(team, names) => setStake({ team, names })} />
                      </div>
                    );
                  return (
                    <Field key={f.key} label={label}>
                      {f.number ? (
                        <input className="input num" inputMode="decimal" value={draft[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value)} />
                      ) : (
                        <textarea className="input" rows={2} dir="auto" value={draft[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value)} />
                      )}
                    </Field>
                  );
                })}
                {phase === 'Planning' && <RiskRegister risks={draft.risks} onChange={(risks) => set('risks', risks)} />}
                {phase === 'Closure' && <SignoffPick people={stake.team.map((m) => m.userId)} value={signoff} onChange={setSigners} />}
                {phase === 'Execution' && (
                  <WorkPlan rows={draft.plan ?? []} onChange={(plan) => set('plan', plan)} secret={!!draft.secret} onSecret={(v) => set('secret', v)} startDate={draft.startDate} endDate={draft.endDate} departmentId={draft.departmentId} />
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
    </Dialog>
  );
}
