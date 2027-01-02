import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { bead, comment, fixture, sessionFixture, terminal } from '../fixtures/session.ts';

const epic = bead('session', { issue_type: 'epic', metadata: { session: terminal } });
const watch = 'event=mode flags=--watch max=none';
const off = 'event=mode flags=--off max=none';

test('status --all includes only tagged epics whose newest orchestrator mode is on', async () => {
  const ctx = testContext();
  const stopped = bead('stopped', { issue_type: 'epic', metadata: { session: 't-stopped' } });
  const uncommitted = bead('uncommitted', { issue_type: 'epic', metadata: { session: 't-uncommitted' } });
  const untagged = bead('untagged', { issue_type: 'epic' });
  const f = sessionFixture(ctx, { beads: [epic, stopped, uncommitted, untagged], comments: {
    [epic.id]: [comment('10', watch), { ...comment('11', off), author: 'w-task' }, comment('2', off)],
    [stopped.id]: [comment('10', off, '2026-01-01T00:00:00.000000001Z'), comment('11', watch)],
    [uncommitted.id]: [{ ...comment('1', watch), author: 'w-task' }],
    [untagged.id]: [comment('1', watch)],
  } });
  const out = await f.run(['epic', 'status', '--all']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(out.stdout.match(/^Epic: .+$/gm), [`Epic: ${epic.id}`]);
});

test('status shows each recorded task mode and only active PRs in JSON and text', async () => {
  const old = 'https://github.com/fixture/repo/pull/11';
  const current = 'https://github.com/fixture/repo/pull/12';
  const split = 'https://github.com/fixture/repo/pull/13';
  const task = bead('published', { parent: epic.id, assignee: 'w-task', metadata: { mode: 'auto', delivery: 'pr', prs: [split, current] } });
  const waiting = bead('waiting', { parent: epic.id });
  const f = sessionFixture(testContext(), { beads: [epic, task, waiting], comments: {
    [epic.id]: [comment('1', watch)],
    [task.id]: [{ ...comment('2', `event=report replaces=${old} kind=pr-opened pr=${current}`), author: 'w-task' }],
  } });
  const view = await f.run(['epic', 'status', '--json']);
  assert.equal(view.status, 0, view.stderr);
  assert.deepEqual(JSON.parse(view.stdout).tasks.map(({ id, mode, prs }: { id: string; mode: string | null; prs: string[] }) => ({ id, mode, prs })), [
    { id: task.id, mode: 'auto', prs: [split, current] }, { id: waiting.id, mode: null, prs: [] },
  ]);
  const table = await f.run(['epic', 'status']);
  assert.equal(table.status, 0, table.stderr);
  const row = table.stdout.split('\n').find(line => line.startsWith(`| ${task.id} |`));
  assert.match(row ?? '', /\| auto \|/);
  assert.ok(row?.includes(`${split} ${current}`));
});

test('malformed PR metadata flags only the open task in status attention', async () => {
  const invalid = bead('invalid-prs', { parent: epic.id, metadata: { prs: '[' } });
  const pr = 'https://github.com/fixture/repo/pull/19';
  const valid = bead('valid-prs', { parent: epic.id, metadata: { prs: [pr] } });
  const closed = bead('closed-invalid-prs', { parent: epic.id, status: 'closed', metadata: { prs: {} } });
  const f = sessionFixture(testContext(), { beads: [epic, invalid, valid, closed], comments: { [epic.id]: [comment('1', watch)] } });
  const view = await f.run(['epic', 'status', '--json']);
  assert.equal(view.status, 0, view.stderr);
  const data = JSON.parse(view.stdout);
  assert.deepEqual(Object.fromEntries(data.tasks.map((task: { id: string; prs: string[] }) => [task.id, task.prs])),
    { [invalid.id]: [], [valid.id]: [pr], [closed.id]: [] });
  assert.deepEqual(data.attention, [{ task: invalid.id, reason: 'invalid_pr_metadata', comment: null }]);
  const recovery = await f.run(['epic', 'context']);
  assert.equal(recovery.status, 0, recovery.stderr);
  assert.doesNotMatch(recovery.stdout, /Needs attention:/);
  assert.ok(recovery.stdout.includes(pr));
});

test('task ls --ready lists only dispatchable children with closed blocking prerequisites', async () => {
  const ctx = testContext();
  const blocks = (depends_on_id: string) => ({ type: 'blocks', depends_on_id });
  const f = sessionFixture(ctx, { beads: [epic,
    bead('later', { parent: epic.id, status: 'deferred', created_at: '2026-01-02T00:00:00Z' }),
    bead('working', { parent: epic.id, status: 'in_progress', dependencies: [blocks('closed-external')] }),
    bead('blocked-status', { parent: epic.id, status: 'blocked', dependencies: [blocks('closed-local')] }),
    bead('open-status', { parent: epic.id, dependencies: [{ type: 'related', depends_on_id: 'open-external' }] }),
    bead('blocked-by-external', { parent: epic.id, dependencies: [blocks('open-external')] }),
    bead('blocked-by-sibling', { parent: epic.id, dependencies: [blocks('working')] }),
    bead('closed-local', { parent: epic.id, status: 'closed' }),
    bead('closed-external', { status: 'closed', dependencies: [blocks('open-external')] }),
    bead('open-external'),
  ] });
  assert.deepEqual(await f.run(['task', 'ls', '--ready', '--epic', epic.id]), {
    status: 0, stdout: 'open-status\n', stderr: '',
  });
});

test.each(['open', 'canceled', 'replaced', 'succeeded'])('readiness checks both direct prerequisites when the second is %s', async ending => {
  const blocks = (depends_on_id: string) => ({ type: 'blocks', depends_on_id });
  const first = bead('first', { parent: epic.id, status: 'closed' });
  const successor = bead('successor', { parent: epic.id, status: 'closed' });
  const second = bead('second', { parent: epic.id, status: ending === 'open' ? 'open' : 'closed',
    metadata: { ending: ending === 'open' ? 'canceled' : ending },
    dependencies: ending === 'replaced' ? [{ type: 'supersedes', depends_on_id: successor.id }] : [] });
  const waiter = bead('publish', { parent: epic.id, dependencies: [blocks(first.id), blocks(second.id)] });
  const f = sessionFixture(testContext(), { beads: [epic, first, second, successor, waiter] });
  const out = await f.run(['task', 'ls', '--ready', '--epic', epic.id]);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n').filter(Boolean), ending === 'succeeded' ? [waiter.id] : ending === 'open' ? [second.id] : []);
});

test('task ls --ready refuses a child with an unclassifiable dependency', async () => {
  const ctx = testContext();
  const task = bead('task', { parent: epic.id, dependencies: [{ depends_on_id: 'outside' }] });
  const f = sessionFixture(ctx, { beads: [epic, task, bead('outside')] });
  const out = await f.run(['task', 'ls', '--ready']);
  assert.equal(out.status, 1);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /invalid dependency identity/);
});

test('task ls lists every direct epic task with its status, in creation order', async () => {
  const done = bead('z-done', { parent: epic.id, status: 'closed' });
  const pending = bead('a-pending', { parent: epic.id, metadata: { key: 'pending-key' }, created_at: '2026-01-02T00:00:00Z' });
  const working = bead('m-working', { parent: epic.id, status: 'in_progress', created_at: '2026-01-03T00:00:00Z' });
  const f = sessionFixture(testContext(), { beads: [epic, working, pending, done, bead('outside')] });
  assert.deepEqual(await f.run(['task', 'ls', '--epic', epic.id]), {
    status: 0, stdout: 'z-done closed\na-pending open\nm-working in_progress\n', stderr: '',
  });
  const out = await f.run(['task', 'ls', '--epic', epic.id, '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), [
    { id: done.id, key: null, title: done.title, status: 'closed' },
    { id: pending.id, key: 'pending-key', title: pending.title, status: 'open' },
    { id: working.id, key: null, title: working.title, status: 'in_progress' },
  ]);
});

test('task ls --ready emits dispatchable task data in creation order', async () => {
  const first = bead('z-first', { parent: epic.id, title: 'First task' });
  const second = bead('a-second', { parent: epic.id, title: 'Second task', created_at: '2026-01-02T00:00:00Z', metadata: { key: 'next-task' } });
  const f = sessionFixture(testContext(), { beads: [epic, second, first, bead('done', { parent: epic.id, status: 'closed' })] });
  const out = await f.run(['task', 'ls', '--ready', '--epic', epic.id, '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), [
    { id: first.id, key: null, title: first.title }, { id: second.id, key: 'next-task', title: second.title },
  ]);
});

test('orchestrator context restores persisted mode and skill paths when bd is down', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [epic] });
  const init = await f.run(['epic', 'start', '--name', 'resume', '--mode', 'auto', '--max', '7']);
  assert.equal(init.status, 0, init.stderr);
  f.save({ ...f.read(), outage: true });
  const out = await f.run(['epic', 'context']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /event=mode flags=--auto --max 7 max=7$/m);
  assert.ok(out.stdout.includes(`${f.env['ORCH_MODE_SKILL_DIR']}/SKILL.md`));
  assert.match(out.stdout, /orch --skill/);
  assert.match(out.stdout, /Epic: session$/m);
  assert.match(out.stdout, /warning:.*bd.*unavailable/i);
  assert.doesNotMatch(out.stdout, /^\| Task \|/m);
});

test('orchestrator context refuses an off record as active outage recovery', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [epic] });
  const init = await f.run(['epic', 'start', '--name', 'resume', '--mode', 'watch']);
  assert.equal(init.status, 0, init.stderr);
  const dir = join(f.dir, 'state', 'sessions');
  const [file] = readdirSync(dir);
  assert.ok(file);
  writeFileSync(join(dir, file), JSON.stringify({ epic: epic.id, mode: off }));
  f.save({ ...f.read(), outage: true });
  assert.deepEqual(await f.run(['epic', 'context']), { status: 0, stdout: '', stderr: '' });
});

for (const status of ['open', 'closed']) {
  test(`orchestrator context never restores cached mode after legacy off leaves its epic ${status}`, async () => {
    const ctx = testContext();
    const f = sessionFixture(ctx, { beads: [epic] });
    const init = await f.run(['epic', 'start', '--name', 'resume', '--mode', 'watch']);
    assert.equal(init.status, 0, init.stderr);
    const state = f.read();
    const history = state.comments[epic.id] ?? [];
    f.save({ ...state, beads: [{ ...epic, status }], comments: { [epic.id]: [...history, comment('1', off, '2026-01-02T00:00:00Z')] } });
    assert.deepEqual(await f.run(['epic', 'context']), { status: 0, stdout: '', stderr: '' });
    f.save({ ...f.read(), outage: true });
    assert.deepEqual(await f.run(['epic', 'context']), { status: 0, stdout: '', stderr: '' });
  });
}

test('orchestrator context preserves a restart that commits after its initial off read', async () => {
  const ctx = testContext();
  const f = fixture(ctx, { beads: [epic] });
  assert.equal(f.run(['epic', 'start', '--name', 'start', '--mode', 'watch']).status, 0);
  const state = f.read();
  const history = state.comments[epic.id] ?? [];
  f.save({ ...state, comments: { [epic.id]: [...history, comment('1', off, '2026-01-01T00:04:00Z')] } });
  const pause = join(f.dir, 'release-comments');
  const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
  const observer = spawn(process.execPath, [cli, 'epic', 'context'], {
    cwd: f.dir, env: { ...f.env, ORCH_FIXTURE_PAUSE_COMMENTS: pause }, detached: true,
  });
  const closed = once(observer, 'close');
  observer.stdout.resume();
  observer.stderr.resume();
  ctx.after(() => {
    if (observer.exitCode === null && observer.signalCode === null && observer.pid) process.kill(-observer.pid, 'SIGKILL');
  });
  await ctx.waitFor(() => assert.ok(existsSync(`${pause}.read`)), { timeout: 5_000 });
  const restart = f.run(['epic', 'start', '--name', 'restart', '--mode', 'auto']);
  writeFileSync(pause, '');
  assert.equal(restart.status, 0, restart.stderr);
  assert.deepEqual(await closed, [0, null]);
  f.save({ ...f.read(), outage: true });
  assert.match(f.run(['epic', 'context']).stdout, /event=mode flags=--auto max=none$/m);
}, 10_000);

test('orchestrator context does not restore a missing epic when bd is healthy', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [epic] });
  const init = await f.run(['epic', 'start', '--name', 'resume', '--mode', 'watch']);
  assert.equal(init.status, 0, init.stderr);
  f.save({ ...f.read(), beads: [] });
  assert.deepEqual(await f.run(['epic', 'context']), { status: 0, stdout: '', stderr: '' });
});

test('worker context lists tied re-instruction timestamps in numeric comment ID order', async () => {
  const ctx = testContext();
  const task = bead('task', { assignee: 'w-task', status: 'in_progress', notes: 'full task logs' });
  const f = sessionFixture(ctx, { beads: [task], comments: { [task.id]: [
    comment('10', 'event=re-instructed agent=w-task\n\nnew instruction'),
    comment('2', 'event=re-instructed agent=w-task\n\nold instruction'),
  ] } });
  const out = await f.run(['agent', 'context'], { BEADS_ACTOR: 'w-task' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /full task logs/);
  assert.ok(out.stdout.indexOf('old instruction') < out.stdout.indexOf('new instruction'));
});

test('status --live breaks tied worker dispatch and latest event timestamps by numeric ID', async () => {
  const ctx = testContext();
  const task = bead('task', { parent: epic.id });
  const f = sessionFixture(ctx, { beads: [epic, task], comments: { [task.id]: [
    comment('11', 'event=note detail=newest'),
    comment('10', 'event=dispatched agent=w-new terminal=t-gone'),
    comment('2', 'event=dispatched agent=w-old terminal=t-error'),
  ] } });
  const out = await f.run(['epic', 'status', '--live']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\| w-new \| note \| open \| detail=newest \|.*\| gone \|/);
  assert.doesNotMatch(out.stdout, /w-old/);
});

test('status --summary breaks tied mode timestamps by numeric comment ID', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [epic], comments: { [epic.id]: [
    comment('10', 'event=mode flags=--watch --max 7 max=7'),
    comment('2', 'event=mode flags=--watch --max 3 max=3'),
  ] } });
  const out = await f.run(['epic', 'status', '--summary']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /max 7 working/);
});
