import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decisionDb } from '../fixtures/decision-db.ts';
import { bead, comment, fixture, terminal } from '../fixtures/session.ts';

test('status --ready reads embedded beads and releases tasks blocked by local or external prerequisites', (t) => {
  const f = decisionDb(t);
  const epic = f.create('Readiness', ['--type', 'epic']);
  const first = f.create('A', ['--parent', epic]);
  const local = f.create('B', ['--parent', epic]);
  const external = f.create('C', ['--parent', epic]);
  const out = f.create('Outside prerequisite');
  f.bd(['dep', 'add', local, first]);
  f.bd(['dep', 'add', external, out]);
  const ready = (args: readonly string[], extra?: NodeJS.ProcessEnv) => {
    const result = f.run(['session', 'status', ...args, '--ready'], extra);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n');
  };
  assert.deepEqual(ready([epic]), [first]);
  f.bd(['update', first, '--status', 'in_progress']);
  assert.deepEqual(ready([epic]), [first]);
  f.bd(['close', first, out]);
  assert.deepEqual(ready([epic]), [local, external]);
  assert.deepEqual(ready([], { ORCH_EPIC: epic }), [local, external]);
  assert.match(f.run(['session', 'status', '--ready', '--all']).stderr, /usage/);
  assert.match(f.run(['session', 'status', '--ready', epic, 'extra']).stderr, /usage/);
  assert.equal(f.run(['session', 'status', '--ready', 'decision-nonexistent']).status, 1);
});

test('status resolves explicit, environment and terminal epics and shows authoritative live rows', (t) => {
  const epic = bead('status-session', { issue_type: 'epic', metadata: { session: terminal } });
  const alt = bead('alt-session', { issue_type: 'epic', metadata: { session: 'other' } });
  const tasks = [
    bead('alpha', { parent: epic.id, status: 'in_progress', metadata: { key: 'alpha', head_sha: 'abc1234', review_round: 3, blocked_reason: 'needs approval' } }),
    bead('beta', { parent: epic.id, status: 'closed' }), bead('gamma', { parent: epic.id }), bead('delta', { parent: epic.id, created_at: '2026-01-02T00:01:00Z' }),
  ];
  const f = fixture(t, { beads: [epic, alt, ...tasks], terminalStates: { 't-finished': 'finished' }, comments: {
    [epic.id]: [comment('1', 'event=note detail=one'), comment('2', 'event=note detail=two')],
    alpha: [comment('1', 'event=dispatched agent=w-alpha terminal=t-old'), comment('2', 'event=dispatched agent=w-alpha terminal=t-active'),
      comment('3', 'event=dispatched agent=r-alpha terminal=t-gone'), comment('4', 'event=ready detail=PR #7 | green head=abc1234', '2026-01-01T00:09:01Z'), comment('5', 'Human observation')],
    beta: [comment('1', 'event=dispatched agent=w-beta terminal=t-finished'), comment('2', 'event=reaped stopped=reviewer')],
    gamma: [comment('1', 'event=dispatched agent=w-gamma terminal=t-gone')],
  } });
  const out = f.run(['session', 'status']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\| alpha \| w-alpha \(t-active\) \| ready \| in_progress \|.*PR #7 &#124; green.*review_round=3.*blocked_reason=needs approval.*2026-01-01T00:09:01Z/);
  assert.match(out.stdout, /\| delta \|.*2026-01-02T00:01:00Z/);
  assert.match(out.stdout, /2 notes \(all\)\./);
  assert.deepEqual(f.run(['session', 'status'], { ORCH_EPIC: epic.id, HC_TERMINAL_ID: 'other' }), out);
  assert.deepEqual(f.run(['session', 'status', epic.id], { ORCH_EPIC: alt.id }), out);
  const live = f.run(['session', 'status', '--live']);
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /^\| alpha \|.*\| working \|$/m);
  assert.match(live.stdout, /^\| beta \|.*\| finished \|$/m);
  assert.match(live.stdout, /^\| gamma \|.*\| gone \|$/m);
  assert.match(live.stdout, /^\| delta \|.*\|  \|$/m);
});

test('status row and summary render a history larger than one argument', (t) => {
  const epic = bead('long-session', { issue_type: 'epic', metadata: { session: terminal } });
  const task = bead('long-task', { parent: epic.id, metadata: { key: 'long' } });
  const f = fixture(t, { beads: [epic, task], comments: {
    [epic.id]: [comment('1', 'event=mode flags=--watch max=none')],
    [task.id]: Array.from({ length: 40 }, (_, i) => comment(String(i), `event=note detail=x\n\n${'x'.repeat(4096)}`)),
  } });
  const row = f.run(['session', 'status', epic.id]);
  assert.equal(row.status, 0, row.stderr);
  assert.match(row.stdout, /\| long \|  \| note \| open \| detail=x \|/);
  assert.match(f.run(['session', 'status', epic.id, '--summary']).stdout, /^1 tasks, /);
});

test('summary uses full-precision event order, excludes pre-mode merges and ignores attributes inside quoted values', (t) => {
  const epic = bead('timed-session', { issue_type: 'epic', metadata: { session: terminal } });
  const task = bead('timed-task', { parent: epic.id });
  const f = fixture(t, { beads: [epic, task], comments: {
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
  const out = f.run(['session', 'status', epic.id, '--summary']);
  assert.deepEqual(out, { status: 0, stdout: '1 tasks, 1h15m, 1 succeeded, 0 failed, 0 blocked, PRs merged 0 of 1 agreed, max 3 working\n', stderr: '' });
});

test('summary refuses no mode or conflicting views and totals blocked and unsettled tasks', (t) => {
  const epic = bead('summary', { issue_type: 'epic', metadata: { session: terminal } });
  const completed = bead('completed', { parent: epic.id });
  const batch = bead('batch', { parent: epic.id });
  const children = ['first', 'second', 'third'].map((key) => bead(key, { parent: batch.id, metadata: { key } }));
  const f = fixture(t, { beads: [epic, completed, batch, ...children, bead('open', { parent: epic.id })] });
  assert.match(f.run(['session', 'status', epic.id, '--summary']).stderr, /no event=mode/);
  assert.match(f.run(['session', 'status', epic.id, '--live', '--summary']).stderr, /usage/);
  f.save({ ...f.read(), comments: {
    [epic.id]: [comment('1', 'event=mode flags=--auto max=none'), comment('2', 'event=note prs_agreed=2')],
    [completed.id]: [comment('3', 'event=merged pr=https://example.invalid/pr/1'), comment('4', 'event=settled result=succeeded')],
    first: [comment('5', 'event=merged pr=https://example.invalid/pr/2'), comment('6', 'event=settled result=succeeded')],
    second: [comment('7', 'event=settled result=blocked')],
  } });
  const out = f.run(['session', 'status', epic.id, '--summary']);
  assert.deepEqual(out, { status: 0, stdout: '5 tasks, 0h00m, 2 succeeded, 0 failed, 1 blocked, 2 unsettled, PRs merged 2 of 2 agreed\n', stderr: '' });
});
