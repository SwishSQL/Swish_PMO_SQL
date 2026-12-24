import type { Health } from './types';
import { expectedProgress } from './schedule';

// Where each project of the transformation plan stands, read from the projects of the system that deliver it.
//
// Its state, one of three, so the states of a set always add up to its total:
//  - Activated: it has a project manager and its project was created in the system. An activated one is either
//      - Closed: every project delivering it is closed; or
//      - Ongoing: otherwise.
//  - Not activated (waiting): known and planned, its time has not come.
//
// Its health, for the detail of the ongoing ones: the worst among its open projects (Delayed, At risk, On track), or
// Not started when none of them has begun.

export type PlanState = 'closed' | 'ongoing' | 'waiting';

interface Delivering {
  health: Health;
  managerId: number | null;
  /** The owner as written in the tracker, for one with no account. */
  managerName: string | null;
}

export function planState(projects: Delivering[]): PlanState {
  if (projects.length === 0) return 'waiting';
  if (projects.every((p) => p.health === 'done')) return 'closed';
  return projects.some((p) => p.managerId !== null || Boolean(p.managerName?.trim())) ? 'ongoing' : 'waiting';
}

export function planHealth(healths: Health[]): Health {
  if (healths.every((h) => h === 'not_started')) return 'not_started';
  if (healths.every((h) => h === 'done')) return 'done';
  if (healths.includes('off_track')) return 'off_track';
  if (healths.includes('at_risk')) return 'at_risk';
  return 'on_track';
}

/** Not begun because its start date is still to come: planned, which is not a delay. */
export const startsLater = (projects: { health: Health; startDate: string }[], today: string): boolean =>
  projects.length > 0 && projects.every((p) => p.health === 'not_started' && p.startDate > today);

/**
 * The average progress of a set of projects, each given as the projects of the system that deliver it, and what it
 * should be by today: the share of their planned time already gone. One that starts later counts as 0 in both, so
 * adding it moves the figure without making the work look late.
 */
export function averageProgress(units: { progress: number; startDate: string; endDate: string }[][], today: string): { actual: number; expected: number; n: number } {
  const list = units.filter((u) => u.length > 0);
  if (!list.length) return { actual: 0, expected: 0, n: 0 };
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  return {
    actual: Math.round(mean(list.map((u) => mean(u.map((p) => p.progress))))),
    expected: Math.round(mean(list.map((u) => mean(u.map((p) => expectedProgress(p.startDate, p.endDate, today)))))),
    n: list.length,
  };
}
