import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp } from '@phosphor-icons/react';
import type { Capability, Health, Initiative, ProjectSummary } from '../../shared/types';
import { planHealth } from '../../shared/planStatus';
import { quarterKey, quarterRows, spanOf } from '../../shared/quarters';
import type { QuarterRow } from '../../shared/quarters';
import { api } from '../api';
import { useApp, useLoad } from '../lib/app';
import { useT } from '../lib/i18n';
import type { Key as TKey } from '../lib/i18n';
import { stagger } from '../lib/motion';
import { STATE_COLOR, healthOfPlan, initiativesAt, projectsOf, stateOf } from './PlanBrowser';
import type { Level } from './PlanBrowser';

// How the activated projects moved from quarter to quarter, and any two quarters side by side (shared/quarters.ts).

const ROWS: { k: TKey; how: TKey; of: (r: QuarterRow) => number | null; good?: 1 | -1 }[] = [
  { k: 'qt_workedOn', how: 'how_workedOn', of: (r) => r.workedOn },
  { k: 'qt_started', how: 'how_started', of: (r) => r.started },
  { k: 'qt_closed', how: 'how_closed', of: (r) => r.closed, good: 1 },
  { k: 'qt_ongoingEnd', how: 'how_ongoingEnd', of: (r) => r.ongoing },
  { k: 'qt_late', how: 'how_late', of: (r) => r.late, good: -1 },
];

/** The last weekly report of each project in each quarter. */
interface Reported {
  projectId: number;
  week: string;
  health: Health;
}

/** When each activated project ran, and its status today and at the end of the quarters before. */
export function spansOf(inits: Initiative[], byId: Map<number, ProjectSummary>, today: string, reports: Reported[] = []) {
  const reported = new Map<number, Reported[]>();
  for (const r of reports) reported.set(r.projectId, [...(reported.get(r.projectId) ?? []), r]);
  const spans = inits
    .filter((i) => stateOf(i, byId) !== 'waiting')
    .map((i) => {
      const projects = projectsOf([i], byId);
      const past: Record<string, Health[]> = {};
      for (const p of projects) for (const r of reported.get(p.id) ?? []) (past[quarterKey(r.week)] ??= []).push(r.health);
      return {
        ...spanOf(projects, stateOf(i, byId) === 'closed', today),
        health: healthOfPlan(i, byId),
        reported: Object.fromEntries(Object.entries(past).map(([k, hs]) => [k, planHealth(hs)])),
      };
    });
  return { spans, estimated: spans.filter((s) => s.estimated).length };
}

const MOVES: { k: TKey; cls: string; of: (r: QuarterRow) => number }[] = [
  { k: 'qt_started', cls: 'qt-started', of: (r) => r.started },
  { k: 'qt_closed', cls: 'qt-closed', of: (r) => r.closed },
  { k: 'qt_toStart', cls: 'qt-tostart', of: (r) => r.toStart },
];

export function QuarterTrends({ plan, level, byId }: { plan: Capability[]; level: Level; byId: Map<number, ProjectSummary> }) {
  const { t } = useT();
  const { meta } = useApp();
  const today = meta.today;
  const reports = useLoad(() => api.get<Reported[]>('/api/updates/health'), [], 'health-reports').data;
  const { all, estimated } = useMemo(() => {
    const { spans, estimated } = spansOf(initiativesAt(plan, level), byId, today, reports ?? []);
    return { all: quarterRows(spans, today), estimated };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan, level.kind, 'id' in level ? level.id : 0, byId, reports, today]);
  // Compared: the quarters begun. Those ahead only show what is planned to start.
  const rows = all.filter((r) => !r.ahead);
  const [pick, setPick] = useState<{ a: string; b: string } | null>(null);
  if (rows.length === 0) return null;
  const at = (k: string | undefined) => rows.find((r) => r.key === k);
  const b = at(pick?.b) ?? rows[rows.length - 1];
  const a = at(pick?.a) ?? rows[Math.max(0, rows.length - 2)];
  const name = (r: QuarterRow) => `Q${r.q} ${r.year}`;
  const top = Math.max(1, ...rows.map((r) => r.workedOn));
  const topMove = Math.max(1, ...all.flatMap((r) => [r.started, r.closed, r.toStart]));
  const val = (x: number | null) => (x === null ? '-' : String(x));
  const chosen = (r: QuarterRow) => rows.length > 1 && (r === a || r === b);
  const axis = (r: QuarterRow) => (
    <span className={`qt-x${chosen(r) ? ' on' : ''}`}>
      <span className="num">Q{r.q}</span>
      <small className="num">{r.year}</small>
    </span>
  );
  const select = (value: QuarterRow, onChange: (k: string) => void, label: string) => (
    <select className="select" aria-label={label} value={value.key} onChange={(e) => onChange(e.target.value)}>
      {rows.map((r) => (
        <option key={r.key} value={r.key}>
          {name(r)}
        </option>
      ))}
    </select>
  );
  return (
    <section className="panel qt enter" style={stagger(2)} aria-label={t('qt_title')}>
      <header className="qt-head">
        <h2>{t('qt_title')}</h2>
        {rows.length > 1 && (
          <div className="qt-pick">
            <span>{t('qt_compare')}</span>
            {select(a, (k) => setPick({ a: k, b: b.key }), t('qt_first'))}
            <span>{t('qt_with')}</span>
            {select(b, (k) => setPick({ a: a.key, b: k }), t('qt_second'))}
          </div>
        )}
      </header>
      <div className="qt-grid">
        <figure className="qt-chart">
          <figcaption>
            {t('qt_workedTitle')}
            <span className="qt-legend">
              <span>
                <i style={{ background: STATE_COLOR.closed }} />
                {t('qt_closed')}
              </span>
              <span>
                <i style={{ background: STATE_COLOR.ongoing }} />
                {t('qt_ongoingEnd')}
              </span>
            </span>
          </figcaption>
          <div className="qt-cols">
            {rows.map((r) => (
              <div key={r.key} className="qt-col" tabIndex={0} role="img" aria-label={`${name(r)}: ${t('qt_workedOn')} ${r.workedOn}, ${t('qt_closed')} ${r.closed}, ${t('qt_ongoingEnd')} ${r.ongoing}`}>
                <div className="qt-plot">
                  <strong className="num">{r.workedOn}</strong>
                  <div className="qt-bar" style={{ height: `${(r.workedOn / top) * 100}%` }}>
                    {r.closed > 0 && <span style={{ flex: r.closed, background: STATE_COLOR.closed }} />}
                    {r.ongoing > 0 && <span style={{ flex: r.ongoing, background: STATE_COLOR.ongoing }} />}
                  </div>
                </div>
                {axis(r)}
                <span className="qt-tip" aria-hidden>
                  <b>{name(r)}</b>
                  <span>
                    <strong className="num">{r.closed}</strong> {t('qt_closed')}
                  </span>
                  <span>
                    <strong className="num">{r.ongoing}</strong> {t('qt_ongoingEnd')}
                  </span>
                  <span>
                    <strong className="num">{r.started}</strong> {t('qt_started')}
                  </span>
                </span>
              </div>
            ))}
          </div>
        </figure>
        <figure className="qt-chart">
          <figcaption>
            {t('qt_moveTitle')}
            <span className="qt-legend">
              {MOVES.map((m) => (
                <span key={m.k}>
                  <i className={m.cls} />
                  {t(m.k)}
                </span>
              ))}
            </span>
          </figcaption>
          <div className="qt-cols">
            {all.map((r) => (
              <div key={r.key} className="qt-col" tabIndex={0} role="img" aria-label={`${name(r)}: ${MOVES.map((m) => `${t(m.k)} ${m.of(r)}`).join(', ')}`}>
                <div className="qt-plot qt-group">
                  {MOVES.filter((m) => m.of(r) > 0).map((m) => (
                    <div key={m.k} className="qt-one" style={{ height: `calc(20px + (100% - 20px) * ${m.of(r) / topMove})` }}>
                      <strong className="num">{m.of(r)}</strong>
                      <i className={m.cls} />
                    </div>
                  ))}
                </div>
                {axis(r)}
                <span className="qt-tip" aria-hidden>
                  <b>{name(r)}</b>
                  {MOVES.map((m) => (
                    <span key={m.k}>
                      <strong className="num">{m.of(r)}</strong> {t(m.k)}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </figure>
        <table className="qt-table">
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">{t('qt_measure')}</span>
              </th>
              {rows.length > 1 && <th scope="col" className="num">{name(a)}</th>}
              <th scope="col" className="num">{name(b)}</th>
              {rows.length > 1 && <th scope="col">{t('qt_change')}</th>}
            </tr>
          </thead>
          <tbody>
            {ROWS.map(({ k, how, of, good }) => {
              const [x, y] = [of(a), of(b)];
              const d = x === null || y === null ? null : y - x;
              return (
                <tr key={k}>
                  <th scope="row">
                    {t(k)}
                    <span className="how">{t(how)}</span>
                  </th>
                  {rows.length > 1 && <td className="num">{val(x)}</td>}
                  <td className="num">
                    <strong>{val(y)}</strong>
                  </td>
                  {rows.length > 1 && (
                    <td className={`num qt-delta${d && good ? (d * good > 0 ? ' up' : ' down') : ''}`}>
                      {d === null ? (
                        '-'
                      ) : d === 0 ? (
                        t('qt_same')
                      ) : (
                        <>
                          {d > 0 ? <ArrowUp size={12} weight="bold" aria-label={t('qt_up')} /> : <ArrowDown size={12} weight="bold" aria-label={t('qt_down')} />} {Math.abs(d)}
                        </>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="qt-note">
        {t('qt_note', { q: name(rows[rows.length - 1]) })}
        {estimated > 0 && ` ${t('qt_estimated', { n: estimated })}`}
      </p>
    </section>
  );
}
