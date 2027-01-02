import assert from 'node:assert/strict';
import { existsSync, rmSync, mkdirSync, appendFileSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext, type Context } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { actor, agentHarness, caller } from '../fixtures/agent.ts';
import { copilotTrustScreen, trustProse } from '../fixtures/agent-tools.ts';
import { copilotTrust } from '../../src/launch.ts';
import { setupSettlement, url } from '../fixtures/settle-github.ts';

function fastClock(dir: string) {
  const clock = join(dir, 'fast-clock.mjs');
  writeFileSync(clock, "import timers from 'node:timers/promises';timers.setTimeout=async()=>{};");
  return { BUN_OPTIONS: `--preload=${clock}` };
}

function setup(ctx: Context, key = 'ship', extra: readonly string[] = []) {
  const f = agentHarness(ctx);
  f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--watch max=none', '--actor', actor]);
  const task = f.bd(['create', 'Ship it', '--silent', '--parent', f.epic, '--design', 'Use $skill:verify', '--metadata', JSON.stringify({ key, mode: 'watch', delivery: 'pr' }), ...extra]);
  const root = join(realpathSync(join(f.dir, 'home')), '.herdr', 'worktrees', 'repo');
  const show = (id: string) => JSON.parse(f.bd(['show', id, '--json']))[0];
  const start = (flags: readonly string[] = [], env: NodeJS.ProcessEnv = {}, status = 0) => f.run(['agent', 'start', 'worker', ...(status === 0 ? ['--json'] : []), '--task', task, ...(flags.includes('--playbook') ? [] : ['--playbook', 'feature']), ...(flags.includes('--base') ? [] : ['--base', 'main']), ...flags], env, status);
  return { ...f, task, root, show, start, fast: fastClock(f.dir) };
}

for (const kind of ['copilot', 'grok', 'agy']) test('worker plan needs inbox support: ' + kind, async () => {
  const f = setup(testContext());
  const plan = { scopes: ['main'], harness: 'claude', model: 'opus', rounds: 2 };
  f.bd(['update', f.task, '--set-metadata', 'review_plan=' + JSON.stringify(plan)]);
  assert.match((await f.start(['--harness', kind], {}, 1)).stderr, /lead-run review/);
  assert.equal(f.show(f.task).status, 'open');
});

test('worker start claims, provisions the worktree, launches with identity and confirms the first turn', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start(['--skill', 'tdd'])).stdout);
  const worktree = join(f.root, 'w-ship');
  assert.deepEqual(out, { role: 'worker', harness: 'pi', task: f.task, name: 'w-ship', address: out.address, worktree, branch: 'w-ship', base: 'main', result: 'working' });
  const bead = f.show(f.task);
  assert.equal(bead.assignee, 'w-ship');
  assert.equal(bead.status, 'in_progress');
  assert.equal(bead.metadata.mode, 'watch');
  for (const [key, value] of Object.entries({ worktree, branch: 'w-ship', base: `main@${f.git(f.repo, 'rev-parse', 'main')}`, repo: realpathSync(f.repo) })) assert.equal(bead.metadata[key], value);
  assert.equal(f.git(worktree, 'symbolic-ref', '--short', 'HEAD'), 'w-ship');
  assert.match(bead.metadata.checkout_identity, /^[0-9a-f-]{36}$/);
  assert.equal(readFileSync(join(f.git(worktree, 'rev-parse', '--absolute-git-dir'), 'orch-checkout-identity'), 'utf8'), `${f.task} ${bead.metadata.checkout_identity}`);
  const child = f.state().find(({ address }) => address === out.address);
  assert.ok(child);
  assert.deepEqual([child.labels['orch'], child.labels['orch-context'], child.labels['space'], child.parent], [caller, 'orch:worker', 'space-a', caller]);
  for (const entry of ['AGENT_BROWSER_NAMESPACE=w-ship', 'AGENT_BROWSER_IDLE_TIMEOUT_MS=300000', 'BEADS_ACTOR=w-ship', `ORCH_BEAD=${f.task}`, `BEADS_DIR=${join(f.dir, '.beads')}`]) assert.ok(child.argv.includes(entry), entry);
  assert.match(child.argv.at(-1) ?? '', new RegExp(`orch agent context.*expected ${f.task}.* \\$skill:tdd ulw$`));
  assert.match(child.labels['orch.in'] ?? '', /^\d+:dispatched$/);
  assert.equal(f.history(f.task).at(-1)?.text, `event=dispatched agent=w-ship terminal=${out.address} worktree=${worktree} kind=pi result=working`);
});

async function localLanding(empty = false) {
  const f = setup(testContext());
  await f.run(['task', 'mode', f.task, 'manual', '--file', f.input('Squash into main')]);
  await f.start();
  f.save();
  const { worktree } = JSON.parse((await f.start()).stdout);
  const parent = f.git(f.repo, 'rev-parse', 'HEAD');
  if (!empty) {
    writeFileSync(join(worktree, 'change'), 'reviewed');
    f.git(worktree, 'add', 'change');
  }
  f.git(worktree, 'commit', '--allow-empty', '-qm', 'change');
  const head = f.git(worktree, 'rev-parse', 'HEAD');
  f.bd(['comments', 'add', f.task, `event=report kind=ready-local head=${head}`, '--actor', 'w-ship']);
  const log = (event: string, ...fields: string[]) => f.run(['task', 'log', f.task, '--event', event, '--field', 'target=main', '--field', `head=${head}`, ...fields.flatMap(field => ['--field', field])]);
  const audit = () => log('claims', 'result=clear', 'report=' + f.history(f.task).findLast(e => e.author === 'w-ship')?.id);
  const settle = (status = 0) => f.run(['task', 'settle', f.task], {}, status);
  const land = async () => {
    await audit();
    f.git(f.repo, 'merge', '--squash', head);
    f.git(f.repo, 'commit', '-qm', 'squash');
    const sha = f.git(f.repo, 'rev-parse', 'HEAD');
    await log('landed', 'parent=' + parent, 'sha=' + sha);
    return sha;
  };
  return { ...f, worktree, head, parent, log, audit, settle, land };
}

test('manual squash gate pins mode and target, and requires the second parallel worker to merge the first squash', async () => {
  const f = await localLanding();
  const gate = ['task', 'gate', f.task, '--local', '--json'];
  await f.audit();
  await f.run(['task','gate', f.task], {}, 1);
  const script = readFileSync(join(import.meta.dir, '../../../skills/productivity/orchestrate-mode/references/local-land.md'), 'utf8').split('```bash')[1]?.split('```')[0];
  assert.ok(script);
  f.git(f.repo, 'config', 'user.name', 'Fixture');
  f.git(f.repo, 'config', 'user.email', 'fixture@example.invalid');
  const squash = (facts: object, H: string, T: string) => Bun.spawnSync(['bash', '-c', 'orch() { echo "$facts"; }\n' + script], {
    env: { HOME: f.dir, PATH: process.env['PATH'], facts: JSON.stringify(facts), H, T, target: 'main', source: f.repo, worker_branch: 'w-ship', task: f.task, message: 'second squash' },
  });
  const first = JSON.parse((await f.run(gate)).stdout);
  for (const mismatch of [{ mode: 'auto' }, { target: 'other' }, { target_tip: f.head }, { head_sha: f.parent }]) {
    assert.notEqual(squash({ ...first, ...mismatch }, f.head, f.parent).exitCode, 0);
    assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.parent);
  }
  f.git(f.repo, 'switch', '-qc', 'parallel');
  writeFileSync(join(f.repo, 'other'), 'parallel');
  f.git(f.repo, 'add', 'other');
  f.git(f.repo, 'commit', '-qm', 'parallel');
  f.git(f.repo, 'switch', '-q', 'main');
  f.git(f.repo, 'merge', '--squash', 'parallel');
  f.git(f.repo, 'commit', '-qm', 'first squash');
  const parent = f.git(f.repo, 'rev-parse', 'HEAD');
  assert.match((await f.run(gate, {}, 1)).stdout, /target_moved/);
  f.git(f.worktree, 'merge', '--no-edit', 'main');
  const head = f.git(f.worktree, 'rev-parse', 'HEAD');
  f.bd(['comments', 'add', f.task, 'event=report kind=ready-local head=' + head, '--actor', 'w-ship']);
  await f.run(gate, {}, 1);
  await f.run(['task', 'log', f.task, '--event', 'claims', '--field', 'report=' + f.history(f.task).at(-1)?.id, '--field', 'target=main', '--field', 'head=' + head, '--field', 'result=clear']);
  const result = squash(JSON.parse((await f.run(gate)).stdout), head, parent);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  const sha = f.git(f.repo, 'rev-parse', 'HEAD');
  await f.run(['task', 'log', f.task, '--event', 'landed', '--field', 'target=main', '--field', 'head=' + head, '--field', 'parent=' + parent, '--field', 'sha=' + sha]);
  await f.settle();
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD^{tree}'), f.git(f.repo, 'rev-parse', head + '^{tree}'));
});

test('local gate after relaunch requires a clear audit and a clean target checkout', async () => {
  const f = await localLanding();
  const gate = async () => (await f.run(['task', 'gate', f.task, '--local'], {}, 1)).stdout;
  assert.match(await gate(), /hold claims/);
  await f.audit();
  writeFileSync(join(f.repo, 'mine'), 'user work');
  assert.match(await gate(), /hold source_dirty/);
});

test('watch refuses manual squash gate before claiming', async () => {
  const f = setup(testContext());
  assert.match((await f.run(['task', 'gate', f.task, '--local'], {}, 1)).stderr, /local_mode_required/);
  assert.equal(f.show(f.task).status, 'open');
});

test('manual workers start and report without a finish line', async () => {
  const f = setup(testContext());
  await f.run(['task', 'mode', f.task, 'manual', '--file', f.input('Keep local')]);
  const { address, name, worktree } = JSON.parse((await f.start()).stdout);
  const env = { HC_TERMINAL_ID: address, BEADS_ACTOR: name, ORCH_BEAD: f.task };
  const head = f.git(worktree, 'rev-parse', 'HEAD');
  await f.run(['agent', 'report', '--kind', 'ready-local', '--head', head, '--file', f.input('Tested')], env);
  for (const cmd of [['task', 'show', f.task], ['epic', 'status']]) {
    const result = JSON.parse((await f.run([...cmd, '--json'])).stdout);
    const row = result.tasks?.[0] ?? result;
    assert.deepEqual(row.facts, { head, prs: [], checks: [], merges: [] });
    assert.deepEqual(row.mode_words, ['Keep local']);
  }
});

test('old watch/local never authorizes publication; task mode preserves the worker', async () => {
  const f = setup(testContext());
  f.bd(['update', f.task, '--set-metadata', 'delivery=local']);
  const { address, name } = JSON.parse((await f.start()).stdout);
  const env = { HC_TERMINAL_ID: address, BEADS_ACTOR: name, ORCH_BEAD: f.task };
  const report = ['agent', 'report', '--kind', 'pushed', '--head', 'abcdef0', '--file', f.input('Evidence')];
  assert.match((await f.run(report, env, 1)).stderr, /local_publication_denied/);
  const head = 'b'.repeat(40);
  f.bd(['comments','add',f.task,'event=report kind=ready-local head=' + head,'--actor',name]);
  for (const event of ['report kind=done head=deadbee','landed sha=deadbee','merged merged_sha=deadbee']) {
    f.bd(['comments','add',f.task,'event='+event,'--actor','o-stranger']);
  }
  for (const cmd of [['task','show',f.task],['epic','status']]) {
    const result = JSON.parse((await f.run([...cmd,'--json'])).stdout);
    assert.deepEqual((result.tasks?.[0] ?? result).facts,{head,prs:[],checks:[],merges:[]});
  }
  f.git(f.repo, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
  for (const [mode, words] of [['watch', 'Open a PR'], ['auto', 'Do not release']] as const) {
    await f.run(['task', 'mode', f.task, mode, '--file', f.input(words)]);
    assert.equal(f.show(f.task).assignee, name);
    assert.equal(f.show(f.task).metadata.mode, mode);
  }
  const context = (await f.run(['agent', 'context'], env)).stdout;
  assert.match(context, /task mode: auto[^]*Open a PR[^]*Do not release/);

});

test('delivery guards reject publication for none and incomplete settlement for pr', async () => {
  const f = setup(testContext());
  f.bd(['update', f.task, '--set-metadata', 'delivery=none']);
  const { address, name } = JSON.parse((await f.start()).stdout);
  const env = { HC_TERMINAL_ID: address, BEADS_ACTOR: name, ORCH_BEAD: f.task };
  const report = await f.run(['agent', 'report', '--kind', 'pushed', '--head', 'abcdef0', '--file', f.input('pushed')], env, 1);
  assert.match(report.stderr, /local_publication_denied/);
  assert.match((await f.run(['task', 'gate', f.task], {}, 1)).stderr, /no_landing/);
  f.bd(['update', f.task, '--set-metadata', 'delivery=pr']);
  assert.match((await f.run(['task', 'settle', f.task], {}, 1)).stderr, /published_pr_missing/);
  assert.equal(f.show(f.task).status, 'in_progress');
});

for (const kind of ['blocked', 'question', 'failed', 'ready-local']) {
  test(`live worker can report ${kind} without recorded task authority`, async () => {
    const f = setup(testContext());
    const { address, name } = JSON.parse((await f.start()).stdout);
    f.bd(['update', f.task, '--unset-metadata', 'mode', '--unset-metadata', 'delivery']);
    const env = { HC_TERMINAL_ID: address, BEADS_ACTOR: name, ORCH_BEAD: f.task };
    await f.run(['agent', 'report', '--kind', kind, '--head', 'abcdef0', '--file', f.input('Needs triage')], env);
    assert.equal(f.history(f.task).at(-1)?.text, `event=report kind=${kind} head=abcdef0\n\nNeeds triage`);
  });
}

for (const [kind, flags] of [['done', []], ['pushed', []], ['pr-opened', ['--pr', 'https://github.com/owner/repo/pull/1']]] as const) {
  test(`live worker cannot report ${kind} without recorded task authority`, async () => {
    const f = setup(testContext());
    const { address, name } = JSON.parse((await f.start()).stdout);
    f.bd(['update', f.task, '--unset-metadata', 'mode', '--unset-metadata', 'delivery']);
    const env = { HC_TERMINAL_ID: address, BEADS_ACTOR: name, ORCH_BEAD: f.task };
    const out = await f.run(['agent', 'report', '--kind', kind, '--head', 'abcdef0', '--file', f.input('Evidence'), ...flags], env, 1);
    assert.match(out.stderr, /task_authority_missing.*orch task mode/);
    assert.equal(f.history(f.task).some(event => event.text.startsWith('event=report')), false);
  });
}

test('task settle refuses success without recorded task authority', async () => {
  const f = setup(testContext());
  await f.start();
  f.bd(['update', f.task, '--unset-metadata', 'mode', '--unset-metadata', 'delivery']);
  const out = await f.run(['task', 'settle', f.task], {}, 1);
  assert.match(out.stderr, /task_authority_missing.*orch task mode/);
  assert.equal(f.show(f.task).status, 'in_progress');
});

async function plannedSettlement() {
  const f = await setupSettlement(agentHarness(testContext()));
  const plan = { harness: 'codex', model: 'gpt-6', scopes: ['api'], rounds: 2 };
  f.bd(['update', f.bead, '--set-metadata', 'review_plan=' + JSON.stringify(plan)]);
  const review = (report = '[]') => {
    const agent = 'r-api';
    const metadata = { review_task: f.bead, scoped_epic: f.epic, review_request: 'api-request', review_scope: 'api', review_head: f.tip, review_agent: agent };
    const id = f.bd(['create', '--silent', '--title', 'review', '--metadata', JSON.stringify(metadata)]).trim();
    f.bd(['update', id, '--claim', '--actor', agent]);
    f.bd(['comments', 'add', id, `event=report kind=done head=${f.tip}\n\n${report}`, '--actor', agent]);
    f.bd(['close', id, '--actor', agent]);
    return id;
  };
  const env = { HC_TERMINAL_ID: `addr-${f.name}`, BEADS_ACTOR: f.name, ORCH_BEAD: f.bead };
  const settle = (status = 0) => f.run(['task', 'settle', f.bead, '--dry-run'], {}, status);
  f.squash();
  return { ...f, review, settle, env };
}

test('planned settlement requires reviews', async () => {
  const f = await plannedSettlement();
  assert.match((await f.settle(1)).stderr, /review_missing/);
  f.review();
  assert.match((await f.settle()).stdout, /would close/);
});

test('a finding sent to the lead holds planned settlement until decided', async () => {
  const f = await plannedSettlement();
  const review = f.review('[{"id":"A","text":"needs lead"}]');
  const finding = ['task', 'finding', review, '--id', 'A', '--file', f.input('reason')];
  await f.run([...finding, '--outcome', 'sent-to-lead'], f.env);
  assert.match((await f.settle(1)).stderr, /finding_open/);
  await f.run([...finding, '--outcome', 'skip']);
  await f.settle();
});

test('local gate identifies a missing landing target', async () => {
  const f = await localLanding();
  f.bd(['update', f.task, '--unset-metadata', 'target']);
  assert.match((await f.run(['task', 'gate', f.task, '--local'], {}, 1)).stdout, /hold target_missing: .*bd update/);
});

for (const [reason, code] of Object.entries({ missing: 'local_proof_missing', empty: 'local_tree_mismatch', tree: 'local_tree_mismatch', tip: 'local_tip_changed',
  'side history': 'local_history_mismatch', 'two parents': 'local_history_mismatch' })) {
  test(`local settlement refuses invalid squash proof: ${reason}`, async () => {
    const f = await localLanding(reason === 'empty');
    await f.audit();
    if (reason !== 'missing') {
      if (reason === 'tree') {
        writeFileSync(join(f.repo, 'other'), 'unreviewed');
        f.git(f.repo, 'add', 'other');
      }
      const tree = reason === 'tree' ? f.git(f.repo, 'write-tree') : f.git(f.repo, 'rev-parse', f.head + '^{tree}');
      const sha = f.git(f.repo, 'commit-tree', tree, '-p', f.parent, ...(reason === 'two parents' ? ['-p', f.head] : []), '-m', 'squash');
      if (reason === 'side history') f.git(f.repo, 'merge', '--no-ff', '-qm', 'side', sha);
      else f.git(f.repo, 'merge', '--ff-only', sha);
      if (reason === 'tip') f.git(f.worktree, 'commit', '--allow-empty', '-qm', 'new work');
      await f.log('landed', `parent=${f.parent}`, `sha=${sha}`);
    }
    const out = await f.run(['task', 'settle', f.task], {}, 1);
    assert.ok(out.stderr.startsWith(`error=${code} `), out.stderr);
    assert.equal(f.show(f.task).status, 'in_progress');
  });
}

test('local settlement repairs a lost reap receipt after deletion', async () => {
  const f = await localLanding();
  await f.land();
  f.interceptBd((args, next) => {
    const file = args.indexOf('--file');
    if (args[0] === 'comments' && file !== -1 && readFileSync(args[file + 1] ?? '', 'utf8').startsWith('event=reaped')) {
      return { code: 65, stdout: '', stderr: '' };
    }
    return next();
  });
  assert.match((await f.settle()).stdout, /cleanup pending/);
  assert.ok(!existsSync(f.worktree));
  assert.equal(f.git(f.repo, 'branch', '--list', 'w-ship'), '');
  f.interceptBd(undefined);
  assert.match((await f.settle()).stdout, /cleanup done/);
  assert.ok(f.history(f.task).some(e => e.text.startsWith('event=reaped')));
});

test('local settlement holds cleanup on a target rewind during close', async () => {
  const f = await localLanding();
  const sha = await f.land();
  f.interceptBd((args, next) => {
    if (args[0] === 'close') f.git(f.repo, 'update-ref', 'refs/heads/main', f.parent);
    return next();
  });
  assert.match((await f.settle()).stdout, /cleanup pending/);
  assert.ok(existsSync(f.worktree));
  f.interceptBd(undefined);
  f.git(f.repo, 'update-ref', 'refs/heads/main', sha);
  assert.match((await f.settle()).stdout, /cleanup done/);
});

for (const attack of ['tag', 'graft']) {
  test('local proof rejects a substitute target: ' + attack, async () => {
    const f = await localLanding();
    const sha = await f.land();
    if (attack === 'tag') {
      f.git(f.repo, 'tag', 'refs/heads/main', sha);
      f.git(f.repo, 'update-ref', '-d', 'refs/heads/main');
    } else {
      const other = f.git(f.repo, 'commit-tree', f.parent + '^{tree}', '-p', f.parent, '-m', 'other');
      f.git(f.repo, 'update-ref', 'refs/heads/main', other);
      writeFileSync(join(f.repo, '.git/info/grafts'), other + ' ' + sha + '\n');
    }
    assert.match((await f.settle(1)).stderr, /local_history_mismatch/);
  });
}

for (const shape of ['fast-forward', 'diverged']) {
  test('local gate protects ignored paths for ' + shape, async () => {
    const f = await localLanding();
    await f.audit();
    if (shape === 'diverged') {
      f.git(f.repo, 'commit', '--allow-empty', '-qm', 'later');
      f.git(f.worktree, 'merge', '--no-edit', 'main');
      const head = f.git(f.worktree, 'rev-parse', 'HEAD');
      f.bd(['comments', 'add', f.task, 'event=report kind=ready-local head=' + head, '--actor', 'w-ship']);
      await f.run(['task', 'log', f.task, '--event', 'claims', '--field', 'report=' + f.history(f.task).at(-1)?.id, '--field', 'target=main', '--field', 'head=' + head, '--field', 'result=clear']);
    }
    appendFileSync(join(f.repo, '.git/info/exclude'), '\nchange\ncache\n');
    writeFileSync(join(f.repo, 'cache'), 'unrelated');
    const gate = ['task', 'gate', f.task, '--local'];
    await f.run(gate);
    if (shape === 'diverged') mkdirSync(join(f.repo, 'change'));
    else writeFileSync(join(f.repo, 'change'), 'user');
    assert.match((await f.run(gate, {}, 1)).stdout, /source_collision/);
  });
}

test('local gate requires renewed claims after a same-head report', async () => {
  const f = await localLanding();
  await f.audit();
  f.bd(['comments', 'add', f.task, 'event=report kind=ready-local head=' + f.head, '--actor', 'w-ship']);
  assert.match((await f.run(['task', 'gate', f.task, '--local'], {}, 1)).stdout, /claims_missing/);
  await f.audit();
  await f.run(['task', 'gate', f.task, '--local']);
});

test('local gate holds native blocked tasks', async () => {
  const f = await localLanding();
  await f.audit();
  f.bd(['update', f.task, '--status', 'blocked']);
  assert.match((await f.run(['task', 'gate', f.task, '--local'], {}, 1)).stdout, /task_blocked/);
});

test('local delivery rejects publication evidence at gate, log, relaunch and settle', async () => {
  const f = await localLanding();
  await f.land();
  f.bd(['update', f.task, '--set-metadata', 'pr_url=https://github.com/example/repo/pull/1']);
  for (const args of [['gate', f.task, '--local'], ['settle', f.task], ['log', f.task, '--event', 'landed', '--field', 'target=main', '--field', 'head=' + f.head, '--field', 'parent=' + f.parent, '--field', 'sha=' + f.head]]) {
    assert.match((await f.run(['task', ...args], {}, 1)).stderr, /local_publication_conflict/);
  }
  f.save();
  assert.match((await f.start([], {}, 1)).stderr, /local_publication_conflict/);
});

test('local worker cannot report publication or abbreviated heads', async () => {
  const f = await localLanding();
  const worker = f.state().find(t => t.name === 'w-ship');
  assert.ok(worker);
  const report = (kind: string, head: string) => f.run(['agent', 'report', '--kind', kind, '--head', head, '--file', f.input('Report.')],
    { HC_TERMINAL_ID: worker.address, BEADS_ACTOR: worker.name, ORCH_BEAD: f.task }, 1);
  assert.match((await report('pushed', f.head)).stderr, /local_publication_denied/);
  assert.match((await report('ready-local', f.head.slice(0, 8))).stderr, /local_head_invalid/);
});

test('planned manual done requires a full commit', async () => {
  const f = await localLanding();
  const worker = f.state().find(t => t.name === 'w-ship');
  assert.ok(worker);
  f.bd(['update', f.task, '--set-metadata', 'review_plan=' + JSON.stringify({harness:'codex', model:'gpt-6', scopes:['api'], rounds:1})]);
  const out = await f.run(['agent','report','--kind','done','--head',f.head.slice(0,8),'--file',f.input('Report.')],
    { HC_TERMINAL_ID:worker.address, BEADS_ACTOR:worker.name, ORCH_BEAD:f.task }, 1);
  assert.match(out.stderr, /local_head_invalid/);
});

test('local landing requires a valid owner receipt and refuses standalone full reap', async () => {
  const f = await localLanding();
  await f.audit();
  const result = await f.run(['task', 'log', f.task, '--event', 'landed', '--field', 'target=main'], {}, 1);
  assert.match(result.stderr, /local_receipt_invalid/);
  f.git(f.repo, 'merge', '--squash', f.head);
  f.git(f.repo, 'commit', '-qm', 'squash');
  const sha = f.git(f.repo, 'rev-parse', 'HEAD');
  f.bd(['comments', 'add', f.task, 'event=landed target=main head=' + f.head + ' parent=' + f.parent + ' sha=' + sha, '--actor', 'o-other']);
  assert.match((await f.settle(1)).stderr, /local_proof_missing/);
  await f.log('landed', 'parent=' + f.parent, 'sha=' + sha);
  assert.match((await f.run(['task', 'reap', f.task, '--full', 'w-ship', '--keep-remote', '--dry-run'], {}, 1)).stderr, /orch task settle/);
});

test('an invalid local resume session leaves the task unclaimed', async () => {
  const f = setup(testContext());
  const out = await f.start(['--harness', 'codex', '--resume', 'bad/session'], {}, 1);
  assert.match(out.stderr, /resume_session_invalid/);
  assert.equal(f.show(f.task).status, 'open');
});

test('local relaunch refuses target drift and preserves the binding', async () => {
  const f = await localLanding();
  f.save();
  await f.start(['--target', 'other'], {}, 1);
  assert.equal(f.show(f.task).metadata.target, 'main');
});

test('worker start records the base branch as the landing target', async () => {
  const f = setup(testContext());
  await f.start(['--base', 'refs/heads/main']);
  assert.equal(f.show(f.task).metadata.target, 'main');
});

test('worker starts, relaunches and settles in the repository recorded on its task', async () => {
  const f = setup(testContext());
  const repo = join(realpathSync(f.dir), 'other');
  mkdirSync(repo);
  f.git(repo, 'init', '-qb', 'trunk');
  f.git(repo, 'commit', '--allow-empty', '-qm', 'base');
  f.bd(['update', f.task, '--set-metadata', `repo=${repo}`, '--set-metadata', 'delivery=local']);
  const { worktree } = JSON.parse((await f.start(['--base', 'trunk'])).stdout);
  assert.equal(worktree, join(f.root, '..', 'other', 'w-ship'));
  assert.equal(f.git(worktree, 'rev-parse', 'HEAD'), f.git(repo, 'rev-parse', 'trunk'));
  assert.equal(f.git(f.repo, 'branch', '--list', 'w-ship'), '');
  assert.deepEqual([f.show(f.task).metadata.repo, f.show(f.task).metadata.target], [repo, 'trunk']);
  f.save();
  assert.equal(JSON.parse((await f.start(['--base', 'trunk'])).stdout).worktree, worktree);
  f.git(worktree, 'commit', '--allow-empty', '-qm', 'change');
  f.save();
  f.bd(['comments', 'add', f.task, `event=report kind=ready-local head=${f.git(worktree, 'rev-parse', 'HEAD')}`, '--actor', 'w-ship']);
  const report = f.history(f.task).at(-1)?.id;
  await f.run(['task', 'log', f.task, '--event', 'claims', '--field', `head=${f.git(worktree, 'rev-parse', 'HEAD')}`, '--field', 'result=clear', '--field', `report=${report}`]);
  await f.run(['task', 'settle', f.task, '--unlanded', '--file', f.input('Keep local')]);
  assert.equal(f.show(f.task).status, 'closed');
  assert.notEqual(f.git(repo, 'branch', '--list', 'w-ship'), '');
});

test('custom playbook survives file removal and a harness change', async () => {
  const f = setup(testContext());
  const file = join(f.dir, 'custom.md');
  writeFileSync(file, '# Evaluate\nCompare both outputs.');
  const { name } = JSON.parse((await f.start(['--playbook', file, '--harness', 'codex'])).stdout);
  rmSync(file);
  const worker = f.state().find(term => term.name === name);
  assert.ok(worker);
  f.save({ ...worker, labels: { ...worker.labels, resume: 'codex resume old-session' } });
  await f.run(['agent', 'close', name]);
  assert.equal(f.show(f.task).metadata.resume_session, 'old-session');
  await f.run(['agent', 'start', 'worker', '--task', f.task, '--harness', 'claude']);
  const out = await f.run(['agent', 'context'], { BEADS_ACTOR: name });
  assert.match(out.stdout, /ASSIGNED PLAYBOOK \(custom\)\n# Evaluate\nCompare both outputs/);
  assert.match(out.stdout, /Verification: \/.*references\/verify.md/);
  assert.match(out.stdout, /Publication: \/.*references\/publish.md/);
  await f.run(['agent', 'kill', name]);
  const sent = await f.run(['agent', 'send', name, '--file', f.input('continue')], {}, 1);
  assert.match(sent.stderr, /resume_session_missing/);
});

test('first dispatch validates the playbook before claiming or launching', async () => {
  const f = setup(testContext());
  const empty = join(f.dir, 'empty.md');
  writeFileSync(empty, ' ');
  for (const flags of [[], ['--playbook', 'verify'], ['--playbook', '../feature.md'], ['--playbook', empty]]) {
    await f.run(['agent', 'start', 'worker', '--task', f.task, '--base', 'main', ...flags], {}, 2);
    assert.equal(f.show(f.task).status, 'open');
  }
  assert.equal(f.calls('run').length, 0);
});


test('worker start can pin a commit and record a different landing branch', async () => {
  const f = setup(testContext());
  const base = f.git(f.repo, 'rev-parse', 'main');
  await f.start(['--base', base, '--target', 'release/train']);
  const { metadata } = f.show(f.task);
  assert.equal(metadata.target, 'release/train');
  assert.equal(metadata.base, `${base}@${base}`);
});

test('worker start keeps the recorded mode and legacy delivery', async () => {
  const f = setup(testContext());
  const own = f.input('# Own mode\n\n## Acceptance\n- Done.\n');
  const { bead: override } = JSON.parse((await f.run(['task', 'add', '--json', '--file', own, '--mode', 'manual'])).stdout);
  await f.start();
  await f.run(['agent', 'start', 'worker', '--task', override, '--playbook', 'feature', '--base', 'main']);
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--auto max=none', '--actor', actor]);
  f.save();
  await f.start();
  const mode = async (id: string) => JSON.parse((await f.run(['task', 'show', id, '--json'])).stdout).mode;
  assert.equal(f.show(f.task).metadata.delivery, 'pr');
  assert.deepEqual([await mode(f.task), await mode(override)], ['watch', 'manual']);
});

test('worker start preserves task mode when a change wins the dispatch lock', async () => {
  const f = setup(testContext());
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--auto max=none', '--actor', actor]);
  f.interceptBd((args, next) => {
    if (args[0] === 'where') {
      f.bd(['comments', 'add', f.epic, 'event=mode flags=--watch max=none', '--actor', actor]);
    }
    return next();
  });
  await f.start();
  assert.equal(f.show(f.task).metadata.mode, 'watch');
});

test('worker start names the accepted --name form when the name does not match the task key', async () => {
  const f = setup(testContext());
  assert.match((await f.start(['--name', 'w-other'], {}, 1)).stderr, /^error=invalid_dispatch_worker .* next="orch agent start worker --task <task> --name w-ship-<slug>/);
});

test('worker start launches with --model and records the kind and model on the task', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start(['--harness', 'copilot', '--model', 'gpt-6'])).stdout);
  const child = f.state().find(({ address }) => address === out.address);
  assert.deepEqual(child?.argv.slice(-5, -1), ['copilot', '--model', 'gpt-6', '-i']);
  const bead = f.show(f.task);
  assert.deepEqual([bead.metadata.agent_harness, bead.metadata.model_id], ['copilot', 'gpt-6']);
});

test('worker start infers the landing branch using the longest configured remote name', async () => {
  const f = setup(testContext());
  f.git(f.repo, 'remote', 'add', 'upstream', '/unused');
  f.git(f.repo, 'config', 'remote.upstream/team.url', '/unused');
  f.git(f.repo, 'update-ref', 'refs/remotes/upstream/team/release/train', 'main');
  await f.start(['--base', 'upstream/team/release/train']);
  assert.equal(f.show(f.task).metadata.target, 'release/train');
});

test('worker start requires a target for a tracking ref with no configured remote', async () => {
  const f = setup(testContext());
  f.git(f.repo, 'update-ref', 'refs/remotes/gone/main', 'main');
  const out = await f.start(['--base', 'gone/main'], {}, 2);
  assert.match(out.stderr, /--target <branch> is required because the remote could not be resolved/);
  assert.equal(f.calls('run').length, 0);
});

test('worker start requires a target when the configured remote probe fails', async () => {
  const f = setup(testContext());
  f.git(f.repo, 'remote', 'add', 'upstream', '/unused');
  f.git(f.repo, 'update-ref', 'refs/remotes/upstream/main', 'main');
  const git = Bun.which('git');
  assert.ok(git);
  writeFileSync(join(f.bin, 'git'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === 'remote') {
  console.error('remote probe failed');
  process.exit(9);
}
process.exit(Bun.spawnSync([${JSON.stringify(git)}, ...args], { stdout: 'inherit', stderr: 'inherit' }).exitCode);
`, { mode: 0o755 });
  const out = await f.start(['--base', 'upstream/main'], {}, 2);
  assert.match(out.stderr, /^error=usage .*--target <branch> is required because the remote could not be resolved/);
  assert.equal(f.calls('run').length, 0);
});

test('worker start requires a target for a commit base', async () => {
  const f = setup(testContext());
  const sha = f.git(f.repo, 'rev-parse', 'main');
  const out = await f.start(['--base', sha], {}, 2);
  assert.match(out.stderr, /--target <branch> is required when --base does not name a branch/);
  assert.equal(f.calls('run').length, 0);
  const bead = f.show(f.task);
  assert.deepEqual([bead.status, bead.assignee, bead.metadata.target], ['in_progress', 'w-ship', undefined]);
});

test('worker start refuses a remote HEAD alias as a landing target', async () => {
  const f = setup(testContext());
  for (const remote of ['origin', 'upstream/team']) {
    f.git(f.repo, 'remote', 'add', remote, '/unused');
    f.git(f.repo, 'update-ref', `refs/remotes/${remote}/main`, 'main');
    f.git(f.repo, 'symbolic-ref', `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`);
    for (const ref of [remote, `${remote}/HEAD`, `remotes/${remote}/HEAD`, `refs/remotes/${remote}/HEAD`]) {
      assert.match((await f.start(['--base', ref], {}, 2)).stderr, /--target <branch> is required/);
    }
  }
});

test('worker restart infers a target from the recorded pin without moving the checkout base', async () => {
  const f = setup(testContext());
  await f.start();
  const pinned = f.show(f.task).metadata.base;
  f.save();
  f.bd(['update', f.task, '--unset-metadata', 'target']);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'advance source');
  await f.run(['agent', 'start', 'worker', '--task', f.task]);
  const metadata = f.show(f.task).metadata;
  assert.deepEqual([metadata.target, metadata.base], ['main', pinned]);
});

test('worker restart with a deleted pinned branch asks for an explicit landing target', async () => {
  const f = setup(testContext());
  f.git(f.repo, 'branch', 'release');
  await f.start(['--base', 'release']);
  f.save();
  f.bd(['update', f.task, '--unset-metadata', 'target']);
  f.git(f.repo, 'branch', '-d', 'release');
  const out = await f.run(['agent', 'start', 'worker', '--task', f.task], {}, 2);
  assert.match(out.stderr, /--target <branch> is required when --base does not name a branch/);
});

test('worker rejects invalid launch inputs before claiming the task', async () => {
  const f = setup(testContext());
  assert.match((await f.start(['--harness', 'unknown'], {}, 2)).stderr, /unknown agent kind unknown/);
  assert.match((await f.start(['--model', ' '], {}, 2)).stderr, /invalid model/);
  assert.match((await f.start(['--target', 'invalid..branch'], {}, 1)).stderr, /invalid_git_ref/);
  assert.equal(f.show(f.task).status, 'open');
  assert.equal(f.calls('run').length, 0);
});

test('a refused worker restart keeps the recorded author kind and model', async () => {
  const f = setup(testContext());
  await f.start(['--harness', 'copilot', '--model', 'gpt-6']);
  f.save();
  assert.match((await f.start(['--harness', 'codex', '--model', 'claude-test', '--resume', 'bad/session'], {}, 1)).stderr, /^error=resume_session_invalid /);
  const bead = f.show(f.task);
  assert.deepEqual([bead.metadata.agent_harness, bead.metadata.model_id], ['copilot', 'gpt-6']);
});

test('worker start without --model records the kind only', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.bd(['update', f.task, '--set-metadata', 'model_id=stale']);
  const out = JSON.parse((await f.start()).stdout);
  assert.equal(f.state().find(({ address }) => address === out.address)?.argv.includes('--model'), false);
  const bead = f.show(f.task);
  assert.deepEqual([bead.metadata.agent_harness, bead.metadata.model_id], ['pi', undefined]);
});

test('worker resume preserves the dispatch pin after source HEAD moves', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  await f.start(['--base', 'HEAD']);
  const initial = f.show(f.task).metadata;
  f.save();
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'advance source');
  const changed = f.git(f.repo, 'rev-parse', 'HEAD');
  assert.match((await f.start(['--base', changed], {}, 1)).stderr, /^error=dispatch_base_mismatch message="base override disagrees/);
  await f.start(['--base', 'HEAD']);
  const resumed = f.show(f.task).metadata;
  assert.equal(resumed.base, initial.base);
  assert.equal(resumed.checkout_identity, initial.checkout_identity);
});

test('worker start refuses a duplicate while a live agent holds the task', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  await f.start();
  assert.match((await f.start([], {}, 1)).stderr, /error=agent_live message="w-ship .* already holds/);
  assert.equal(f.calls('run').length, 1);
});

test('worker start refuses a live agent bound to the task only by its launch ORCH_BEAD', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.save(f.terminal('w-elsewhere', f.task));
  assert.match((await f.start([], {}, 1)).stderr, /error=agent_live message="w-elsewhere .* already holds/);
  assert.equal(f.calls('run').length, 0);
});

test('worker start runs the host check and refuses a worker terminal', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  assert.match((await f.start([], { T3_MCP_URL: 'http://t3.invalid' }, 1)).stderr, /T3 Code/);
  assert.match((await f.start([], { HC_TERMINAL_ID: '' }, 1)).stderr, /^error=no_host message="no supported orchestration host/);
  const worker = f.terminal('w-caller', f.task, { address: 't-worker-caller' });
  f.save(worker);
  assert.match((await f.start([], { HC_TERMINAL_ID: worker.address }, 1)).stderr, /role_denied/);
  assert.equal(f.show(f.task).assignee ?? '', '');
});

test('worker start exits 4 without claiming when no slot is free', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.save(f.terminal('w-busy', f.create('w-busy'), { status: { state: 'working' } }));
  f.bd(['comments', 'add', f.epic, 'event=mode flags="--watch --max 1" max=1', '--actor', actor]);
  assert.match((await f.start([], {}, 4)).stderr, /error=no_slot message="1 of max 1 working: w-busy" next="orch epic watch"/);
  assert.equal(f.show(f.task).assignee ?? '', '');
});

test('worker start refuses while a blocking prerequisite is open', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const prerequisite = f.bd(['create', 'First', '--silent', '--parent', f.epic]);
  f.bd(['dep', 'add', f.task, prerequisite, '--type', 'blocks']);
  assert.match((await f.start([], {}, 1)).stderr, /prerequisite_open/);
  assert.equal(f.calls('run').length, 0);
});

for (const launch of ['first start', 'restart']) test.each(['canceled', 'replaced'])(`worker refuses a direct %s prerequisite on ${launch}`, async ending => {
  const f = setup(testContext());
  const prerequisite = f.bd(['create', 'First', '--silent', '--parent', f.epic]);
  if (ending === 'replaced') {
    const successor = f.bd(['create', 'Successor', '--silent', '--parent', f.epic]);
    f.bd(['supersede', prerequisite, '--with', successor]);
    f.bd(['close', successor]);
  } else f.bd(['close', prerequisite]);
  if (launch === 'restart') {
    await f.start();
    f.save();
  }
  f.bd(['dep', 'add', f.task, prerequisite, '--type', 'blocks']);
  f.bd(['update', prerequisite, '--set-metadata', 'ending=' + ending]);
  const held = new RegExp(`^error=prerequisite_${ending} message="${prerequisite} blocks ${f.task}"`);
  assert.match((await f.start([], {}, 1)).stderr, held);
  if (launch === 'first start') assert.equal(f.show(f.task).assignee ?? '', '');
  assert.equal(f.calls('run').length, launch === 'restart' ? 1 : 0);
});

test('worker start refuses a claim lost to a race and launches nothing', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.interceptBd((args, next) => {
    if (args[0] === 'update' && args.includes('--claim')) f.bd(['update', args[1] ?? '', '--claim', '--actor', 'w-rival']);
    return next();
  });
  const result = await f.start([], {}, 1);
  assert.match(result.stderr, /claim/);
  assert.equal(f.show(f.task).assignee, 'w-rival');
  assert.equal(f.calls('run').length, 0);
});

test('worker start answers folder trust only for its worktree; another dialog exits 3', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  await f.start(['--harness', 'claude'], { ...f.fast, AGENT_FAULT: 'trust' });
  assert.equal(f.calls('keys').length, 1);
  const g = setup(ctx);
  assert.match((await g.start(['--harness', 'claude'], { AGENT_FAULT: 'hook' }, 3)).stderr, /blocked/);
  assert.match(g.history(g.task).at(-1)?.text ?? '', /result=blocked$/);
  assert.equal(g.calls('keys').length, 0);
});

test('worker start answers Copilot folder trust once for its checkout and never chooses remember', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  // The dialog stays visible for another idle turn-0 poll after the key; the answered guard must not type again.
  const out = JSON.parse((await f.start(['--harness', 'copilot'], { ...f.fast, AGENT_FAULT: 'copilot-trust' })).stdout);
  assert.equal(out.result, 'working');
  assert.deepEqual(f.calls('keys').map((call) => call.slice(2)), [[out.address, '1']]);
  // Foreign path, remember selected, hook or plugin notice, a second tool prompt, or a blocked nonzero turn: manual.
  for (const fault of ['copilot-trust-other', 'copilot-remember', 'copilot-hook', 'copilot-plugin', 'copilot-tool', 'copilot-blocked-turn']) {
    const g = setup(ctx);
    assert.match((await g.start(['--harness', 'copilot'], { ...g.fast, AGENT_FAULT: fault }, 3)).stderr, /first turn is blocked/, fault);
    assert.match(g.history(g.task).at(-1)?.text ?? '', /result=blocked$/, fault);
    assert.equal(g.calls('keys').length, 0, fault);
  }
  // No dialog (or prose that only mentions the heading), a dialog cleared before the re-check, a missing or non-numeric turn, a resumed session, or an unreadable
  // screen: never answered, keeps polling and ends unconfirmed with the live address recorded.
  // copilot-turn-flip has a valid turn 0 on the first snapshot and a non-numeric turn from the re-check on.
  for (const [fault, flags] of [['idle-blank', []], ['copilot-vanish', []], ['copilot-no-turn', []], ['copilot-turn-text', []], ['copilot-turn-flip', []], ['copilot-prose', []],
    ['copilot-trust', ['--resume', 'copilot-session']], ['copilot-read-fail', []]] as const) {
    const g = setup(ctx);
    const failed = await g.start(['--harness', 'copilot', ...flags], { ...g.fast, AGENT_FAULT: fault }, 3);
    assert.match(failed.stderr, /launched as new-\S+ but its first turn is unconfirmed; read it with orch agent screen w-\S+/, fault);
    assert.match(g.history(g.task).at(-1)?.text ?? '', /terminal=new-\S+ .*result=unconfirmed$/, fault);
    assert.equal(g.calls('keys').length, 0, fault);
  }
});

test('worker start confirms a Copilot turn that starts after its trust dialog clears without typing', async () => {
  const f = setup(testContext());
  const out = JSON.parse((await f.start(['--harness', 'copilot'], { ...f.fast, AGENT_FAULT: 'copilot-clear-start' })).stdout);
  assert.equal(out.result, 'working');
  assert.equal(f.calls('keys').length, 0);
});

test('worker start records an unconfirmed launch when the Copilot trust key fails and never resends it', async () => {
  const f = setup(testContext());
  const failed = await f.start(['--harness', 'copilot'], { ...f.fast, AGENT_FAULT: 'copilot-keys-fail' }, 3);
  assert.match(failed.stderr, /warning: sending the trust key to w-\S+ at new-\S+ failed: lost keys response/);
  assert.match(failed.stderr, /launched as new-\S+ but its first turn is unconfirmed/);
  assert.match(f.history(f.task).at(-1)?.text ?? '', /terminal=new-\S+ .*result=unconfirmed$/);
  assert.equal(f.calls('keys').length, 1);
});

test('Copilot trust binds to one dialog showing the checkout, whatever words its path holds', () => {
  for (const path of ['/w/plugin-hook/allow-tool', '/w/review', '/w/Confirm folder trust ❯ 1. Yes', '/w/界面']) assert.equal(copilotTrust(copilotTrustScreen(path), path), 'answer', path);
  const screen = copilotTrustScreen('/w/review');
  assert.equal(copilotTrust(screen, '/w/review-2'), 'manual');
  assert.equal(copilotTrust(`${screen}${screen}`, '/w/review'), 'manual');
  assert.equal(copilotTrust(screen.replace('│ ↑/↓ to navigate · enter to select · esc to cancel', '│ ❯ Ask Copilot'), '/w/review'), 'manual');
  assert.equal(copilotTrust('│ ❯ 1. Yes\n', '/w/review'), 'none');
  // Prose that only mentions the heading is no dialog, alone or above an exact one.
  assert.equal(copilotTrust(`${trustProse}\n❯ \n`, '/w/review'), 'none');
  assert.equal(copilotTrust(`${trustProse}\n${screen}`, '/w/review'), 'answer');
  // The same text missing the outer frame, the inner path-box borders, or any frame stays manual.
  // Every border present but one edge a column off stays manual too.
  for (const layout of ['no-outer', 'no-inner', 'unframed', 'shifted', 'shifted-separator']) assert.equal(copilotTrust(copilotTrustScreen('/w/review', layout), '/w/review'), 'manual', layout);
});

test('worker start exits 3 when the first turn is not confirmed and does not relaunch', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  assert.match((await f.start([], { ...f.fast, AGENT_FAULT: 'idle' }, 3)).stderr, /unconfirmed/);
  assert.match(f.history(f.task).at(-1)?.text ?? '', /result=unconfirmed$/);
  assert.match((await f.start([], {}, 1)).stderr, /agent_live/);
  assert.equal(f.calls('run').length, 1);
});

test('worker names add task-title words that fit 32 characters', async () => {
  const ctx = testContext();
  const f = setup(ctx, 'a2a-961');
  f.bd(['update', f.task, '--title', 'A2A-961: Retry the authentication handshake']);
  assert.equal(JSON.parse((await f.start()).stdout).name, 'w-a2a-961-retry-authentication');
});

test('worker start refuses an obsolete launch definition before pull, claim or launch', async () => {
  const f = setup(testContext(), 'demo-42', ['--external-ref', 'https://linear.app/fixture/issue/DEMO-42']);
  const pulls = join(f.dir, 'pulls');
  f.interceptBd((args, next) => {
    if (args[0] === 'linear' && args[1] === 'pull') appendFileSync(pulls, args.join(' ') + '\n');
    return next();
  });
  const before = () => [f.show(f.task), f.history(f.task), f.git(f.repo, 'worktree', 'list', '--porcelain'), f.state()];
  const expected = before();
  const path = f.input('# Ship it\n## Acceptance\nWorks\n## Targets\n- eu');

  const out = await f.start(['--json', '--file', path], {}, 2);

  assert.equal(out.stdout, '');
  const { code, exit, message } = JSON.parse(out.stderr).error;
  assert.deepEqual({ code, exit, message }, { code: 'usage', exit: 2,
    message: '## Targets is unsupported. Add one task per target under the same epic and give each waiter a blocks edge per prerequisite.' });
  assert.equal(existsSync(pulls), false);
  assert.equal(f.calls('run').length, 0);
  assert.deepEqual(before(), expected);
});

test('a Linear bug appears ready and re-pulls only before first dispatch', async () => {
  const ctx = testContext();
  const f = setup(ctx, 'demo-42', ['--type', 'bug', '--external-ref', 'https://linear.app/fixture/issue/DEMO-42']);
  assert.equal((await f.run(['task', 'ls', '--ready', '--epic', f.epic])).stdout.trim(), f.task);
  const pulls = join(f.dir, 'pulls');
  f.interceptBd((args, next) => {
    if (args[0] !== 'linear' || args[1] !== 'pull') return next();
    appendFileSync(pulls, `${args[2]}\n`);
    return { code: 0, stdout: `${JSON.stringify({ stats: { skipped: 0 } })}\n`, stderr: '' };
  });
  const first = JSON.parse((await f.start()).stdout);
  assert.equal(first.name, 'w-demo-42-ship');
  f.save(); // the worker finished and was removed; a second start reuses the claim without pulling
  await f.start();
  assert.equal(readFileSync(pulls, 'utf8'), 'DEMO-42\n');
});

test('worker start restores tracker task authority after a refresh replaces metadata', async () => {
  const f = setup(testContext(), 'demo-42', ['--external-ref', 'https://linear.app/fixture/issue/DEMO-42']);
  const authority = { mode: 'auto', delivery: 'pr', no_ci: 'yes', independent_review: 'yes' };
  f.bd(['update', f.task, ...Object.entries(authority).flatMap(([key, value]) => ['--set-metadata', `${key}=${value}`])]);
  f.interceptBd(async (args, next) => {
    if (args[0] !== 'linear' || args[1] !== 'pull') return next();
    assert.equal(args[2], 'DEMO-42');
    const changed = await next(['update', f.task, '--title', 'Tracker update',
      ...Object.keys(authority).flatMap(key => ['--unset-metadata', key])]);
    assert.equal(changed.code, 0, changed.stderr);
    return { code: 0, stdout: '{"stats":{"skipped":0,"updated":1}}\n', stderr: '' };
  });
  const { name } = JSON.parse((await f.start()).stdout);
  const { title, assignee, status } = f.show(f.task);
  assert.deepEqual({ title, assignee, status }, { title: 'Tracker update', assignee: name, status: 'in_progress' });
  const { mode, delivery, no_ci, independent_review } = f.metadata(f.task);
  assert.deepEqual({ mode, delivery, no_ci, independent_review }, authority);
});

test('task ls --ready and worker start share direct task eligibility', async () => {
  const f = setup(testContext());
  const held = f.bd(['create', 'Held sibling', '--silent', '--parent', f.epic, '--metadata', '{"key":"held","mode":"watch","delivery":"pr","blocked_reason":"needs-user"}']);
  const review = f.bd(['create', 'Review Ship it', '--silent', '--parent', f.task, '--metadata', '{"key":"review","mode":"watch","delivery":"pr"}']);
  assert.equal((await f.run(['task', 'ls', '--ready', '--epic', f.epic])).stdout, f.task + '\n');
  const start = (id: string) => f.run(['agent', 'start', 'worker', '--task', id, '--playbook', 'feature', '--base', 'main'], {}, 1);
  assert.match((await start(review)).stderr, /^error=task_not_in_session /);
  assert.match((await start(held)).stderr, /error=held message="[^"]*blocked_reason=needs-user/);
  const { task, name } = JSON.parse((await f.start()).stdout);
  assert.deepEqual({ task, name }, { task: f.task, name: 'w-ship' });
});

test('worker start dispatches an unchanged tracker task whose re-pulls both skip', async () => {
  const ctx = testContext();
  const f = setup(ctx, 'demo-43', ['--external-ref', 'https://linear.app/fixture/issue/DEMO-43']);
  const pulls = join(f.dir, 'pulls');
  f.interceptBd((args, next) => {
    if (args[0] !== 'linear' || args[1] !== 'pull') return next();
    appendFileSync(pulls, `${args[2]}\n`);
    return { code: 0, stdout: `${JSON.stringify({ stats: { skipped: 1 } })}\n`, stderr: '' };
  });
  assert.equal(JSON.parse((await f.start()).stdout).name, 'w-demo-43-ship');
  assert.equal(readFileSync(pulls, 'utf8'), 'DEMO-43\nDEMO-43\n');
  assert.equal(f.show(f.task).metadata.blocked_reason, undefined);
});

test('worker report writes to the newest assigned bead from a worker terminal only', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const name = 'w-report', bead = f.create(name), older = f.create('w-other');
  const worker = f.terminal(name, bead, { address: 't-report' });
  f.save(worker);
  const env = { HC_TERMINAL_ID: worker.address, BEADS_ACTOR: name, ORCH_BEAD: older };
  await f.run(['agent', 'report', '--kind', 'ready-local', '--head', 'zzz', '--file', f.input('x')], env, 2);
  await f.run(['agent', 'report', '--kind', 'pr-opened', '--head', 'abcdef1', '--pr', 'not a url', '--file', f.input('x')], env, 2);
  const args = ['agent', 'report', '--kind', 'ready-local', '--head', 'abcdef1', '--file', f.input('evidence\nsecond')];
  assert.match((await f.run(args, { ...env, HC_TERMINAL_ID: caller }, 1)).stderr, /role_denied/);
  assert.equal((await f.run(args, env)).stdout.trim(), bead);
  assert.deepEqual(f.history(bead).map(({ author, text }) => [author, text]), [[name, 'event=report kind=ready-local head=abcdef1\n\nevidence\nsecond']]);
});

async function refusesManualPublication(kind: string, prFlags: readonly string[]) {
  const f = setup(testContext());
  await f.run(['task', 'mode', f.task, 'manual', '--file', f.input('Local only')]);
  const { address, name } = JSON.parse((await f.start()).stdout);
  const out = await f.run(['agent', 'report', '--kind', kind, '--head', 'abcdef1', ...prFlags, '--file', f.input('proof'), '--json'],
    { HC_TERMINAL_ID: address, BEADS_ACTOR: name }, 1);
  assert.equal(JSON.parse(out.stderr).error.code, 'local_publication_denied');
  assert.ok(f.history(f.task).every(({ text }) => !text.startsWith('event=report ')));
}

for (const tracked of [false, true]) {
  for (const [label, flags, diagnosis] of [
    ['missing mode', ['--unset-metadata', 'mode'], /task_authority_missing/],
    ['missing delivery', ['--unset-metadata', 'delivery'], /task_authority_missing/],
    ['dispatch local squash', ['--set-metadata', 'mode=dispatch', '--set-metadata', 'delivery=local-squash'], /orch task mode/],
    ['dispatch independent review', ['--set-metadata', 'mode=dispatch', '--set-metadata', 'delivery=merged', '--set-metadata', 'independent_review=yes'], /orch task mode/],
  ] as const) {
    test(`worker start refuses ${label} for a ${tracked ? 'tracker' : 'local'} task without pulling or claiming`, async () => {
      const f = setup(testContext(), 'ship', tracked ? ['--external-ref', 'https://linear.app/fixture/issue/DEMO-42'] : []);
      f.bd(['update', f.task, ...flags]);
      const attempts: string[] = [];
      f.interceptBd((args, next) => {
        if (args[0] === 'linear' && args[1] === 'pull') {
          attempts.push('pull');
          return { code: 0, stdout: '{"stats":{"skipped":0}}\n', stderr: '' };
        }
        if (args[0] === 'update' && args[1] === f.task && args.includes('--claim')) attempts.push('claim');
        return next();
      });
      assert.match((await f.start([], {}, 1)).stderr, diagnosis);
      assert.deepEqual(attempts, []);
      const { status, assignee } = f.show(f.task);
      assert.equal(status, 'open');
      assert.ok(!assignee);
    });
  }
}

const dispatchPr = ['--pr', 'https://github.com/example/repo/pull/1'] as const;
test('manual refuses pushed reports without writing a comment', () => refusesManualPublication('pushed', []));
test('manual refuses pr-opened reports without writing a comment', () => refusesManualPublication('pr-opened', dispatchPr));

test('manual refuses PR-bearing local report kinds without writing a comment', async () => {
  for (const kind of ['ready-local', 'blocked', 'done']) {
    await refusesManualPublication(kind, dispatchPr);
  }
});

test('manual refuses PR replacement reports without writing a comment', () =>
  refusesManualPublication('done', [...dispatchPr, '--replaces', 'https://github.com/example/repo/pull/2']));

test('worker report requires a supported kind before touching the bead', async () => {
  const f = setup(testContext());
  const args = ['agent', 'report', '--head', 'abcdef1', '--file', f.input('proof')];
  for (const [kind, message] of [[[], /--kind/], [['--kind', 'bogus'], /"bogus"/]] as const) {
    const out = await f.run([...args, ...kind], {}, 2);
    assert.equal(out.stdout, '');
    assert.match(out.stderr, message);
    assert.match(out.stderr, /run: orch agent report --help/);
  }
  assert.equal(f.history(f.task).length, 0);
});

test('worker report JSON identifies the recorded comment and optional PR', async () => {
  const f = setup(testContext());
  const name = 'w-report', bead = f.create(name), terminal = f.terminal(name, bead);
  f.save(terminal);
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const out = await f.run(
    ['agent', 'report', '--kind', 'done', '--head', head, '--file', f.input('proof'), '--json'],
    { HC_TERMINAL_ID: terminal.address, BEADS_ACTOR: name, ORCH_BEAD: bead },
  );
  const [comment] = f.history(bead);
  assert.ok(comment);
  assert.deepEqual(JSON.parse(out.stdout), { bead, comment: comment.id, kind: 'done', head, pr: null });
});

test('report preserves role and invalid actor refusal precedence over invalid options', async () => {
  const f = setup(testContext());
  const out = JSON.parse((await f.start()).stdout);
  const args = ['agent', 'report', '--kind', 'done', '--head', 'invalid', '--file', f.input('report')];
  assert.match((await f.run(args, { HC_TERMINAL_ID: caller }, 1)).stderr, /^error=role_denied /);
  for (const BEADS_ACTOR of ['invalid', undefined]) {
    assert.match((await f.run(args, { HC_TERMINAL_ID: out.address, BEADS_ACTOR }, 2)).stderr, /invalid agent name/);
  }
});

test('worker report reads its file before the in-lock assignment recheck', async () => {
  const f = setup(testContext());
  const { address, name } = JSON.parse((await f.start()).stdout);
  f.interceptBd((args, next) => {
    const out = next();
    if (args[0] === 'list' && args.includes('--assignee')) f.bd(['close', f.task, '--actor', name]);
    return out;
  });
  const out = await f.run(['agent', 'report', '--kind', 'done', '--head', 'abcdef1', '--file', join(f.dir, 'missing')],
    { HC_TERMINAL_ID: address, BEADS_ACTOR: name }, 2);
  assert.match(out.stderr, /cannot read .*missing/);
  assert.doesNotMatch(f.history(f.task).at(-1)?.text ?? '', /^event=report /);
});

test('worker report refuses an actor not assigned to the bead', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const bead = f.create('w-owner');
  const worker = f.terminal('w-intruder', bead, { address: 't-intruder' });
  f.save(worker);
  const args = ['agent', 'report', '--kind', 'done', '--head', 'abcdef1', '--file', f.input('done')];
  assert.match((await f.run(args, { HC_TERMINAL_ID: worker.address, BEADS_ACTOR: 'w-intruder', ORCH_BEAD: bead }, 1)).stderr, /not_assigned/);
  assert.equal(f.history(bead).length, 0);
});

test('missing --base leaves an undispatched task dispatchable and unclaimed', async () => {
  const f = setup(testContext());
  const out = await f.run(['agent', 'start', 'worker', '--playbook', 'feature', '--task', f.task], {}, 2);
  assert.match(out.stderr, /--base/);
  assert.equal(f.show(f.task).status, 'open');
  assert.equal((await f.run(['task', 'ls', '--ready', '--epic', f.epic])).stdout.trim(), f.task);
});

test('planned manual local squash lands and settles from an audited done report', async () => {
  const f = await localLanding();
  const plan = { harness: 'codex', model: 'gpt-6', scopes: ['api'], rounds: 2 };
  f.bd(['update',f.task,'--set-metadata','mode=manual','--set-metadata','review_plan=' + JSON.stringify(plan)]);
  f.git(f.repo,'remote','add','origin',join(f.dir,'offline'));
  f.git(f.repo,'update-ref','refs/remotes/origin/main',f.parent);
  const metadata = { repo:f.repo, review_task: f.task, session: caller, scoped_epic: f.epic, review_request: 'req', review_scope: 'api', review_head: f.parent, review_base: f.parent, review_base_ref: 'origin/main', review_agent: 'r-api' };
  const review = f.bd(['create','--silent','--title','review','--metadata',JSON.stringify(metadata)]).trim();
  f.bd(['update',review,'--claim','--actor','r-api']);
  f.bd(['comments','add',review,'event=report kind=done head=' + metadata.review_head + '\n\n[]','--actor','r-api']);
  const term = f.state().find(t => t.name === 'w-ship')!;
  const env = { HC_TERMINAL_ID: term.address, BEADS_ACTOR: term.name };
  const args = ['agent','report','--kind','done','--head',f.head,'--file',f.input('verified'),'--json'];
  const { comment } = JSON.parse((await f.run(args,env)).stdout);
  assert.match((await f.run(['inbox','wait'])).stdout, new RegExp('report=' + comment + ' kind=done'));
  await f.audit();
  const proof = { ORCH_REVIEW_DIFF: join(import.meta.dir,'../../../skills/engineering/axis-review/scripts/review-diff.sh') };
  assert.match((await f.run(['task','gate',f.task,'--local'],proof)).stdout,/verdict=ok/);
  f.git(f.repo,'merge','--squash',f.head);
  f.git(f.repo,'commit','-qm','squash');
  await f.log('landed','parent=' + f.parent,'sha=' + f.git(f.repo,'rev-parse','HEAD'),'report=' + comment);
  await f.run(['task','settle',f.task,'--dry-run'],proof);
  await f.run(['task','settle',f.task],proof);
  assert.equal(existsSync(join(f.repo,'.git','FETCH_HEAD')),false);
  assert.equal(f.show(f.task).status,'closed');
});

test('worker defaults, independent overrides and unavailable routes resolve before launch', async () => {
  for (const [flags, expected] of [
    [[], ['pi', '--model', 'openai/gpt-6.3-astra', '--thinking', 'medium']],
    [['--effort', 'high'], ['pi', '--model', 'openai/gpt-6.3-astra', '--thinking', 'high']],
    [['--harness', 'codex'], ['codex', '--no-daemon', '-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="medium"']],
    [['--model', 'gemini'], ['grok', '--model', 'gemini-4-neon']],
  ] as const) {
    const f = setup(testContext());
    const dir = join(f.dir, 'home', 'orch');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.toml'), '[worker.default]\nharness="pi"\nmodel="openai/gpt-6.3-astra"\neffort="medium"\n[gemini]\nharness="agy"\nmodel="gemini-4-neon"\n[[gemini.fallback]]\nharness="grok"\nmodel="gemini-4-neon"');
    await f.start(flags, { AGENT_PGREP_AGY: '1' });
    const argv = f.calls('run')[0]!;
    assert.deepEqual(argv.slice(-expected.length - 1, -1), [...expected]);
    assert.equal(f.show(f.task).metadata.agent_harness, expected[0]);
  }
});

test('confirmed provider failure permits fallback but never overrides an explicit harness', async () => {
  for (const explicit of [true, false]) {
    const f = setup(testContext());
    const dir = join(f.dir, 'home', 'orch');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.toml'), '[gemini]\nharness="grok"\nmodel="gemini-4-neon"\n[[gemini.fallback]]\nharness="agy"\nmodel="gemini-4-neon"');
    f.tools.set('grok', () => ({ code: 1, stdout: '', stderr: 'Gemini Neon is not included in your weekly usage' }));
    await f.start(['--model', 'gemini', ...(explicit ? ['--harness', 'grok'] : [])]);
    const metadata = f.show(f.task).metadata;
    assert.equal(metadata.agent_harness, explicit ? 'grok' : 'agy');
    assert.equal(metadata.model_id, explicit ? 'gemini-4-neon' : 'gemini-4-neon-xhigh');
    assert.equal(f.calls('run').length, 1);
  }
});

test('resuming a saved Grok worker preserves its native model and effort over defaults', async () => {
  const f = setup(testContext());
  await f.start(['--harness', 'grok', '--model', 'gemini-4-neon', '--effort', 'medium']);
  f.save();
  f.bd(['update', f.task, '--set-metadata', 'resume_kind=grok', '--set-metadata', 'resume_session=old-session']);
  await f.start(['--resume', 'old-session', '--harness', 'pi'], {}, 2);
  await f.start(['--resume', 'old-session']);
  assert.deepEqual(f.calls('run').at(-1)!.slice(-8, -1),
    ['grok', '--resume', 'old-session', '--model', 'gemini-4-neon', '--reasoning-effort', 'medium']);
});

test('family aliases resolve independently of worker defaults and exact IDs bypass presets', async () => {
  for (const [flags, expected] of [
    [['--model','gpt'], ['codex','--no-daemon','-m','gpt-6','-c','model_reasoning_effort="medium"']],
    [['--model','gpt','--harness','pi'], ['pi','--model','openai/gpt-6','--thinking','medium']],
    [['--model','gpt-6'], ['codex','--no-daemon','-m','gpt-6']],
  ] as const) {
    const f = setup(testContext());
    const dir = join(f.dir,'home','orch');
    mkdirSync(dir);
    writeFileSync(join(dir,'config.toml'), `
[worker.default]
harness = "pi"
model = "openai/gpt-6"
effort = "low"
[gpt]
harness = "codex"
model = "gpt-6"
effort = "medium"
[[gpt.fallback]]
harness = "pi"
model = "openai/gpt-6"
`);
    await f.start(flags);
    assert.deepEqual(f.calls('run')[0]!.slice(-expected.length - 1,-1), [...expected]);
  }
});
