import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ROLES, PORTFOLIO_LISTING_ID, PROGRAM_ROLE_ID, listedUnder } from '../shared/permissions';
import { givesDirectly } from '../shared/stageRequirements';

test('team member is a company role, and the system roles are what a person does in the system', () => {
  const kind = (id: string) => DEFAULT_ROLES.find((r) => r.id === id)?.kind;
  assert.equal(kind('member'), 'company');
  assert.equal(kind('dept_head'), 'company');
  assert.deepEqual(DEFAULT_ROLES.filter((r) => r.kind === 'system').map((r) => r.id), ['admin', 'pm', 'program_manager']);
});

test('list of people: a system role also lists whoever does that work today, and nothing else is widened', () => {
  const head = { roleIds: [] as string[] };
  const manager = { roleIds: ['pm'] };
  const none = { projects: 0, programs: 0, portfolios: 0 };
  // A department head who runs two projects is found under Project manager, ticked or not.
  assert.equal(listedUnder(head, 'pm', { ...none, projects: 2 }), true);
  assert.equal(listedUnder(head, 'pm', none), false, 'runs nothing: not listed');
  assert.equal(listedUnder(manager, 'pm', none), true, 'the role ticked is enough');
  // Each line by its own work: running a project lists nobody under PMO admin, Program manager or Portfolio manager.
  assert.equal(listedUnder(head, 'admin', { projects: 5, programs: 5, portfolios: 5 }), false);
  assert.equal(listedUnder(head, PROGRAM_ROLE_ID, { ...none, projects: 5 }), false);
  assert.equal(listedUnder(head, PORTFOLIO_LISTING_ID, { ...none, projects: 5, programs: 5 }), false);
  assert.equal(listedUnder({ roleIds: [PROGRAM_ROLE_ID] }, PROGRAM_ROLE_ID, none), true);
  // Whoever is named manager of a program, or of a portfolio, is found under that line.
  assert.equal(listedUnder(head, PROGRAM_ROLE_ID, { ...none, programs: 1 }), true);
  assert.equal(listedUnder(head, PORTFOLIO_LISTING_ID, { ...none, portfolios: 1 }), true);
  assert.equal(listedUnder(head, 'pm', { ...none, programs: 3, portfolios: 3 }), false);
  // Program manager is a role of the system; Portfolio manager is not one, only a line of the list.
  assert.ok(DEFAULT_ROLES.some((r) => r.id === PROGRAM_ROLE_ID && r.kind === 'system'));
  assert.ok(!DEFAULT_ROLES.some((r) => r.id === PORTFOLIO_LISTING_ID));
});

test('giving work: directly inside the project\'s department, through the department head anywhere else', () => {
  const lead = { id: 7, pmo: false };
  const own = { id: 1, headUserId: 7 };
  const other = { id: 2, headUserId: 9 };
  assert.equal(givesDirectly(lead, 1, own), true, 'the project\'s own department');
  assert.equal(givesDirectly(lead, 1, other), false, 'another department: its head is asked');
  assert.equal(givesDirectly(lead, 1, { id: 3, headUserId: null }), false, 'no head yet: the PMO is asked');
  assert.equal(givesDirectly(lead, 1, null), true, 'someone with no department: nobody to ask');
  assert.equal(givesDirectly(lead, 1, { id: 4, headUserId: 7 }), true, 'a department they head themself');
  assert.equal(givesDirectly({ id: 7, pmo: true }, 1, other), true, 'the PMO gives work to anyone');
  assert.equal(givesDirectly(lead, null, other), false, 'no department chosen for the project yet');
});
