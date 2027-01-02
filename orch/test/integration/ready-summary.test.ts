import assert from 'node:assert/strict';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { bead, comment, sessionFixture, terminal } from '../fixtures/session.ts';

test('status resolves explicit and terminal epics and shows authoritative live rows', async () => {
  const ctx = testContext();
  const epic = bead('status-session', { issue_type: 'epic', metadata: { session: terminal } });
  const alt = bead('alt-session', { issue_type: 'epic', metadata: { session: 'other' } });
  const tasks = [
    bead('alpha', { parent: epic.id, status: 'in_progress', metadata: { key: 'alpha', head_sha: 'abc1234', review_round: 3, blocked_reason: 'needs approval' } }),
    bead('beta', { parent: epic.id, status: 'closed' }), bead('gamma', { parent: epic.id }), bead('delta', { parent: epic.id, created_at: '2026-01-02T00:01:00Z' }),
  ];
  const f = sessionFixture(ctx, { beads: [epic, alt, ...tasks], terminals: [
    { name: 'w-alpha', address: 't-active', labels: { orch: terminal }, state: 'live', status: 'working' },
    { name: 'w-beta', address: 't-finished', labels: { orch: terminal }, state: 'finished' },
  ], comments: {
    [epic.id]: [comment('1', 'event=note detail=one'), comment('2', 'event=note detail=two')],
    alpha: [comment('1', 'event=dispatched agent=w-alpha terminal=t-old'), comment('2', 'event=dispatched agent=w-alpha terminal=t-active'),
      comment('3', 'event=dispatched agent=r-alpha terminal=t-gone'), comment('4', 'event=ready detail=PR #7 | green head=abc1234', '2026-01-01T00:09:01Z'), comment('5', 'Human observation')],
    beta: [comment('1', 'event=dispatched agent=w-beta terminal=t-finished'), comment('2', 'event=reaped stopped=reviewer')],
    gamma: [comment('1', 'event=dispatched agent=w-gamma terminal=t-gone')],
  } });
  const out = await f.run(['epic', 'status']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\| alpha \| w-alpha \| ready \| in_progress \|.*PR #7 &#124; green.*review_round=3.*blocked_reason=needs approval.*2026-01-01T00:09:01Z/);
  assert.match(out.stdout, /\| delta \|.*2026-01-02T00:01:00Z/);
  assert.match(out.stdout, /2 notes \(all\)\./);
  assert.deepEqual(await f.run(['epic', 'status', epic.id], { HC_TERMINAL_ID: 'other' }), out);
  const live = await f.run(['epic', 'status', '--live']);
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /^\| alpha \|.*\| working \|$/m);
  assert.match(live.stdout, /^\| beta \|.*\| finished \|$/m);
  assert.match(live.stdout, /^\| gamma \|.*\| gone \|$/m);
  assert.match(live.stdout, /^\| delta \|.*\|  \|$/m);
});

for (const mode of ['default', 'live', 'all']) test(`status JSON renders the ${mode} view`, async () => {
  const epic = bead('json-session', { issue_type: 'epic', metadata: { session: terminal } });
  const pr = 'https://github.com/fixture/repo/pull/42';
  const reported = bead('reported', { parent: epic.id, assignee: 'w-task', status: 'in_progress', metadata: { key: 'submitted', pr_url: pr } });
  const silent = bead('silent', { parent: epic.id });
  const waiting = comment('9', 'event=report kind=ready-local\n\nlong body', '2026-01-01T00:01:00Z');
  const dispatch = comment('7', 'event=dispatched agent=w-task terminal=t-gone result=working');
  const f = sessionFixture(testContext(), { beads: [epic, reported, silent], comments: {
    [epic.id]: [comment('1', 'event=mode flags=--watch max=none'), comment('2', 'event=note detail=example')],
    [reported.id]: [dispatch, { ...waiting, author: 'w-task' }], [silent.id]: [dispatch],
  } });
  const out = await f.run(['epic', 'status', ...(mode === 'default' ? [] : [`--${mode}`]), '--json']);
  assert.equal(out.status, 0, out.stderr);
  const live = mode === 'live' ? { live: 'gone' } : {};
  const expected = { epic: epic.id, listening: false, notes: 1, tasks: [
    { id: reported.id, key: 'submitted', status: 'in_progress', agent: 'w-task', terminal: mode === 'live' ? null : 't-gone', pr, mode: null, prs: [],
      latest: 'report kind=ready-local', since: waiting.created_at, ...live },
    { id: silent.id, key: null, status: 'open', agent: 'w-task', terminal: mode === 'live' ? null : 't-gone', pr: null, mode: null, prs: [],
      latest: 'dispatched agent=w-task terminal=t-gone result=working', since: dispatch.created_at, ...live },
  ], attention: [
    { task: reported.id, reason: 'report_waiting', comment: waiting.id },
    ...(mode === 'live' ? [{ task: silent.id, reason: 'agent_gone_no_report', comment: null }] : []),
  ] };
  assert.deepEqual(JSON.parse(out.stdout), mode === 'all' ? [expected] : expected);
});

test('status --all JSON returns an empty list when no epic is active', async () => {
  const out = await sessionFixture(testContext()).run(['epic', 'status', '--all', '--json']);
  assert.deepEqual(out, { status: 0, stdout: '[]\n', stderr: '' });
});

test('summary JSON reports counts, elapsed time and the supervision cap', async () => {
  const epic = bead('summary-json', { issue_type: 'epic', metadata: { session: terminal } });
  const task = bead('merged-task', { parent: epic.id, status: 'closed' });
  const f = sessionFixture(testContext(), { beads: [epic, task, bead('open-task', { parent: epic.id })], comments: {
    [epic.id]: [comment('1', 'event=mode flags=--watch --max 2 max=2'), comment('2', 'event=note prs_agreed=3')],
    [task.id]: [comment('3', 'event=merged pr=https://github.com/fixture/repo/pull/42'),
      comment('4', 'event=settled result=succeeded', '2026-01-01T01:02:00Z')],
  } });
  const out = await f.run(['epic', 'status', '--summary', '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { epic: epic.id, tasks: 2, duration: '1h02m', succeeded: 1, canceled: 0,
    replaced: 0, handed_off: 0, closed: 0, unsettled: 1, prs_merged: 1, prs_agreed: 3, max: '2' });
});

test('status row and summary render a history larger than one argument', async () => {
  const ctx = testContext();
  const epic = bead('long-session', { issue_type: 'epic', metadata: { session: terminal } });
  const task = bead('long-task', { parent: epic.id, metadata: { key: 'long' } });
  const f = sessionFixture(ctx, { beads: [epic, task], comments: {
    [epic.id]: [comment('1', 'event=mode flags=--watch max=none')],
    [task.id]: Array.from({ length: 40 }, (_, i) => comment(String(i), `event=note detail=x\n\n${'x'.repeat(4096)}`)),
  } });
  const row = await f.run(['epic', 'status', epic.id]);
  assert.equal(row.status, 0, row.stderr);
  assert.match(row.stdout, /\| long \|  \| note \| open \| detail=x \|/);
  assert.match((await f.run(['epic', 'status', epic.id, '--summary'])).stdout, /^1 tasks, /);
});

test('summary uses full-precision event order, excludes pre-mode merges and ignores attributes inside quoted values', async () => {
  const ctx = testContext();
  const epic = bead('timed-session', { issue_type: 'epic', metadata: { session: terminal } });
  const task = bead('timed-task', { parent: epic.id, status: 'closed' });
  const f = sessionFixture(ctx, { beads: [epic, task], comments: {
    [epic.id]: [
      comment('1', 'event=mode flags=--watch max=2', '2026-01-01T00:00:00.900Z'),
      comment('2', 'event=mode flags=--watch max=none', '2026-01-01T00:30:00Z'),
      comment('3', 'event=mode flags=--watch max=3', '2026-01-01T00:30:00.5Z'),
      comment('4', 'event=note note="old prs_agreed=70 before review" prs_agreed=1', '2026-01-01T00:00:01Z'),
      { ...comment('5', 'event=note prs_agreed=50', '2026-01-01T00:00:02Z'), author: 'w-task' },
    ],
    [task.id]: [
      comment('7', 'event=merged merged_sha=x pr=https://example.invalid/pr/early', '2026-01-01T00:00:00.100Z'),
      comment('8', 'event=settled note="was result=failed before retry" result=succeeded', '2026-01-01T01:15:00Z'),
      { ...comment('9', 'event=settled result=failed', '2026-01-01T01:16:00Z'), author: 'w-task' },
      { ...comment('10', 'event=merged merged_sha=x pr=https://example.invalid/pr/worker', '2026-01-01T01:16:30Z'), author: 'w-task' },
    ],
  } });
  const out = await f.run(['epic', 'status', epic.id, '--summary']);
  assert.deepEqual(out, { status: 0, stdout: '1 tasks, 1h15m, 1 succeeded, PRs merged 0 of 1 agreed, max 3 working\n', stderr: '' });
});

test('summary refuses no mode or conflicting views and counts closed endings and ignores pending metadata', async () => {
  const ctx = testContext();
  const epic = bead('summary', { issue_type: 'epic', metadata: { session: terminal } });
  const completed = bead('completed', { parent: epic.id, status: 'closed' });
  const batch = bead('batch', { parent: epic.id });
  const children = ['first', 'second', 'third'].map((key) => bead(key, { parent: batch.id, status: 'closed', metadata: { key, ending: key === 'second' ? 'replaced' : undefined } }));
  const f = sessionFixture(ctx, { beads: [epic, completed, batch, ...children,
    bead('canceled', { parent: epic.id, status: 'closed', metadata: { ending: 'canceled' } }),
    bead('legacy', { parent: epic.id, status: 'closed' }), bead('open', { parent: epic.id, metadata: { ending: 'canceled' } })] });
  assert.match((await f.run(['epic', 'status', epic.id, '--summary'])).stderr, /^error=session_mode_missing message="no event=mode/);
  assert.match((await f.run(['epic', 'status', epic.id, '--live', '--summary'])).stderr, /usage/);
  f.save({ ...f.read(), comments: {
    [epic.id]: [comment('1', 'event=mode flags=--auto max=none'), comment('2', 'event=note prs_agreed=2')],
    [completed.id]: [comment('3', 'event=merged pr=https://example.invalid/pr/1'), comment('4', 'event=settled result=succeeded')],
    first: [comment('5', 'event=merged pr=https://example.invalid/pr/2'), comment('6', 'event=settled result=succeeded')],
    third: [comment('7', 'event=handed-off handoff=peer')],
  } });
  const out = await f.run(['epic', 'status', epic.id, '--summary']);
  assert.deepEqual(out, { status: 0, stdout: '7 tasks, 0h00m, 2 succeeded, 1 canceled, 1 replaced, 1 handed off, 1 closed, 1 unsettled, PRs merged 2 of 2 agreed\n', stderr: '' });
});
