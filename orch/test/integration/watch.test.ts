import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { bead, comment, fixture, terminal } from '../fixtures/session.ts';

const tool = readFileSync(new URL('../fixtures/watch-tools.mjs', import.meta.url), 'utf8');
const epic = bead('toy-epic', { issue_type: 'epic', metadata: { session: terminal } });
const child = bead('toy-child', { parent: epic.id });
const mode = comment('1', 'event=mode flags=--watch max=none');
const worker = {
  address: 't-worker', name: 'worker', created_ms: 100, state: 'live', status: { state: 'working' }, turn: 2,
  labels: { orch: terminal }, screen: 'Still testing ⠋ 1s',
};
const url = 'https://github.com/fixture/target/pull/7';
const pr = {
  state: 'OPEN', head_sha: 'a'.repeat(40), merge_commit_sha: null, merge_queue_state: null, merge_state: 'CLEAN',
  checks: { status: 'pending', buckets: { build: 'pending' } }, bots: {}, bot_state_hash: 'empty', unresolved_threads: 0,
  bot_window_started_at: null, status: 'waiting', exit_code: 4,
};
const prs = [{ url, head: pr.head_sha, number: 7, state: 'open' }];
const readyPr = { ...pr, checks: { status: 'green', buckets: { build: 'pass' } }, status: 'ready', exit_code: 0 };
const prView = { url, baseRefName: 'main', state: 'OPEN', headRefOid: pr.head_sha, mergeCommit: null, mergedAt: null,
  mergeStateStatus: 'CLEAN', isDraft: false, mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', autoMergeRequest: null };
type State = {
  readonly beads: readonly ReturnType<typeof bead>[];
  readonly comments: Readonly<Record<string, readonly ReturnType<typeof comment>[]>>;
  readonly terminals: readonly (typeof worker)[];
  readonly budget: number;
  readonly pr: Omit<typeof pr, 'bot_window_started_at' | 'bots'> & {
    readonly bot_window_started_at: number | null;
    readonly bots: Readonly<Record<string, string>>;
  };
  readonly forbidComments?: readonly string[];
  readonly prView?: typeof prView;
  readonly viewHeads?: readonly string[];
  readonly activeDeploy?: boolean;
};

function rig(t: TestContext, seed: Partial<State> = {}) {
  const env = fixture(t);
  for (const name of ['hc', 'bd', 'gh', 'pr-wait']) {
    writeFileSync(join(env.bin, name), `#!${process.execPath}\n${tool}`, { mode: 0o755 });
  }
  env.env['ORCH_PR_WAIT'] = join(env.bin, 'pr-wait');
  const state: State = { beads: [epic, child], comments: { [epic.id]: [mode] }, terminals: [worker], budget: 5000, pr, ...seed };
  const path = env.env['ORCH_FIXTURE'];
  assert.ok(path);
  const save = (update: Partial<State> = {}) => {
    writeFileSync(path, JSON.stringify({ ...state, ...update }));
    rmSync(`${path}.pr-views`, { force: true });
  };
  save();
  const cursorPath = join(env.dir, 'state', terminal, 'cursor.json');
  const baseline = () => {
    const result = env.run(['next']);
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(cursorPath, 'utf8');
  };
  const subscriptions = () => readFileSync(`${path}.subscriptions`, 'utf8').trim().split('\n').length;
  const viewReads = () => readFileSync(`${path}.pr-views`, 'utf8').trim().split('\n').length;
  return { run: env.run, save, baseline, cursorPath, subscriptions, viewReads, dir: env.dir };
}

test('watch wakes on a comment already present when it starts, without advancing the next cursor', (t) => {
  const f = rig(t);
  const before = f.baseline();
  f.save({ comments: { [epic.id]: [mode], [child.id]: [comment('2', 'event=report kind=done')] } });

  const result = f.run(['watch', '--foreground', '--timeout', '2s']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^wake bead ${child.id}\\s*$`));
  assert.equal(readFileSync(f.cursorPath, 'utf8'), before);
});

test('an unchanged next cursor times out without a wake', (t) => {
  const f = rig(t);
  f.baseline();

  const result = f.run(['watch', '--timeout', '1s']);

  assert.equal(result.status, 3, result.stderr);
  assert.equal(result.stdout, '');
});

test('watch compares a waiting PR against its next cursor instead of treating pr-wait exit 4 as an error', (t) => {
  const f = rig(t, { beads: [epic, { ...child, metadata: { prs } }] });
  f.baseline();
  f.save({ pr: { ...pr, bot_state_hash: 'bot-reviewed' } });

  const result = f.run(['watch', '--timeout', '2s']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^wake pr ${child.id}\\s*$`));
});

test('a closed leaf wakes on a changed brief comment count without fetching its history', (t) => {
  const closed = { ...child, status: 'closed' };
  const f = rig(t, { beads: [epic, closed], forbidComments: [closed.id] });
  f.baseline();
  f.save({ comments: { [epic.id]: [mode], [closed.id]: [comment('2', 'fixture follow-up')] } });

  const result = f.run(['watch', '--timeout', '2s']);

  assert.deepEqual(result, { status: 0, stdout: `wake bead ${closed.id}\n`, stderr: '' });
});

for (const timer of ['silent bot', 'pending revalidation'] as const) {
  test(`watch wakes at the ${timer} deadline on unchanged remote facts; a fresh cursor does not re-wake`, (t) => {
    const due = Date.now() + 4_000;
    const revalidation = timer === 'pending revalidation';
    const note = revalidation
      ? comment('2', `event=note phase=bot-revalidation pr=${url} head=${pr.head_sha} bot-hash=pending-hash`, new Date(due - 900_000).toISOString())
      : comment('2', `event=note bot=pending pr=${url} head=${pr.head_sha}`);
    const f = rig(t, {
      beads: [epic, { ...child, metadata: { prs, mode: '--watch' } }],
      comments: { [epic.id]: [mode], [child.id]: [note] },
      pr: revalidation ? { ...pr, bot_window_started_at: (due - 1_800_000) / 1000, checks: { status: 'green', buckets: { build: 'pass' } },
        bots: { codex: 'pending' }, bot_state_hash: 'pending-hash', status: 'bot_timeout', exit_code: 3 }
        : { ...pr, bot_window_started_at: (due - 180_000) / 1000 },
    });
    f.baseline();

    const result = f.run(['watch', '--timeout', '6s']);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `wake pr ${child.id}\n`);
    assert.ok(Date.now() >= due, 'watch woke before the cutoff without any changed remote facts');
    f.baseline();
    const again = f.run(['watch', '--timeout', '1s']);
    assert.equal(again.status, 3, again.stdout + again.stderr);
  });
}

function mergeRig(t: TestContext) {
  const f = rig(t, { pr: readyPr, prView, comments: { [epic.id]: [mode], [child.id]: [
    comment('2', `event=note phase=reviewed pr=${url} head=${pr.head_sha}`),
    comment('3', `event=note bot=reviewed pr=${url} head=${pr.head_sha} bot-hash=${pr.bot_state_hash}`),
    comment('4', `event=ready ready-proof=converged after=bot pr=${url} head=${pr.head_sha} bot-hash=${pr.bot_state_hash}`),
  ] } });
  for (const args of [['init', '-q'], ['config', 'remote.origin.url', 'https://github.com/fixture/target.git']]) {
    const result = spawnSync('git', args, { cwd: f.dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const task = { ...child, status: 'in_progress', assignee: 'w-worker', metadata: { prs, repo: f.dir, target: 'main', mode: '--auto' } };
  return { ...f, task };
}

for (const [taskMode, scenario] of [['--auto', 'reservation'], ['--auto', 'deployment'], ['--watch', 'reservation'], ['--dispatch', 'none']] as const) {
  const watched = taskMode !== '--dispatch';
  test(`watch ${watched ? `wakes when a ${taskMode} task's G9 ${scenario} clears` : 'does not poll G9 in dispatch-only mode'}`, (t) => {
    const f = mergeRig(t);
    const beads = [epic, { ...f.task, metadata: { ...f.task.metadata, mode: taskMode } }];
    f.save({ beads, ...(watched ? { activeDeploy: scenario === 'deployment' } : {}) });
    const targets = join(f.dir, 'state', 'targets');
    const hash = createHash('sha256').update(JSON.stringify(['fixture/target', 'main'])).digest('hex');
    const reservation = join(targets, `${hash}.json`);
    if (scenario === 'reservation') {
      mkdirSync(targets, { recursive: true });
      writeFileSync(reservation, JSON.stringify([{ bead: 'other-epic-task', pr: 'https://github.com/fixture/target/pull/8',
        head: 'b'.repeat(40), merge_sha: 'c'.repeat(40), phase: 'releasing', deadline: Date.now() + 3600_000 }]));
    }
    f.baseline();
    if (scenario === 'reservation') rmSync(reservation);
    if (scenario === 'deployment') f.save({ beads, activeDeploy: false });

    const result = f.run(['watch', '--timeout', '2s']);

    assert.equal(result.status, watched ? 0 : 3, result.stderr);
    assert.equal(result.stdout, watched ? `wake pr ${child.id}\n` : '');
  });
}

for (const command of ['next', 'watch'] as const) {
  for (const persistent of [false, true]) {
    test(`${command} ${persistent ? 'isolates persistent mismatched PR reads' : 'retries a head advance between PR reads once'}`, (t) => {
      const f = mergeRig(t);
      f.save({ beads: [epic, f.task], activeDeploy: false });
      f.baseline();
      // Keep the recovered-read case held so next does not schedule a review for the new head.
      const task = command === 'watch' ? f.task : { ...f.task, metadata: { ...f.task.metadata, key: 'tracked', worktree: f.dir,
        ...(persistent ? {} : { blocked_reason: 'needs-user' }),
        orch_definition: { objective: 'Fixture', design: 'Fixture', acceptance: ['Fixture'], broadRun: 'true', base: 'main',
          landing: { kind: 'merge', target: 'main' }, resetToOrigin: false, visual: false } } };
      const advanced = 'b'.repeat(40);
      const lag = { beads: [epic, task], pr: { ...readyPr, head_sha: advanced }, activeDeploy: false,
        prView: { ...prView, headRefOid: persistent ? pr.head_sha : advanced }, viewHeads: [pr.head_sha],
        ...(command === 'next' && persistent ? { comments: { [epic.id]: [mode], [child.id]: [
          comment('1', 'event=dispatched agent=w-worker result=working'),
          comment('2', `event=note phase=reviewed pr=${url} head=${pr.head_sha}`),
          comment('3', `event=ready ready-proof=converged after=bot pr=${url} head=${pr.head_sha} bot-hash=${pr.bot_state_hash}`),
        ] } } : {}) };
      f.save(lag);

      const result = f.run(command === 'watch' ? ['watch', '--timeout', '4s'] : ['next', '--json']);

      assert.equal(result.status, 0, result.stderr);
      assert.equal(f.viewReads(), command === 'watch' ? 2 : persistent ? 4 : 3);
      if (command === 'watch') assert.equal(result.stdout, `wake pr ${child.id}\n`);
      else if (persistent) {
        assert.deepEqual(JSON.parse(result.stdout), { kind: 'none', waiting: ['pr-observations'] });
        // Persisted disagreement does not turn watch into a busy loop; a consistent pair wakes it again.
        assert.equal(f.run(['watch', '--timeout', '1s']).status, 3);
        f.save({ ...lag, viewHeads: [], prView: { ...prView, headRefOid: advanced } });
        assert.equal(f.run(['watch', '--timeout', '4s']).stdout, `wake pr ${child.id}\n`);
      } else assert.deepEqual(JSON.parse(result.stdout), { kind: 'none', waiting: ['needs-user'] });
    });
  }
}

for (const stream of ['event', 'eof', 'fail'] as const) {
  test(`watch ${stream === 'event' ? 'observes a delayed stream event' : stream === 'eof' ? 'reconnects after EOF' : 'reports repeated failed stream exits'}`, (t) => {
    const f = rig(t);

    const result = f.run(['watch', '--terminal', worker.name, '--timeout', '4s'], { ORCH_FIXTURE_STREAM: stream });

    if (stream === 'fail') {
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /hc events failed .*fixture event transport failed/);
      assert.equal(f.subscriptions(), 3);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^wake finished worker since=\S+\n$/);
      assert.equal(f.subscriptions(), stream === 'event' ? 1 : 2);
    }
  });
}

test('standalone watch resumes a quiet terminal without immediately re-alerting on spinner and timer changes', (t) => {
  const f = rig(t, { beads: [] });
  const withoutCaller = { HC_TERMINAL_ID: undefined };
  const args = ['watch', '--terminal', worker.name, '--quiet', '0.02'];
  const first = f.run([...args, '--timeout', '4s'], withoutCaller);
  assert.equal(first.status, 0, first.stderr);
  const token = /^wake quiet worker .* since=(\S+)/.exec(first.stdout)?.[1];
  assert.ok(token, first.stdout);
  f.save({ terminals: [{ ...worker, screen: 'Still testing ⠸ 2s' }] });

  const resumed = f.run([...args, '--since', token, '--timeout', '2s'], withoutCaller);

  assert.equal(resumed.status, 3, resumed.stderr);
  assert.equal(resumed.stdout, '');
});

test('a settled terminal with a crash signature reports the exit and screen evidence', (t) => {
  const f = rig(t, { terminals: [{ ...worker, status: { state: 'blocked' }, screen: 'uncaughtException: fixture crash' }] });

  const result = f.run(['watch', '--terminal', worker.name, '--timeout', '8s']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^wake settled worker status=exited turn=2 since=\S+\nuncaughtException: fixture crash\n$/);
});

test('watch cancels a stalled host snapshot at its deadline', (t) => {
  const f = rig(t);

  const result = f.run(['watch', '--terminal', worker.name, '--timeout', '500ms'], { ORCH_FIXTURE_STALL: '1' });

  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /watch timeout after 500ms/);
});

test('wait-until exits at its deadline even if the check never returns', (t) => {
  const f = rig(t);

  const result = f.run(['wait-until', '--deadline', '500ms', '--', process.execPath, '-e', 'console.log("ignored"); setInterval(() => {}, 1000)']);

  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /^timeout after 500ms: /);
  assert.doesNotMatch(result.stdout, /^ignored$/m);
});

test('wait-until treats the check as argv and suppresses its output', (t) => {
  const f = rig(t);

  const result = f.run(['wait-until', '--deadline', '2s', '--', process.execPath, '-e',
    'console.log("ignored"); process.exit(Number(process.argv[1] !== "a b; c"));', 'a b; c']);

  assert.deepEqual(result, { status: 0, stdout: '', stderr: '' });
});
