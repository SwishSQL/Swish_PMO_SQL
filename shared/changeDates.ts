import type { ProposedChanges } from './types';

// The dates of a project are the reach of its plan: it starts with its first work and ends with its last (the server
// keeps them so after every change, see resync). A change request that asks for a project start after the first
// work, or a project finish before the last, would be approved and change nothing: it is refused when it is written,
// with the work that stands in the way, so the person moves that work instead (often what they meant all along).

export interface ReachTask {
  id: number;
  parentId: number | null;
  kind: string;
  name: string;
  startDate: string;
  endDate: string;
  status: string;
  systemKey?: string | null;
}

export interface ReachItem {
  name: string;
  date: string;
}

/**
 * The first and the last work of the plan as it would stand once the request is applied: its milestones moved, its new
 * ones added. A cancelled milestone keeps its place in the plan, so it still counts. The closing milestone the system
 * keeps follows the end of the plan while it is open, so it never holds the finish back (alone in a plan, it stays put).
 */
export function planReach(tasks: ReachTask[], c: Pick<ProposedChanges, 'milestones' | 'newMilestones'>): { first: ReachItem | null; last: ReachItem | null } {
  const moved = new Map((c.milestones ?? []).filter((m) => m.action === 'move' && m.to).map((m) => [m.taskId, m.to as string]));
  const parents = new Set(tasks.map((t) => t.parentId).filter((id) => id !== null));
  const follows = tasks.some((t) => !t.systemKey && t.kind !== 'summary' && t.status !== 'cancelled') || !!c.newMilestones?.length;
  let first: ReachItem | null = null;
  let last: ReachItem | null = null;
  const count = (name: string, start: string, end: string) => {
    if (start && (!first || start < first.date)) first = { name, date: start };
    if (end && (!last || end > last.date)) last = { name, date: end };
  };
  for (const t of tasks) {
    // A phase spans what is inside it: only an empty one has dates of its own.
    if (t.kind === 'summary' && parents.has(t.id)) continue;
    if (t.systemKey && follows && t.status !== 'done' && t.status !== 'cancelled') continue;
    const to = moved.get(t.id);
    count(t.name, to ?? t.startDate, to ?? t.endDate);
  }
  for (const m of c.newMilestones ?? []) count(m.name, m.date, m.date);
  return { first, last };
}

/** The work a new project start would leave behind, and the work a new project finish would cut off (null: none). */
export function projectDateClash(tasks: ReachTask[], c: ProposedChanges): { start: ReachItem | null; end: ReachItem | null } {
  const { first, last } = planReach(tasks, c);
  return {
    start: c.startDate && first && c.startDate > first.date ? first : null,
    end: c.endDate && last && c.endDate < last.date ? last : null,
  };
}
