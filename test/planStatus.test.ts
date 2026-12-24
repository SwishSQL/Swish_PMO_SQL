// The state and health of a plan project, from the projects of the system that deliver it, and the quarters' figures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Health } from '../shared/types';
import { averageProgress, planHealth, planState, startsLater } from '../shared/planStatus';
import { movement, quarterRows, spanOf } from '../shared/quarters';
import type { Span } from '../shared/quarters';

const p = (health: Health, managerId: number | null = 1, managerName: string | null = null) => ({ health, managerId, managerName });

test('activated needs a project created in the system and a project manager', () => {
  assert.equal(planState([]), 'waiting', 'no project created');
  assert.equal(planState([p('not_started', null)]), 'waiting', 'created, with no project manager');
  assert.equal(planState([p('not_started')]), 'ongoing', 'both: activated, ready to start');
  assert.equal(planState([p('on_track', null, 'Named In Tracker')]), 'ongoing');
});

test('an activated one is closed when every project delivering it is closed, else ongoing', () => {
  assert.equal(planState([p('done'), p('done')]), 'closed');
  assert.equal(planState([p('done'), p('off_track')]), 'ongoing');
});

test('the health is the worst among the open projects', () => {
  assert.equal(planHealth(['not_started', 'not_started']), 'not_started');
  assert.equal(planHealth(['done', 'not_started']), 'on_track');
  assert.equal(planHealth(['on_track', 'at_risk']), 'at_risk');
  assert.equal(planHealth(['at_risk', 'off_track', 'done']), 'off_track');
});

test('a quarter counts what was worked on, started and closed in it, and the current one stops today', () => {
  const spans: Span[] = [
    { start: '2026-02-01', closed: '2026-05-10' },
    { start: '2026-04-01', closed: null, health: 'off_track', reported: { '2026-Q2': 'on_track', '2026-Q3': 'at_risk' } },
    { start: '2026-08-15', closed: '2026-08-30' },
    { start: '2027-01-10', closed: null, health: 'not_started' },
  ];
  const rows = quarterRows(spans, '2026-12-24');
  assert.deepEqual(rows.map((r) => [r.key, r.workedOn, r.started, r.closed, r.ongoing, r.toStart]), [
    ['2026-Q1', 1, 1, 0, 1, 0],
    ['2026-Q2', 2, 1, 1, 1, 0],
    ['2026-Q3', 2, 1, 1, 1, 0],
    ['2026-Q4', 1, 0, 0, 1, 0],
    ['2027-Q1', 0, 0, 0, 0, 1],
  ]);
  assert.deepEqual(rows.map((r) => r.late), [null, 0, 1, 1, null], 'past quarters read the reports, the current one today');
  assert.deepEqual(rows.map((r) => [r.current, r.ahead]), [[false, false], [false, false], [false, false], [true, false], [false, true]]);
  assert.equal(quarterRows(spans, '2026-12-24', 2).length, 3);
  assert.deepEqual(quarterRows([], '2026-12-24'), []);
});

test('the movement in a period, with no limit when it is empty', () => {
  const spans: Span[] = [
    { start: '2026-02-01', closed: '2026-05-10' },
    { start: '2026-12-01', closed: null },
    { start: '2026-12-28', closed: null },
  ];
  const n = (from: string, to: string) => Object.values(movement(spans, from, to, '2026-12-24')).map((x) => x.length);
  assert.deepEqual(n('', ''), [2, 2, 1, 1]);
  assert.deepEqual(n('2026-12-01', '2026-12-31'), [1, 1, 0, 1]);
  assert.deepEqual(n('2027-01-01', '2027-01-31'), [0, 0, 0, 0], 'nothing is worked on in a month still to come');
});

test('a project that starts later is planned, not late, and still counts in the average progress', () => {
  const q = (health: Health, startDate: string, endDate: string, progress: number) => ({ health, startDate, endDate, progress });
  const later = q('not_started', '2027-02-01', '2027-04-01', 0);
  assert.equal(startsLater([later], '2026-12-24'), true);
  assert.equal(startsLater([q('not_started', '2026-12-01', '2027-04-01', 0)], '2026-12-24'), false, 'its start date has passed');
  assert.equal(startsLater([], '2026-12-24'), false);
  const done = q('on_track', '2026-01-01', '2026-06-01', 80);
  assert.deepEqual(averageProgress([[done]], '2026-12-24'), { actual: 80, expected: 100, n: 1 });
  assert.deepEqual(averageProgress([[done], [later]], '2026-12-24'), { actual: 40, expected: 50, n: 2 }, 'both figures move together');
});

test('a closed one with no recorded closing day takes its planned finish, never after today', () => {
  const one = (closedOn: string | null, endDate = '2026-06-30') => ({ startDate: '2026-03-01', endDate, closedOn });
  assert.deepEqual(spanOf([one('2026-07-05')], true, '2026-12-24'), { start: '2026-03-01', closed: '2026-07-05', estimated: false });
  assert.deepEqual(spanOf([one(null)], true, '2026-12-24'), { start: '2026-03-01', closed: '2026-06-30', estimated: true });
  assert.equal(spanOf([one(null, '2027-02-01')], true, '2026-12-24').closed, '2026-12-24');
  assert.equal(spanOf([one(null)], false, '2026-12-24').closed, null);
});
