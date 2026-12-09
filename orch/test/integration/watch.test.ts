import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { TerminalWatch } from '../../src/watch.ts';
import { isTerminalId } from '../../src/hc.ts';
import { bead, comment, fixture, sessionFixture, terminal } from '../fixtures/session.ts';

const address = 't-worker';
if (!isTerminalId(address)) throw new Error('invalid fixture address');
const observation = (status: string, screen = 'Working', state = 'live') => [{ target: address, screen, fact: { address, status, state, created_ms: 1, turn: 1, fingerprint: screen } }];
const checker = () => new TerminalWatch(undefined);
const head = 'a'.repeat(40);
const report = (id: string, author: string, fields = 'kind=done') => ({ ...comment(id, `event=report ${fields} head=${head}`), author });
const watchMode = comment('mode', 'event=mode flags=--watch max=none');
const sessionEpic = bead('epic', { issue_type: 'epic', metadata: { session: terminal } });

test('watch blocked/error recheck takes five seconds', () => {
  for (const status of ['blocked', 'error']) {
    const w = checker(); assert.equal(w.check(observation(status), 0), 5000);
    assert.equal(typeof w.check(observation(status), 4999), 'number');
    assert.deepEqual(w.check(observation(status), 5000), { reason: 'settled', target: address, detail: `status=${status} turn=1`, screen: ['Working'] });
  }
});
test('watch idle/done settles after thirty seconds and caps screen', () => {
  for (const status of ['idle', 'done']) {
    const w = checker(), screen = Array.from({ length: 60 }, (_, i) => `${i} ${'x'.repeat(250)}`).join('\n');
    w.check(observation(status, screen), 0);
    assert.equal(typeof w.check(observation(status, screen), 29999), 'number');
    const result = w.check(observation(status, screen), 30000);
    assert.notEqual(typeof result, 'number');
    if (typeof result === 'number') return;
    assert.equal(result.screen?.length, 8); assert.ok(result.screen?.every(line => line.length <= 200));
  }
});
test('watch Pi Compacting and background tasks never settle as idle', () => {
  for (const screen of ['Compacting', '◉ 2 bg tasks']) {
    const w = checker(); w.check(observation('idle', screen), 0);
    assert.equal(typeof w.check(observation('idle', screen), 30000), 'number');
  }
});
test('watch session baseline ignores a working agent screen churn', () => {
  const w = new TerminalWatch([{ address, status: 'working', state: 'live', created_ms: 1, turn: 1, fingerprint: 'in 64k' }]);
  assert.equal(typeof w.check(observation('working', 'in 70k out 400'), 0), 'number');
  assert.equal(typeof w.check(observation('working', 'in 80k out 900'), 5000), 'number');
});
test('watch crash scan excludes hibernated lines', () => {
  for (const [screen, expected] of [['uncaughtException', 'exited'], ['hibernated uncaughtException', 'done']]) {
    const w = checker(); w.check(observation('done', screen), 0);
    const result = w.check(observation('done', screen), 30000);
    assert.notEqual(typeof result, 'number'); if (typeof result !== 'number') assert.match(result.detail ?? '', new RegExp(`status=${expected}`));
  }
});
test('watch wakes after fifteen quiet minutes and resets on activity', () => {
  const w = checker(); w.check(observation('working'), 0);
  assert.equal(typeof w.check(observation('working'), 899999), 'number');
  const result = w.check(observation('working'), 900000);
  assert.notEqual(typeof result, 'number'); if (typeof result !== 'number') assert.equal(result.reason, 'quiet');
  assert.equal(typeof w.check(observation('working', 'new screen'), 900001), 'number');
});
for (const stream of ['event', 'eof']) test(`watch standalone hc ${stream} wakes without epic or cursor`, () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const tool = readFileSync(new URL('../fixtures/watch-tools.mjs', import.meta.url), 'utf8');
  writeFileSync(join(f.bin, 'hc'), `#!${process.execPath}\n${tool}`, { mode: 0o755 });
  const worker = { address, name: 'worker', created_ms: 1, state: 'live', status: { state: 'working' }, turn: 1, labels: {}, screen: 'working' };
  writeFileSync(f.env['ORCH_FIXTURE'] ?? '', JSON.stringify({ terminals: [worker] }));
  f.env['ORCH_FIXTURE_STREAM'] = stream;
  const out = f.run(['session', 'watch', '--terminal', address, '--timeout', '10s']);
  assert.equal(out.status, 0, out.stderr); assert.match(out.stdout, /^wake finished t-worker/);
  assert.equal(existsSync(join(f.dir, 'state', 't-orch', 'cursor.json')), false);
});

test('watch ignores a review note and wakes on the next report comment', () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const env = bdHcTools(f);
  const review = bead('review', { assignee: 'r-review', status: 'in_progress', metadata: { session: terminal, review_head: head } });
  const state = f.env['ORCH_FIXTURE'] ?? '';
  writeFileSync(state, JSON.stringify({ terminals: [], beads: [sessionEpic, review], comments: { epic: [watchMode] },
    beadUpdates: [null, { id: review.id, updated_at: '2026-01-01T00:01:00Z', comment: comment('note', 'event=note text=working') },
      { id: review.id, updated_at: '2026-01-01T00:02:00Z', comment: report('report', 'r-review') }],
  }));
  const out = f.run(['session', 'watch', '--timeout', '15s'], env);
  assert.deepEqual(out, { status: 0, stdout: `wake report review comment=report kind=done head=${head}\n`, stderr: '' });
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).comments.review.at(-1).id, 'report');
});

function bdHcTools(f: ReturnType<typeof fixture>, fastSettle = false) {
  const tool = readFileSync(new URL('../fixtures/watch-tools.mjs', import.meta.url), 'utf8');
  for (const program of ['hc', 'bd']) writeFileSync(join(f.bin, program), `#!${process.execPath}\n${tool}`, { mode: 0o755 });
  const clock = join(f.dir, 'watch-clock.mjs');
  writeFileSync(clock, `import timers from 'node:timers/promises';
const sleep = timers.setTimeout;
const now = performance.now.bind(performance);
let elapsed = 0;
if (${fastSettle}) performance.now = () => now() + elapsed;
timers.setTimeout = async (ms, ...args) => {
  if (${fastSettle} && (ms === 250 || ms === 4750)) {
    const result = await sleep(1, ...args);
    elapsed += ms;
    return result;
  }
  return sleep(ms === 10000 || ms === 60000 ? 1 : ms, ...args);
};`);
  return { BUN_OPTIONS: `--preload=${clock}` };
}

test('watch ignores a task note and wakes on the next report comment', () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const env = bdHcTools(f);
  const task = bead('task', { parent: 'epic', assignee: 'w-task', status: 'in_progress' });
  const state = f.env['ORCH_FIXTURE'] ?? '';
  writeFileSync(state, JSON.stringify({ terminals: [], beads: [sessionEpic, task], comments: { epic: [watchMode] },
    beadUpdates: [null, { id: task.id, updated_at: '2026-01-01T00:01:00Z', comment: comment('note', 'event=note text=working') },
      { id: task.id, updated_at: '2026-01-01T00:02:00Z', comment: report('report', 'w-task') }],
  }));
  const out = f.run(['session', 'watch', '--timeout', '15s'], env);
  assert.deepEqual(out, { status: 0, stdout: `wake report task comment=report kind=done head=${head}\n`, stderr: '' });
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).comments.task.at(-1).id, 'report');
});

test('watch reports unread assigned-actor IDs before taking the terminal baseline', async () => {
  const ctx = testContext();
  const task = bead('task', { parent: sessionEpic.id, assignee: 'w-task', status: 'in_progress' });
  const worker = { address, name: 'w-task', state: 'live', labels: { orch: terminal } };
  const f = sessionFixture(ctx, { terminals: [worker], beads: [sessionEpic, task], comments: {
    epic: [watchMode], task: [report('1', 'w-other'), report('2', 'w-task')],
  } });
  const out = await f.run(['session', 'watch', '--timeout', '5s'], { ORCH_FIXTURE_STALL: '1' });
  assert.deepEqual(out, { status: 0, stdout: `wake report task comment=2 kind=done head=${head}\n`, stderr: '' });
});

test('watch honors only subsequent acknowledgements from the owner on the same bead', async () => {
  const ctx = testContext();
  const batch = bead('batch', { parent: sessionEpic.id });
  const task = bead('task', { parent: batch.id, assignee: 'w-task', status: 'in_progress' });
  const peer = bead('peer', { parent: sessionEpic.id, assignee: 'w-peer', status: 'in_progress' });
  const url = 'https://github.com/fixture/repo/pull/7';
  const split = 'https://github.com/fixture/repo/pull/8';
  const f = sessionFixture(ctx, { terminals: [], beads: [sessionEpic, batch, task, peer], comments: {
    task: [report('1', 'w-task', `kind=pr-opened pr=${url}`), comment('2', 'event=acked report=1'),
      comment('3', `event=merged head=${head} pr=${split}`), comment('4', 'event=acked report=5'),
      report('5', 'w-task', `kind=pushed pr=${split}`), { ...comment('6', 'event=acked report=5'), author: 'o-t-other' },
      comment('7', 'event=re-instructed ack=5')],
    peer: [comment('8', 'event=acked report=5')],
  } });
  const out = await f.run(['session', 'watch', '--bead', task.id, '--bead', peer.id, '--once'], { HC_TERMINAL_ID: 't-unrelated' });
  assert.deepEqual(out, { status: 0, stdout: `wake report task comment=5 kind=pushed head=${head} pr=${split}\n`, stderr: '' });
});

test('watch resolves the owner through a parent-child dependency without a parent field', async () => {
  const ctx = testContext();
  const task = bead('task', { assignee: 'w-task', status: 'in_progress', dependencies: [{ id: sessionEpic.id, dependency_type: 'parent-child' }] });
  const f = sessionFixture(ctx, { terminals: [], beads: [sessionEpic, task], comments: {
    task: [report('1', 'w-task'), comment('2', 'event=acked report=1')],
  } });
  const out = await f.run(['session', 'watch', '--bead', task.id, '--once'], { HC_TERMINAL_ID: 't-unrelated' });
  assert.equal(out.status, 4, out.stdout || out.stderr);
});

test('watch refuses malformed owner metadata rather than trusting the caller to acknowledge a report', async () => {
  const ctx = testContext();
  const parent = bead('parent', { metadata: { session: ['t-owner'] } });
  const task = bead('task', { parent: parent.id, assignee: 'w-task', status: 'in_progress' });
  const f = sessionFixture(ctx, { terminals: [], beads: [parent, task], comments: {
    task: [report('1', 'w-task'), comment('2', 'event=acked report=1')],
  } });
  const out = await f.run(['session', 'watch', '--bead', task.id, '--once']);
  assert.equal(out.status, 1);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /invalid session on parent/);
});

test('watch --after defers exact reports only for that invocation', async () => {
  const ctx = testContext();
  const task = bead('task', { assignee: 'w-task', status: 'in_progress' });
  const f = sessionFixture(ctx, { terminals: [], beads: [task], comments: {
    task: [report('1', 'w-task'), report('2', 'w-task'), report('3', 'w-task')],
  } });
  const args = ['session', 'watch', '--bead', task.id, '--once'];
  const deferred = await f.run([...args, '--after', '2', '--after', '1']);
  assert.deepEqual(deferred, { status: 0, stdout: `wake report task comment=3 kind=done head=${head}\n`, stderr: '' });
  const fresh = await f.run(args);
  assert.deepEqual(fresh, { status: 0, stdout: `wake report task comment=1 kind=done head=${head}\n`, stderr: '' });
});

for (const resolution of ['current assignee', 'launch ORCH_BEAD']) test(`watch --terminal resolves a report by ${resolution}`, async () => {
  const ctx = testContext();
  const name = resolution === 'current assignee' ? 'r-review' : 'w-task';
  const previous = bead('prior', { assignee: name, status: 'blocked' });
  const current = bead('current', { assignee: name, status: 'in_progress' });
  const worker = { address, name, state: 'live', argv: ['env', 'ORCH_BEAD=prior', 'pi'] };
  const f = sessionFixture(ctx, { terminals: [worker],
    beads: resolution === 'current assignee' ? [previous, current] : [previous],
    comments: { prior: [report('1', name)], current: [report('2', name)] },
  });
  const out = await f.run(['session', 'watch', '--terminal', name, '--once'], { HC_TERMINAL_ID: undefined });
  const expected = resolution === 'current assignee' ? 'current comment=2' : 'prior comment=1';
  assert.deepEqual(out, { status: 0, stdout: `wake report ${expected} kind=done head=${head}\n`, stderr: '' });
});

test('watch --once exits quiet when only closed or acknowledged beads have reports', () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const env = bdHcTools(f);
  const closed = bead('closed', { assignee: 'w-closed', status: 'closed' });
  const task = bead('task', { assignee: 'w-task', status: 'in_progress' });
  const worker = { address, name: 'w-task', state: 'live', status: 'working', screen: 'working' };
  writeFileSync(f.env['ORCH_FIXTURE'] ?? '', JSON.stringify({ terminals: [worker], beads: [closed, task], comments: {
    closed: [report('1', 'w-closed')], task: [report('2', 'w-task'), comment('3', 'event=acked report=2')],
  } }));
  const out = f.run(['session', 'watch', '--bead', closed.id, '--bead', task.id, '--once'], { ...env, ORCH_FIXTURE_STREAM: 'fail' });
  assert.deepEqual(out, { status: 4, stdout: '', stderr: '' });
  assert.equal(existsSync(`${f.env['ORCH_FIXTURE']}.subscriptions`), false);
});

test('watch --once immediately wakes on a finished standalone terminal', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { terminals: [{ address, state: 'finished', name: 'plain' }] });
  const out = await f.run(['session', 'watch', '--terminal', address, '--once']);
  assert.deepEqual(out, { status: 0, stdout: `wake finished ${address}\n`, stderr: '' });
});

test('watch --once immediately wakes on a blocked or error terminal and stays quiet on working', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  for (const status of ['blocked', 'error']) {
    f.save({ ...f.read(),
      terminals: [{ address, name: 'w-task', created_ms: 1, state: 'live', status: { state: status }, turn: 2, labels: { orch: terminal }, screen: 'Prompt?' }],
      beads: [sessionEpic], comments: { epic: [watchMode] },
    });
    const out = await f.run(['session', 'watch', '--once']);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, new RegExp(`^wake settled ${address} status=${status} turn=2`));
  }
  f.save({ ...f.read(),
    terminals: [{ address, name: 'w-task', created_ms: 1, state: 'live', status: { state: 'working' }, turn: 2, labels: { orch: terminal }, screen: 'Working' }],
    beads: [sessionEpic], comments: { epic: [watchMode] },
  });
  assert.deepEqual(await f.run(['session', 'watch', '--once']), { status: 4, stdout: '', stderr: '' });
});

test('watch --bead also watches the assigned worker terminal and wakes when it settles', () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const env = bdHcTools(f, true);
  const task = bead('task', { assignee: 'w-task', status: 'in_progress' });
  const worker = { address, name: 'w-task', created_ms: 1, state: 'live', status: { state: 'error' }, turn: 1, labels: {}, screen: 'boom' };
  writeFileSync(f.env['ORCH_FIXTURE'] ?? '', JSON.stringify({ terminals: [worker], beads: [task], comments: {} }));
  const out = f.run(['session', 'watch', '--bead', 'task', '--timeout', '15s'], env);
  assert.equal(out.status, 0, out.stderr); assert.match(out.stdout, /^wake settled t-worker status=error/);
});

test('watch session baseline ignores already-settled idle terminals but wakes when a Pi bg task finishes at the same turn', () => {
  const settled = new TerminalWatch([{ address, status: 'done', state: 'live', created_ms: 1, turn: 8, settled: true, bg: 0, fingerprint: 'done' }]);
  assert.equal(typeof settled.check([{ target: address, screen: 'done', fact: { address, status: 'done', state: 'live', created_ms: 1, turn: 8, settled: true, bg: 0, fingerprint: 'done' } }], 0), 'number');
  assert.equal(typeof settled.check([{ target: address, screen: 'done', fact: { address, status: 'done', state: 'live', created_ms: 1, turn: 8, settled: true, bg: 0, fingerprint: 'done' } }], 60_000), 'number');

  const withBg = new TerminalWatch([{ address, status: 'done', state: 'live', created_ms: 1, turn: 8, settled: false, bg: 1, fingerprint: 'bg' }]);
  withBg.check([{ target: address, screen: 'done', fact: { address, status: 'done', state: 'live', created_ms: 1, turn: 8, settled: true, bg: 0, fingerprint: 'done' } }], 0);
  const wake = withBg.check([{ target: address, screen: 'done', fact: { address, status: 'done', state: 'live', created_ms: 1, turn: 8, settled: true, bg: 0, fingerprint: 'done' } }], 30_000);
  assert.notEqual(typeof wake, 'number');
  if (typeof wake !== 'number') assert.equal(wake.reason, 'settled');
});

test('watch with explicit --terminal excludes other --bead assignee terminals while still waking on bead changes', () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const env = bdHcTools(f);
  const taskA = bead('task-a', { assignee: 'w-a', status: 'in_progress' });
  const taskB = bead('task-b', { assignee: 'w-b', status: 'in_progress' });
  const termA = { address: 't-a', name: 'w-a', created_ms: 1, state: 'live', status: { state: 'error' }, turn: 1, labels: {}, screen: 'boom' };
  const termB = { address: 't-b', name: 'w-b', created_ms: 1, state: 'live', status: { state: 'working' }, turn: 1, labels: {}, screen: 'working' };
  writeFileSync(f.env['ORCH_FIXTURE'] ?? '', JSON.stringify({
    terminals: [termA, termB],
    beads: [taskA, taskB],
    comments: {},
    beadUpdatesOnId: true,
    beadUpdates: [null, { id: taskA.id, updated_at: '2026-01-01T00:01:00Z', comment: report('r', 'w-a', 'kind=pushed') }],
  }));
  const out = f.run(['session', 'watch', '--terminal', 't-b', '--bead', 'task-a', '--bead', 'task-b', '--timeout', '15s'], env);
  assert.deepEqual(out, { status: 0, stdout: `wake report task-a comment=r kind=pushed head=${head}\n`, stderr: '' });
});

test('watch wakes on an epic comment without an update timestamp change', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, {
    terminals: [], beads: [sessionEpic], comments: {}, beadUpdatesOnId: true,
    beadUpdates: [null, { id: sessionEpic.id, updated_at: sessionEpic.updated_at, comment: watchMode }],
  });
  const sleep = timers.setTimeout;
  timers.setTimeout = (ms, ...args) => sleep(ms === 10_000 ? 1 : ms, ...args);
  ctx.after(() => { timers.setTimeout = sleep; });
  const out = await f.run(['session', 'watch', '--bead', sessionEpic.id, '--timeout', '10s']);
  assert.deepEqual(out, { status: 0, stdout: `wake bead ${sessionEpic.id}\n`, stderr: '' });
});

test('watch stays quiet on a brief epic fixture with no comment count', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [sessionEpic] });
  const out = await f.run(['session', 'watch', '--bead', sessionEpic.id, '--once']);
  assert.deepEqual(out, { status: 4, stdout: '', stderr: '' });
});

test('watch refuses a malformed epic comment count', async () => {
  const ctx = testContext();
  const row = { ...sessionEpic, comment_count: '1' };
  const f = sessionFixture(ctx, { beads: [row] });
  const out = await f.run(['session', 'watch', '--bead', row.id, '--once']);
  assert.equal(out.status, 1);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /invalid comment count on epic/);
});

test('watch resubscription backs off exponentially after short failed streams', () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const tool = readFileSync(new URL('../fixtures/watch-tools.mjs', import.meta.url), 'utf8');
  writeFileSync(join(f.bin, 'hc'), `#!${process.execPath}\n${tool}`, { mode: 0o755 });
  writeFileSync(f.env['ORCH_FIXTURE'] ?? '', JSON.stringify({ terminals: [{ address, state: 'live', status: 'working', turn: 1, screen: 'working' }] }));
  f.env['ORCH_FIXTURE_STREAM'] = 'fail';
  const out = f.run(['session', 'watch', '--terminal', address, '--timeout', '4s']);
  assert.equal(out.status, 3, out.stderr);
  const times = readFileSync(`${f.env['ORCH_FIXTURE']}.retry-times`, 'utf8').trim().split('\n').map(Number);
  assert.ok(times.length >= 4, JSON.stringify(times));
  for (const [index, minimum] of [250, 500, 1000].entries()) {
    assert.ok((times[index + 1] ?? 0) - (times[index] ?? 0) >= minimum, JSON.stringify(times));
  }
});
