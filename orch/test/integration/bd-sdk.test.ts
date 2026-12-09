import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { closeArgs, isBeadId, updateArgs } from '../../src/bd.ts';

const id = 'fixture-42';
assert.ok(isBeadId(id));

test('beads update emits guards, stdin body flags and ordered metadata mutations', () => {
  assert.deepEqual(updateArgs(id, {
    actor: 'o-fixture', ifStatus: 'open', ifAssignee: '', status: 'blocked', assignee: '', labels: 'one,two',
    body: '', set: { blocked_reason: 'needs-user', key: 'ticket-42' }, unset: ['mode', 'orch_batch_refresh_abc'],
    externalRef: 'linear:TICKET-42',
  }), [
    'update', id, '--if-status', 'open', '--if-assignee', '', '--actor', 'o-fixture',
    '--status', 'blocked', '--assignee', '', '--set-labels', 'one,two', '--body-file', '-', '--allow-empty-description',
    '--set-metadata', 'blocked_reason=needs-user', '--set-metadata', 'key=ticket-42',
    '--unset-metadata', 'mode', '--unset-metadata', 'orch_batch_refresh_abc', '--external-ref', 'linear:TICKET-42',
  ]);
});

test('beads close emits the actor and reason before the operand separator', () => {
  assert.deepEqual(closeArgs(id, { actor: 'w-fixture', reason: 'done' }),
    ['close', '--actor', 'w-fixture', '--reason', 'done', '--', id]);
});
