import { useMemo, useState } from 'react';
import { ArrowRight } from '@phosphor-icons/react';
import type { Capability, Health, ProjectSummary } from '../../shared/types';
import { diffDays, quarterRange } from '../../shared/dates';
import { averageProgress } from '../../shared/planStatus';
import { movement } from '../../shared/quarters';
import { api } from '../api';
import { useApp, useLoad } from '../lib/app';
import { DateRange } from '../components/DateRange';
import type { Range } from '../components/DateRange';
import { useT } from '../lib/i18n';
import { fmtDate } from '../lib/format';
import { CountUp, stagger } from '../lib/motion';
import { ClosureQueue } from '../components/ClosureQueue';
import { ChangeQueue } from '../components/ChangeQueue';
import { HEALTH_COLOR, healthOfPlan, initiativesAt, planOfProjects, projectsOf, stateOf, tally, unitHref, withDirect } from '../components/PlanBrowser';
import type { Level } from '../components/PlanBrowser';
import { PlanPerformance, PlanStatusList, PlanSummary } from '../components/PlanSummary';
import type { PlanPick } from '../components/PlanSummary';
import { QuarterTrends, spansOf } from '../components/QuarterTrends';
import { ErrorState, ExportButton, HealthBadge, Meter, PageSkeleton, Person } from '../components/ui';
import { LearnMore } from '../components/Tour';

const ROOT: Level = { kind: 'root' };
const FIRST = 12;

/**
 * The health of the PMO, read from its projects: how many there are and where they stand, what moved in a period and
 * from quarter to quarter, how each portfolio is doing, and the projects to look at. The same counts as the home page
 * (shared/planStatus.ts, shared/quarters.ts). Milestones have their own page.
 */
export function Dashboard() {
  const { meta, can } = useApp();
  const { t } = useT();
  const today = meta.today;
  const pr = useLoad(() => api.get<ProjectSummary[]>('/api/projects?quarter='), [], 'projects-all');
  const pl = useLoad(() => api.get<Capability[]>('/api/transformation'), [], 'plan');
  const [pick, setPick] = useState<PlanPick | null>(null);

  const byId = useMemo(() => new Map((pr.data ?? []).map((p) => [p.id, p])), [pr.data]);
  const hasPlan = (pl.data ?? []).length > 0;
  // Those who see the projects and not the plan get the same page over the projects.
  const plan = useMemo(() => (hasPlan ? withDirect(pl.data!, byId) : planOfProjects(pr.data ?? [])), [hasPlan, pl.data, pr.data, byId]);

  if (pr.error || pl.error) return <ErrorState message={(pr.error ?? pl.error)!} onRetry={() => (pr.reload(), pl.reload())} />;
  if (!pr.data || !pl.data) return <PageSkeleton />;
  const overview = can('projects.edit_all') || can('projects.view_all') || meta.managesPlan;
  const outside = hasPlan && can('projects.edit_all') ? pr.data.filter((p) => !p.initiativeId && !p.dimensionId).length : 0;

  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="page-title">{t('dashboard')}</h1>
          <LearnMore page="dashboard" />
          <p className="page-sub">{t('dashboardSub')}</p>
        </div>
        <div className="toolbar">
          <ExportButton url="/api/export/portfolio.xlsx?quarter=all">{t('exportExcel')}</ExportButton>
        </div>
      </div>

      {can('projects.approve_close') && <ClosureQueue />}
      <ChangeQueue />

      <PlanSummary plan={plan} level={ROOT} byId={byId} partial={!overview} title={t(!hasPlan ? 'dash_projectsNow' : overview ? 'dash_now' : 'ps_partial')} value={pick} onChange={setPick} />
      {outside > 0 && <p className="how dash-outside">{t('dash_outside', { n: outside })}</p>}
      <PlanPerformance plan={plan} level={ROOT} byId={byId} value={pick} onChange={setPick} />
      {pick && <PlanStatusList plan={plan} level={ROOT} byId={byId} status={pick} back="dash_back" onClear={() => setPick(null)} />}
      <Period plan={plan} byId={byId} today={today} />
      <QuarterTrends plan={plan} level={ROOT} byId={byId} />
      {hasPlan && <Portfolios plan={plan} byId={byId} today={today} />}
      <Attention plan={plan} byId={byId} today={today} />
      <a className="dash-ms" href="#/milestones">
        {t('dash_milestones')} <ArrowRight size={14} aria-hidden />
      </a>
    </>
  );
}

type Props = { plan: Capability[]; byId: Map<number, ProjectSummary>; today: string };

/** What moved in the period chosen: this quarter to begin with. */
function Period({ plan, byId, today }: Props) {
  const { t } = useT();
  const [range, setRange] = useState<Range>(() => {
    const r = quarterRange(Number(today.slice(0, 4)), Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1);
    return { from: r.startsOn, to: r.endsOn };
  });
  const { spans } = useMemo(() => spansOf(initiativesAt(plan, ROOT), byId, today), [plan, byId, today]);
  const m = movement(spans, range.from, range.to, today);
  const open = m.workedOn.filter((s) => s.closed === null);
  const has = (h: Health) => open.filter((s) => s.health === h).length;
  const figure = (label: string, n: number, how: string, color?: string) => (
    <div className="ps-tile">
      <span className="ps-tile-label">
        {color && <span className="ps-dot" style={{ background: color }} />}
        {label}
      </span>
      <strong className="num">
        <CountUp value={n} />
      </strong>
      <span className="how">{how}</span>
    </div>
  );
  return (
    <section className="panel dash-period enter" style={stagger(3)} aria-label={t('dash_period')}>
      <header className="qt-head">
        <h2>{t('dash_period')}</h2>
        <DateRange value={range} onChange={setRange} today={today} />
      </header>
      <div className="ps-tiles">
        {figure(t('qt_workedOn'), m.workedOn.length, t('how_workedOn'))}
        {figure(t('qt_started'), m.started.length, t('how_started'))}
        {figure(t('qt_closed'), m.closed.length, t('how_closed'))}
        {figure(t('qt_toStart'), m.toStart.length, t('how_toStart'))}
        {figure(t('health_at_risk'), has('at_risk'), t('how_lateNow'), HEALTH_COLOR.at_risk)}
        {figure(t('health_off_track'), has('off_track'), t('how_lateNow'), HEALTH_COLOR.off_track)}
      </div>
    </section>
  );
}

/** Every portfolio on one line, to compare them. */
function Portfolios({ plan, byId, today }: Props) {
  const { t } = useT();
  const cell = (n: number, tone = '') => <td className={`num ${n ? tone : 'muted'}`}>{n}</td>;
  return (
    <section className="panel dash-table enter" style={stagger(5)}>
      <div className="panel-body">
        <h2 className="panel-title">{t('dash_portfolios')}</h2>
        <p className="how">{t('how_portfolios')}</p>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('dash_portfolio')}</th>
              <th className="num">{t('ps_total')}</th>
              <th>{t('ps_activated')}</th>
              <th className="num">{t('ps_ongoing')}</th>
              <th className="num">{t('ps_closed')}</th>
              <th className="num">{t('ps_waiting')}</th>
              <th className="num">{t('health_off_track')}</th>
              <th className="num">{t('health_at_risk')}</th>
              <th>{t('ps_progress')}</th>
            </tr>
          </thead>
          <tbody>
            {plan.map((c) => {
              const n = tally(initiativesAt(plan, { kind: 'capability', id: c.id }), byId, today);
              return (
                <tr key={c.id}>
                  <td>
                    <a href={`#/portfolio/c/${c.id}`}>{c.name}</a>
                  </td>
                  <td className="num">{n.total}</td>
                  <td className="dash-pct">
                    <Meter value={n.pct} />
                    <span className="num">{t('dash_share', { p: n.pct, a: n.activated, b: n.total })}</span>
                  </td>
                  {cell(n.ongoing)}
                  {cell(n.closed)}
                  {cell(n.waiting)}
                  {cell(n.late, 'bad')}
                  {cell(n.risk, 'warn')}
                  <td className="dash-pct">
                    {n.ongoing ? (
                      <>
                        <Meter value={n.progress.actual} expected={n.progress.expected} />
                        <span className="num">{t('dash_progress', { p: n.progress.actual, e: n.progress.expected })}</span>
                      </>
                    ) : (
                      <span className="muted">{t('ps_noOngoing')}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** The ongoing projects that are delayed or at risk, the ones furthest behind first. */
function Attention({ plan, byId, today }: Props) {
  const { t, lang } = useT();
  const { user } = useApp();
  const [all, setAll] = useState(false);
  const rows = plan
    .flatMap((c) => c.dimensions.flatMap((d) => d.initiatives.map((i) => ({ c, i }))))
    .filter(({ i }) => stateOf(i, byId) === 'ongoing')
    .map(({ c, i }) => {
      const projects = projectsOf([i], byId);
      const { actual, expected } = averageProgress([projects], today);
      const end = projects.map((p) => p.endDate).sort()[projects.length - 1];
      return { c, i, health: healthOfPlan(i, byId), lead: projects.find((p) => p.managerId || p.managerName), actual, expected, end, over: Math.max(0, diffDays(end, today)) };
    })
    .filter((r) => r.health === 'off_track' || r.health === 'at_risk')
    .sort((a, b) => Number(b.health === 'off_track') - Number(a.health === 'off_track') || b.over - a.over || b.expected - b.actual - (a.expected - a.actual));
  return (
    <section className="panel dash-table enter" style={stagger(6)}>
      <div className="panel-body">
        <h2 className="panel-title">
          {t('dash_attention')} <span className="num muted">{rows.length}</span>
        </h2>
        <p className="how">{rows.length ? t('how_attention') : t('dash_allClear')}</p>
      </div>
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('project')}</th>
                <th>{t('manager')}</th>
                <th>{t('health')}</th>
                <th>{t('progress')}</th>
                <th>{t('dash_plannedFinish')}</th>
              </tr>
            </thead>
            <tbody>
              {(all ? rows : rows.slice(0, FIRST)).map((r) => (
                <tr key={r.i.id}>
                  <td style={{ minWidth: 240 }}>
                    <a href={unitHref(r.i)}>
                      <bdi>{r.i.name}</bdi>
                    </a>
                    {r.c.name && <div className="how">{r.c.name}</div>}
                  </td>
                  <td>
                    <Person user={user(r.lead?.managerId ?? null)} name={r.lead?.managerName ?? null} />
                  </td>
                  <td>
                    <HealthBadge health={r.health} pill />
                  </td>
                  <td className="dash-pct">
                    <Meter value={r.actual} expected={r.expected} />
                    <span className="num">{t('dash_progress', { p: r.actual, e: r.expected })}</span>
                  </td>
                  <td className="num" style={{ whiteSpace: 'nowrap' }}>
                    {fmtDate(r.end, lang, true)}
                    {r.over > 0 && <div className="bad" style={{ fontSize: 12 }}>{t('hs_daysLate', { n: r.over })}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length > FIRST && !all && (
            <div className="panel-body" style={{ borderTop: '1px solid var(--line)', textAlign: 'center' }}>
              <button className="btn" onClick={() => setAll(true)}>{t('dash_showAll', { n: rows.length })}</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
