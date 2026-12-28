import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ROLES, listedUnder } from '../shared/permissions';

test('team member is a company role, and the system roles are what a person does in the system', () => {
  const kind = (id: string) => DEFAULT_ROLES.find((r) => r.id === id)?.kind;
  assert.equal(kind('member'), 'company');
  assert.equal(kind('dept_head'), 'company');
  assert.deepEqual(DEFAULT_ROLES.filter((r) => r.kind === 'system').map((r) => r.id), ['admin', 'pm', 'program_manager']);
});

test('list of people: Project manager also lists whoever runs a project today, and nothing else is widened', () => {
  const head = { roleIds: [] as string[] };
  const manager = { roleIds: ['pm'] };
  // A department head who runs two projects is found under Project manager, ticked or not.
  assert.equal(listedUnder(head, 'pm', 2), true);
  assert.equal(listedUnder(head, 'pm', 0), false, 'runs nothing: not listed');
  assert.equal(listedUnder(manager, 'pm', 0), true, 'the role ticked is enough');
  // Only that role: running a project lists nobody under PMO admin or Program manager.
  assert.equal(listedUnder(head, 'admin', 5), false);
  assert.equal(listedUnder(head, 'program_manager', 5), false);
  assert.equal(listedUnder({ roleIds: ['program_manager'] }, 'program_manager', 0), true);
});
