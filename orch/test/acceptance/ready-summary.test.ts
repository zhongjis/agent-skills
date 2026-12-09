import assert from 'node:assert/strict';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { decisionFixture } from '../fixtures/decision-db.ts';

test('status --ready reads embedded beads and releases tasks blocked by local or external prerequisites', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx, { real: true });
  const epic = f.create('Readiness', ['--type', 'epic']);
  const first = f.create('A', ['--parent', epic]);
  const local = f.create('B', ['--parent', epic]);
  const external = f.create('C', ['--parent', epic]);
  const out = f.create('Outside prerequisite');
  f.bd(['dep', 'add', local, first]);
  f.bd(['dep', 'add', external, out]);
  const ready = async (args: readonly string[], extra?: NodeJS.ProcessEnv) => {
    const result = await f.run(['session', 'status', ...args, '--ready'], extra);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n');
  };
  assert.deepEqual(await ready([epic]), [first]);
  f.bd(['update', first, '--status', 'in_progress']);
  assert.deepEqual(await ready([epic]), ['']);
  f.bd(['close', first, out]);
  assert.deepEqual(await ready([epic]), [local, external]);
  assert.deepEqual(await ready([], { ORCH_EPIC: epic }), [local, external]);
  const unknown = await f.run(['session', 'status', '--ready', '--all']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^No flag registered for --all[^\n]*\nrun: orch session status --help\n$/);
  const extra = await f.run(['session', 'status', '--ready', epic, 'extra']);
  assert.equal(extra.status, 2);
  assert.equal(extra.stderr, 'Too many arguments, expected 1 but encountered "extra"\nrun: orch session status --help\n');
  assert.equal((await f.run(['session', 'status', '--ready', 'decision-nonexistent'])).status, 1);
});
