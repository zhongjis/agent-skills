import assert from 'node:assert/strict';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { caller, decisionFixture } from '../fixtures/decision-db.ts';

test('task ls --ready reads embedded beads and releases tasks blocked by local or external prerequisites', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx, { real: true });
  const epic = f.create('Readiness', ['--type', 'epic', '--metadata', JSON.stringify({ session: caller })]);
  const first = f.create('A', ['--parent', epic]);
  const local = f.create('B', ['--parent', epic]);
  const external = f.create('C', ['--parent', epic]);
  const out = f.create('Outside prerequisite');
  f.bd(['dep', 'add', local, first]);
  f.bd(['dep', 'add', external, out]);
  const ready = async (args: readonly string[], extra?: NodeJS.ProcessEnv) => {
    const result = await f.run(['task', 'ls', '--ready', ...args], extra);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n');
  };
  assert.deepEqual(await ready(['--epic', epic]), [first]);
  f.bd(['update', first, '--status', 'in_progress']);
  assert.deepEqual(await ready(['--epic', epic]), ['']);
  f.bd(['close', first, out]);
  assert.deepEqual(await ready(['--epic', epic]), [local, external]);
  assert.deepEqual(await ready([]), [local, external]);
  const json = await f.run(['task', 'ls', '--ready', '--epic', epic, '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual((JSON.parse(json.stdout) as { readonly id: string }[]).map(({ id }) => id), [local, external]);
  const unknown = await f.run(['task', 'ls', '--ready', '--all']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^No flag registered for --all[^\n]*\nrun: orch task ls --help\n$/);
  assert.equal((await f.run(['task', 'ls', '--ready', '--epic', 'decision-nonexistent'])).status, 1);
});
