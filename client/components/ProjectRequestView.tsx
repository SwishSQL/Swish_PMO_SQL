import { useState } from 'react';
import type { ReactNode } from 'react';
import { Check, Diamond, LockKey, X } from '@phosphor-icons/react';
import type { ProjectDraftData, ProjectRequest } from '../../shared/types';
import { PROJECT_PHASES } from '../../shared/phases';
import { STAGE_FIELDS, riskEntries } from '../../shared/stageRequirements';
import type { PlanRow } from '../../shared/stageRequirements';
import { api } from '../api';
import { useApp, useLoad } from '../lib/app';
import { useT } from '../lib/i18n';
import { useCalendar } from '../lib/calendar';
import { deptName, fmtDate, fmtNumber, teamRoleLabel } from '../lib/format';
import { STAGE_KEY } from '../lib/projectPeople';
import { Dialog, ErrorState, Person, Skeleton } from './ui';
import { stakeholdersFrom } from './StakeholderPicker';

// A new project is read in full before it is accepted or rejected: everything its form states, as it was sent, laid
// out stage by stage. Whoever it waits for decides from here; anyone else who follows it only reads.

const formUrl = (r: ProjectRequest) => (r.source === 'direct' ? `/api/project-requests/direct/${r.id}/form` : `/api/project-requests/${r.id}/form`);

export function ProjectRequestView({
  request: r,
  place,
  status,
  busy,
  onClose,
  onDecide,
}: {
  request: ProjectRequest;
  /** Where it sits in the plan, and what its row says of its state: the words of the list. */
  place: string;
  status: string;
  busy: boolean;
  onClose: () => void;
  /** Accepts it, or rejects it with a reason. */
  onDecide: (approve: boolean, note?: string) => void;
}) {
  const { meta } = useApp();
  const { t, lang } = useT();
  const cal = useCalendar();
  const load = useLoad(() => api.get<ProjectDraftData>(formUrl(r)), [r.source, r.id]);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const f = load.data;
  const user = (id: number | null | undefined) => (id ? meta.users.find((u) => u.id === id) : undefined);
  const days = (from: string, to: string) => (from && to && to >= from ? Math.max(1, cal.workdays(from, to)) : 0);

  const text = (v: string | null | undefined): ReactNode =>
    v && v.trim() ? (
      <span className="rv-text" dir="auto">
        {v.trim()}
      </span>
    ) : (
      <span className="muted">{t('rv_notStated')}</span>
    );
  const item = (label: string, value: ReactNode, wide = false, key?: string) => (
    <div key={key} className={`rv-item${wide ? ' rv-wide' : ''}`}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );

  const body = () => {
    if (!f) return null;
    const dept = meta.departments.find((d) => d.id === f.departmentId);
    const quarter = meta.quarters.find((q) => q.id === f.quarterId);
    const benefit = f.departmentIds.map((id) => meta.departments.find((d) => d.id === id)).filter((d) => !!d);
    const people = stakeholdersFrom(f.stage.stakeholders ?? '', meta.users, f.team);
    const risks = riskEntries(f.risks);
    const plan: PlanRow[] = [...(f.plan ?? [])].filter((p) => p.name.trim()).sort((a, b) => a.startDate.localeCompare(b.startDate) || Number(b.kind === 'milestone') - Number(a.kind === 'milestone'));
    const tasks = plan.filter((p) => p.kind === 'task');
    const span = days(f.startDate, f.endDate);
    return (
      <>
        <section className="rv-sec">
          <h3 className="rv-h">{t('basics')}</h3>
          <dl className="rv-grid">
            {item(t('manager'), <Person user={user(f.managerId)} />)}
            {item(t('sponsor'), text(f.sponsor))}
            {item(t('department'), dept ? deptName(dept, lang) : <span className="muted">{t('rv_notStated')}</span>)}
            {item(
              t('np_beneficiaries'),
              f.allDepartments ? (
                t('np_allDepts')
              ) : benefit.length ? (
                <span className="rv-tags">
                  {benefit.map((d) => (
                    <span key={d!.id} className="tag">
                      {deptName(d, lang)}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="muted">{t('rv_notStated')}</span>
              ),
            )}
            {item(t('priority'), t(`priority_${f.priority}`))}
            {item(t('quarter'), quarter ? <span className="num">{`Q${quarter.q} ${quarter.year}`}</span> : <span className="muted">{t('rv_notStated')}</span>)}
            {item(
              t('rv_dates'),
              f.startDate && f.endDate ? (
                <span className="num">
                  {fmtDate(f.startDate, lang, true)} – {fmtDate(f.endDate, lang, true)}
                  {span > 0 && <span className="muted"> · {t('rv_workdays', { n: span })}</span>}
                </span>
              ) : (
                <span className="muted">{t('rv_notStated')}</span>
              ),
              true,
            )}
            {f.secret &&
              item(
                t('wp_secret'),
                <span className="rv-secret">
                  <LockKey size={14} weight="fill" aria-hidden /> {t('wp_secretNote')}
                </span>,
                true,
              )}
            {item(t('description'), text(f.description), true)}
          </dl>
        </section>

        {PROJECT_PHASES.map((phase, i) => (
          <section key={phase} className="rv-sec">
            <h3 className="rv-h">
              <span className="rv-n num" aria-hidden>
                {i + 1}
              </span>
              {t(`stage_${STAGE_KEY[phase]}` as never)}
            </h3>
            <dl className="rv-grid">
              {STAGE_FIELDS[phase].map((sf) => {
                const label = lang === 'ar' ? sf.ar : sf.en;
                const v = f.stage[sf.key] ?? '';
                if (sf.key === 'stakeholders')
                  return (
                    <div key={sf.key} className="rv-item rv-wide">
                      <dt>{label}</dt>
                      <dd>
                        {people.team.length + people.names.length === 0 ? (
                          <span className="muted">{t('rv_nobody')}</span>
                        ) : (
                          <ul className="rv-people">
                            {people.team.map((m) => (
                              <li key={m.userId}>
                                <Person user={user(m.userId)} />
                                <span className="rv-tags">
                                  {m.roles.map((role) => (
                                    <span key={role} className="tag">
                                      {teamRoleLabel(role, lang)}
                                    </span>
                                  ))}
                                </span>
                              </li>
                            ))}
                            {people.names.map((name) => (
                              <li key={name}>
                                <Person name={name} />
                                <span className="rv-tags">
                                  <span className="tag">{t('np_noAccount')}</span>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </dd>
                    </div>
                  );
                if (sf.number) {
                  const n = Number(v);
                  return item(label, v.trim() ? <span className="num">{Number.isInteger(n) ? fmtNumber(n, lang) : v}</span> : <span className="muted">{t('rv_notStated')}</span>, false, sf.key);
                }
                // The two targets sit side by side, as in the form.
                return item(label, text(v), sf.key !== 'successTarget' && sf.key !== 'pmTarget', sf.key);
              })}
            </dl>

            {phase === 'Planning' && (
              <div className="rv-block">
                <h4 className="rv-sub">
                  {t('np_riskRegister')} <span className="muted num">{risks.length}</span>
                </h4>
                {risks.length === 0 ? (
                  <p className="muted rv-none">{t('rv_noRisks')}</p>
                ) : (
                  <div className="table-wrap">
                    <table className="table rv-table">
                      <thead>
                        <tr>
                          <th>{t('np_riskText')}</th>
                          <th>{t('np_riskLevel')}</th>
                          <th>{t('np_riskAction')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {risks.map((risk, n) => (
                          <tr key={n}>
                            <td dir="auto">{risk.title}</td>
                            <td>
                              <span className="tag rv-level" data-level={risk.level}>
                                {t(`level_${risk.level}`)}
                              </span>
                            </td>
                            <td dir="auto" className="rv-text">
                              {risk.action}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {phase === 'Execution' && (
              <div className="rv-block">
                <h4 className="rv-sub">
                  {t('wp_title')}
                  {plan.length > 0 && (
                    <span className="muted num rv-sum">
                      {t('wp_sum', { tasks: tasks.length, milestones: plan.length - tasks.length, days: tasks.reduce((sum, p) => sum + days(p.startDate, p.endDate), 0) })}
                    </span>
                  )}
                </h4>
                {plan.length === 0 ? (
                  <p className="muted rv-none">{t('rv_noPlan')}</p>
                ) : (
                  <div className="table-wrap">
                    <table className="table rv-table">
                      <thead>
                        <tr>
                          <th>{t('name')}</th>
                          <th>{t('start')}</th>
                          <th>{t('finish')}</th>
                          <th>{t('wp_duration')}</th>
                          <th>{t('owner')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plan.map((p, n) =>
                          p.kind === 'milestone' ? (
                            <tr key={n} className="rv-milestone">
                              <td dir="auto">
                                <Diamond size={12} weight="fill" aria-hidden /> {p.name}
                                <span className="sr-only"> ({t('wp_milestone')})</span>
                              </td>
                              <td className="num" colSpan={2}>
                                {fmtDate(p.startDate, lang, true)}
                              </td>
                              <td className="muted">{t('wp_milestone')}</td>
                              <td />
                            </tr>
                          ) : (
                            <tr key={n}>
                              <td dir="auto">{p.name}</td>
                              <td className="num">{fmtDate(p.startDate, lang, true)}</td>
                              <td className="num">{fmtDate(p.endDate, lang, true)}</td>
                              <td className="num">
                                {days(p.startDate, p.endDate)} {t('wp_days')}
                              </td>
                              <td>
                                <Person user={user(p.assigneeId)} />
                              </td>
                            </tr>
                          ),
                        )}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {phase === 'Closure' && (
              <div className="rv-block">
                <h4 className="rv-sub">{t('so_title')}</h4>
                {(f.signoff ?? []).length === 0 ? (
                  <p className="muted rv-none">{t('rv_nobody')}</p>
                ) : (
                  <ul className="rv-people rv-people-row">
                    {(f.signoff ?? []).map((id) => (
                      <li key={id}>
                        <Person user={user(id)} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>
        ))}
      </>
    );
  };

  return (
    <Dialog
      title={<span dir="auto">{r.name}</span>}
      onClose={onClose}
      width={900}
      footer={
        rejecting ? (
          <>
            <input className="input rv-reason" autoFocus placeholder={t('prRejectReason')} aria-label={t('prRejectReason')} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} />
            <button className="btn" onClick={() => (setRejecting(false), setReason(''))}>
              {t('cancel')}
            </button>
            <button className="btn btn-danger" disabled={busy || reason.trim().length < 3} onClick={() => onDecide(false, reason)}>
              {t('prReject')}
            </button>
          </>
        ) : (
          <>
            <button className="btn" style={r.mine ? { marginInlineEnd: 'auto' } : undefined} onClick={onClose}>
              {t('close')}
            </button>
            {r.mine && (
              <>
                {!r.onBehalf && (
                  <button className="btn" disabled={busy} onClick={() => setRejecting(true)}>
                    <X size={15} aria-hidden /> {t('prReject')}
                  </button>
                )}
                <button className="btn btn-primary" disabled={busy || !f} title={r.onBehalf ? t('ob_hint', { name: r.waitsFor ?? '' }) : undefined} onClick={() => onDecide(true)}>
                  <Check size={15} aria-hidden /> {r.onBehalf ? t('ob_approve') : t('prApprove')}
                </button>
              </>
            )}
          </>
        )
      }
    >
      <div className="rv">
        <header className="rv-top" data-status={r.status}>
          <div className="rv-top-line">
            <span className={`tag${r.status === 'rejected' ? ' tag-bad' : r.status === 'approved' ? ' tag-ok' : ''}`}>{status}</span>
            <span dir="auto">{place}</span>
          </div>
          <div className="rv-top-line muted">
            {t('prBy', { name: r.requestedByName, date: fmtDate(r.createdAt.slice(0, 10), lang, true) })}
            {r.note && r.status !== 'pending' ? ` · ${r.decidedByName ? `${r.decidedByName}: ` : ''}${r.note}` : ''}
          </div>
          {r.steps.length > 0 && (
            <ol className="pr-steps" aria-label={t('prWay')}>
              {r.steps.map((st) => (
                <li key={st.step} data-state={st.state} aria-current={st.state === 'now' ? 'step' : undefined}>
                  <span className="pr-dot" aria-hidden>
                    {st.state === 'done' && <Check size={10} weight="bold" />}
                  </span>
                  <span>
                    {t(`prStep_${st.step}`)}
                    {st.name ? <span className="pr-step-name" dir="auto"> · {st.name}</span> : null}
                    {st.onBehalfOf ? <span className="pr-step-name"> ({t('ob_for', { name: st.onBehalfOf })})</span> : null}
                  </span>
                  <span className="sr-only">: {t(`prState_${st.state}`)}</span>
                </li>
              ))}
            </ol>
          )}
        </header>
        {load.error ? (
          <ErrorState message={load.error} onRetry={load.reload} />
        ) : !f ? (
          <div className="rv-loading" aria-busy="true">
            <Skeleton h={18} w="40%" />
            <Skeleton h={64} />
            <Skeleton h={18} w="30%" />
            <Skeleton h={120} />
          </div>
        ) : (
          body()
        )}
      </div>
    </Dialog>
  );
}
