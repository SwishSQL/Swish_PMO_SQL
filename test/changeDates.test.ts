import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planReach, projectDateClash } from '../shared/changeDates';
import type { ReachTask } from '../shared/changeDates';

// A project's dates are the reach of its plan: what a change request may ask of them.

const task = (id: number, name: string, startDate: string, endDate: string, over: Partial<ReachTask> = {}): ReachTask => ({ id, parentId: null, kind: 'milestone', name, startDate, endDate, status: 'todo', ...over });

const plan: ReachTask[] = [
  task(1, 'Build', '2026-11-01', '2027-02-15', { kind: 'summary' }),
  task(2, 'Dry run', '2026-12-07', '2026-12-08', { parentId: 1 }),
  task(3, 'Monitoring', '2027-01-10', '2027-02-15', { parentId: 1, kind: 'task' }),
  task(4, 'Kick-off', '2026-11-01', '2026-11-01', { parentId: 1 }),
  task(5, 'Closure documents', '2027-02-15', '2027-02-15', { systemKey: 'closure_docs' }),
];

test('the reach of a plan is its first and its last work, as the request would leave them', () => {
  assert.deepEqual(planReach(plan, {}), { first: { name: 'Kick-off', date: '2026-11-01' }, last: { name: 'Monitoring', date: '2027-02-15' } });
  // A milestone moved by the request counts where it goes; a new one counts too.
  assert.equal(planReach(plan, { milestones: [{ taskId: 2, action: 'move', to: '2027-03-01' }] }).last?.name, 'Dry run');
  assert.deepEqual(planReach(plan, { newMilestones: [{ name: 'Go-live', date: '2027-04-01', parentId: null }] }).last, { name: 'Go-live', date: '2027-04-01' });
  // A cancelled milestone keeps its place in the plan.
  assert.equal(planReach([task(1, 'Only', '2027-01-01', '2027-01-01')], { milestones: [{ taskId: 1, action: 'cancel' }] }).last?.name, 'Only');
  // A phase spans what is inside it; an empty one has dates of its own.
  assert.equal(planReach([task(1, 'Empty phase', '2027-01-01', '2027-06-30', { kind: 'summary' }), task(2, 'Gate', '2027-02-01', '2027-02-01')], {}).last?.name, 'Empty phase');
  // The closing milestone follows the end of the plan while it is open: it never holds the finish back.
  assert.equal(planReach([task(1, 'Gate', '2027-02-01', '2027-02-01'), plan[4]], {}).last?.name, 'Gate');
  assert.equal(planReach([task(1, 'Gate', '2027-02-01', '2027-02-01'), { ...plan[4], status: 'done' }], {}).last?.name, 'Closure documents');
  // Alone in a plan it follows nothing, so it stays where it is.
  assert.equal(planReach([plan[4]], {}).last?.name, 'Closure documents');
  assert.deepEqual(planReach([], {}), { first: null, last: null });
});

test('a project finish before the last work, or a start after the first, is a clash; naming a milestone moves nothing', () => {
  // What happened: the finish of the whole project was given, meaning the date of one milestone.
  assert.deepEqual(projectDateClash(plan, { endDate: '2027-01-07' }), { start: null, end: { name: 'Monitoring', date: '2027-02-15' } });
  assert.deepEqual(projectDateClash(plan, { startDate: '2026-11-10' }), { start: { name: 'Kick-off', date: '2026-11-01' }, end: null });
  // Dates the plan fits in, and a request that gives none.
  assert.deepEqual(projectDateClash(plan, { startDate: '2026-10-01', endDate: '2027-02-15' }), { start: null, end: null });
  assert.deepEqual(projectDateClash(plan, { endDate: '2027-03-31' }), { start: null, end: null });
  assert.deepEqual(projectDateClash(plan, { milestones: [{ taskId: 2, action: 'move', to: '2027-01-07' }] }), { start: null, end: null });
  // A milestone the same request moves past the new finish still clashes.
  assert.equal(projectDateClash(plan, { endDate: '2027-02-20', milestones: [{ taskId: 2, action: 'move', to: '2027-02-25' }] }).end?.name, 'Dry run');
});
