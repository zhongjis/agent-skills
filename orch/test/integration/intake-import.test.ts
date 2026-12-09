import assert from 'node:assert/strict';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { intakeFixture, records } from '../fixtures/intake.ts';

const url = 'https://linear.app/team/issue/TEST-1';
const args = ['task', 'import', url, '--key', 'test-1'];

test('task import selectively pulls one canonical ticket and refuses a claimed bead without pulling', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const id = f.ok(await f.run(args)).slice('bead='.length);
  assert.equal(f.show(id)['parent'], f.epic);
  assert.equal(f.ok(await f.run(args)), `bead=${id}`);
  assert.equal(f.lookup(url).length, 1);
  f.beads('update', id, '--claim', '--actor', 'w-test-1');
  f.write('pulls', '');
  const refused = await f.run(args); assert.equal(refused.status, 1); assert.equal(f.read('pulls'), '');
});

test('task import rejects an oversized explicit key without pulling', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const out = await f.run(['task', 'import', url, '--key', 'a'.repeat(31)]);
  assert.equal(out.status, 2, out.stderr);
  assert.match(out.stderr, /--key.*30/);
  assert.equal(f.read('pulls'), '');
});

test('task import continues when both pulls skip an unchanged ticket', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const id = f.ok(await f.run(args)).slice('bead='.length);
  f.write('pulls', '');
  assert.equal(f.ok(await f.run(args)), `bead=${id}`);
  assert.equal(f.read('pulls').split('\n').length, 2);
  assert.doesNotMatch(JSON.stringify(f.show(id)['metadata'] ?? {}), /blocked_reason/);
});

test('task import continues for a locally edited ticket whose remote is unchanged', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const id = f.ok(await f.run(args)).slice('bead='.length);
  f.beads('update', id, '--notes', 'local edit');
  f.write('pulls', '');
  assert.equal(f.ok(await f.run(args, { INTAKE_MODE: 'skip-apply' })), `bead=${id}`);
  assert.doesNotMatch(JSON.stringify(f.show(id)['metadata'] ?? {}), /blocked_reason/);
});

test('task import holds a second skipped pull when the bead is written between pulls', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const id = f.ok(await f.run(args)).slice('bead='.length);
  f.write('pulls', '');
  const out = await f.run(args, { INTAKE_MODE: 'write-between' });
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /second pull skipped/);
  assert.ok(records(f.beads('comments', id, '--json')).some((row) => row['text'] === 'event=blocked reason=pull-skipped'));
});

test('task import holds a ticket the tracker reports not found', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const id = f.ok(await f.run(args)).slice('bead='.length);
  f.write('pulls', '');
  const out = await f.run(args, { INTAKE_MODE: 'not-found' });
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /not found/);
  assert.equal(f.read('pulls').split('\n').length, 1);
  assert.match(JSON.stringify(f.show(id)['metadata']), /"blocked_reason":"pull-not-found"/);
  assert.ok(records(f.beads('comments', id, '--json')).some((row) => row['text'] === 'event=blocked reason=pull-not-found'));
});

test('task import refuses implicit adoption from another session', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const foreign = f.create('Foreign', '--type', 'epic', '--metadata', '{"session":"t-other"}');
  f.create('Ticket', '--external-ref', url, '--parent', foreign);
  const out = await f.run(args); assert.equal(out.status, 1); assert.match(out.stderr, /adopt|session/);
  assert.equal(f.read('pulls'), '');
});
