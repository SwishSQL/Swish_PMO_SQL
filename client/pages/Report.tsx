import { useState } from 'react';
import { Printer } from '@phosphor-icons/react';
import type { Health, ProjectSummary } from '../../shared/types';
import { addDays } from '../../shared/dates';
import { expectedProgress } from '../../shared/schedule';
import { planHealth } from '../../shared/planStatus';
import { api } from '../api';
import { useApp, useLoad } from '../lib/app';
import { useT } from '../lib/i18n';
import type { Key } from '../lib/i18n';
import { deptName, fmtDate, projectName, timeAway } from '../lib/format';
import { deptColor, ErrorState, HealthIcon, PageSkeleton, Person } from '../components/ui';
import { DateRange, inRange } from '../components/DateRange';
import type { Range } from '../components/DateRange';
import { stagger } from '../lib/motion';
import { LearnMore } from '../components/Tour';

// The executive report, for the chief executive and the board: the big picture of the projects over a chosen period
// (this quarter unless changed), in two to three printed pages. How many projects are active and where they stand,
// how many closed, which departments carry them, who is responsible for each, and which are delayed. No milestone,
// task or weekly detail: that lives in the project pages, the stand-up and the milestones page.

/** The statuses of an active project, in reading order, then Closed. */
const STATUS: Health[] = ['on_track', 'at_risk', 'off_track', 'not_started'];
const ALL: Health[] = [...STATUS, 'done'];
/** Delayed first: the order a reader looks for trouble in. */
const WORST: Health[] = ['off_track', 'at_risk', 'on_track', 'not_started', 'done'];
const COLOR: Record<Health, string> = {
  on_track: 'var(--ok)',
  at_risk: 'var(--warn)',
  off_track: 'var(--bad)',
  not_started: 'var(--line-strong)',
  done: 'var(--ink-2)',
};
const LABEL: Record<Health, Key> = {
  on_track: 'health_on_track',
  at_risk: 'health_at_risk',
  off_track: 'health_off_track',
  not_started: 'health_not_started',
  done: 'rep_closed',
};
const COUNT: Record<Health, Key> = {
  on_track: 'cat_onTrack',
  at_risk: 'cat_atRisk',
  off_track: 'cat_delayed',
  not_started: 'rep_nNotStarted',
  done: 'rep_nClosed',
};

function thisQuarter(today: string): Range {
  const m = Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1;
  const from = `${today.slice(0, 4)}-${String(m).padStart(2, '0')}-01`;
  const end = new Date(`${from}T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 3);
  return { from, to: addDays(end.toISOString().slice(0, 10), -1) };
}

const mean = (xs: number[]) => Math.round(xs.reduce((s, x) => s + x, 0) / xs.length);

export function Report() {
  const { meta, user } = useApp();
  const { t, lang } = useT();
  const today = meta.today;
  const [range, setRange] = useState<Range>(() => thisQuarter(today));
  const { data: all, error, reload } = useLoad(() => api.get<ProjectSummary[]>('/api/projects?quarter='), []);

  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!all) return <PageSkeleton />;

  // Active: every open project that has started, or starts, by the end of the period. Closed: closed inside it, on
  // the day its closure was approved (its planned finish for an older one with no such day recorded).
  const active = all.filter((p) => p.health !== 'done' && (!range.to || p.startDate <= range.to));
  const closedDay = (p: ProjectSummary) => p.closedOn ?? p.endDate;
  const closed = all.filter((p) => p.health === 'done' && inRange(closedDay(p), range)).sort((a, b) => closedDay(b).localeCompare(closedDay(a)) || a.code.localeCompare(b.code));
  const count = (h: Health, list: ProjectSummary[] = active) => list.filter((p) => p.health === h).length;
  const share = (n: number) => (active.length ? Math.round((n / active.length) * 100) : 0);
  const expectedOf = (p: ProjectSummary) => expectedProgress(p.startDate, p.endDate, today);

  const bars = ALL.map((h) => ({ h, n: h === 'done' ? closed.length : count(h) }));
  const peak = Math.max(1, ...bars.map((b) => b.n));

  const depts = meta.departments
    .map((d) => {
      const live = active.filter((p) => p.departmentId === d.id);
      const done = closed.filter((p) => p.departmentId === d.id);
      return {
        d,
        live,
        done,
        total: live.length + done.length,
        progress: live.length ? mean(live.map((p) => p.progress)) : null,
        expected: live.length ? mean(live.map(expectedOf)) : null,
        status: live.length ? planHealth(live.map((p) => p.health)) : ('done' as Health),
        parts: ALL.map((h) => ({ h, n: h === 'done' ? done.length : count(h, live) })).filter((x) => x.n > 0),
      };
    })
    .filter((x) => x.total > 0)
    .sort((a, b) => b.total - a.total || a.d.name.localeCompare(b.d.name));
  const deptPeak = Math.max(1, ...depts.map((x) => x.total));

  // Who is responsible for what: the active projects under the person who runs them.
  const byOwner = new Map<string, { id: number | null; name: string | null; items: ProjectSummary[] }>();
  for (const p of active) {
    const name = p.managerName?.trim() || null;
    const key = p.managerId ? `u${p.managerId}` : name ? `n${name.toLowerCase()}` : '';
    const o = byOwner.get(key) ?? { id: p.managerId, name, items: [] };
    o.items.push(p);
    byOwner.set(key, o);
  }
  const ownerName = (o: { id: number | null; name: string | null }) => user(o.id ?? undefined)?.name ?? o.name ?? '';
  const owners = [...byOwner.entries()]
    .map(([key, o]) => ({ key, ...o, items: [...o.items].sort((a, b) => WORST.indexOf(a.health) - WORST.indexOf(b.health) || a.code.localeCompare(b.code)) }))
    .sort((a, b) => Number(a.key === '') - Number(b.key === '') || b.items.length - a.items.length || ownerName(a).localeCompare(ownerName(b)));

  const delayed = active
    .filter((p) => p.health === 'off_track')
    .sort((a, b) => expectedOf(b) - b.progress - (expectedOf(a) - a.progress) || a.code.localeCompare(b.code));

  const first = [...active, ...closed].map((p) => p.startDate).sort()[0] ?? today;
  const periodLabel = range.from || range.to ? `${fmtDate(range.from || first, lang, true)} – ${fmtDate(range.to || today, lang, true)}` : t('rep_periodAll');
  const dept = (p: ProjectSummary) => meta.departments.find((d) => d.id === p.departmentId);
  const DeptCell = ({ p }: { p: ProjectSummary }) => (
    <span className="xr-dept">
      <span className="swatch" style={{ background: deptColor(dept(p)?.colorSlot) }} />
      {deptName(dept(p), lang) || '-'}
    </span>
  );
  const legend = (list: Health[]) => (
    <div className="qt-legend xr-legend">
      {list.map((h) => (
        <span key={h}>
          <i style={{ background: COLOR[h] }} />
          {t(LABEL[h])}
        </span>
      ))}
    </div>
  );

  return (
    <>
      <div className="page-head no-print">
        <div>
          <h1 className="page-title">{t('report')}</h1>
          <LearnMore page="report" />
        </div>
        <div className="toolbar">
          <DateRange value={range} onChange={setRange} today={today} />
          <button className="btn btn-primary" onClick={() => window.print()}>
            <Printer size={16} aria-hidden />
            {t('printReport')}
          </button>
        </div>
      </div>

      <article className="report exec enter" style={stagger(1)}>
        <header className="exec-head">
          <div className="xr-brand">
            <span>
              {t('groupHome')} · {t('report')}
            </span>
            <span>{t('asOf', { d: fmtDate(today, lang, true) })}</span>
          </div>
          <div className="code">{t('rep_period')}</div>
          <h1>{periodLabel}</h1>
          <p className="lede">
            {t('summarySentence', {
              onTrack: count('on_track'),
              total: active.length,
              atRisk: count('at_risk'),
              offTrack: count('off_track'),
              notStarted: count('not_started'),
            })}{' '}
            {t('rep_closedSentence', { n: closed.length })}
          </p>
        </header>

        {active.length + closed.length === 0 ? (
          <p className="muted" style={{ marginTop: 24 }}>
            {t('rep_noProjects')}
          </p>
        ) : (
          <>
            <div className="exec-kpis">
              <Kpi label={t('rep_kpiActive')} value={active.length} note={count('not_started') ? `${t('rep_kpiActiveHow')} ${t('rep_kpiActiveLater', { n: count('not_started') })}` : t('rep_kpiActiveHow')} />
              {(['on_track', 'at_risk', 'off_track'] as Health[]).map((h) => (
                <Kpi key={h} health={h} label={t(LABEL[h])} value={count(h)} note={t('rep_shareOfActive', { p: share(count(h)), n: active.length })} />
              ))}
              <Kpi health="done" label={t('rep_kpiClosed')} value={closed.length} note={t('rep_kpiClosedHow')} />
            </div>

            <div className="exec-grid">
              <section className="exec-card">
                <h2>{t('rep_byStatus')}</h2>
                <p className="how">{t('rep_byStatusHow', { n: active.length })}</p>
                <div className="xr-cols" role="img" aria-label={bars.map((b) => `${t(LABEL[b.h])} ${b.n}`).join(', ')}>
                  {bars.map((b) => (
                    <div key={b.h} className={`xr-col${b.h === 'done' ? ' apart' : ''}`} tabIndex={0}>
                      <div className="xr-plot">
                        <strong className="num">{b.n}</strong>
                        {b.n > 0 && <i style={{ height: `calc((100% - 22px) * ${b.n / peak})`, background: COLOR[b.h] }} />}
                      </div>
                      <span className="xr-x">{t(LABEL[b.h])}</span>
                      <span className="qt-tip" aria-hidden>
                        <b>{t(LABEL[b.h])}</b>
                        <span>{b.h === 'done' ? t('rep_tipClosed', { n: b.n }) : t('rep_tipStatus', { n: b.n, total: active.length, p: share(b.n) })}</span>
                      </span>
                    </div>
                  ))}
                </div>
              </section>

              <section className="exec-card">
                <h2>{t('rep_byDeptChart')}</h2>
                <p className="how">{t('rep_byDeptChartHow', { n: depts.length })}</p>
                <ul className="xr-bars">
                  {depts.map(({ d, total, parts }) => (
                    <li key={d.id} tabIndex={0} aria-label={`${deptName(d, lang)}: ${total}. ${parts.map((x) => t(COUNT[x.h], { n: x.n })).join(', ')}`}>
                      <span className="xr-bar-name" title={deptName(d, lang)}>
                        {deptName(d, lang)}
                      </span>
                      <span className="xr-bar-track" aria-hidden>
                        <span className="xr-bar-fill" style={{ width: `${(total / deptPeak) * 100}%` }}>
                          {parts.map((x) => (
                            <i key={x.h} style={{ flex: x.n, background: COLOR[x.h] }} />
                          ))}
                        </span>
                      </span>
                      <strong className="num" aria-hidden>
                        {total}
                      </strong>
                      <span className="qt-tip" aria-hidden>
                        <b>{deptName(d, lang)}</b>
                        {parts.map((x) => (
                          <span key={x.h}>{t(COUNT[x.h], { n: x.n })}</span>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
                {legend(ALL.filter((h) => bars.find((b) => b.h === h)!.n > 0))}
              </section>
            </div>

            <section className="xr-sec">
              <h2>{t('byDepartment')}</h2>
              <p className="how">{t('rep_byDeptHow')}</p>
              <div className="table-wrap">
                <table className="table xr-table exec-depts">
                  <thead>
                    <tr>
                      <th>{t('department')}</th>
                      <th className="num">{t('rep_colProjects')}</th>
                      <th className="num">{t('rep_colActive')}</th>
                      <th className="num">{t('rep_closed')}</th>
                      <th>{t('rep_colProgress')}</th>
                      <th>{t('rep_colOverall')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {depts.map(({ d, live, done, total, progress, expected, status, parts }) => (
                      <tr key={d.id}>
                        <td>
                          <span className="xr-dept">
                            <span className="swatch" style={{ background: deptColor(d.colorSlot) }} />
                            <strong>{deptName(d, lang)}</strong>
                          </span>
                        </td>
                        <td className="num">
                          <strong>{total}</strong>
                        </td>
                        <td className="num">{live.length}</td>
                        <td className="num">{done.length}</td>
                        <td data-sort={progress ?? ''}>
                          {progress === null ? (
                            <span className="muted">-</span>
                          ) : (
                            <span className="xr-progress" title={t('rep_expected', { e: expected ?? 0 })}>
                              <span className="exec-progress" aria-hidden>
                                <span style={{ width: `${progress}%` }} />
                                <i style={{ insetInlineStart: `${expected}%` }} />
                              </span>
                              <span className="num">{progress}%</span>
                            </span>
                          )}
                        </td>
                        <td>
                          <span className="xr-overall">
                            <StatusPill health={status} />
                            <span className="xr-mix">
                              {parts
                                .filter((x) => x.h !== 'done')
                                .sort((a, b) => WORST.indexOf(a.h) - WORST.indexOf(b.h))
                                .map((x) => t(COUNT[x.h], { n: x.n }))
                                .join(' · ')}
                            </span>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="xr-sec">
              <h2>
                {t('rep_delayedTitle')} <span className="xr-n num">{delayed.length}</span>
              </h2>
              <p className="how">{t('rep_delayedHow')}</p>
              {delayed.length === 0 ? (
                <p className="xr-none">{t('rep_noDelayed')}</p>
              ) : (
                <div className="table-wrap">
                  <table className="table xr-table xr-delayed">
                    <thead>
                      <tr>
                        <th>{t('project')}</th>
                        <th>{t('department')}</th>
                        <th>{t('rep_colManager')}</th>
                        <th>{t('rep_colFinish')}</th>
                        <th>{t('rep_colProgress')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {delayed.map((p) => (
                        <tr key={p.id}>
                          <td>
                            <a className="xr-proj" href={`#/projects/${p.id}`}>
                              <strong>{projectName(p, lang)}</strong>
                              <span className="code">{p.code}</span>
                            </a>
                          </td>
                          <td>
                            <DeptCell p={p} />
                          </td>
                          <td>
                            <Person user={user(p.managerId ?? undefined)} name={p.managerName} />
                          </td>
                          <td data-sort={p.endDate}>
                            <span className="xr-date">
                              <span className="num">{fmtDate(p.endDate, lang, true)}</span>
                              {p.endDate < today && <span className="xr-past">{t('su_ended', { when: timeAway(p.endDate, today, lang) })}</span>}
                            </span>
                          </td>
                          <td data-sort={p.progress}>
                            <span className="xr-progress">
                              <span className="exec-progress" aria-hidden>
                                <span style={{ width: `${p.progress}%` }} />
                                <i style={{ insetInlineStart: `${expectedOf(p)}%` }} />
                              </span>
                              <span className="num">{p.progress}%</span>
                            </span>
                            <span className="xr-mix">{t('rep_expectedShort', { e: expectedOf(p) })}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="xr-sec">
              <h2>{t('rep_pmTitle')}</h2>
              <p className="how">{t('rep_pmHow', { n: active.length, m: owners.filter((o) => o.key !== '').length })}</p>
              {owners.length === 0 ? (
                <p className="xr-none">{t('rep_noActive')}</p>
              ) : (
                <>
                  <div className="table-wrap">
                    <table className="table xr-table xr-pm">
                      <thead>
                        <tr>
                          <th>{t('rep_colManager')}</th>
                          <th className="num">{t('rep_colProjects')}</th>
                          <th>{t('rep_colTheirProjects')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {owners.map((o) => (
                          <tr key={o.key}>
                            <td>
                              <Person user={user(o.id ?? undefined)} name={o.name} />
                            </td>
                            <td className="num">
                              <strong>{o.items.length}</strong>
                            </td>
                            <td data-sort={o.items.length}>
                              <ul className="xr-list">
                                {o.items.map((p) => (
                                  <li key={p.id}>
                                    <span className={`h-${p.health}`} title={t(LABEL[p.health])}>
                                      <HealthIcon health={p.health} size={13} />
                                    </span>
                                    <a href={`#/projects/${p.id}`} title={`${p.code} · ${deptName(dept(p), lang)} · ${t(LABEL[p.health])}`}>
                                      {projectName(p, lang)}
                                    </a>
                                  </li>
                                ))}
                              </ul>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="qt-legend xr-legend">
                    {STATUS.filter((h) => count(h) > 0).map((h) => (
                      <span key={h} className={`h-${h}`}>
                        <HealthIcon health={h} size={13} />
                        <em>{t(LABEL[h])}</em>
                      </span>
                    ))}
                  </div>
                </>
              )}
            </section>

            <section className="xr-sec">
              <h2>
                {t('rep_closedIn')} <span className="xr-n num">{closed.length}</span>
              </h2>
              {closed.length === 0 ? (
                <p className="xr-none">{t('rep_noClosed')}</p>
              ) : (
                <>
                  <div className="table-wrap">
                    <table className="table xr-table">
                      <thead>
                        <tr>
                          <th>{t('project')}</th>
                          <th>{t('department')}</th>
                          <th>{t('rep_colManager')}</th>
                          <th>{t('rep_colClosedOn')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {closed.map((p) => (
                          <tr key={p.id}>
                            <td>
                              <a className="xr-proj" href={`#/projects/${p.id}`}>
                                <strong>{projectName(p, lang)}</strong>
                                <span className="code">{p.code}</span>
                              </a>
                            </td>
                            <td>
                              <DeptCell p={p} />
                            </td>
                            <td>
                              <Person user={user(p.managerId ?? undefined)} name={p.managerName} />
                            </td>
                            <td data-sort={closedDay(p)}>
                              <span className="num">{fmtDate(closedDay(p), lang, true)}</span>
                              {!p.closedOn && ' *'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {closed.some((p) => !p.closedOn) && <p className="how">* {t('rep_closedPlanned')}</p>}
                </>
              )}
            </section>
          </>
        )}
      </article>
    </>
  );
}

function Kpi({ label, value, note, health }: { label: string; value: number; note: string; health?: Health }) {
  return (
    <div className={`exec-kpi${health ? ` is-${health}` : ''}`}>
      <span className="exec-kpi-label">
        {health && (
          <span className={`h-${health}`}>
            <HealthIcon health={health} size={14} />
          </span>
        )}
        {label}
      </span>
      <span className="exec-kpi-value num">{value}</span>
      <span className="exec-kpi-note">{note}</span>
    </div>
  );
}

/** A status as a pill: its icon and its word, never the colour alone. */
function StatusPill({ health }: { health: Health }) {
  const { t } = useT();
  return (
    <span className={`pill h-${health}`}>
      <HealthIcon health={health} size={14} />
      {t(LABEL[health])}
    </span>
  );
}
