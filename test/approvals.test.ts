import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approverAt, stepsOf, waitsAt } from '../shared/approvals';
import type { Approval, ApprovalChain } from '../shared/approvals';

// A new project under the plan: the program's manager, then the portfolio's, then the PMO.

const chain = (over: Partial<ApprovalChain> = {}): ApprovalChain => ({ requestedBy: 1, programManagerId: 10, portfolioManagerId: 20, approvals: [], ...over });
const by = (step: 'program' | 'portfolio', userId: number): Approval => ({ step, userId, name: `User ${userId}`, at: '2026-12-29T00:00:00.000Z' });
const names = { program: 'Pat Program', portfolio: 'Pia Portfolio' };

test('a request waits for the program manager, then the portfolio manager, then the PMO', () => {
  assert.equal(waitsAt(chain()), 'program');
  assert.equal(approverAt(chain(), 'program'), 10);
  assert.equal(waitsAt(chain({ approvals: [by('program', 10)] })), 'portfolio');
  assert.equal(approverAt(chain(), 'portfolio'), 20);
  assert.equal(waitsAt(chain({ approvals: [by('program', 10), by('portfolio', 20)] })), 'pmo');
  assert.equal(approverAt(chain(), 'pmo'), null, 'the PMO is an office, not one person');
});

test('a step nobody holds, or held by the one who asks, is passed over', () => {
  assert.equal(waitsAt(chain({ programManagerId: null })), 'portfolio', 'no program manager');
  assert.equal(waitsAt(chain({ programManagerId: null, portfolioManagerId: null })), 'pmo', 'no manager at all');
  assert.equal(waitsAt(chain({ requestedBy: 10 })), 'portfolio', 'the program manager asks');
  assert.equal(waitsAt(chain({ requestedBy: 20 })), 'program', 'the portfolio manager asks: the program manager still accepts');
  assert.equal(waitsAt(chain({ requestedBy: 20, approvals: [by('program', 10)] })), 'pmo');
});

test('one person managing the program and its portfolio accepts once', () => {
  const both = chain({ portfolioManagerId: 10 });
  assert.equal(waitsAt(both), 'program');
  assert.equal(waitsAt({ ...both, approvals: [by('program', 10)] }), 'pmo');
});

test('a step accepted in a manager\'s place is theirs: said so, and a later step they hold is passed over', () => {
  // The CEO (10) manages the program and its portfolio; the one named to approve for them (77) accepts the first step.
  const stood: Approval = { ...by('program', 77), forUserId: 10, forName: 'Cara Ceo' };
  assert.equal(waitsAt(chain({ portfolioManagerId: 10, approvals: [stood] })), 'pmo', 'not asked again at the portfolio');
  assert.equal(waitsAt(chain({ approvals: [stood] })), 'portfolio', 'another portfolio manager still accepts');
  assert.deepEqual(stepsOf(chain({ approvals: [stood] }), names, true)[0], { step: 'program', state: 'done', name: 'User 77', onBehalfOf: 'Cara Ceo' });
  // The one who stood in holds the next step themselves: they have accepted already.
  assert.equal(waitsAt(chain({ portfolioManagerId: 77, approvals: [stood] })), 'pmo');
});

test('a manager changed on the way: the step already accepted stays accepted, the open one is the new manager\'s', () => {
  assert.equal(waitsAt(chain({ programManagerId: 11, approvals: [by('program', 10)] })), 'portfolio');
  assert.equal(approverAt(chain({ portfolioManagerId: 21, approvals: [by('program', 10)] }), 'portfolio'), 21);
});

test('a request made before the steps existed waits for the PMO', () => {
  assert.equal(waitsAt(chain({ approvals: null })), 'pmo');
});

test('the way of a request as its row shows it', () => {
  const view = (c: ApprovalChain, pending = true, ownPmo = false) => stepsOf(c, names, pending, ownPmo).map((s) => [s.step, s.state, s.name]);
  assert.deepEqual(view(chain()), [['program', 'now', 'Pat Program'], ['portfolio', 'next', 'Pia Portfolio'], ['pmo', 'next', null]]);
  assert.deepEqual(view(chain({ approvals: [by('program', 10)] })), [['program', 'done', 'User 10'], ['portfolio', 'now', 'Pia Portfolio'], ['pmo', 'next', null]]);
  assert.deepEqual(view(chain({ programManagerId: null, portfolioManagerId: null })), [['pmo', 'now', null]], 'steps nobody holds are left out');
  assert.deepEqual(view(chain({ portfolioManagerId: 10 })), [['program', 'now', 'Pat Program'], ['pmo', 'next', null]], 'both managed by one person: one step');
  assert.deepEqual(view(chain(), true, true), [['program', 'now', 'Pat Program'], ['portfolio', 'next', 'Pia Portfolio']], 'the PMO\'s own: no step of the PMO');
  assert.deepEqual(view(chain({ approvals: [by('program', 10), by('portfolio', 20)] }), false), [['program', 'done', 'User 10'], ['portfolio', 'done', 'User 20']], 'decided: what was accepted');
});
