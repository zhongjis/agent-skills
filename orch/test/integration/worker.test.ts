import assert from 'node:assert/strict';
import { realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { actor, agentFixture, caller } from '../fixtures/agent.ts';

function fastClock(dir: string) {
  const clock = join(dir, 'fast-clock.mjs');
  writeFileSync(clock, "import timers from 'node:timers/promises';import {syncBuiltinESMExports} from 'node:module';timers.setTimeout=async()=>{};syncBuiltinESMExports();");
  return { NODE_OPTIONS: `--import=${clock}` };
}

function setup(t: TestContext, key = 'ship', extra: readonly string[] = []) {
  const f = agentFixture(t);
  f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--watch max=none', '--actor', actor]);
  const task = f.bd(['create', 'Ship it', '--silent', '--parent', f.epic, '--design', 'Use $skill:verify', '--metadata', JSON.stringify({ key }), ...extra]);
  const root = join(realpathSync(join(f.dir, 'home')), '.herdr', 'worktrees', 'repo');
  const show = (id: string) => JSON.parse(f.bd(['show', id, '--json']))[0];
  const start = (flags: readonly string[] = [], env: NodeJS.ProcessEnv = {}, status = 0) => f.run(['worker', 'start', task, '--base', 'main', ...flags], env, status);
  return { ...f, task, root, show, start, fast: fastClock(f.dir) };
}

test('worker start claims, provisions the worktree, launches with identity and confirms the first turn', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  const worktree = join(f.root, 'w-ship');
  assert.deepEqual(out, { task: f.task, name: 'w-ship', address: out.address, worktree, branch: 'w-ship', base: 'main', result: 'working' });
  const bead = f.show(f.task);
  assert.equal(bead.assignee, 'w-ship');
  assert.equal(bead.status, 'in_progress');
  assert.equal(bead.metadata.mode, '--watch');
  for (const [key, value] of Object.entries({ worktree, branch: 'w-ship', base: `main@${f.git(f.repo, 'rev-parse', 'main')}`, repo: realpathSync(f.repo) })) assert.equal(bead.metadata[key], value);
  assert.equal(f.git(worktree, 'symbolic-ref', '--short', 'HEAD'), 'w-ship');
  assert.match(bead.metadata.checkout_identity, /^[0-9a-f-]{36}$/);
  assert.equal(readFileSync(join(f.git(worktree, 'rev-parse', '--absolute-git-dir'), 'orch-checkout-identity'), 'utf8'), `${f.task} ${bead.metadata.checkout_identity}`);
  const child = f.state().find(({ address }) => address === out.address);
  assert.ok(child);
  assert.deepEqual([child.labels['orch'], child.labels['orch-context'], child.labels['space'], child.parent], [caller, 'orch:worker', 'space-a', caller]);
  for (const entry of ['AGENT_BROWSER_NAMESPACE=w-ship', 'BEADS_ACTOR=w-ship', `ORCH_BEAD=${f.task}`, `BEADS_DIR=${join(f.dir, '.beads')}`]) assert.ok(child.argv.includes(entry), entry);
  assert.match(child.argv.at(-1) ?? '', new RegExp(`bd show ${f.task} --json, and work that bead\\..*never poll the bead for them\\. \\$skill:orchestrate-worker \\$skill:verify ulw$`));
  assert.match(child.labels['orch.in'] ?? '', /^\d+:dispatched$/);
  assert.equal(f.history(f.task).at(-1)?.text, `event=dispatched agent=w-ship terminal=${out.address} worktree=${worktree} kind=pi result=working`);
});

test('worker resume preserves the dispatch pin after source HEAD moves', t => {
  const f = setup(t);
  f.start(['--base', 'HEAD']);
  const initial = f.show(f.task).metadata;
  f.save();
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'advance source');
  const changed = f.git(f.repo, 'rev-parse', 'HEAD');
  assert.match(f.start(['--base', changed], {}, 1).stderr, /base override disagrees/);
  f.start(['--base', 'HEAD']);
  const resumed = f.show(f.task).metadata;
  assert.equal(resumed.base, initial.base);
  assert.equal(resumed.checkout_identity, initial.checkout_identity);
});

test('worker start refuses a duplicate while a live agent holds the task', t => {
  const f = setup(t);
  f.start();
  assert.match(f.start([], {}, 1).stderr, /agent_live: w-ship/);
  assert.equal(f.calls('run').length, 1);
});

test('worker start refuses a live agent bound to the task only by its launch ORCH_BEAD', t => {
  const f = setup(t);
  f.save(f.terminal('w-elsewhere', f.task));
  assert.match(f.start([], {}, 1).stderr, /agent_live: w-elsewhere/);
  assert.equal(f.calls('run').length, 0);
});

test('worker start runs the host check and refuses a worker terminal', t => {
  const f = setup(t);
  assert.match(f.start([], { T3_MCP_URL: 'http://t3.invalid' }, 1).stderr, /T3 Code/);
  assert.match(f.start([], { HC_TERMINAL_ID: '' }, 1).stderr, /no supported orchestration host/);
  const worker = f.terminal('w-caller', f.task, { address: 't-worker-caller' });
  f.save(worker);
  assert.match(f.start([], { HC_TERMINAL_ID: worker.address }, 1).stderr, /role_denied/);
  assert.equal(f.show(f.task).assignee ?? '', '');
});

test('worker start exits 4 without claiming when no slot is free', t => {
  const f = setup(t);
  f.save(f.terminal('w-busy', f.create('w-busy'), { status: { state: 'working' } }));
  f.bd(['comments', 'add', f.epic, 'event=mode flags="--watch --max 1" max=1', '--actor', actor]);
  assert.match(f.start([], {}, 4).stderr, /no free slot/);
  assert.equal(f.show(f.task).assignee ?? '', '');
});

test('worker start refuses while a blocking prerequisite is open', t => {
  const f = setup(t);
  const prerequisite = f.bd(['create', 'First', '--silent', '--parent', f.epic]);
  f.bd(['dep', 'add', f.task, prerequisite, '--type', 'blocks']);
  assert.match(f.start([], {}, 1).stderr, /prerequisite_open/);
  assert.equal(f.calls('run').length, 0);
});

test('worker start refuses a claim lost to a race and launches nothing', t => {
  const f = setup(t);
  f.interposeBd(`if (args[0] === 'update' && args.includes('--claim')) bd('update', args.at(-1) === '--' ? '' : args[1], '--claim', '--actor', 'w-rival');
process.stdout.write(bd(...args));`);
  const result = f.start([], {}, 1);
  assert.match(result.stderr, /claim/);
  assert.equal(f.show(f.task).assignee, 'w-rival');
  assert.equal(f.calls('run').length, 0);
});

test('worker start answers folder trust only for its worktree; another dialog exits 3', t => {
  const f = setup(t);
  f.start(['--kind', 'claude'], { AGENT_FAULT: 'trust' });
  assert.equal(f.calls('keys').length, 1);
  const g = setup(t);
  assert.match(g.start(['--kind', 'claude'], { AGENT_FAULT: 'hook' }, 3).stderr, /blocked/);
  assert.match(g.history(g.task).at(-1)?.text ?? '', /result=blocked$/);
  assert.equal(g.calls('keys').length, 0);
});

test('worker start exits 3 when the first turn is not confirmed and does not relaunch', t => {
  const f = setup(t);
  assert.match(f.start([], { ...f.fast, AGENT_FAULT: 'idle' }, 3).stderr, /unconfirmed/);
  assert.match(f.history(f.task).at(-1)?.text ?? '', /result=unconfirmed$/);
  assert.match(f.start([], {}, 1).stderr, /agent_live/);
  assert.equal(f.calls('run').length, 1);
});

test('a Linear bug appears ready and re-pulls only before first dispatch', t => {
  const f = setup(t, 'demo-42', ['--type', 'bug', '--external-ref', 'https://linear.app/fixture/issue/DEMO-42']);
  assert.equal(f.run(['task', 'ready', '--epic', f.epic]).stdout.trim(), f.task);
  const pulls = join(f.dir, 'pulls');
  f.interposeBd(`if (args[0] === 'linear' && args[1] === 'pull') {
    require('node:fs').appendFileSync(${JSON.stringify(pulls)}, args[2] + '\\n');
    console.log(JSON.stringify({ stats: { skipped: 0 } }));
  } else process.stdout.write(bd(...args));`);
  const first = JSON.parse(f.start().stdout);
  assert.equal(first.name, 'w-demo-42');
  f.save(); // the worker finished and was removed; a second start reuses the claim without pulling
  f.start();
  assert.equal(readFileSync(pulls, 'utf8'), 'DEMO-42\n');
});

test('task ready and worker start share batch child eligibility', t => {
  const f = setup(t);
  f.bd(['update', f.task, '--set-metadata', 'batch=true']);
  const task = f.bd(['create', 'Batch target', '--silent', '--parent', f.task, '--metadata', '{"key":"target"}']);
  const held = f.bd(['create', 'Held target', '--silent', '--parent', f.task, '--metadata', '{"key":"held","blocked_reason":"needs-user"}']);
  assert.equal(f.run(['task', 'ready', '--epic', f.epic]).stdout.trim(), task);
  f.start([], {}, 1);
  assert.match(f.run(['worker', 'start', held, '--base', 'main'], {}, 1).stderr, /held:/);
  const out = JSON.parse(f.run(['worker', 'start', task, '--base', 'main']).stdout);
  assert.equal(out.name, 'w-target');
});

test('worker start dispatches an unchanged tracker task whose re-pulls both skip', t => {
  const f = setup(t, 'demo-43', ['--external-ref', 'https://linear.app/fixture/issue/DEMO-43']);
  const pulls = join(f.dir, 'pulls');
  f.interposeBd(`if (args[0] === 'linear' && args[1] === 'pull') {
    require('node:fs').appendFileSync(${JSON.stringify(pulls)}, args[2] + '\\n');
    console.log(JSON.stringify({ stats: { skipped: 1 } }));
  } else process.stdout.write(bd(...args));`);
  assert.equal(JSON.parse(f.start().stdout).name, 'w-demo-43');
  assert.equal(readFileSync(pulls, 'utf8'), 'DEMO-43\nDEMO-43\n');
  assert.equal(f.show(f.task).metadata.blocked_reason, undefined);
});

test('worker report writes to the newest assigned bead from a worker terminal only', t => {
  const f = setup(t);
  const name = 'w-report', bead = f.create(name), older = f.create('w-other');
  const worker = f.terminal(name, bead, { address: 't-report' });
  f.save(worker);
  const env = { HC_TERMINAL_ID: worker.address, BEADS_ACTOR: name, ORCH_BEAD: older };
  f.run(['worker', 'report', '--kind', 'ready-local', '--head', 'zzz', '--file', f.input('x')], env, 2);
  f.run(['worker', 'report', '--kind', 'pr-opened', '--head', 'abcdef1', '--pr', 'not a url', '--file', f.input('x')], env, 2);
  const args = ['worker', 'report', '--kind', 'ready-local', '--head', 'abcdef1', '--file', f.input('evidence\nsecond')];
  assert.match(f.run(args, { ...env, HC_TERMINAL_ID: caller }, 1).stderr, /role_denied/);
  assert.equal(f.run(args, env).stdout.trim(), bead);
  assert.deepEqual(f.history(bead).map(({ author, text }) => [author, text]), [[name, 'event=report kind=ready-local head=abcdef1\n\nevidence\nsecond']]);
});

test('worker report refuses an actor not assigned to the bead', t => {
  const f = setup(t);
  const bead = f.create('w-owner');
  const worker = f.terminal('w-intruder', bead, { address: 't-intruder' });
  f.save(worker);
  const args = ['worker', 'report', '--kind', 'done', '--head', 'abcdef1', '--file', f.input('done')];
  assert.match(f.run(args, { HC_TERMINAL_ID: worker.address, BEADS_ACTOR: 'w-intruder', ORCH_BEAD: bead }, 1).stderr, /not_assigned/);
  assert.equal(f.history(bead).length, 0);
});
