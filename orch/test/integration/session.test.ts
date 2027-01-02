import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { agentHarness, caller } from '../fixtures/agent.ts';
import { bead, comment, sessionFixture, terminal } from '../fixtures/session.ts';

const a = bead('epic-a', { issue_type: 'epic', metadata: { session: terminal } });
const b = bead('epic-b', { issue_type: 'epic', metadata: { session: 't-other' } });
const activeMode = comment('m', 'event=mode flags=--watch max=none');



test('detect refuses T3 even inside a Herdr terminal', async () => {
  const ctx = testContext();
  const out = await sessionFixture(ctx).run(['epic', 'start', '--name', 'host', '--mode', 'watch'], { T3_MCP_URL: 'http://t3.invalid' });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /T3 Code detected/);
});

test('detect requires a terminal', async () => {
  const ctx = testContext();
  assert.equal((await sessionFixture(ctx).run(['epic', 'start', '--name', 'host', '--mode', 'watch'], { HC_TERMINAL_ID: undefined })).status, 1);
});

test('doctor works outside a terminal', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  const out = await f.run(['doctor'], { HC_TERMINAL_ID: undefined });
  assert.equal(out.status, 0);
  assert.match(out.stdout, /bd version 1\.3\.4/);
  for (const name of ['ORCH_REVIEW_DIFF', 'ORCH_ASSETS_DIR', 'ORCH_MODE_SKILL_DIR']) {
    assert.ok(out.stdout.split('\n').includes(`${name}: ${f.env[name]}`));
  }
});

test('doctor requires the inbox adapter reference', async () => {
  const f = sessionFixture(testContext());
  rmSync(join(f.dir, 'worker-contract/references/inbox.md'));
  const out = await f.run(['doctor']);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /references\/inbox\.md/);
});

test('doctor names an unreadable helper path', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  const out = await f.run(['doctor'], { ORCH_ASSETS_DIR: join(f.dir, 'missing') });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^error=doctor_failed message="ORCH_ASSETS_DIR:/);
});

test('doctor rejects a file in place of a skill directory', async () => {
  const f = sessionFixture(testContext());
  const file = join(f.dir, 'not-a-directory');
  writeFileSync(file, '');
  const out = await f.run(['doctor'], { ORCH_ASSETS_DIR: file });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^error=doctor_failed .*ORCH_ASSETS_DIR has an invalid path:/);
});

test('doctor requires the skill entry file in a configured directory', async () => {
  const f = sessionFixture(testContext());
  const root = join(f.dir, 'empty-skill');
  mkdirSync(root);
  const out = await f.run(['doctor'], { ORCH_MODE_SKILL_DIR: root });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^error=doctor_failed .*ORCH_MODE_SKILL_DIR:.*SKILL\.md/);
});

test('doctor and live agent context reject unavailable role files', async () => {
  const worker = bead('task-role', { status: 'in_progress', assignee: 'w-role' });
  const reviewer = bead('review-role', { status: 'in_progress', assignee: 'r-role' });
  const f = sessionFixture(testContext(), { beads: [worker, reviewer] });
  for (const [role, other, actor] of [['worker', 'reviewer', 'w-role'], ['reviewer', 'worker', 'r-role']] as const) {
    const root = join(f.dir, role);
    mkdirSync(join(root, 'contracts'), { recursive: true });
    writeFileSync(join(root, 'contracts/common.md'), 'bootstrap fixture');
    writeFileSync(join(root, 'contracts', `${other}.md`), 'other role fixture');
    const env = { ORCH_ASSETS_DIR: root };
    const doctor = await f.run(['doctor'], env);
    assert.equal(doctor.status, 1);
    assert.match(doctor.stderr, new RegExp(`^error=doctor_failed .*ORCH_ASSETS_DIR:.*contracts/${role}\\.md`));
    const context = await f.run(['agent', 'context'], { ...env, BEADS_ACTOR: actor, HC_TERMINAL_ID: undefined });
    assert.equal(context.status, 1);
    assert.equal(context.stdout, '');
    assert.match(context.stderr, /^error=worker_context_unavailable /);
  }
});

test('doctor rejects a directory in place of a role file', async () => {
  const f = sessionFixture(testContext());
  const root = join(f.dir, 'not-a-role-file');
  mkdirSync(join(root, 'contracts', 'reviewer.md'), { recursive: true });
  writeFileSync(join(root, 'contracts/common.md'), 'bootstrap fixture');
  writeFileSync(join(root, 'contracts', 'worker.md'), 'worker fixture');
  const out = await f.run(['doctor'], { ORCH_ASSETS_DIR: root });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^error=doctor_failed .*ORCH_ASSETS_DIR:.*contracts\/reviewer\.md is not a file/);
});

test('doctor rejects a bd version below the minimum', async () => {
  const ctx = testContext();
  const out = await sessionFixture(ctx, { version: '1.3.3' }).run(['doctor']);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^error=doctor_failed message="bd >= 1\.3\.4 required/);
});

test('doctor keeps the exit code of a failing bd --version', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  const bd = f.fakes.get('bd');
  assert.ok(bd);
  f.fakes.set('bd', (args, options) => args[0] === '--version' ? { code: 9, stdout: '', stderr: 'bd: broken install' } : bd(args, options));
  const out = await f.run(['doctor']);
  assert.equal(out.status, 9);
  assert.match(out.stderr, /^error=doctor_failed message="bd: broken install"/);
});

test('doctor requires bd on caller PATH', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  f.fakes.delete('bd');
  assert.deepEqual(await f.run(['doctor'], { PATH: f.bin }), { status: 1, stdout: '', stderr: 'error=doctor_failed message="bd not found on PATH"\n' });
});

test('doctor JSON lists every successful check', async () => {
  const f = sessionFixture(testContext());
  const out = await f.run(['doctor', '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { ok: true, checks: [
    { name: 'bd', version: '1.3.4', ok: true }, { name: 'hc', ok: true },
    ...['ORCH_REVIEW_DIFF', 'ORCH_ASSETS_DIR', 'ORCH_MODE_SKILL_DIR'].map((name) => ({ name, path: f.env[name], ok: true })),
  ] });
});

test('doctor JSON continues through missing tools and helpers', async () => {
  const f = sessionFixture(testContext());
  f.fakes.delete('bd');
  const out = await f.run(['doctor', '--json'], { PATH: f.bin, ORCH_REVIEW_DIFF: undefined, ORCH_MODE_SKILL_DIR: undefined });
  assert.equal(out.status, 1);
  assert.deepEqual(JSON.parse(out.stdout), { ok: false, checks: [
    { name: 'bd', version: null, ok: false, message: 'bd not found on PATH' }, { name: 'hc', ok: true },
    { name: 'ORCH_REVIEW_DIFF', path: null, ok: false, message: 'ORCH_REVIEW_DIFF is not configured' },
    { name: 'ORCH_ASSETS_DIR', path: f.env['ORCH_ASSETS_DIR'], ok: true },
    { name: 'ORCH_MODE_SKILL_DIR', path: null, ok: false, message: 'ORCH_MODE_SKILL_DIR is not configured' },
  ] });
  assert.deepEqual(JSON.parse(out.stderr), { error: { code: 'doctor_failed', exit: 1, message: 'bd not found on PATH', next: null, retry: false } });
});

test('init JSON names the new or reused terminal epic', async () => {
  for (const reused of [false, true]) {
    const f = sessionFixture(testContext(), reused ? { beads: [a], comments: { [a.id]: [activeMode] } } : {});
    const out = await f.run(['epic', 'start', '--name', 'example', '--mode', 'watch', '--max', '3', '--json']);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout), { epic: reused ? a.id : 'toy-epic', reused });
  }
});

for (const outcome of ['closed', 'pending', 'absent']) test(`off JSON reports the ${outcome} session outcome`, async () => {
  const f = sessionFixture(testContext(), { beads: outcome === 'absent' ? [] : outcome === 'closed' ? [a] : [a, bead('child', { parent: a.id })],
    comments: { [a.id]: [activeMode] } });
  const out = await f.run(['epic', 'stop', '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { epic: outcome === 'absent' ? null : a.id, closed: outcome === 'closed',
    open_children: outcome === 'pending' ? 1 : 0 });
});

for (const flags of [['--mode', 'auto', '--mode', 'watch'], ['--mode', 'bogus'], ['--mode', 'watch', '--max', '0'], ['--mode', 'watch', '--max', '1', '--max', '2']]) test(`init rejects ${flags.join(' ')} as a usage error`, async () => {
  const f = sessionFixture(testContext());
  const out = await f.run(['epic', 'start', '--name', 'example', ...flags, '--json']);
  assert.equal(out.status, 2);
  assert.equal(out.stdout, '');
  const { error } = JSON.parse(out.stderr);
  assert.equal(error.code, 'usage');
  assert.equal(error.next, 'orch epic start --help');
});

test('init creates the terminal epic, links handoff, records mode and marks the pane', async () => {
  const ctx = testContext();
  const handoff = bead('handoff', { assignee: 'h-peer', status: 'in_progress', dependencies: [{ type: 'discovered-from', depends_on_id: b.id }] });
  const f = sessionFixture(ctx, { beads: [b, handoff] });
  const out = await f.run(['epic', 'start', '--name', 'one-two_three-four-five', '--mode', 'watch', '--max', '2', '--source', 'planning', '--from', 'handoff']);
  assert.deepEqual(out, { status: 0, stdout: 'epic=toy-epic\n', stderr: '' });
  const state = f.read();
  assert.deepEqual(state.beads.find((entry) => entry.id === 'toy-epic')?.metadata, { repo: f.repo, session: terminal, source: 'planning' });
  assert.deepEqual(state.links, { 'toy-epic': ['handoff'] });
  assert.equal(state.label, 'orch-context=orch:orchestrator');
  assert.equal(state.pane, '[o] one two three four');
  assert.equal(state.comments['toy-epic']?.[0]?.text, 'event=mode flags=--watch --max 2 max=2');
});



test('mode names the pane after the work and each new epic renames it', async () => {
  const f = sessionFixture(testContext(), { pane: 'mine' });
  const env = { PI_SESSION_ID: 'naming' };
  const run = async (...args: string[]) => {
    const out = await f.run(args, env);
    assert.equal(out.status, 0, out.stderr);
    return f.read().pane;
  };
  assert.equal(await run('mode', 'on'), 'mine');
  assert.equal(await run('mode', 'on', '--name', 'fix-gear-menu'), '[o] fix gear menu');
  assert.equal(await run('mode', 'on', '--mode', 'watch', '--max', '2'), '[o] fix gear menu');
  assert.equal(await run('epic', 'start', '--name', 'first-epic', '--mode', 'manual', '--clear-max'), '[o] first epic');
  f.save({ ...f.read(), pane: '' });
  assert.equal(await run('mode', 'on'), '[o] first epic');
  f.save({ ...f.read(), beads: [] });
  assert.equal(await run('epic', 'start', '--name', 'second-epic'), '[o] second epic');
  assert.equal(await run('mode', 'off'), '');
  assert.equal((await f.run(['mode', 'on', '--name', ' '], env)).status, 2);
});

test('epic stop changes nothing when orchestrator mode is already off', async () => {
  const ctx = testContext();
  const review = bead('review', { status: 'in_progress', assignee: 'r-active', metadata: { scoped_epic: a.id } });
  const f = sessionFixture(ctx, { beads: [a, review], comments: { [a.id]: [comment('off', 'event=mode flags=--off max=none')] },
    label: 'orch-context=orch:orchestrator', pane: '[o] review' });
  const before = f.read();
  const out = await f.run(['epic', 'stop', '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { epic: a.id, closed: false, open_children: 1 });
  assert.deepEqual(f.read(), before);
  assert.equal(existsSync(join(f.dir, 'state', 'sessions')), false);
});

test('stopping with an open review keeps the reviews note until the last review, then leaves unresolved children open', async () => {
  const ctx = testContext();
  const f = agentHarness(ctx);
  await f.runIn(f.repo, ['epic', 'start', '--name', 'work']);
  const child = f.bd(['create', 'Pending task', '--parent', f.epic, '--silent']);
  const reviewer = 'r-codex-1';
  const review = f.bd(['create', 'Review', '--silent', '--metadata', JSON.stringify({
    session: caller, scoped_epic: f.epic, repo: f.repo,
    review_head: f.git(f.repo, 'rev-parse', 'HEAD'), worktree: join(f.dir, reviewer),
  })]);
  f.bd(['update', review, '--claim', '--actor', reviewer]);
  const label = () => f.state().find(({ address }) => address === caller)?.labels['orch-context'];

  await f.runIn(f.repo, ['epic', 'stop']);
  assert.equal(label(), 'orch:orchestrator');
  assert.match((await f.run(['epic', 'context'])).stdout, new RegExp(`Orchestrator mode OFF[\\s\\S]*Active reviews: ${review} \\(${reviewer}, in_progress\\)`));

  await f.run(['agent', 'close', reviewer]);
  assert.equal(label(), '');
  assert.deepEqual(readdirSync(join(f.dir, 'state', 'sessions')), []);
  assert.match(f.bd(['show', f.epic, '--json']), /"status":\s*"open"/);
  assert.match(f.bd(['show', child, '--json']), /"status":\s*"open"/);
});

test('init refuses supervision without exactly one supported GitHub origin before writing', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  const before = f.read();
  f.git('remote', 'remove', 'origin');
  const missing = await f.run(['epic', 'start', '--name', 'missing', '--mode', 'watch']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^error=no_pr_host message=".* origin none is not a supported PR host/);
  f.git('remote', 'add', 'origin', 'https://github.enterprise.invalid/team/repo.git');
  const enterprise = await f.run(['epic', 'start', '--name', 'enterprise', '--mode', 'auto']);
  assert.equal(enterprise.status, 1);
  assert.match(enterprise.stderr, /origin https:\/\/github\.enterprise\.invalid\/team\/repo\.git is not a supported PR host/);
  f.git('config', '--local', '--replace-all', 'remote.origin.url', 'https://github.com/team/repo.git');
  f.git('config', '--local', '--add', 'remote.origin.url', 'ssh://git@github.com/other/repo.git');
  const multiple = await f.run(['epic', 'start', '--name', 'multiple', '--mode', 'watch']);
  assert.equal(multiple.status, 1);
  assert.match(multiple.stderr, /^error=no_pr_host message=/);
  const structured = await f.run(['epic', 'start', '--name', 'multiple', '--mode', 'watch', '--json']);
  assert.equal(structured.status, 1);
  assert.equal(structured.stdout, '');
  assert.equal(JSON.parse(structured.stderr).error.code, 'no_pr_host');
  assert.deepEqual(f.read(), before);
});

test('manual init does not require a GitHub origin', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  f.git('remote', 'remove', 'origin');
  const out = await f.run(['epic', 'start', '--name', 'dispatch']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^epic=/);
});

test('manual init accepts a slot limit', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  assert.equal((await f.run(['epic', 'start', '--name', 'manual', '--track', '--max', '2'])).status, 0);
  assert.equal(f.read().beads.length, 1);
});



test('init refuses an ordinary task as the handoff source without creating an epic', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [bead('source', { assignee: 'w-worker', status: 'in_progress' })] });
  const out = await f.run(['epic', 'start', '--name', 'peer', '--mode', 'watch', '--from', 'source']);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^error=handoff_not_active message=".*not an active handoff task/);
  assert.equal(f.read().beads.length, 1);
});

test('init refuses a malformed handoff parent before writing', async () => {
  const ctx = testContext();
  const source = bead('source', { assignee: 'h-peer', status: 'in_progress', parent: '?invalid' });
  const f = sessionFixture(ctx, { beads: [source] });
  const before = f.read();
  const out = await f.run(['epic', 'start', '--name', 'peer', '--mode', 'watch', '--from', source.id]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /invalid parent ID on source/);
  assert.deepEqual(f.read(), before);
});

test('off fences local mode when beads fails after epic pinning', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [a], comments: { [a.id]: [activeMode] }, pane: '[o] work' });
  let epicReads = 0;
  f.interceptBd((args, next) => {
    if (args[0] === 'list' && args.includes('--type') && args[args.indexOf('--type') + 1] === 'epic' && ++epicReads > 1) {
      return { code: 1, stdout: '', stderr: 'beads offline during revalidation\n' };
    }
    return next();
  });
  const failure = await f.run(['epic', 'stop']);
  f.interceptBd(undefined);
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /offline during revalidation/);
  assert.equal(f.read().label, 'orch-context=');
  const context = await f.run(['epic', 'context']);
  assert.equal(context.stdout, '');
});

test('off clears local mode and leaves a fence during a beads outage', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [a, bead('pending', { parent: a.id })], comments: { [a.id]: [activeMode] }, outage: true, pane: '[o] work' });
  const failure = await f.run(['epic', 'stop']);
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /bd ping failed/);
  const state = f.read();
  assert.equal(state.label, 'orch-context=');
  assert.equal(state.pane, '');
  f.save({ ...state, outage: false });
  const fenced = await f.run(['epic', 'context']);
  assert.deepEqual(fenced, { status: 0, stdout: '', stderr: '' });
  assert.equal((await f.run(['epic', 'status', '--all'])).stdout, 'No active sessions.\n');
});

test('off records the mode and preserves an epic with unresolved children', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [a, bead('pending', { parent: a.id })], comments: { [a.id]: [activeMode] } });
  assert.deepEqual(await f.run(['epic', 'stop']), { status: 0, stdout: '', stderr: '' });
  const state = f.read();
  assert.equal(state.comments[a.id]?.at(-1)?.text, 'event=mode flags=--off max=none');
  assert.equal(state.beads[0]?.status, 'open');
});

test('successful init removes an earlier off fence', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [a, bead('pending', { parent: a.id })], comments: { [a.id]: [activeMode] } });
  assert.equal((await f.run(['epic', 'stop'])).status, 0);
  assert.equal((await f.run(['epic', 'start', '--name', 'resume', '--mode', 'watch'])).status, 0);
  assert.match((await f.run(['epic', 'context'])).stdout, /\bEpic: epic-a$/m);
});

for (const args of [['epic', 'start', '--name', 'worker'], ['epic', 'stop']] as const) {
  test(`${args.slice(0, 2).join(' ')} refuses a worker-labelled terminal without changing the session`, async () => {
    const ctx = testContext();
    const f = sessionFixture(ctx, { beads: [a], comments: { [a.id]: [activeMode] }, terminalLabels: { orch: 't-parent' } });
    const before = f.read();
    const out = await f.run(args);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /^error=role_denied .*worker or reviewer/);
    assert.deepEqual(f.read(), before);
  });
}

test('init warns on a failed context label but still activates the session', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { failLabel: true });
  const out = await f.run(['epic', 'start', '--name', 'start', '--mode', 'watch']);
  assert.equal(out.status, 0);
  assert.match(out.stderr, /warning:.*orch-context.*label write failed/);
  assert.equal(out.stdout, 'epic=toy-epic\n');
});

test('a completed off does not hide a subsequent legacy session start', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [a], comments: { [a.id]: [activeMode] } });
  assert.equal((await f.run(['epic', 'start', '--name', 'start', '--mode', 'watch'])).status, 0);
  assert.equal((await f.run(['epic', 'stop'])).status, 0);
  const next = bead('epic-legacy', { issue_type: 'epic', metadata: { session: terminal } });
  const state = f.read();
  f.save({ ...state, beads: [...state.beads, next], comments: { ...state.comments, [next.id]: [activeMode] } });
  const status = await f.run(['epic', 'status', '--all']);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Epic: epic-legacy/);
  assert.match((await f.run(['epic', 'context'])).stdout, /\bEpic: epic-legacy$/m);
});

test('off retries closing a handoff under its own claimant after closing the epic', async () => {
  const ctx = testContext();
  const handoff = bead('handoff', { assignee: 'h-peer', status: 'in_progress' });
  const source = bead('planning-source');
  const f = sessionFixture(ctx, { beads: [a, handoff, source], comments: { [a.id]: [activeMode] }, links: { [a.id]: [source.id, handoff.id] }, failClose: handoff.id });
  assert.equal((await f.run(['epic', 'stop'])).status, 1);
  assert.deepEqual(f.read().closes, [{ id: a.id, actor: 'o-t-orch' }]);
  f.save({ ...f.read(), failClose: '' });
  assert.equal((await f.run(['epic', 'stop'])).status, 0);
  assert.deepEqual(f.read().closes, [{ id: a.id, actor: 'o-t-orch' }, { id: handoff.id, actor: 'h-peer' }]);
});

test('status --live renders the worker rather than its reviewer and distinguishes gone terminals', async () => {
  const ctx = testContext();
  const task = bead('task-a', { parent: a.id, metadata: { key: 'a|task', head_sha: 'abc' } });
  const history = [comment('1', 'event=dispatched agent=w-worker terminal=t-gone'), comment('2', 'event=dispatched agent=r-review terminal=t-error'), comment('3', `event=note detail=latest\n\n${'x'.repeat(140_000)}`)];
  const f = sessionFixture(ctx, { beads: [a, task], comments: { [a.id]: [activeMode], [task.id]: history } });
  const result = await f.run(['epic', 'status', '--live']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| a&#124;task \| w-worker \| note \| open \| detail=latest head_sha=abc \| .* \| gone \|/);
  assert.doesNotMatch(result.stdout, /r-review|xxxxx/);
});

function reviewedTaskFixture() {
  const task = bead('task', { parent: a.id, status: 'closed', metadata: { key: 'delivery' } });
  const review = bead('nested-review', { title: 'Review Delivery', parent: task.id, status: 'closed', metadata: { key: 'review' } });
  const scoped = bead('scoped-review', { title: 'Review CLI', parent: task.id, status: 'closed', assignee: 'r-cli',
    metadata: { scoped_epic: a.id, session: terminal, review_head: 'abcdef1' } });
  const f = sessionFixture(testContext(), { beads: [a, task, review, scoped], comments: {
    [a.id]: [comment('m', 'event=mode flags=--auto --max 2 max=2'), comment('agreed', 'event=note prs_agreed=1')],
    [task.id]: [comment('1', 'event=merged pr=https://example.invalid/pr/1'), comment('2', 'event=merged pr=https://example.invalid/pr/1'),
      comment('3', 'event=settled result=succeeded'), { ...comment('4', 'event=settled result=failed', '2026-01-01T00:07:02Z'), author: 'w-worker' }],
    [review.id]: [comment('5', 'event=merged pr=https://example.invalid/pr/2', '2026-01-01T00:10:00Z'),
      comment('6', 'event=settled result=succeeded', '2026-01-01T00:11:00Z')],
    [scoped.id]: [{ ...comment('7', 'event=report kind=done'), author: 'r-cli' }],
  } });
  return { f, task, scoped };
}

test('status --summary counts direct tasks and distinct merges and ignores review or worker events', async () => {
  const { f } = reviewedTaskFixture();
  assert.deepEqual(await f.run(['epic', 'status', '--summary']), {
    status: 0, stdout: '1 tasks, 0h00m, 1 succeeded, PRs merged 1 of 1 agreed, max 2 working\n', stderr: '',
  });
});

test('status lists only direct tasks and shows scoped review reports only to the recipient', async () => {
  const { f, task, scoped } = reviewedTaskFixture();
  for (const recipient of [terminal, 't-other']) {
    const out = await f.run(['epic', 'status', a.id, '--json'], { HC_TERMINAL_ID: recipient });
    assert.equal(out.status, 0, out.stderr);
    const { tasks, attention } = JSON.parse(out.stdout);
    assert.deepEqual(tasks.map(({ id }: { id: string }) => id), [task.id]);
    assert.deepEqual(attention, recipient === terminal ? [{ task: scoped.id, reason: 'report_waiting', comment: '7' }] : []);
  }
});

test('status --all exposes another terminal without using the caller epic', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx, { beads: [a, b, bead('task-here', { parent: a.id }), bead('task-there', { parent: b.id })], comments: { [a.id]: [activeMode], [b.id]: [activeMode] } });
  const out = await f.run(['epic', 'status', '--all'], { HC_TERMINAL_ID: undefined });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /task-here/);
  assert.match(out.stdout, /task-there/);
});

test('status --all hides an open epic whose latest mode is off', async () => {
  const ctx = testContext();
  const off = comment('off', 'event=mode flags=--off max=none');
  const f = sessionFixture(ctx, { beads: [a, b, bead('unresolved', { parent: a.id })], comments: { [a.id]: [activeMode, off], [b.id]: [activeMode] } });
  const out = await f.run(['epic', 'status', '--all']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Epic: epic-b/);
  assert.doesNotMatch(out.stdout, /epic-a|unresolved/);
});

test('orchestrator context falls back to the non-live table and points to the skill and CLI guide', async () => {
  const ctx = testContext();
  const task = bead('task', { parent: a.id });
  const f = sessionFixture(ctx, { beads: [a, task], comments: {
    [a.id]: [comment('1', 'event=mode flags=--auto max=none')],
    [task.id]: [comment('2', 'event=dispatched agent=w-a terminal=t-error')],
  }, terminals: [{ name: 'w-a', address: 't-error', labels: { orch: terminal }, state: 'live' }] });
  const out = await f.run(['epic', 'context']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /event=mode flags=--auto max=none$/m);
  assert.ok(out.stdout.includes(`${f.env['ORCH_MODE_SKILL_DIR']}/SKILL.md`));
  assert.match(out.stdout, /orch --skill/);
  assert.match(out.stdout, /\| Task \| Worker \| Event \|/);
  assert.doesNotMatch(out.stdout, /\| Live \|/);
});

test('mode-off compaction context restores open review IDs and no orchestrator note', async () => {
  const ctx = testContext();
  const review = bead('open-review', { status: 'in_progress', assignee: 'r-active', metadata: { scoped_epic: a.id } });
  const closed = bead('closed-review', { status: 'closed', metadata: { scoped_epic: a.id } });
  const f = sessionFixture(ctx, { beads: [a, review, closed], comments: { [a.id]: [comment('mode', 'event=mode flags=--off max=none')] } });
  const out = await f.run(['epic', 'context']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Active reviews: open-review \(r-active, in_progress\)/);
  assert.doesNotMatch(out.stdout, /SKILL\.md/);
  assert.doesNotMatch(out.stdout, /closed-review|Orchestrator mode ON/);
});

test('worker context picks the newest active assignment and prints its inputs, decisions and re-instructions since the latest dispatch', async () => {
  const ctx = testContext();
  const old = bead('assigned-old', { assignee: 'w-a', status: 'closed' });
  const prerequisite = bead('prereq', { title: 'Build the schema', status: 'closed' });
  const fresh = bead('assigned-new', {
    assignee: 'w-a', status: 'in_progress', updated_at: '2026-01-01T00:02:00Z', notes: 'keep the notepad',
    metadata: { blocked_reason: 'needs-user', blocked_question: 'q-open' },
    dependencies: [{ type: 'blocks', depends_on_id: prerequisite.id }, { type: 'discovered-from', depends_on_id: old.id }, { type: 'parent-child', depends_on_id: a.id }],
  });
  const later = '2026-01-01T00:04:00Z';
  const f = sessionFixture(ctx, { beads: [a, old, prerequisite, fresh], comments: { [fresh.id]: [
    comment('1', 'event=re-instructed agent=w-a\n\nprevious run instruction'),
    comment('2', 'event=dispatched agent=w-a terminal=t-1 kind=pi', '2026-01-01T00:01:00Z'),
    comment('9', 'event=re-instructed agent=w-a skill=address-comments\n\nfirst instruction', later),
    comment('10', 'event=re-instructed agent=w-a\n\nsecond instruction', later),
    comment('11', 'event=re-instructed agent=w-other\n\nignore', later),
    comment('12', 'event=decided question=q-old by=user q=x a=y\n\nuse y', later),
    comment('13', 'event=blocked reason=needs-user question=q-open\n\nwhich flag?', later),
  ] } });
  const out = await f.run(['agent', 'context'], { BEADS_ACTOR: 'w-a', ORCH_BEAD: old.id, HC_TERMINAL_ID: undefined });
  assert.equal(out.status, 0, out.stderr);
  for (const expected of ['ORCH_ASSETS_DIR fixture', 'assigned-new:', 'keep the notepad', 'blocks prereq: Build the schema \\[closed\\]', 'discovered-from assigned-old: assigned-old',
    'OPEN QUESTION\\n\\[comment 13\\][\\s\\S]*which flag', 'DECISIONS\\n\\[comment 12\\][\\s\\S]*use y', 'skill=address-comments[\\s\\S]*first instruction[\\s\\S]*second instruction']) assert.match(out.stdout, new RegExp(expected));
  assert.doesNotMatch(out.stdout, /previous run instruction|ignore|parent-child/);
});

test('agent context delivers the shared bootstrap and exactly the assigned role with recovery facts', async () => {
  const worker = bead('task-context', { status: 'in_progress', assignee: 'w-role', metadata: { mode: 'watch', mode_words: [], worktree: '/tmp/worker' } });
  const previous = bead('review-previous', { status: 'closed', notes: 'Earlier blocker: missing test.' });
  const reviewer = bead('review-context', { status: 'in_progress', assignee: 'r-role', metadata: {
    review_task: worker.id, review_previous: previous.id, review_from: 'a'.repeat(40), review_head: 'b'.repeat(40),
    review_scope: 'api', round: 2, worktree: '/tmp/reviewer',
  } });
  const f = sessionFixture(testContext(), { beads: [worker, reviewer, previous] });
  const root = join(f.dir, 'contracts');
  mkdirSync(join(root, 'contracts'), { recursive: true });
  for (const [file, text] of [['contracts/common.md', 'bootstrap-fixture'], ['contracts/worker.md', 'worker-fixture'], ['contracts/reviewer.md', 'reviewer-fixture']] as const) {
    writeFileSync(join(root, file), text);
  }
  for (const [task, actor, role, other] of [[worker, 'w-role', 'worker', 'reviewer'], [reviewer, 'r-role', 'reviewer', 'worker']] as const) {
    const out = await f.run(['agent', 'context'], { BEADS_ACTOR: actor, ORCH_ASSETS_DIR: root, HC_TERMINAL_ID: undefined });
    assert.equal(out.status, 0, out.stderr);
    for (const line of ['bootstrap-fixture', `${role}-fixture`, `role: ${role}`, `actor: ${actor}`, `bead: ${task.id}`, 'task mode: watch', `checkout: /tmp/${role}`]) {
      assert.ok(out.stdout.split('\n').includes(line), line);
    }
    assert.ok(!out.stdout.includes(`${other}-fixture`));
    if (role === 'reviewer') {
      assert.match(out.stdout, new RegExp(`range: ${'a'.repeat(40)}\\.\\.${'b'.repeat(40)}\\nscope: api\\nround: 2`));
      assert.match(out.stdout, /Earlier blocker: missing test\./);
    }
  }
});

test('worker context holds a recorded dispatch local-squash finish line', async () => {
  const worker = bead('invalid-line', { status: 'in_progress', assignee: 'w-role', metadata: { mode: 'dispatch', delivery: 'local-squash' } });
  const f = sessionFixture(testContext(), { beads: [worker] });
  const out = await f.run(['agent', 'context'], { BEADS_ACTOR: 'w-role', HC_TERMINAL_ID: undefined });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^HOLD: .*orch task mode/m);
});

test('worker context falls back to ORCH_BEAD and lists every re-instruction when no dispatch is recorded', async () => {
  const ctx = testContext();
  const task = bead('launch-bead');
  const f = sessionFixture(ctx, { beads: [task], comments: { [task.id]: [
    comment('1', 'event=re-instructed agent=w-a\n\nfirst'), comment('2', 'event=re-instructed agent=w-a\n\nsecond'),
  ] } });
  const out = await f.run(['agent', 'context'], { BEADS_ACTOR: 'w-a', ORCH_BEAD: task.id, HC_TERMINAL_ID: undefined });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /launch-bead:[\s\S]*first[\s\S]*second/);
});

test('worker context refuses with an error code when no bead resolves or the skill is unreadable', async () => {
  const ctx = testContext();
  const task = bead('launch-bead');
  const live = bead('live-bead', { assignee: 'w-live', status: 'in_progress' });
  const f = sessionFixture(ctx, { beads: [task, live] });
  const none = await f.run(['agent', 'context'], { BEADS_ACTOR: 'w-a', ORCH_BEAD: undefined, HC_TERMINAL_ID: undefined });
  assert.equal(none.status, 1);
  assert.equal(none.stdout, '');
  assert.match(none.stderr, /^error=worker_bead_unresolved /);
  const unreadable = await f.run(['agent', 'context'], { BEADS_ACTOR: 'w-live', ORCH_BEAD: task.id, ORCH_ASSETS_DIR: '/nonexistent/SKILL.md', HC_TERMINAL_ID: undefined });
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stderr, /^error=worker_context_unavailable /);
  const missing = await f.run(['agent', 'context'], { BEADS_ACTOR: 'w-a', ORCH_BEAD: 'no-such-bead', HC_TERMINAL_ID: undefined });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^error=/);
  const bd = f.fakes.get('bd');
  assert.ok(bd);
  f.fakes.set('bd', (args, options) => args[0] === 'list' ? { code: 1, stdout: '', stderr: 'offline' } : bd(args, options));
  const offline = await f.run(['agent', 'context'], { BEADS_ACTOR: 'w-a', ORCH_BEAD: task.id });
  assert.equal(offline.status, 1);
  assert.equal(offline.stdout, '');
  assert.match(offline.stderr, /^error=worker_context_unavailable /);
});

test('kernel locks exclude other processes and release after the owner is killed', async () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  const url = new URL('../../src/conversation.ts', import.meta.url).href;
  const scopes = { target: { repo: 'repo', branch: 'main' }, group: { kind: 'epic', id: 'e' }, repo: 'repo' };
  const source = `import { withLocks } from ${JSON.stringify(url)}; await withLocks(${JSON.stringify(scopes)}, async () => { console.log('entered'); await new Promise((done) => process.stdin.once('end', done).resume()); });`;
  const launch = () => spawn(process.execPath, ['-e', source], { env: f.env });
  const owner = launch();
  const ownerExit = once(owner, 'exit');
  ctx.after(() => { owner.kill('SIGKILL'); });
  assert.deepEqual(await once(createInterface({ input: owner.stdout }), 'line'), ['entered']);
  const locks = join(f.env['ORCH_STATE_DIR'] ?? '', 'locks');
  const names = readdirSync(locks);
  assert.deepEqual(names.map((name) => /^(epic|repo|target)-[a-f0-9]{64}$/.exec(name)?.[1]).sort(), ['epic', 'repo', 'target']);
  const probe = spawnSync('python3', ['-c', `import fcntl, sys
for path in sys.argv[1:]:
    with open(path) as lock:
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: continue
        sys.exit(1)
`, ...names.map((name) => join(locks, name))], { env: f.env });
  assert.equal(probe.status, 0, probe.stderr.toString());
  const waiter = launch();
  const waiterExit = once(waiter, 'exit');
  const waiterEntry = once(createInterface({ input: waiter.stdout }), 'line');
  ctx.after(() => { waiter.kill('SIGKILL'); });
  owner.kill('SIGKILL');
  assert.deepEqual(await ownerExit, [null, 'SIGKILL']);
  assert.deepEqual(await waiterEntry, ['entered']);
  waiter.stdin.end();
  assert.deepEqual(await waiterExit, [0, null]);
}, 10_000);

test('termination aborts an active subprocess and blocks further locked commands during cleanup', () => {
  const ctx = testContext();
  const f = sessionFixture(ctx);
  const child = join(f.dir, 'child-pid');
  const late = join(f.dir, 'late');
  const cleanup = join(f.dir, 'cleanup');
  const effect = `import {writeFileSync} from 'node:fs'; process.on('SIGTERM', () => {}); writeFileSync(${JSON.stringify(child)}, String(process.pid)); process.kill(process.ppid, 'SIGTERM'); setTimeout(() => writeFileSync(${JSON.stringify(late)}, 'child'), 3_000);`;
  const url = new URL('../../src/exec.ts', import.meta.url).href;
  const after = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(late)}, 'next command');`;
  const source = `import {writeFile} from 'node:fs/promises'; import {run} from ${JSON.stringify(url)}; import {withLocks} from ${JSON.stringify(new URL('../../src/conversation.ts', import.meta.url).href)};
await withLocks({repo: 'repo'}, async () => {
  try { await run(process.execPath, ['-e', ${JSON.stringify(effect)}]); }
  finally { await writeFile(${JSON.stringify(cleanup)}, 'settled'); await run(process.execPath, ['-e', ${JSON.stringify(after)}]); }
});`;
  const result = spawnSync(process.execPath, ['-e', source], { env: f.env, encoding: 'utf8', timeout: 5_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /interrupted by SIGTERM/);
  assert.throws(() => process.kill(Number(readFileSync(child, 'utf8')), 0), { code: 'ESRCH' });
  assert.equal(readFileSync(cleanup, 'utf8'), 'settled');
  assert.throws(() => readFileSync(late), { code: 'ENOENT' });
});

test('off fence uses the default home state root and ignores XDG', () => {
  const result = spawnSync(process.execPath, ['-e', `import { offFence } from ${JSON.stringify(new URL('../../src/conversation.ts', import.meta.url).href)}; console.log(offFence('t-orch'));`], {
    env: { HOME: '/contract-home', XDG_STATE_HOME: '/ignored' }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\/contract-home\/\.local\/state\/orch\/sessions\/off-[0-9a-f]{64}\n$/);
});

test('epic start parses native flags including --max=value', async () => {
  const f = sessionFixture(testContext());
  const out = await f.run(['epic', 'start', '--name', 'native', '--mode', 'watch', '--max=2', '--track', '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.read().comments['toy-epic']?.[0]?.text, 'event=mode flags=--watch --max 2 --track max=2');
});

test('epic status highlights report, question, uncertain and unsettled merge attention', async () => {
  const ctx = testContext();
  const tasks = ['report', 'question', 'uncertain', 'merge'].map((id) => bead(id, {
    parent: a.id, assignee: 'w-task', ...(id === 'question' ? { metadata: { blocked_reason: 'needs-user' } } : {}),
  }));
  const f = sessionFixture(ctx, { beads: [a, ...tasks], comments: {
    [a.id]: [activeMode],
    report: [{ ...comment('1', 'event=report kind=done'), author: 'w-task' }],
    uncertain: [comment('2', 'event=settled result=uncertain')],
    merge: [comment('3', 'event=merged pr=https://example.invalid/pr/1')],
  } });
  const out = await f.run(['epic', 'status']);
  assert.equal(out.status, 0, out.stderr);
  for (const reason of ['report waiting', 'open question', 'uncertain effect', 'merged but unsettled']) assert.ok(out.stdout.includes(reason));
});

for (const surface of ['status', 'context'] as const) {
  test(`epic ${surface} recovers unsettled owner landings in direct task creation order`, async () => {
    const direct = bead('task-direct', { parent: a.id, status: 'closed' });
    const sibling = bead('task-sibling', { parent: a.id, created_at: '2026-01-02T00:00:00Z', assignee: 'w-task', metadata: { key: 'child' } });
    const settled = bead('task-settled', { parent: a.id, metadata: { key: 'settled' } });
    const other = bead('task-other', { parent: a.id });
    const receipt = `event=landed target=main head=${'1'.repeat(40)} parent=${'2'.repeat(40)} sha=${'3'.repeat(40)}`;
    const f = sessionFixture(testContext(), { beads: [a, sibling, settled, other, direct], comments: {
      [a.id]: [activeMode],
      [direct.id]: [comment('1', receipt)],
      [sibling.id]: [comment('2', 'event=settled result=blocked'),
        { ...comment('3', 'event=report kind=ready-local'), author: 'w-task' }, comment('4', receipt),
        comment('5', 'event=acked report=3'), { ...comment('6', 'event=settled result=succeeded'), author: 'o-t-other' }],
      [settled.id]: [comment('7', receipt), comment('8', 'event=settled result=succeeded')],
      [other.id]: [{ ...comment('9', receipt), author: 'o-t-other' }],
    } });
    const parentReads: string[] = [];
    f.interceptBd((args, next) => {
      const parent = args[0] === 'list' && args.includes('--parent') ? args[args.indexOf('--parent') + 1] : undefined;
      if (parent) parentReads.push(parent);
      return next();
    });
    const out = await f.run(surface === 'status' ? ['epic', 'status', '--live', '--json'] : ['epic', 'context']);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(parentReads, [a.id]);
    if (surface === 'status') {
      assert.deepEqual(JSON.parse(out.stdout).attention, [
        { task: direct.id, reason: 'landed_unsettled', comment: '1' },
        { task: sibling.id, reason: 'landed_unsettled', comment: '4' },
      ]);
    } else {
      assert.match(out.stdout, /Needs attention:\n- task-direct: landed but unsettled\n- task-sibling: landed but unsettled\n$/);
    }
  });
}

test('epic status flags the latest unconfirmed dispatch even after a later note', async () => {
  const ctx = testContext();
  const task = bead('uncertain-launch', { parent: a.id });
  const f = sessionFixture(ctx, { beads: [a, task], comments: {
    [a.id]: [activeMode],
    [task.id]: [comment('1', 'event=dispatched result=unconfirmed'), comment('2', 'event=note detail=check')],
  } });
  assert.match((await f.run(['epic', 'status'])).stdout, /uncertain-launch: uncertain effect/);
});

test('status --live reports Pi background tasks as working in both table and attention via label or screen fallback', async () => {
  const ctx = testContext();
  const labeled = bead('task-bg-label', { parent: a.id, metadata: { key: 'bg-label' } });
  const screened = bead('task-bg-screen', { parent: a.id, metadata: { key: 'bg-screen' } });
  const idle = bead('task-idle', { parent: a.id, metadata: { key: 'plain-idle' } });
  const f = sessionFixture(ctx, {
    beads: [a, labeled, screened, idle],
    comments: {
      [a.id]: [activeMode],
      [labeled.id]: [comment('1', 'event=dispatched agent=w-a terminal=t-label result=working')],
      [screened.id]: [comment('1', 'event=dispatched agent=w-b terminal=t-screen result=working')],
      [idle.id]: [comment('1', 'event=dispatched agent=w-c terminal=t-idle result=working')],
    },
    terminals: [
      { name: 'w-a', address: 't-label', state: 'live', status: { state: 'done', app: 'pi' }, labels: { orch: terminal, bg: '2' } },
      { name: 'w-b', address: 't-screen', state: 'live', status: { state: 'done', app: 'pi' }, labels: { orch: terminal }, screen: 'waiting\n◉ 1 bg task\n' },
      { name: 'w-c', address: 't-idle', state: 'live', status: { state: 'done', app: 'pi' }, labels: { orch: terminal } },
    ],
  });
  const out = await f.run(['epic', 'status', '--live']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\| bg-label \| w-a \| .* \| working \(bg=2\) \|/);
  assert.match(out.stdout, /\| bg-screen \| w-b \| .* \| working \(bg=1\) \|/);
  assert.match(out.stdout, /\| plain-idle \| w-c \| .* \| done \|/);
  assert.doesNotMatch(out.stdout, /task-bg-label: agent idle with no report/);
  assert.doesNotMatch(out.stdout, /task-bg-screen: agent idle with no report/);
  assert.match(out.stdout, /task-idle: agent idle with no report/);
});

test('epic start never treats help or JSON as a max value', async () => {
  const f = sessionFixture(testContext());
  const args = ['epic', 'start', '--name', 'demo', '--max'];
  assert.match((await f.run([...args, '--help'])).stdout, /^USAGE/);
  const missing = await f.run([...args, '--json']);
  assert.equal(missing.status, 2);
  assert.equal(JSON.parse(missing.stderr).error.code, 'usage');
  assert.doesNotMatch((await f.run(['epic', 'status'])).stdout, /toy-epic/);
});
