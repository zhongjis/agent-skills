import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { testContext, type Context } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { TerminalWatch } from '../../src/watch.ts';
import { isTerminalId } from '../../src/hc.ts';
import { bead, comment, sessionFixture, terminal } from '../fixtures/session.ts';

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
test('quiet wakes ignore a restored Goal banner and still show a numbered chooser', () => {
  const banner = 'Goal blocked (/goal resume)';
  for (const [screen, detail] of [[banner, '15m'], [`${banner}\n❯ 2. Custom`, '15m: ❯ 2. Custom']] as const) {
    const watch = checker();
    const working = observation('working', screen);
    watch.check(working, 0);
    assert.deepEqual(watch.check(working, 900000), { reason: 'quiet', target: address, detail });
  }
});
function fastClock(ctx: Context, fastSettle = false) {
  const sleep = timers.setTimeout;
  const now = performance.now.bind(performance);
  let elapsed = 0;
  if (fastSettle) performance.now = () => now() + elapsed;
  timers.setTimeout = async (ms = 0, ...args) => {
    if (fastSettle && (ms === 250 || ms === 4750)) {
      const result = await sleep(1, ...args);
      elapsed += ms;
      return result;
    }
    return sleep(ms === 10_000 || ms === 60_000 ? 1 : ms, ...args);
  };
  ctx.after(() => {
    timers.setTimeout = sleep;
    if (fastSettle) performance.now = now;
  });
}

for (const stream of ['event', 'eof']) test.serial(`watch standalone hc ${stream} wakes without epic or cursor`, async () => {
  const ctx = testContext();
  const sleep = timers.setTimeout;
  timers.setTimeout = (ms = 0, ...args) => sleep(ms === 250 ? 1 : ms, ...args);
  ctx.after(() => { timers.setTimeout = sleep; });
  const worker = { address, name: 'w-task', created_ms: 1, state: 'live', status: { state: 'working' }, turn: 1, labels: { orch: terminal }, screen: 'working' };
  const f = sessionFixture(ctx, { terminals: [worker] });
  const out = await f.run(['epic', 'watch', '--agent', 'w-task', '--timeout', '10s'], { ORCH_FIXTURE_STREAM: stream });
  assert.equal(out.status, 0, out.stderr); assert.match(out.stdout, /^wake finished w-task/);
  assert.equal(existsSync(join(f.dir, 'state', 't-orch', 'cursor.json')), false);
});

test.serial('watch ignores a review note and wakes on the next report comment', async () => {
  const ctx = testContext();
  fastClock(ctx);
  const review = bead('review', { assignee: 'r-review', status: 'in_progress', metadata: { session: terminal, review_head: head } });
  const f = sessionFixture(ctx, {
    terminals: [], beads: [sessionEpic, review], comments: { epic: [watchMode] },
    beadUpdates: [null, { id: review.id, updated_at: '2026-01-01T00:01:00Z', comment: comment('note', 'event=note text=working') },
      { id: review.id, updated_at: '2026-01-01T00:02:00Z', comment: report('report', 'r-review') }],
  });
  const out = await f.run(['epic', 'watch', '--timeout', '15s']);
  assert.deepEqual(out, { status: 0, stdout: `wake report review comment=report kind=done head=${head}\n`, stderr: '' });
  assert.equal(f.read().comments['review']?.at(-1)?.id, 'report');
});

test.serial('watch ignores a task log and wakes on the next report comment', async () => {
  const ctx = testContext();
  fastClock(ctx);
  const task = bead('task', { parent: 'epic', assignee: 'w-task', status: 'in_progress' });
  const f = sessionFixture(ctx, {
    terminals: [], beads: [sessionEpic, task], comments: { epic: [watchMode] },
    beadUpdates: [null, { id: task.id, updated_at: '2026-01-01T00:01:00Z', comment: comment('note', 'event=note text=working') },
      { id: task.id, updated_at: '2026-01-01T00:02:00Z', comment: report('report', 'w-task') }],
  });
  const out = await f.run(['epic', 'watch', '--timeout', '15s']);
  assert.deepEqual(out, { status: 0, stdout: `wake report task comment=report kind=done head=${head}\n`, stderr: '' });
  assert.equal(f.read().comments['task']?.at(-1)?.id, 'report');
});

test('watch reports unread assigned-actor IDs before taking the terminal baseline', async () => {
  const ctx = testContext();
  const task = bead('task', { parent: sessionEpic.id, assignee: 'w-task', status: 'in_progress' });
  const worker = { address, name: 'w-task', state: 'live', labels: { orch: terminal } };
  const f = sessionFixture(ctx, { terminals: [worker], beads: [sessionEpic, task], comments: {
    epic: [watchMode], task: [report('1', 'w-other'), report('2', 'w-task')],
  } });
  const out = await f.run(['epic', 'watch', '--timeout', '5s'], { ORCH_FIXTURE_STALL: '1' });
  assert.deepEqual(out, { status: 0, stdout: `wake report task comment=2 kind=done head=${head}\n`, stderr: '' });
});

test('watch honors only subsequent acknowledgements from the owner on the same bead', async () => {
  const ctx = testContext();
  const task = bead('task', { parent: sessionEpic.id, assignee: 'w-task', status: 'in_progress' });
  const peer = bead('peer', { parent: sessionEpic.id, assignee: 'w-peer', status: 'in_progress' });
  const url = 'https://github.com/fixture/repo/pull/7';
  const split = 'https://github.com/fixture/repo/pull/8';
  const f = sessionFixture(ctx, { terminals: [], beads: [sessionEpic, task, peer], comments: {
    task: [report('1', 'w-task', `kind=pr-opened pr=${url}`), comment('2', 'event=acked report=1'),
      comment('3', `event=merged head=${head} pr=${split}`), comment('4', 'event=acked report=5'),
      report('5', 'w-task', `kind=pushed pr=${split}`), { ...comment('6', 'event=acked report=5'), author: 'o-t-other' },
      comment('7', 'event=re-instructed ack=5')],
    peer: [comment('8', 'event=acked report=5')],
  } });
  const out = await f.run(['epic', 'watch', '--task', task.id, '--task', peer.id, '--once']);
  assert.deepEqual(out, { status: 0, stdout: `wake report task comment=5 kind=pushed head=${head} pr=${split}\n`, stderr: '' });
});

test('watch refuses an explicitly watched task owned by another recipient', async () => {
  const foreign = bead('foreign', { issue_type: 'epic', metadata: { session: 't-other' } });
  const task = bead('task', { parent: foreign.id, assignee: 'w-task', status: 'in_progress' });
  const f = sessionFixture(testContext(), { terminals: [], beads: [foreign, task], comments: { task: [report('1', 'w-task')] } });
  const out = await f.run(['epic', 'watch', '--task', task.id, '--once']);
  assert.equal(out.status, 1, out.stderr);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /^error=task_not_in_session .*another recipient/);
});

test('watch resolves the owner through a parent-child dependency without a parent field', async () => {
  const ctx = testContext();
  const task = bead('task', { assignee: 'w-task', status: 'in_progress', dependencies: [{ id: sessionEpic.id, dependency_type: 'parent-child' }] });
  const f = sessionFixture(ctx, { terminals: [], beads: [sessionEpic, task], comments: {
    task: [report('1', 'w-task'), comment('2', 'event=acked report=1')],
  } });
  const out = await f.run(['epic', 'watch', '--task', task.id, '--once']);
  assert.equal(out.status, 4, out.stdout || out.stderr);
});

test('watch refuses malformed owner metadata rather than trusting the caller to acknowledge a report', async () => {
  const ctx = testContext();
  const parent = bead('parent', { metadata: { session: ['t-owner'] } });
  const task = bead('task', { parent: parent.id, assignee: 'w-task', status: 'in_progress' });
  const f = sessionFixture(ctx, { terminals: [], beads: [parent, task], comments: {
    task: [report('1', 'w-task'), comment('2', 'event=acked report=1')],
  } });
  const out = await f.run(['epic', 'watch', '--task', task.id, '--once']);
  assert.equal(out.status, 1);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /invalid session on parent/);
});

test('watch --after defers exact reports only for that invocation', async () => {
  const ctx = testContext();
  const task = bead('task', { metadata: { session: terminal }, assignee: 'w-task', status: 'in_progress' });
  const f = sessionFixture(ctx, { terminals: [], beads: [task], comments: {
    task: [report('1', 'w-task'), report('2', 'w-task'), report('3', 'w-task')],
  } });
  const args = ['epic', 'watch', '--task', task.id, '--once'];
  const deferred = await f.run([...args, '--after', '2', '--after', '1']);
  assert.deepEqual(deferred, { status: 0, stdout: `wake report task comment=3 kind=done head=${head}\n`, stderr: '' });
  const fresh = await f.run(args);
  assert.deepEqual(fresh, { status: 0, stdout: `wake report task comment=1 kind=done head=${head}\n`, stderr: '' });
});

for (const resolution of ['current assignee', 'launch ORCH_BEAD']) test(`watch --agent resolves a report by ${resolution}`, async () => {
  const ctx = testContext();
  const name = resolution === 'current assignee' ? 'r-review' : 'w-task';
  const previous = bead('prior', { assignee: name, status: 'blocked' });
  const current = bead('current', { assignee: name, status: 'in_progress' });
  const worker = { address, name, labels: { orch: terminal }, state: 'live', argv: ['env', 'ORCH_BEAD=prior', 'pi'] };
  const f = sessionFixture(ctx, { terminals: [worker],
    beads: resolution === 'current assignee' ? [previous, current] : [previous],
    comments: { prior: [report('1', name)], current: [report('2', name)] },
  });
  const args = ['epic', 'watch', '--agent', name, '--once'];
  assert.equal((await f.run(args, { HC_TERMINAL_ID: undefined })).status, 1);
  const out = await f.run(args);
  const expected = resolution === 'current assignee' ? 'current comment=2' : 'prior comment=1';
  assert.deepEqual(out, { status: 0, stdout: `wake report ${expected} kind=done head=${head}\n`, stderr: '' });
});

test('watch --once exits quiet when only closed or acknowledged beads have reports', async () => {
  const ctx = testContext();
  const closed = bead('closed', { assignee: 'w-closed', status: 'closed' });
  const task = bead('task', { assignee: 'w-task', status: 'in_progress' });
  const worker = { address, name: 'w-task', labels: { orch: terminal }, state: 'live', status: 'working', screen: 'working' };
  const f = sessionFixture(ctx, { terminals: [worker], beads: [closed, task], comments: {
    closed: [report('1', 'w-closed')], task: [report('2', 'w-task'), comment('3', 'event=acked report=2')],
  } });
  const out = await f.run(['epic', 'watch', '--task', closed.id, '--task', task.id, '--once'], { ORCH_FIXTURE_STREAM: 'fail' });
  assert.deepEqual(out, { status: 4, stdout: '', stderr: '' });
  assert.equal(f.subscriptions(), 0);
});

test.each(['question', 'failed', 'blocked', 'done'])('manual %s wakes epic watch', async kind => {
  const task = bead('task', { parent: sessionEpic.id, assignee: 'w-task', status: 'in_progress', metadata: { mode: 'manual', mode_words: [] } });
  const f = sessionFixture(testContext(), { beads: [sessionEpic, task], comments: { epic: [watchMode], task: [report('7', 'w-task', 'kind=' + kind)] } });
  const out = await f.run(['epic', 'watch', '--once']);
  assert.deepEqual(out, { status: 0, stdout: `wake report task comment=7 kind=${kind} head=${head}\n`, stderr: '' });
});

test('watch JSON separates report fields from the wake reason', async () => {
  const task = bead('task', { metadata: { session: terminal }, assignee: 'w-task', status: 'in_progress' });
  const pr = 'https://github.com/fixture/repo/pull/42';
  const f = sessionFixture(testContext(), { beads: [task], comments: { task: [report('7', 'w-task', `kind=pr-opened pr=${pr}`)] } });
  const out = await f.run(['epic', 'watch', '--task', task.id, '--once', '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { wake: 'report', target: task.id, comment: '7', kind: 'pr-opened', head, pr, detail: null, screen: [] });
});

test('watch without a caller or explicit targets refuses with a target-required code', async () => {
  const f = sessionFixture(testContext());
  const out = await f.run(['epic', 'watch', '--once'], { HC_TERMINAL_ID: '' });
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /^error=watch_target_required /);
});

test('watch without an active session refuses with a session code', async () => {
  const f = sessionFixture(testContext());
  const out = await f.run(['epic', 'watch', '--once']);
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /^error=session_not_active /);
});

test('watch JSON emits a null wake on quiet --once', async () => {
  const f = sessionFixture(testContext(), { beads: [sessionEpic] });
  const out = await f.run(['epic', 'watch', '--task', sessionEpic.id, '--once', '--json']);
  assert.deepEqual(out, { status: 4, stdout: '{"wake":null}\n', stderr: '' });
});

test('watch JSON separates terminal detail and screen lines', async () => {
  const f = sessionFixture(testContext(), { terminals: [{ address, name: 'w-task', labels: { orch: terminal }, state: 'live', status: { state: 'blocked' }, turn: 3, screen: 'first\nsecond' }] });
  const out = await f.run(['epic', 'watch', '--agent', 'w-task', '--once', '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { wake: 'settled', target: 'w-task', address, comment: null, kind: null, head: null,
    pr: null, detail: 'status=blocked turn=3', screen: ['first', 'second'] });
});

test('watch --once immediately wakes on a finished standalone terminal', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { terminals: [{ address, state: 'finished', name: 'w-task', labels: { orch: terminal } }] });
  const out = await f.run(['epic', 'watch', '--agent', 'w-task', '--once']);
  assert.deepEqual(out, { status: 0, stdout: `wake finished w-task\n`, stderr: '' });
});

test('watch --once immediately wakes on a blocked or error terminal and stays quiet on working', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  for (const [status, wake] of [['blocked', true], ['error', false], ['working', false], ['error', true]] as const) {
    f.save({ ...f.read(),
      terminals: [{ address, name: 'w-task', created_ms: 1, state: 'live', status: { state: status }, turn: 2, labels: { orch: terminal }, screen: 'Prompt?' }],
      beads: [sessionEpic], comments: { epic: [watchMode] },
    });
    const out = await f.run(['epic', 'watch', '--once']);
    if (wake) {
      assert.equal(out.status, 0, out.stderr);
      assert.match(out.stdout, new RegExp(`^wake settled w-task status=${status} turn=2`));
    } else assert.deepEqual(out, { status: 4, stdout: '', stderr: '' });
  }
});

test.serial('watch --task also watches the assigned worker terminal and wakes when it settles', async () => {
  const ctx = testContext();
  fastClock(ctx, true);
  const task = bead('task', { assignee: 'w-task', status: 'in_progress' });
  const worker = { address, name: 'w-task', created_ms: 1, state: 'live', status: { state: 'error' }, turn: 1, labels: { orch: terminal }, screen: 'boom' };
  const f = sessionFixture(ctx, { terminals: [worker], beads: [task], comments: {} });
  const out = await f.run(['epic', 'watch', '--task', 'task', '--timeout', '15s']);
  assert.equal(out.status, 0, out.stderr); assert.match(out.stdout, /^wake settled w-task status=error/);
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

test.serial('watch with explicit --agent excludes other --task assignee terminals while still waking on bead changes', async () => {
  const ctx = testContext();
  fastClock(ctx);
  const taskA = bead('task-a', { assignee: 'w-a', status: 'in_progress' });
  const taskB = bead('task-b', { assignee: 'w-b', status: 'in_progress' });
  const termA = { address: 't-a', name: 'w-a', created_ms: 1, state: 'live', status: { state: 'error' }, turn: 1, labels: { orch: terminal }, screen: 'boom' };
  const termB = { address: 't-b', name: 'w-b', created_ms: 1, state: 'live', status: { state: 'working' }, turn: 1, labels: { orch: terminal }, screen: 'working' };
  const f = sessionFixture(ctx, {
    terminals: [termA, termB],
    beads: [taskA, taskB],
    comments: {},
    beadUpdatesOnId: true,
    beadUpdates: [null, { id: taskA.id, updated_at: '2026-01-01T00:01:00Z', comment: report('r', 'w-a', 'kind=pushed') }],
  });
  const out = await f.run(['epic', 'watch', '--agent', 'w-b', '--task', 'task-a', '--task', 'task-b', '--timeout', '15s']);
  assert.deepEqual(out, { status: 0, stdout: `wake report task-a comment=r kind=pushed head=${head}\n`, stderr: '' });
});

test.serial('watch wakes on an epic comment without an update timestamp change', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, {
    terminals: [], beads: [sessionEpic], comments: {}, beadUpdatesOnId: true,
    beadUpdates: [null, { id: sessionEpic.id, updated_at: sessionEpic.updated_at, comment: watchMode }],
  });
  const sleep = timers.setTimeout;
  timers.setTimeout = (ms, ...args) => sleep(ms === 10_000 ? 1 : ms, ...args);
  ctx.after(() => { timers.setTimeout = sleep; });
  const out = await f.run(['epic', 'watch', '--task', sessionEpic.id, '--timeout', '10s']);
  assert.deepEqual(out, { status: 0, stdout: `wake bead ${sessionEpic.id}\n`, stderr: '' });
});

test('watch stays quiet on a brief epic fixture with no comment count', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [sessionEpic] });
  const out = await f.run(['epic', 'watch', '--task', sessionEpic.id, '--once']);
  assert.deepEqual(out, { status: 4, stdout: '', stderr: '' });
});

test('watch refuses a malformed epic comment count', async () => {
  const ctx = testContext();
  const row = { ...sessionEpic, comment_count: '1' };
  const f = sessionFixture(ctx, { beads: [row] });
  const out = await f.run(['epic', 'watch', '--task', row.id, '--once']);
  assert.equal(out.status, 1);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /invalid comment count on epic/);
});

test.serial('watch resubscription backs off exponentially after short failed streams', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { terminals: [{ address, name: 'w-task', labels: { orch: terminal }, state: 'live', status: 'working', turn: 1, screen: 'working' }] });
  const times: number[] = [];
  let elapsed = 0;
  let fireTimeout: (() => void) | undefined;
  const origSetTimeout = globalThis.setTimeout;
  const sleep = timers.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 4000) {
      fireTimeout = fn;
      return origSetTimeout(() => {}, 60_000);
    }
    return origSetTimeout(fn, ms, ...rest);
  }) as typeof globalThis.setTimeout;
  timers.setTimeout = async (ms = 0, value, options) => {
    if (ms === 250 || ms === 500 || ms === 1000 || ms === 2000 || ms === 4000) {
      elapsed += ms;
      if (elapsed >= 4000) {
        fireTimeout?.();
        return sleep(10_000, value, options);
      }
      return sleep(0, value, options);
    }
    return sleep(ms === 60_000 ? 60_000 : 1, value, options);
  };
  ctx.after(() => {
    globalThis.setTimeout = origSetTimeout;
    timers.setTimeout = sleep;
  });
  const baseHc = f.fakes.get('hc');
  assert.ok(baseHc);
  f.fakes.set('hc', (args, call) => {
    if (args[0] === 'events') times.push(elapsed);
    return baseHc(args, call);
  });
  const out = await f.run(['epic', 'watch', '--agent', 'w-task', '--timeout', '4s'], { ORCH_FIXTURE_STREAM: 'fail' });
  assert.equal(out.status, 6, out.stderr);
  assert.match(out.stderr, /^error=timeout /);
  assert.ok(times.length >= 4, JSON.stringify(times));
  for (const [index, minimum] of [250, 500, 1000].entries()) {
    assert.ok((times[index + 1] ?? 0) - (times[index] ?? 0) >= minimum, JSON.stringify(times));
  }
});
