import type { Health } from './types';
import { maxIso, minIso, quarterRange } from './dates';

// The movement of the projects from one calendar quarter to the next, and inside any period.
//  - Worked on: under way at some point = closed in it + still ongoing at its end (or today).
//  - Started: began in it. Closed: closed in it. To start: its start date is in it and still to come.
//  - Late: of those ongoing at its end, the delayed and at risk ones. Today's status in the current quarter; before
//    that, the last weekly report of the quarter (null when none was filed).

export interface Span {
  start: string;
  /** The day it was closed; null while it is ongoing. */
  closed: string | null;
  /** Its status today. */
  health?: Health;
  /** Its last reported status in a past quarter, by the quarter's key (2026-Q3). */
  reported?: Record<string, Health>;
}

export interface QuarterRow {
  key: string;
  year: number;
  q: number;
  /** Still running: its figures are up to today. */
  current: boolean;
  /** Not begun: only its planned starts are known. */
  ahead: boolean;
  workedOn: number;
  started: number;
  closed: number;
  ongoing: number;
  toStart: number;
  late: number | null;
  /** The ongoing ones whose status is known: what `late` is counted from. */
  known: number;
}

const indexOf = (d: string) => Number(d.slice(0, 4)) * 4 + Math.floor((Number(d.slice(5, 7)) - 1) / 3);
export const quarterKey = (d: string) => `${Math.floor(indexOf(d) / 4)}-Q${(indexOf(d) % 4) + 1}`;
const isLate = (h: Health | undefined) => h === 'at_risk' || h === 'off_track';

/** The quarters from the first start to today's, at most `max` of them, then up to two ahead that have planned starts. */
export function quarterRows(spans: Span[], today: string, max = 6): QuarterRow[] {
  if (!spans.length) return [];
  const now = indexOf(today);
  const first = Math.max(now - max + 1, indexOf(spans.reduce((m, s) => minIso(m, s.start), today)));
  const lastAhead = Math.min(now + 2, indexOf(spans.reduce((m, s) => maxIso(m, s.start), today)));
  const rows: QuarterRow[] = [];
  for (let i = first; i <= lastAhead; i += 1) {
    const year = Math.floor(i / 4);
    const q = (i % 4) + 1;
    const key = `${year}-Q${q}`;
    const range = quarterRange(year, q);
    const m = movement(spans, range.startsOn, range.endsOn, today);
    const ongoing = m.workedOn.filter((s) => !m.closed.includes(s));
    const known = ongoing.map((s) => (i === now ? s.health : s.reported?.[key])).filter((h): h is Health => Boolean(h));
    rows.push({
      key,
      year,
      q,
      current: i === now,
      ahead: i > now,
      workedOn: m.workedOn.length,
      started: m.started.length,
      closed: m.closed.length,
      ongoing: ongoing.length,
      toStart: m.toStart.length,
      late: known.length ? known.filter(isLate).length : null,
      known: known.length,
    });
  }
  return rows;
}

/** What moved between two days (empty: no limit), as known today. */
export function movement<S extends Span>(spans: S[], from: string, to: string, today: string) {
  const until = to ? minIso(to, today) : today;
  const inside = (d: string | null) => d !== null && (!from || d >= from) && d <= until;
  return {
    // A period still to come has nothing worked on yet.
    workedOn: from > today ? [] : spans.filter((s) => s.start <= until && (s.closed === null || !from || s.closed >= from)),
    started: spans.filter((s) => inside(s.start)),
    closed: spans.filter((s) => inside(s.closed)),
    toStart: spans.filter((s) => s.start > today && (!from || s.start >= from) && (!to || s.start <= to)),
  };
}

/**
 * When a project of the plan ran, from the projects delivering it: the first start, and once all are closed the last
 * closing day. A project closed with no recorded day (closed in the tracker before it came to the system) takes its
 * planned finish, never later than today: `estimated` says so.
 */
export function spanOf(projects: { startDate: string; endDate: string; closedOn: string | null }[], closed: boolean, today: string): Span & { estimated: boolean } {
  const start = projects.reduce((m, p) => minIso(m, p.startDate), projects[0].startDate);
  if (!closed) return { start, closed: null, estimated: false };
  const end = projects.map((p) => p.closedOn ?? minIso(p.endDate, today)).reduce(maxIso);
  return { start: minIso(start, end), closed: end, estimated: projects.some((p) => !p.closedOn) };
}
