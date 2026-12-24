import { useState } from 'react';
import { CaretRight, X } from '@phosphor-icons/react';
import type { Capability, Health, Initiative, ProjectSummary } from '../../shared/types';
import { addDays } from '../../shared/dates';
import { averageProgress, startsLater } from '../../shared/planStatus';
import { useApp } from '../lib/app';
import { useT } from '../lib/i18n';
import type { Key as TKey } from '../lib/i18n';
import { CountUp, stagger } from '../lib/motion';
import { HEALTH_COLOR, STATE_COLOR, healthOfPlan, initiativesAt, locate, pmOf, projectsOf, stateOf, tally, unitHref } from './PlanBrowser';
import type { Level } from './PlanBrowser';
import { HealthBadge, Meter, Segmented } from './ui';

// The projects on screen in numbers. Total = activated + to start later; activated = closed + ongoing
// (shared/planStatus.ts). Then how the ongoing ones perform. Every percentage says under it what it is made of.

type ById = Map<number, ProjectSummary>;

/** What a figure stands for, to list its projects: a state, all the activated, or the ongoing ones in one status. */
export type PlanPick = 'activated' | 'closed' | 'ongoing' | 'waiting' | OngoingStatus;
type OngoingStatus = 'on_track' | 'at_risk' | 'off_track' | 'later' | 'not_started';
const STATUSES: OngoingStatus[] = ['on_track', 'at_risk', 'off_track', 'later', 'not_started'];

/** An ongoing project's status; one whose start date is still to come is planned, not stalled. */
export function statusOf(i: Initiative, byId: ById, today: string): OngoingStatus {
  if (startsLater(projectsOf([i], byId), today)) return 'later';
  const h = healthOfPlan(i, byId);
  return h === 'done' ? 'on_track' : h;
}

export function fitsPick(i: Initiative, byId: ById, pick: PlanPick, today: string): boolean {
  const state = stateOf(i, byId);
  if (pick === 'activated') return state !== 'waiting';
  if (pick === 'closed' || pick === 'ongoing' || pick === 'waiting') return state === pick;
  return state === 'ongoing' && statusOf(i, byId, today) === pick;
}

const LABEL: Record<PlanPick, TKey> = {
  activated: 'ps_activated',
  closed: 'ps_closed',
  ongoing: 'ps_ongoing',
  waiting: 'ps_waiting',
  on_track: 'health_on_track',
  at_risk: 'health_at_risk',
  off_track: 'health_off_track',
  later: 'ps_later',
  not_started: 'ps_startPassed',
};
const statusColor = (s: OngoingStatus) => (s === 'later' ? 'var(--line-strong)' : s === 'not_started' ? 'var(--ink-3)' : HEALTH_COLOR[s as Health]);
const colorOf = (p: PlanPick) => (p === 'activated' ? null : p === 'closed' || p === 'ongoing' || p === 'waiting' ? STATE_COLOR[p] : statusColor(p));

export function PlanSummary({ plan, level, byId, partial, title, value, onChange }: { plan: Capability[]; level: Level; byId: ById; partial: boolean; title?: string; value: PlanPick | null; onChange: (s: PlanPick | null) => void }) {
  const { t } = useT();
  const { meta } = useApp();
  const inits = initiativesAt(plan, level);
  const n = tally(inits, byId, meta.today);
  const later = inits.filter((i) => fitsPick(i, byId, 'later', meta.today)).length;
  const withPm = inits.filter((i) => stateOf(i, byId) === 'waiting' && pmOf(i, byId)).length;
  const pct = (x: number, of: number) => (of ? Math.round((x / of) * 100) : 0);
  const heading = title ?? t(level.kind === 'capability' ? 'ps_inPortfolio' : level.kind === 'dimension' ? 'ps_inProgram' : partial ? 'ps_partial' : 'ps_title');
  const share = (key: TKey, x: number, of: number) => t(key, { p: pct(x, of), a: x, b: of });
  const tiles: [PlanPick, number, string, string][] = [
    ['activated', n.activated, share('how_ofTotal', n.activated, n.total), t('ps_activatedHint')],
    ['ongoing', n.ongoing, share('how_ofActivated', n.ongoing, n.activated), later ? t('ps_ongoingLater', { n: later }) : t('ps_ongoingHint')],
    ['closed', n.closed, share('how_ofActivated', n.closed, n.activated), t('ps_closedHint')],
    ['waiting', n.waiting, share('how_ofTotal', n.waiting, n.total), t('ps_waitingHint', { n: withPm })],
  ];
  const parts: ['closed' | 'ongoing' | 'waiting', number][] = [
    ['closed', n.closed],
    ['ongoing', n.ongoing],
    ['waiting', n.waiting],
  ];
  return (
    <section className="plan-summary enter" style={stagger(1)} aria-label={heading}>
      <h2 className="ps-title">{heading}</h2>
      <div className="ps-tiles">
        <div className="ps-tile ps-tile-total">
          <span className="ps-tile-label">{t('ps_total')}</span>
          <strong className="num">
            <CountUp value={n.total} />
          </strong>
          <span className="how">{t('ps_totalHint')}</span>
        </div>
        {tiles.map(([p, count, sum, hint]) => (
          <button key={p} className="ps-tile" aria-pressed={value === p} disabled={count === 0} title={t('ps_show')} onClick={() => onChange(value === p ? null : p)}>
            <span className="ps-tile-label">
              {colorOf(p) && <span className="ps-dot" style={{ background: colorOf(p)! }} />}
              {t(LABEL[p])}
            </span>
            <strong className="num">
              <CountUp value={count} />
            </strong>
            <span className="ps-tile-sub">{sum}</span>
            <span className="how">{hint}</span>
          </button>
        ))}
      </div>
      <div className="health-strip ps-strip" role="img" aria-label={parts.map(([s, x]) => `${t(LABEL[s])} ${x}`).join(', ')}>
        {parts
          .filter(([, x]) => x > 0)
          .map(([s, x]) => (
            <span key={s} style={{ flex: x, background: STATE_COLOR[s] }} title={`${t(LABEL[s])}: ${x}`} />
          ))}
      </div>
    </section>
  );
}

/** How the ongoing projects perform: their status, their progress, and what starts and finishes next. */
export function PlanPerformance({ plan, level, byId, value, onChange }: { plan: Capability[]; level: Level; byId: ById; value: PlanPick | null; onChange: (s: PlanPick | null) => void }) {
  const { t } = useT();
  const { meta } = useApp();
  const today = meta.today;
  const ongoing = initiativesAt(plan, level).filter((i) => stateOf(i, byId) === 'ongoing');
  if (!ongoing.length) return null;
  const units = ongoing.map((i) => projectsOf([i], byId));
  const n = Object.fromEntries(STATUSES.map((s) => [s, ongoing.filter((i) => statusOf(i, byId, today) === s).length])) as Record<OngoingStatus, number>;
  const { actual, expected } = averageProgress(units, today);
  const soon = addDays(today, 90);
  const starting = units.filter((u) => u.every((p) => p.startDate > today) && u.some((p) => p.startDate <= soon)).length;
  const lastDay = (u: ProjectSummary[]) => u.map((p) => p.endDate).sort()[u.length - 1];
  const finishing = units.filter((u) => lastDay(u) >= today && lastDay(u) <= soon).length;
  const overdue = units.filter((u) => lastDay(u) < today).length;
  return (
    <section className="home-summary merged perf enter" style={stagger(2)} aria-label={t('ps_performance')}>
      <div className="hs-cell">
        <span className="hs-label">{t('ps_performance')}</span>
        <div className="health-strip hs-strip" role="img" aria-label={STATUSES.map((s) => `${t(LABEL[s])} ${n[s]}`).join(', ')}>
          {STATUSES.filter((s) => n[s] > 0).map((s) => (
            <span key={s} style={{ flex: n[s], background: statusColor(s) }} />
          ))}
        </div>
        <div className="hs-chips">
          {STATUSES.filter((s) => n[s] > 0 || (s !== 'later' && s !== 'not_started')).map((s) => (
            <button key={s} className="chip" disabled={n[s] === 0} aria-pressed={value === s} onClick={() => onChange(value === s ? null : s)}>
              <span className="dot" style={{ background: statusColor(s) }} />
              <span className="num">{n[s]}</span> {t(LABEL[s])}
            </button>
          ))}
        </div>
        <span className="how">{t(n.later ? 'how_statusLater' : 'how_status', { n: ongoing.length })}</span>
      </div>
      <div className="hs-cell">
        <span className="hs-label">{t('ps_progress')}</span>
        <div className="hs-big">
          <strong className="num">
            <CountUp value={actual} />
            <small>%</small>
          </strong>
          <span className="kpi-label">{t('hs_doneWord')} · {t('vsExpected', { n: expected })}</span>
        </div>
        <Meter value={actual} expected={expected} />
        <span className="how">
          {t('how_progress', { n: ongoing.length })} {n.later > 0 && t('how_progressLater', { n: n.later })}
        </span>
      </div>
      <div className="hs-cell">
        <span className="hs-label">{t('ps_next90')}</span>
        <dl className="perf-next">
          <div>
            <dt>{t('ps_toStart')}</dt>
            <dd className="num">{starting}</dd>
          </div>
          <div>
            <dt>{t('ps_toFinish')}</dt>
            <dd className="num">{finishing}</dd>
          </div>
          <div>
            <dt>{t('ps_pastFinish')}</dt>
            <dd className={`num${overdue ? ' bad' : ''}`}>{overdue}</dd>
          </div>
        </dl>
        <span className="how">{t('how_next90')}</span>
      </div>
    </section>
  );
}

/** The plan projects behind a figure, under the program they belong to. */
export function PlanStatusList({ plan, level, byId, status, back, onClear }: { plan: Capability[]; level: Level; byId: ById; status: PlanPick; back?: TKey; onClear: () => void }) {
  const { t } = useT();
  const { meta } = useApp();
  // Those not activated: all of them, or by whether a project manager was given to them.
  const [pm, setPm] = useState<'all' | 'with' | 'without'>('all');
  const byPm = status === 'waiting';
  const fits = (i: Initiative) => fitsPick(i, byId, status, meta.today) && (!byPm || pm === 'all' || (pm === 'with') === Boolean(pmOf(i, byId)));
  const nameOf = (i: Initiative) => {
    const id = pmOf(i, byId);
    return (id && meta.users.find((u) => u.id === id)?.name) || projectsOf([i], byId).find((p) => p.managerName)?.managerName || null;
  };
  const here = locate(plan, level).capability;
  const groups = (here ? [here] : plan).flatMap((c) => c.dimensions.map((d) => ({ c, d, items: d.initiatives.filter(fits) })).filter((g) => g.items.length > 0));
  const total = groups.reduce((s, g) => s + g.items.length, 0);
  const color = colorOf(status);
  return (
    <section className="panel ps-list enter" aria-label={t(LABEL[status])}>
      <header className="ps-list-head">
        <h2>
          {color && <span className="ps-dot" style={{ background: color }} />}
          {t(LABEL[status])} <span className="num muted">{total}</span>
        </h2>
        <button className="btn btn-sm" onClick={onClear}>
          <X size={14} aria-hidden />
          {t(back ?? (here ? 'ps_backPrograms' : 'ps_backPortfolios'))}
        </button>
        {byPm && (
          <Segmented
            label={t('ps_hasPm')}
            value={pm}
            onChange={setPm}
            options={[
              { value: 'all', label: t('ps_all') },
              { value: 'with', label: t('ps_hasPm') },
              { value: 'without', label: t('ps_lacksPm') },
            ]}
          />
        )}
      </header>
      {groups.length === 0 && <p className="muted">{t('noMatchTitle')}</p>}
      {groups.map(({ c, d, items }) => (
        <div key={d.id} className="ps-group">
          {d.id > 0 && (
            <div className="ps-group-head">
              {!here && (
                <>
                  <a href={`#/portfolio/c/${c.id}`}>{c.name}</a>
                  <CaretRight size={11} aria-hidden className="plan-trail-sep" />
                </>
              )}
              <a href={`#/portfolio/d/${d.id}`}>{d.name}</a>
              <span className="num muted">{items.length}</span>
            </div>
          )}
          <ul>
            {items.map((i) => {
              const projects = projectsOf([i], byId);
              const name = nameOf(i);
              return (
                <li key={i.id}>
                  <a href={unitHref(i)}>
                    <bdi>{i.name}</bdi>
                  </a>
                  <span className="ps-codes">
                    <span className={name ? 'ink-2' : 'muted'}>{name ?? t('ps_pmNone')}</span>
                    {projects.map((p) => (
                      <a key={p.id} href={`#/projects/${p.id}/plan`} title={p.name}>
                        <span className="code">{p.code}</span>
                        <HealthBadge health={p.health} />
                        <span className="num">{p.progress}%</span>
                      </a>
                    ))}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}
