import assert from 'node:assert/strict';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { intakeFixture, records } from '../fixtures/intake.ts';

const url = 'https://linear.app/team/issue/TEST-1';
const args = ['task', 'import', url, '--key', 'test-1'];

test.each([true,false])('published follow-up keeps its identity only with explicit mode: %s', async explicit => {
  const f = intakeFixture(testContext());
  const id = f.create('Later', '--external-ref', url, '--labels', 'follow-up', '--metadata', '{"session":"old","repo":"/src/other","independent_review":"yes"}');
  f.beads('update', id, '--status', 'deferred');
  f.ok(await f.run([...args, '--blocker']));
  if (!explicit) return assert.equal((await f.run(args)).status, 1);
  assert.equal(f.ok(await f.run([...args, '--mode', 'manual'], { INTAKE_BODY: 'Updated' })), 'bead=' + id);
  const {metadata} = JSON.parse(f.ok(await f.run(['task','show',id,'--json'])));
  assert.equal(metadata.repo, '/src/other');
  assert.equal(metadata.independent_review, 'yes');
  assert.equal(f.show(id)['parent'], f.epic);
});

test('manual intake and mode words survive re-import and remain ordered', async () => {
  const f = intakeFixture(testContext());
  const { bead } = JSON.parse(f.ok(await f.run([...args, '--mode', 'manual', '--json'])));
  const update = ['task', 'mode', bead, 'manual', '--file', f.env['INTAKE_FIXTURE'] + '/words'];
  f.write('words', 'Squash into main.');
  assert.match((await f.run(update, { INTAKE_MODE: 'worker' })).stderr, /role_denied/);
  f.ok(await f.run(update));
  f.write('words', 'Wait for me.');
  f.ok(await f.run(update));
  f.ok(await f.run(args, { INTAKE_BODY: 'Changed remotely' }));
  const row = JSON.parse(f.ok(await f.run(['task', 'show', bead, '--json'])));
  assert.equal(row.mode, 'manual');
  assert.equal(row.metadata.delivery, undefined);
  assert.deepEqual(row.mode_words, ['Squash into main.', 'Wait for me.']);
  for (const command of [['task', 'show', bead], ['epic', 'status']]) {
    assert.match(f.ok(await f.run(command)), /manual[^]*Squash into main\.[^]*Wait for me\./);
  }
  for (const mode of ['watch', 'auto']) assert.match((await f.run(['task', 'mode', bead, mode, ...update.slice(4)])).stderr, /no_pr_host/);
});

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

test('task import preserves the recorded playbook and landing target when the tracker replaces local metadata', async () => {
  const f = intakeFixture(testContext());
  const draft = f.create('Draft', '--parent', f.epic, '--metadata', '{"key":"test-1","mode":"auto","delivery":"pr","no_ci":"yes","independent_review":"yes","playbook":"ASSIGNED PLAYBOOK (custom)\\nInspect ticket","target":"release","repo":"/src/other"}');
  const { bead } = JSON.parse(f.ok(await f.run([...args, '--json'])));
  assert.equal(bead, draft);
  const task = JSON.parse(f.ok(await f.run(['task', 'show', bead, '--json'])));
  assert.deepEqual(task.metadata, { key: 'test-1', mode: 'auto', delivery: 'pr', no_ci: 'yes', independent_review: 'yes', playbook: 'ASSIGNED PLAYBOOK (custom)\nInspect ticket', target: 'release', repo: '/src/other' });
});

test('a blocker re-import keeps the task key when the tracker replaces local metadata', async () => {
  const f = intakeFixture(testContext());
  const id = f.ok(await f.run([...args, '--mode', 'manual'])).slice('bead='.length);
  f.ok(await f.run([...args, '--blocker'], { INTAKE_BODY: 'Changed remotely' }));
  assert.equal(JSON.parse(f.ok(await f.run(['task', 'show', id, '--json']))).metadata.key, 'test-1');
});

test('task import --mode stores the task override and refuses it for a blocker import', async () => {
  const f = intakeFixture(testContext());
  const id = f.ok(await f.run([...args, '--mode', 'manual'])).slice('bead='.length);
  f.ok(await f.run(args));
  assert.equal(JSON.parse(f.ok(await f.run(['task', 'show', id, '--json']))).metadata.delivery, undefined);
  assert.equal((await f.run([...args, '--delivery', 'pr'])).status, 2);
  assert.equal((await f.run([...args, '--blocker', '--delivery', 'none'])).status, 2);
  assert.equal(JSON.parse(f.ok(await f.run(['task', 'show', id, '--json']))).mode, 'manual');
  assert.equal((await f.run([...args, '--blocker', '--mode', 'auto'])).status, 2);
});

test.each(['mode', 'delivery'])('task import directs the lead to repair invalid %s metadata', async key => {
  const f = intakeFixture(testContext());
  const id = f.ok(await f.run([...args, '--blocker'])).slice('bead='.length);
  f.beads('update', id, '--set-metadata', key + '=invalid');
  const out = await f.run([...args, '--mode', 'manual']);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /invalid.*orch task mode/);
  f.write('words','Keep it local.');
  f.ok(await f.run(['task','mode',id,'manual','--file',f.env['INTAKE_FIXTURE'] + '/words']));
  assert.equal(f.ok(await f.run(args)), 'bead=' + id);
  assert.deepEqual(JSON.parse(f.ok(await f.run(['task','show',id,'--json']))).mode_words,['Keep it local.']);
});

test.each(['mode', 'delivery'])('task import names recovery flags for missing %s', async missing => {
  const f = intakeFixture(testContext());
  f.ok(await f.run([...args, '--blocker']));
  const out = await f.run(missing === 'mode' ? args : [...args, '--mode', 'watch']);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /missing.*orch task mode/);
});

test('task import records explicit no-CI and independent-review settings', async () => {
  const f = intakeFixture(testContext());
  const id = f.ok(await f.run([...args, '--mode', 'manual', '--no-ci', '--independent-review'])).slice('bead='.length);
  assert.deepEqual(f.show(id)['metadata'], { key: 'test-1', mode: 'manual', mode_words: [], no_ci: 'yes', independent_review: 'yes' });
});

for (const [flags, diagnosis] of [
  [['--delivery', 'local-squash'], /watch|auto/],
  [['--blocker', '--no-ci'], /blocker/],
  [['--blocker', '--independent-review'], /blocker/],
] as const) {
  test(`task import refuses ${flags.join(' ')} before a tracker pull`, async () => {
    const f = intakeFixture(testContext());
    const out = await f.run([...args, ...flags]);
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, diagnosis);
    assert.equal(f.read('pulls'), '');
  });
}

test('task import holds a session draft without recorded mode instead of applying the epic default', async () => {
  const f = intakeFixture(testContext());
  const draft = f.create('Draft', '--parent', f.epic, '--metadata', '{"key":"test-1","delivery":"local"}');
  const out = await f.run(args);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /mode/);
  assert.equal(f.read('pulls'), '');
  assert.equal(f.show(draft)['external_ref'] ?? '', '');
});

test('task import JSON distinguishes a new bead from a repeated import', async () => {
  const f = intakeFixture(testContext());
  const jsonArgs = ['task', 'import', url, '--key', 'TEST-1', '--json'];
  const first: unknown = JSON.parse(f.ok(await f.run(jsonArgs)));
  const [ticket] = f.lookup(url);
  assert.ok(ticket);
  assert.deepEqual(first, { bead: ticket['id'], key: 'test-1', created: true });
  assert.deepEqual(JSON.parse(f.ok(await f.run(jsonArgs))), { bead: ticket['id'], key: 'test-1', created: false });
});

test('task import JSON recognizes a draft that already holds the key', async () => {
  const f = intakeFixture(testContext());
  const draft = f.create('Draft', '--parent', f.epic, '--metadata', '{"key":"test-1","mode":"watch","delivery":"local"}');
  assert.deepEqual(JSON.parse(f.ok(await f.run([...args, '--json']))), { bead: draft, key: 'test-1', created: false });
});

test('task import JSON reports a new blocker bead even when a draft holds the key', async () => {
  const f = intakeFixture(testContext());
  const draft = f.create('Draft', '--parent', f.epic, '--metadata', '{"key":"test-1"}');
  const out: unknown = JSON.parse(f.ok(await f.run([...args, '--blocker', '--json'])));
  const [ticket] = f.lookup(url);
  assert.ok(ticket && ticket['id'] !== draft);
  assert.deepEqual(out, { bead: ticket['id'], key: 'test-1', created: true });
});

test('task import duplicate references name both beads and point to the first match', async () => {
  const f = intakeFixture(testContext());
  const older = f.create('Older ticket', '--external-ref', url);
  const newest = f.create('Newer ticket', '--external-ref', url);
  const next = `orch task show ${newest}`;
  const message = `duplicate external_ref: ${url} (${newest}, ${older})`;
  const text = await f.run(args);
  assert.equal(text.status, 5);
  assert.equal(text.stderr.trim(), `error=duplicate_ref message=${JSON.stringify(message)} next=${JSON.stringify(next)}`);
  const json = await f.run([...args, '--json']);
  assert.equal(json.status, 5);
  assert.deepEqual(JSON.parse(json.stderr), { error: { code: 'duplicate_ref', exit: 5, message, next, retry: false } });
  assert.equal(f.read('pulls'), '');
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
  assert.match(out.stderr, /^error=pull_skipped_after_write message=.*second pull skipped/);
  assert.ok(records(f.beads('comments', id, '--json')).some((row) => row['text'] === 'event=blocked reason=pull-skipped'));
});

test('task import holds a ticket the tracker reports not found', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const id = f.ok(await f.run(args)).slice('bead='.length);
  f.write('pulls', '');
  const out = await f.run(args, { INTAKE_MODE: 'not-found' });
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /^error=tracker_ticket_not_found message=.*not found/);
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

test('task import refuses a key that another ticket of the epic holds, before pulling', async () => {
  const f = intakeFixture(testContext());
  const id = f.ok(await f.run(['task', 'import', 'https://linear.app/team/issue/TEST-1', '--key', 'same'])).slice('bead='.length);
  const pulled = f.read('pulls');
  const clash = await f.run(['task', 'import', 'https://linear.app/team/issue/TEST-2', '--key', 'same']);
  assert.equal(clash.status, 1);
  assert.match(clash.stderr, new RegExp(`^error=task_key_conflict message=.*${id}`));
  assert.equal(f.read('pulls'), pulled);
  assert.equal(f.ok(await f.run(['task', 'import', 'https://linear.app/team/issue/TEST-1', '--key', 'same'])), `bead=${id}`);
});
