import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { caller } from '../fixtures/agent.ts';

import { setup, modeOffSetup } from '../fixtures/reviewer.ts';

const reviewDiff = fileURLToPath(new URL('../../../skills/engineering/axis-review/scripts/review-diff.sh', import.meta.url));

test('reviewer start pins a detached checkout and launches a parentless review', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start()).stdout);
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const worktree = join(f.root, 'r-topic');
  assert.deepEqual(out, { role: 'reviewer', review: out.review, name: 'r-topic', address: out.address, worktree, head, harness: 'codex', family: 'gpt' });
  const bead = f.show(out.review);
  assert.equal(bead.parent, undefined);
  assert.deepEqual([bead.status, bead.assignee, bead.metadata.session, bead.metadata.review_task, bead.metadata.review_head], ['in_progress', out.name, caller, f.task, head]);
  assert.match(f.calls('run').at(-1)?.at(-1) ?? '', /^Use \$axis-review /);
  assert.deepEqual([bead.metadata.review_base_ref, bead.metadata.review_from], ['main', f.git(f.repo, 'rev-parse', 'main')]);
  assert.equal(bead.metadata.same_family, false);
  assert.equal(f.git(worktree, 'rev-parse', 'HEAD'), head);
  assert.equal(f.git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.equal(f.git(f.wt, 'symbolic-ref', '--short', 'HEAD'), 'feature');
  const child = f.state().find(({ address }) => address === out.address);
  assert.deepEqual([child?.labels['orch'], child?.labels['orch-context'], child?.cwd], [caller, 'orch:worker', worktree]);
  assert.ok(child?.argv.includes(`ORCH_BEAD=${out.review}`) && child.argv.includes('--no-daemon'));
});

test('reviewer start --task resolves bare HEAD from the source checkout', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const original = f.git(f.repo, 'rev-parse', 'HEAD');
  f.bd(['update', f.task, '--set-metadata', 'base=HEAD']);

  const { review } = JSON.parse((await f.run(['agent', 'start', 'reviewer', '--json', '--task', f.task, ...f.codex], { ORCH_REVIEW_DIFF: reviewDiff })).stdout);
  const bead = f.show(review);
  assert.deepEqual([bead.metadata.review_base_ref, bead.metadata.review_from], ['HEAD', original]);
});

test('reviewer start --task keeps the HEAD@sha pin after source HEAD moves', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const original = f.git(f.repo, 'rev-parse', 'HEAD');
  f.bd(['update', f.task, '--set-metadata', `base=HEAD@${original}`]);
  f.git(f.repo, 'checkout', '-q', '--detach', 'feature');

  const { review } = JSON.parse((await f.run(['agent', 'start', 'reviewer', '--json', '--task', f.task, ...f.codex], { ORCH_REVIEW_DIFF: reviewDiff })).stdout);
  const bead = f.show(review);
  assert.deepEqual([bead.metadata.review_base_ref, bead.metadata.review_from], ['HEAD', original]);
});

test('split reviewers are named by scope and a bad scope is a usage error', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  assert.equal(JSON.parse((await f.start(['--scope', 'web'])).stdout).name, 'r-topic-web');
  assert.equal(JSON.parse((await f.start(['--scope', 'cross'])).stdout).name, 'r-topic-cross');
  assert.match((await f.start(['--scope', 'Web UI'], 2)).stderr, /--scope takes/);
});

test('reviewer launch exit 127 removes the dead terminal and releases the failed review claim', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = await f.run(['agent', 'start', 'reviewer', '--task', f.task, '--harness', 'claude', '--model', 'opus', '--confirm-same-model-family'], { ...f.env, AGENT_FAULT: 'missing-program' }, 7);
  assert.equal(out.stderr.trim(), 'error=not_installed message="claude (r-topic)"');
  assert.deepEqual(f.state().map(({ address }) => address), [caller, f.worker.address]);
  const [failed] = JSON.parse(f.bd(['list', '--all', '--metadata-field', 'review_agent=r-topic', '--json']));
  assert.equal(failed?.status, 'closed');
  assert.ok(!failed.assignee);
});

test('reviewer start requires a model and an explicit or configured harness', async () => {
  const f = setup(testContext());
  for (const flags of [['--harness', 'codex'], ['--model', 'gpt-6']]) {
    const out = await f.run(['agent', 'start', 'reviewer', '--task', f.task, ...flags], f.env, 2);
    assert.match(out.stderr, /(?:run: |next=")orch agent start reviewer --help"?\n$/);
  }
  const help = (await f.run(['agent', 'start', 'reviewer', '--help'])).stdout;
  assert.match(help, /\[--harness <harness>\] --model <id> \[--effort <level>\] \[--author <agent\|family>\]/);
  assert.equal(f.calls('run').length, 0);
});

test('reviewer start refuses the author model family', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const before = f.bd(['list', '--all', '--json']);
  for (const flags of [['--harness', 'claude', '--model', 'opus'], ['--harness', 'pi', '--model', 'anthropic/claude-x'], ['--harness', 'copilot', '--model', 'claude-sonnet-5.5']]) {
    assert.match((await f.start(flags, 1)).stderr, /^error=same_family message="model .* is the author's family claude" next=".*--confirm-same-model-family/);
  }
  assert.equal(f.bd(['list', '--all', '--json']), before);
  assert.equal(f.calls('run').length, 0);
  assert.ok(!existsSync(f.root) || !existsSync(join(f.root, 'r-topic')));
});

test('same-family retry keeps the open epic and the confirmed reviewer across rounds', async () => {
  const f = modeOffSetup(testContext());
  const args = ['agent', 'start', 'reviewer', '--target', 'main', '--file', f.input('Review the plan.'), '--author', 'gpt', ...f.codex];
  const refusal = await f.runIn(f.repo, args, f.env, 1);
  assert.match(refusal.stderr, /^error=same_family .*next=".*--confirm-same-model-family/);
  assert.equal(f.show(f.epic).status, 'open');
  const retry = await f.runIn(f.repo, [...args, '--json', '--confirm-same-model-family'], f.env);
  assert.match(retry.stderr, /^warning=same_family author=gpt reviewer=gpt/m);
  const first = JSON.parse(retry.stdout);
  assert.deepEqual([f.show(first.review).metadata.scoped_epic, f.show(first.review).metadata.same_family], [f.epic, true]);
  const [row] = JSON.parse((await f.run(['agent', 'ls', '--role', 'reviewer', '--json'])).stdout);
  assert.equal(row.same_family, true);
  assert.match((await f.run(['agent', 'ls', '--role', 'reviewer'])).stdout, /\bsame_family=true/);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save({ ...launched, state: 'finished' });
  const next = await f.run(['agent', 'round', '--json', first.name, '--target', first.head, ...f.codex], f.env);
  const metadata = f.show(JSON.parse(next.stdout).review).metadata;
  assert.deepEqual([metadata.model_id, metadata.review_excluded, metadata.same_family], ['gpt-6', 'gpt', true]);
  assert.doesNotMatch(next.stderr, /warning=same_family/);
});

test('reviewer starts Pi with --model and its brief in one launch', async () => {
  const f = setup(testContext());
  const file = f.input('Example: $skill:prose-only Use axis-review.');
  const out = JSON.parse((await f.start(['--harness', 'pi', '--model', 'openai/gpt-6', '--file', file])).stdout);
  assert.equal(out.family, 'gpt');
  const launched = f.state().find(({ address }) => address === out.address);
  assert.deepEqual(launched?.argv.slice(-4, -1), ['pi', '--model', 'openai/gpt-6']);
  const prompt = launched?.argv.at(-1) ?? '';
  assert.match(prompt, new RegExp(`orch agent context.*expected ${out.review}`));
  assert.match(prompt, / \$skill:axis-review ulw$/);
  assert.doesNotMatch(prompt, /prose-only/);
  assert.match(prompt, / ulw$/);
  assert.match(f.show(out.review).design, /Use axis-review/);
  const bead = f.show(out.review);
  assert.deepEqual([bead.metadata.reviewer, bead.metadata.model, bead.metadata.model_id], ['pi', 'gpt', 'openai/gpt-6']);
  assert.equal(f.calls('send').length, 0);
});

test('reviewer start answers the captured Copilot folder-trust dialog once and confirms the first turn', async () => {
  const f = setup(testContext());
  const clock = join(f.dir, 'fast-clock.mjs');
  writeFileSync(clock, "import timers from 'node:timers/promises';timers.setTimeout=async()=>{};");
  const out = JSON.parse((await f.run(['agent', 'start', 'reviewer', '--json', '--task', f.task, '--harness', 'copilot', '--model', 'gpt-6'],
    { ...f.env, BUN_OPTIONS: `--preload=${clock}`, AGENT_FAULT: 'copilot-trust' })).stdout);
  assert.deepEqual(f.calls('keys').map((call) => call.slice(2)), [[out.address, '1']]);
  assert.match(f.history(out.review).find((c) => c.text.startsWith('event=dispatched'))?.text ?? '', new RegExp(`terminal=${out.address} .*result=working$`));
});

test('a Copilot reviewer starts with --model and serves findings, a round, steer and revive', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const file = f.input('Review it. Use axis-review.');
  const out = JSON.parse((await f.start(['--harness', 'copilot', '--model', 'gpt-6', '--file', file])).stdout);
  assert.deepEqual([out.harness, out.family], ['copilot', 'gpt']);
  const launched = f.state().find(({ address }) => address === out.address);
  assert.ok(launched);
  assert.deepEqual(launched.argv.slice(-5, -1), ['copilot', '--model', 'gpt-6', '-i']);
  const prompt = launched.argv.at(-1) ?? '';
  assert.ok(prompt.startsWith('/axis-review Run orch agent context') && prompt.includes(out.review));
  f.bd(['update', out.review, '--notes', '## Findings\n- none']);
  reportDone(f, out);
  assert.equal((await f.run(['agent', 'result', out.name])).stdout, '## Findings\n- none');

  // Round two in the same live session.
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'copilot' } });
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const next = JSON.parse((await f.run(['agent', 'round', '--json', out.name, '--target', head], f.env)).stdout);
  assert.equal(next.address, out.address);
  assert.deepEqual([f.show(next.review).metadata.reviewer, f.show(next.review).metadata.model_id], ['copilot', 'gpt-6']);
  assert.match(f.calls('send').at(-1)?.at(-1) ?? '', new RegExp(next.review));

  // The finished reviewer revives on its round-two bead with its model, then reports there.
  const live = f.state().find(({ address }) => address === out.address);
  assert.ok(live);
  f.save(f.worker, { ...live, state: 'finished', status: { state: 'done', app: 'copilot' }, labels: { ...live.labels, resume: 'copilot --resume=copilot-session' } });
  const reviveOut = (await f.run(['agent', 'revive', '--json', out.name])).stdout;
  const revived = JSON.parse(reviveOut);
  assert.deepEqual(Object.keys(revived), ['address']);
  const replacement = f.state().find(({ address }) => address === revived.address);
  assert.ok(replacement);
  assert.deepEqual(replacement.argv.slice(-3), ['--resume=copilot-session', '--model', 'gpt-6']);
  assert.ok(replacement.argv.includes(`ORCH_BEAD=${next.review}`));
  assert.ok(!f.state().some(({ address }) => address === out.address));
  // The replacement reports through the real worker report path, in its own terminal environment.
  const env = Object.fromEntries(replacement.argv.filter((arg) => /^(BEADS_ACTOR|ORCH_BEAD)=/.test(arg)).map((arg) => arg.split(/=(.*)/s).slice(0, 2)));
  f.bd(['update', next.review, '--notes', '## Findings\n- round two']);
  const stale = 'f'.repeat(40);
  const mismatch = await f.run(['agent', 'report', '--kind', 'done', '--head', stale, '--file', f.input('Wrong commit.')],
    { ...env, HC_TERMINAL_ID: revived.address }, 1);
  for (const sha of [stale, head]) assert.ok(mismatch.stderr.includes(sha));
  assert.ok(!f.history(next.review).some(e => e.text.includes(stale)));
  const reported = await f.run(['agent', 'report', '--kind', 'done', '--head', head, '--file', f.input('Round two done.')],
    { ...env, HC_TERMINAL_ID: revived.address });
  assert.equal(reported.stdout.trim(), next.review);
  assert.deepEqual(env, { BEADS_ACTOR: out.name, ORCH_BEAD: next.review });
  assert.equal((await f.run(['agent', 'result', next.name])).stdout, '## Findings\n- round two');

  // A steer of the finished reviewer relaunches it with the recorded model.
  f.save(f.worker, { ...replacement, state: 'finished', status: { state: 'done', app: 'copilot' }, labels: { ...replacement.labels, resume: 'copilot --resume=copilot-session' } });
  const steered = JSON.parse((await f.run(['agent', 'send', '--json', out.name, '--file', f.input('Check the tests too.')])).stdout);
  const relaunched = f.state().find(({ address }) => address === steered.address);
  assert.deepEqual(relaunched?.argv.slice(-6, -1), ['copilot', '--resume=copilot-session', '--model', 'gpt-6', '-i']);
  assert.ok(relaunched?.argv.includes(`ORCH_BEAD=${next.review}`));
});

for (const harness of ['claude', 'codex']) {
  test(`reviewer ${harness} starts axis-review without injecting skills from the brief`, async () => {
    const f = setup(testContext());
    const file = f.input('Use axis-review. Example: $skill:prose-only');
    const selection = harness === 'claude' ? ['--harness', harness, '--model', 'opus', '--confirm-same-model-family'] : f.codex;
    const out = JSON.parse((await f.start([...selection, '--file', file])).stdout);
    const prompt = f.state().find(({ address }) => address === out.address)?.argv.at(-1) ?? '';
    assert.match(prompt, harness === 'claude' ? /^\/axis-review Run orch agent context/ : /^Use \$axis-review for this instruction\. Run orch agent context/);
    assert.doesNotMatch(prompt, /prose-only/);
    assert.match(f.show(out.review).design, /Use axis-review/);
  });
}

test('draft refusal leaves the prior reviewer round intact', async () => {
  const f = setup(testContext());
  const out = JSON.parse((await f.start(['--harness','claude','--model','opus','--confirm-same-model-family'])).stdout);
  reportDone(f, out);
  const term = f.state().find(t => t.address === out.address);
  assert.ok(term);
  f.save(f.worker, {...term, status:{state:'idle',app:'claude'}, screen:'────\n❯ draft\n────'});
  f.git(f.wt,'commit','--allow-empty','-qm','repair');
  const res = await f.run(['agent','round',out.name,'--target',f.git(f.wt,'rev-parse','HEAD')], f.env, 1);
  assert.match(res.stderr, /prompt_not_empty/);
  assert.equal(f.show(out.review).status, 'in_progress');
});

test('reviewer start reads the author family from the recorded task model and refuses conflicting authors', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.bd(['update', f.task, '--unset-metadata', 'model_id']);
  f.save({ ...f.worker, argv: ['env', `ORCH_BEAD=${f.task}`, 'copilot'], status: { state: 'idle', app: 'copilot' } });
  assert.match((await f.start(['--confirm-same-model-family'], 1)).stderr, /^error=model_family_unknown /);
  f.bd(['update', f.task, '--set-metadata', 'agent_harness=copilot', '--set-metadata', 'model_id=gpt-6']);
  assert.match((await f.start([], 1)).stderr, /^error=same_family /);
  assert.match((await f.start(['--harness', 'claude', '--model', 'opus', '--author', 'claude'], 1)).stderr, /^error=author_family_conflict /);
  const out = JSON.parse((await f.start(['--harness', 'claude', '--model', 'opus', '--author', 'gpt'])).stdout);
  assert.deepEqual([out.harness, out.family, f.show(out.review).metadata.review_excluded], ['claude', 'claude', 'gpt']);
});

test('reviewer uses the owned task worker family when no model was selected', async () => {
  const f = setup(testContext());
  f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
  const task = f.bd(['create', 'Default-model task', '--silent', '--parent', f.epic, '--metadata', '{"key":"default-model","mode":"watch","delivery":"pr"}']);
  await f.run(['agent', 'start', 'worker', '--task', task, '--playbook', 'feature', '--base', 'main', '--harness', 'codex']);
  assert.equal(f.show(task).metadata.model_id, undefined);
  const out = await f.run(['agent', 'start', 'reviewer', '--task', task, ...f.codex], f.env, 1);
  assert.match(out.stderr, /^error=same_family .*family gpt/);
});

test('reviewer uses the task worker’s recorded fixed harness when its terminal is not owned', async () => {
  const f = setup(testContext());
  f.bd(['update', f.task, '--unset-metadata', 'model_id', '--set-metadata', 'agent_harness=codex']);
  f.save({ ...f.worker, labels: { orch: 't-other' } });
  assert.match((await f.start([], 1)).stderr, /^error=same_family .*family gpt/);
});

test('standalone reviewer uses the caller’s terminal family without querying its assignment', async () => {
  const f = setup(testContext());
  const [owner] = f.state();
  assert.ok(owner);
  writeFileSync(join(f.dir, 'terminals.json'), JSON.stringify([{ ...owner, name: 'r-top-level', argv: ['pi'], labels: { model: 'fixture/claude-x' } }, f.worker]));
  f.interceptBd((args, next) => {
    assert.ok(!args.includes('--assignee') || !args.includes('r-top-level'), JSON.stringify(args));
    return next();
  });
  const args = ['agent', 'start', 'reviewer', '--target', 'HEAD', '--file', f.input('Review the plan.'), ...f.codex];
  const out = JSON.parse((await f.runIn(f.repo, [...args, '--json'], f.env)).stdout);
  assert.equal(f.show(out.review).metadata.review_excluded, 'claude');
});

test('worker-named top-level reviewer caller with no terminal model does not query its assignment', async () => {
  const f = setup(testContext());
  const [owner] = f.state();
  assert.ok(owner);
  writeFileSync(join(f.dir, 'terminals.json'), JSON.stringify([{ ...owner, name: 'w-top-level', argv: ['pi'] }, f.worker]));
  f.interceptBd((args, next) => {
    assert.ok(!args.includes('--assignee') || !args.includes('w-top-level'), JSON.stringify(args));
    return next();
  });
  const args = ['agent', 'start', 'reviewer', '--target', 'HEAD', '--file', f.input('Review the plan.'), ...f.codex];
  assert.match((await f.runIn(f.repo, args, f.env, 1)).stderr, /^error=model_family_unknown .*--author/);
});

test('standalone reviewer resolves a named author from the caller’s fleet', async () => {
  const f = setup(testContext());
  const args = ['agent', 'start', 'reviewer', '--target', 'HEAD', '--file', f.input('Review the plan.'), ...f.codex, '--author', f.worker.name];
  const out = JSON.parse((await f.runIn(f.repo, [...args, '--json'], f.env)).stdout);
  assert.equal(f.show(out.review).metadata.review_excluded, 'claude');
});

test('standalone reviewer surfaces an invalid Beads response when resolving a named author', async () => {
  const f = setup(testContext());
  f.save({ ...f.worker, status: { state: 'idle', app: 'pi' } });
  f.interceptBd((args, next) => args.includes('--assignee') && args.includes(f.worker.name)
    ? { code: 0, stdout: '{ malformed', stderr: '' } : next());
  const args = ['agent', 'start', 'reviewer', '--target', 'HEAD', '--file', f.input('Review the plan.'), ...f.codex, '--author', f.worker.name];
  const out = await f.runIn(f.repo, args, f.env, 1);
  assert.match(out.stderr, /^error=internal /);
});

for (const [flags, message] of [
  [['--harness', 'unknown', '--model', 'opus'], /unknown agent kind/],
  [['--harness', 'claude', '--model', ' '], /invalid model/],
] as const) {
  test(`reviewer validates ${flags[1]} launch input before requiring a host`, async () => {
    const f = setup(testContext());
    const out = await f.run(['agent', 'start', 'reviewer', '--task', f.task, ...flags], { HC_TERMINAL_ID: '' }, 2);
    assert.match(out.stderr, message);
  });
}

test('round accepts the exact recorded pair without an excluded family', async () => {
  const f = setup(testContext());
  const first = JSON.parse((await f.start()).stdout);
  f.bd(['update', first.review, '--unset-metadata', 'review_excluded']);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished' });
  const next = JSON.parse((await f.run(['agent', 'round', '--json', first.name, '--target', first.head, ...f.codex], f.env)).stdout);
  assert.equal(f.show(next.review).metadata.model_id, 'gpt-6');
  assert.equal(f.show(next.review).metadata.review_excluded, undefined);
});

test('round refuses an author override on an already recorded model', async () => {
  const f = setup(testContext());
  const first = JSON.parse((await f.start()).stdout);
  const out = await f.run(['agent', 'round', first.name, '--target', first.head, ...f.codex, '--author', 'gpt'], f.env, 2);
  assert.match(out.stderr, /apply only when choosing a new harness and model/);
  assert.equal(f.show(first.review).status, 'in_progress');
});

test('round refuses a new pair for a live reviewer with no recorded model', async () => {
  const f = setup(testContext());
  const first = JSON.parse((await f.start()).stdout);
  f.bd(['update', first.review, '--unset-metadata', 'model_id', '--unset-metadata', 'model']);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });
  const out = await f.run(['agent', 'round', first.name, '--target', first.head, '--harness', 'pi', '--model', 'openai/gpt-6'], f.env, 1);
  assert.match(out.stderr, /^error=reviewer_live_model_choice /);
  assert.equal(f.show(first.review).status, 'in_progress');
  assert.equal(f.calls('send').length, 0);
});

test('a review recorded without a model continues its round only with an explicit kind and model', async () => {
  const f = setup(testContext());
  const first = JSON.parse((await f.start()).stdout);
  f.bd(['update', first.review, '--unset-metadata', 'model_id', '--unset-metadata', 'model']);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished', labels: { ...launched.labels, resume: '' } });
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const args = ['agent', 'round', first.name, '--target', head];
  assert.match((await f.run(args, f.env, 1)).stderr, /^error=review_model_missing /);
  assert.equal(f.show(first.review).status, 'in_progress');
  assert.match((await f.run([...args, '--harness', 'codex'], f.env, 2)).stderr, /--harness and --model go together/);
  assert.match((await f.run([...args, '--harness', 'claude', '--model', 'opus'], f.env, 1)).stderr, /^error=same_family .*--confirm-same-model-family/);
  const next = JSON.parse((await f.run([...args, '--json', '--harness', 'codex', '--model', 'gpt-6'], f.env)).stdout);
  assert.deepEqual(f.state().find(({ address }) => address === next.address)?.argv.slice(-5, -1), ['codex', '--no-daemon', '-m', 'gpt-6']);
  const bead = f.show(next.review);
  assert.deepEqual([bead.metadata.reviewer, bead.metadata.model, bead.metadata.model_id, bead.metadata.review_previous], ['codex', 'gpt', 'gpt-6', first.review]);
});

test('round selection honors the linked task author over an explicit author', async () => {
  const f = setup(testContext());
  const first = JSON.parse((await f.start()).stdout);
  f.bd(['update', first.review, '--unset-metadata', 'model_id']);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished' });
  const out = await f.run(['agent', 'round', first.name, '--target', first.head, ...f.codex, '--author', 'gpt'], f.env, 1);
  assert.match(out.stderr, /^error=author_family_conflict /);
  assert.equal(f.show(first.review).status, 'in_progress');
});

test('round resumes a finished legacy reviewer with the newly selected model', async () => {
  const f = setup(testContext());
  const first = JSON.parse((await f.start(['--harness', 'pi', '--model', 'openai/gpt-6'])).stdout);
  f.bd(['update', first.review, '--unset-metadata', 'model_id']);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished', labels: { ...launched.labels, resume: 'pi --session review-session' } });
  const args = ['agent', 'round', first.name, '--target', first.head, '--harness', 'pi', '--model', 'openai/gpt-next'];
  const next = JSON.parse((await f.run([...args, '--json'], f.env)).stdout);
  assert.deepEqual(f.state().find(({ address }) => address === next.address)?.argv.slice(-6, -1), ['pi', '--session', 'review-session', '--model', 'openai/gpt-next']);
});

test('reviewer start --target without an open epic opens a mode-off epic that closes with its last review', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.bd(['close', f.epic, '--force']);
  const head = f.git(f.repo, 'rev-parse', 'HEAD');
  const out = JSON.parse((await f.runIn(f.repo, ['agent', 'start', 'reviewer', '--json', '--target', head, '--file', f.input('Review the plan in docs/plan.md.'), '--author', 'claude', ...f.codex], f.env)).stdout);
  const bead = f.show(out.review);
  assert.equal(bead.parent, undefined);
  assert.equal(bead.metadata.session, caller);
  assert.equal(bead.metadata.review_task, undefined);
  assert.equal(bead.metadata.review_base_ref, undefined);
  assert.match(f.calls('run').at(-1)?.at(-1) ?? '', /^Run orch agent context/);
  assert.match(bead.design, /^Review the plan in docs\/plan\.md\./);
  assert.match(out.name, /^r-t-decisions$/);
  const [epic, ...others] = JSON.parse(f.bd(['list', '--type', 'epic', '--metadata-field', `session=${caller}`, '--status', 'open', '--json']));
  assert.deepEqual([others, bead.metadata.scoped_epic, f.history(epic.id).at(-1)?.text], [[], epic.id, 'event=mode flags=--off max=none']);
  const label = () => f.state().find(({ address }) => address === caller)?.labels['orch-context'];
  assert.equal(label(), 'orch:orchestrator');
  assert.match((await f.run(['epic', 'context'])).stdout, new RegExp(`Orchestrator mode OFF[\\s\\S]*Active reviews: ${out.review} \\(${out.name}, in_progress\\)`));
  await f.run(['agent', 'close', out.name]);
  assert.deepEqual([f.show(epic.id).status, label()], ['closed', '']);
});

test('standalone round without a target retains the covered commit range', async () => {
  const f = setup(testContext());
  const covered = f.git(f.repo, 'rev-parse', 'main');
  const first = JSON.parse((await f.runIn(f.repo, ['agent','start','reviewer','--json','--target',covered,'--file',f.input('Review.'),'--author','claude',...f.codex], f.env)).stdout);
  const term = f.state().find(t => t.address === first.address);
  assert.ok(term);
  f.save(f.worker, {...term, status:{state:'idle',app:'codex'}});
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const next = JSON.parse((await f.run(['agent','round','--json',first.name,'--target',head], f.env)).stdout);
  const bead = f.show(next.review);
  assert.equal(bead.metadata.review_range, covered + '..' + head);
  assert.match(bead.design, /No recorded target/);
});

test('reviewer start records the declared base and range for a standalone target', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const out = JSON.parse((await f.runIn(f.repo, ['agent', 'start', 'reviewer', '--json', '--target', head, '--file', f.input('Review the change.'), '--skill', 'axis-review', '--base', 'main', '--author', 'claude', ...f.codex], f.env)).stdout);
  const bead = f.show(out.review);
  assert.deepEqual([bead.metadata.review_base_ref, bead.metadata.review_from], ['main', f.git(f.repo, 'rev-parse', 'main')]);
});

test('reviewer start refuses --harness agy when another agy process is live', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const agy = ['agent', 'start', 'reviewer', '--task', f.task, '--harness', 'agy', '--model', 'gemini-3-pro'];
  // Fleet agy live: --harness agy refuses before provisioning/claim.
  const agyTerm = f.terminal('agy-live', '', { address: 't-agy', status: { state: 'working', app: 'agy' }, argv: ['agy'] });
  f.save(f.worker, agyTerm);
  const refused = await f.run(agy, f.env, 1);
  assert.match(refused.stderr, /shared_app_data/);
  assert.equal(f.calls('run').length, 0);
  assert.ok(!existsSync(join(f.root, 'r-topic')));

  // Outside-Herdr host agy detected via pgrep also refuses before provisioning.
  f.save(f.worker);
  const hostRefused = await f.run(agy, { ...f.env, AGENT_PGREP_AGY: '1' }, 1);
  assert.match(hostRefused.stderr, /shared_app_data/);
  assert.ok(!existsSync(join(f.root, 'r-topic')));
});

test('agy probe failure refuses launch before provisioning', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  assert.match((await f.run(['agent', 'start', 'reviewer', '--task', f.task, '--harness', 'agy', '--model', 'gemini-3-pro'], { ...f.env, AGENT_PGREP_AGY: 'error' }, 1)).stderr, /agy_probe_failed/);
  assert.equal(f.calls('run').length, 0);
});

test('reviewer start prepares matching .envrc and removes detached worktree on direnv refusal before claiming', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  writeFileSync(join(f.repo, '.envrc'), 'use flake\n');
  f.git(f.repo, 'add', '.envrc');
  f.git(f.repo, 'commit', '-qm', 'add envrc');
  writeFileSync(join(f.wt, '.envrc'), 'use flake\n');
  f.git(f.wt, 'add', '.envrc');
  f.git(f.wt, 'commit', '-qm', 'worker matching envrc');
  const direnvLog = join(f.dir, 'direnv.log');
  writeFileSync(join(f.bin, 'direnv'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(direnvLog)}, JSON.stringify([process.cwd(), ...args]) + '\\n');
if (args[0] === 'status') {
  const allowed = process.cwd() === ${JSON.stringify(realpathSync(f.repo))} ? 0 : 1;
  console.log(JSON.stringify({ state: { foundRC: { path: join(process.cwd(), '.envrc'), allowed } } }));
}
`, { mode: 0o755 });
  f.tools.delete('direnv');
  const ok = JSON.parse((await f.start()).stdout);
  assert.match(existsSync(direnvLog) ? f.git(ok.worktree, 'rev-parse', '--abbrev-ref', 'HEAD') : '', /^HEAD$/);

  // Modified .envrc in the worker branch must refuse and remove the newly created detached worktree before creating a bead.
  writeFileSync(join(f.wt, '.envrc'), 'use flake # modified\n');
  f.git(f.wt, 'add', '.envrc');
  f.git(f.wt, 'commit', '-qm', 'modify envrc');
  const denied = await f.start([], 1);
  assert.match(denied.stderr, /direnv approval required/);
  assert.ok(!existsSync(join(f.root, 'r-topic-2')));
  const reviews = JSON.parse(f.bd(['list', '--all', '--metadata-field', 'review_agent=r-topic-2', '--json']));
  assert.equal(reviews.length, 0);
});

async function secondRound(f: ReturnType<typeof setup>, rewrite: boolean, status = 0) {
  const first = JSON.parse((await f.start()).stdout);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });
  if (rewrite) f.git(f.wt, 'commit', '--amend', '--allow-empty', '-qm', 'rebased change');
  else f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  return { first, head, result: await f.run(['agent', 'round', ...(status === 0 ? ['--json'] : []), first.name, '--target', head], f.env, status) };
}

test('reviewer round requires a target', async () => {
  const f = setup(testContext());
  assert.match((await f.run(['agent', 'round', 'decision-999'], {}, 2)).stderr, /target/);
});

test('reviewer round closes the old bead, claims the next and sends the incremental scope to the same session', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const first = JSON.parse((await f.start()).stdout);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const next = JSON.parse((await f.run(['agent', 'round', '--json', first.name, '--target', head], f.env)).stdout);
  assert.deepEqual([next.address, next.from, next.head], [first.address, f.git(f.wt, 'rev-parse', first.head + '^{tree}'), head]);
  assert.equal(f.show(first.review).status, 'closed');
  const bead = f.show(next.review);
  assert.deepEqual([bead.status, bead.assignee, bead.metadata.review_head, bead.metadata.review_from], ['in_progress', first.name, head, next.from]);
  assert.deepEqual([bead.metadata.reviewer, bead.metadata.model_id], ['codex', 'gpt-6']);
  assert.equal(f.git(first.worktree, 'rev-parse', 'HEAD'), head);
  assert.match(f.history(next.review)[0]?.text ?? '', new RegExp(`^event=re-instructed agent=${first.name} .*last-reviewed=${first.head}\\n\\nCommit range for this round .*: ${next.from}\\.\\.${head}`));
  const sent = f.calls('send').at(-1)?.at(-1) ?? '';
  assert.match(sent, /^Use \$axis-review for this instruction\. Review bead /);
  assert.ok(sent.includes(next.review));
});

test('reviewer round resumes a finished reviewer with its recorded kind, model and brief', async () => {
  const f = setup(testContext());
  const file = f.input('Example: $skill:prose-only Use axis-review.');
  const first = JSON.parse((await f.start(['--harness', 'pi', '--model', 'openai/gpt-6', '--file', file])).stdout);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished', labels: { ...launched.labels, resume: 'pi --session review-session' } });
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const next = JSON.parse((await f.run(['agent', 'round', '--json', first.name, '--target', head], f.env)).stdout);
  assert.deepEqual(f.calls('run').slice(1).map(call => call.slice(-6, -1)), [['pi', '--session', 'review-session', '--model', 'openai/gpt-6']]);
  assert.equal(f.calls('send').length, 0);
  assert.ok(!f.state().some(({ address }) => address === first.address));
  const { reviewer, model_id, review_brief } = f.show(next.review).metadata;
  assert.deepEqual([reviewer, model_id, review_brief], ['pi', 'openai/gpt-6', f.show(first.review).metadata.review_brief]);
  const prompt = f.calls('run').at(-1)?.at(-1) ?? '';
  assert.match(prompt, / \$skill:axis-review ulw$/);
  assert.doesNotMatch(prompt, /prose-only/);
  assert.match(prompt, new RegExp(`Review bead ${next.review}.*orch agent context`));
  assert.doesNotMatch(prompt, /orchestrate-worker/);
});

test('reviewer round and close refuse a review bead that points at a worker checkout', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start()).stdout);
  f.bd(['update', out.review, '--set-metadata', `worktree=${f.wt}`]);
  assert.match((await f.run(['agent', 'close', out.name], {}, 1)).stderr, /shared_checkout/);
  assert.match((await f.run(['agent', 'round', out.name, '--target', 'HEAD'], f.env, 1)).stderr, /shared_checkout/);
  assert.ok(existsSync(f.wt));
  assert.equal(f.git(f.wt, 'symbolic-ref', '--short', 'HEAD'), 'feature');
  assert.equal(f.show(out.review).status, 'in_progress');
});

test('reviewer round designs carry exactly one pinned range and one report footer', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const { first, head, result } = await secondRound(f, false);
  const next = JSON.parse(result.stdout);
  const design: string = f.show(next.review).design;
  assert.equal(design.match(/Pinned range/g)?.length, 1);
  assert.equal(design.match(/Report done at/g)?.length, 1);
  assert.match(design, new RegExp(`${next.from}\\.\\.${head}`));
  assert.match(design, new RegExp(`Report done at ${head}`));
  assert.match(f.show(first.review).design, /bd show .* --json \| jq/);
});

test('reviewer round uses the moved remote base after a rebase without updating local refs', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const upstream = join(f.dir, 'upstream');
  f.git(f.repo, 'clone', '-q', f.repo, upstream);
  f.git(f.repo, 'remote', 'add', 'origin', upstream);
  f.git(f.repo, 'fetch', '-q', 'origin');
  const original = f.git(f.repo, 'rev-parse', 'main');
  f.bd(['update', f.task, '--set-metadata', `base=origin/main@${original}`]);
  const first = JSON.parse((await f.start()).stdout);
  assert.equal(f.show(first.review).metadata.review_from, original);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });

  f.git(upstream, 'commit', '--allow-empty', '-qm', 'new upstream base');
  const moved = f.git(upstream, 'rev-parse', 'HEAD');
  f.git(f.wt, 'fetch', '-q', '--no-write-fetch-head', '--refmap=', 'origin', 'main');
  f.git(f.wt, 'rebase', '--keep-empty', moved);
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const next = JSON.parse((await f.run(['agent', 'round', '--json', first.name, '--target', head], f.env)).stdout);
  const bead = f.show(next.review);
  assert.deepEqual([bead.metadata.round, bead.metadata.review_head, bead.metadata.review_base, bead.metadata.review_base_ref], [2, head, moved, 'origin/main']);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), original);
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/main'), original);
});

for (const [scenario, paths] of [
  ['new commit', ['repair']], ['clean rebase', []], ['clean merge', []], ['squashed rebase', []],
  ['merge conflict', ['change.txt']], ['delete conflict', ['change.txt']], ['amended parent', []],
  ['replayed merge', []], ['dropped file', ['change.txt']], ['revised first half', ['change.txt']],
] as const) test('review script and round agree: ' + scenario, async () => {
  const f = setup(testContext());
  const git = (...args: string[]) => f.git(f.wt, ...args);
  const target = scenario === 'amended parent' ? 'parent' : 'main';
  const edit = (cwd: string, path: string, body: string) => {
    writeFileSync(join(cwd, path), body);
    f.git(cwd, 'add', path);
    f.git(cwd, 'commit', '-qm', body);
  };
  if (target === 'parent') f.git(f.repo, 'switch', '-qc', target);
  if (['amended parent', 'replayed merge', 'delete conflict'].includes(scenario)) {
    edit(f.repo, scenario === 'delete conflict' ? 'change.txt' : 'parent', 'parent');
    if (scenario === 'delete conflict') git('merge', '-q', '-s', 'ours', '--no-edit', target);
    else git('merge', '-q', '--no-edit', target);
  }
  if (scenario === 'revised first half') edit(f.wt, 'later', 'second half');
  const base = git('rev-parse', target);
  f.bd(['update', f.task, '--set-metadata', 'base=' + target + '@' + base]);
  const first = JSON.parse((await f.start()).stdout);
  const launched = f.state().find(t => t.address === first.address);
  assert.ok(launched);
  f.bd(['comments','add',first.review,'event=report kind=done head=' + first.head + '\n\nReview complete', '--actor',first.name]);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });
  if (scenario === 'delete conflict') {
    f.git(f.repo, 'rm', 'change.txt');
    f.git(f.repo, 'commit', '-qm', 'delete');
  } else if (scenario === 'replayed merge' || target === 'parent') {
    f.git(f.repo, 'commit', '--amend', '-qm', 'reword');
  } else edit(f.repo, ['merge conflict', 'revised first half'].includes(scenario) ? 'change.txt' : 'other', 'upstream');
  if (scenario === 'clean merge') git('merge', '-q', '--no-edit', target);
  else if (scenario === 'delete conflict' || scenario === 'merge conflict') git('merge', '-q', '-s', 'ours', '--no-edit', target);
  else if (scenario === 'revised first half') git('rebase', '--onto', target, 'HEAD~1');
  else if (scenario === 'replayed merge' || target === 'parent') {
    const tree = git('rev-parse', 'HEAD^{tree}');
    const replay = git('commit-tree', tree, '-p', target, ...(scenario === 'replayed merge' ? ['-p', 'HEAD^1'] : []), '-m', 'replay');
    git('switch', '-qc', 'replayed', replay);
  }
  else if (scenario === 'dropped file') { git('rm', 'change.txt'); git('commit', '-qm', 'drop'); }
  else {
    git('rebase', target);
    if (scenario === 'new commit') edit(f.wt, 'repair', 'fix');
    if (scenario === 'squashed rebase') {
      git('commit', '--allow-empty', '-qm', 'more');
      git('switch', '-qc', 'squashed', git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-p', target, '-m', 'squashed'));
    }
  }
  const head = git('rev-parse', 'HEAD');
  const diff = JSON.parse(execFileSync(reviewDiff, [f.wt, '--base', target, '--last-reviewed', first.head, '--reviewed-base', base, '--out', join(f.dir, 'patch')], {encoding:'utf8', env: {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}}));
  assert.deepEqual(diff.files.map((file: {path: string}) => file.path), paths);
  const next = JSON.parse((await f.run(['agent','round',first.name,'--target',head,'--json'], f.env)).stdout);
  assert.equal(next.from, diff.from, git('diff', diff.from, next.from));
  assert.deepEqual(next.conflicts, diff.conflicts);
  assert.equal(f.show(next.review).metadata.review_base, git('merge-base', target, head));
});

function reportDone(f: ReturnType<typeof setup>, out: { readonly review: string; readonly name: string; readonly head: string }, body = '') {
  const report = `event=report kind=done head=${out.head}\n\n${body}`;
  f.bd(['comments', 'add', out.review, '--file', f.input(report), '--actor', out.name]);
}

test('the last review closes its mode-off epic and clears the orchestration context', async () => {
  const ctx = testContext();
  const f = modeOffSetup(ctx);
  const one = JSON.parse((await f.startReview()).stdout), two = JSON.parse((await f.startReview()).stdout);
  assert.equal(f.show(one.review).metadata.scoped_epic, f.epic);
  assert.equal(f.show(two.review).parent, undefined);
  assert.deepEqual(JSON.parse((await f.run(['agent', 'close', one.name, '--json'])).stdout), {
    review: one.review, stopped: ['browser', 'reviewer', 'worktree'], epic_closed: false,
  });
  assert.equal(f.show(f.epic).status, 'open');
  assert.deepEqual(JSON.parse((await f.run(['agent', 'close', two.name, '--json'])).stdout), {
    review: two.review, stopped: ['browser', 'reviewer', 'worktree'], epic_closed: true,
  });
  assert.equal(f.show(f.epic).status, 'closed');
  assert.equal(f.state().find(({ address }) => address === caller)?.labels['orch-context'], '');
});

test('confirmed missing reviewer program closes an otherwise empty mode-off epic', async () => {
  const ctx = testContext();
  const f = modeOffSetup(ctx);
  await f.startReview('missing-program', 7);
  assert.equal(f.show(f.epic).status, 'closed');
});

test('uncertain reviewer launch preserves its mode-off epic', async () => {
  const ctx = testContext();
  const f = modeOffSetup(ctx);
  await f.startReview('after-launch', 3);
  assert.equal(f.show(f.epic).status, 'open');
});

test('reviewer findings require the assigned actor\'s done report at the round head', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start()).stdout);
  const notes = '## Findings\n- the cache key ignores locale';
  f.bd(['update', out.review, '--notes', notes]);
  const message = `${out.name} has not reported at ${out.head} on ${out.review}`;
  const next = `orch epic watch --task ${out.review}`;
  assert.equal((await f.run(['agent', 'result', out.name], {}, 6)).stderr.trim(), `error=pending message="${message}" next="${next}"`);
  f.bd(['comments', 'add', out.review, `event=report kind=done head=${out.head}`, '--actor', 'w-topic']);
  f.bd(['comments', 'add', out.review, 'event=report kind=done head=abcdef1', '--actor', out.name]);
  assert.deepEqual(JSON.parse((await f.run(['agent', 'result', out.name, '--json'], {}, 6)).stderr), {
    error: { code: 'pending', exit: 6, message, next, retry: true },
  });
  f.bd(['comments', 'add', out.review, `event=report kind=done head=${out.head.slice(0, 12)}`, '--actor', out.name]);
  assert.equal((await f.run(['agent', 'result', out.name])).stdout, notes);
});

test.each(['json', 'text'] as const)('exact reviewer result reads the sent notes from a mode-off review as %s', async format => {
  const f = modeOffSetup(testContext());
  const { review, name, address, head } = JSON.parse((await f.startReview()).stdout);
  const notes = '## Findings\n- original α with "quotes" and a \\ path\n';
  f.bd(['update', review, '--notes', notes]);
  const { comment } = JSON.parse((await f.run(['agent', 'report', '--kind', 'question', '--head', head, '--file', f.input('Can this be accepted?'), '--json'],
    { HC_TERMINAL_ID: address, BEADS_ACTOR: name })).stdout);
  f.bd(['update', review, '--notes', '## Findings\n- edited']);

  const { stdout } = await f.run(['agent', 'result', name, '--report', comment, ...(format === 'json' ? ['--json'] : [])]);
  if (format === 'json') assert.deepEqual(JSON.parse(stdout), { bead: review, name, head, report: comment, kind: 'question', body: 'Can this be accepted?', notes });
  else assert.equal(stdout, `event=report kind=question head=${head}\n\nCan this be accepted?\n\nReview notes:\n${notes}`);
});

test('exact reviewer result reads and acknowledges distinct reports across linked rounds', async () => {
  const f = setup(testContext());
  const sendReport = async (round: { readonly name: string; readonly review: string; readonly head: string; readonly address: string }, body: string, notes: string) => {
    f.bd(['update', round.review, '--notes', notes]);
    const { comment } = JSON.parse((await f.run(['agent', 'report', '--kind', 'done', '--head', round.head, '--file', f.input(body), '--json'],
      { HC_TERMINAL_ID: round.address, BEADS_ACTOR: round.name })).stdout);
    f.bd(['update', round.review, '--notes', 'Edited after sending']);
    return { bead: round.review, name: round.name, head: round.head, report: comment, kind: 'done', body, notes };
  };
  const first = JSON.parse((await f.start()).stdout);
  const original = await sendReport(first, 'Original evidence', 'Fix the locale key.');
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const next = JSON.parse((await f.run(['agent', 'round', '--json', first.name, '--target', head], f.env)).stdout);
  const repaired = await sendReport(next, 'Repair evidence', 'The locale key is fixed.');

  for (const sent of [original, repaired]) {
    const pointer = (await f.run(['inbox','wait'])).stdout;
    assert.equal(pointer, `task=${sent.bead} agent=${first.name} report=${sent.report} kind=done\n`);
    const { stdout } = await f.run(['agent', 'result', first.name, '--report', sent.report, '--json']);
    assert.deepEqual(JSON.parse(stdout), sent);
    await f.run(['task', 'ack', sent.bead, '--report', sent.report]);
    assert.deepEqual(f.history(sent.bead).filter(c => c.text.startsWith('event=acked')).map(c => [c.author, c.text]),
      [[`o-${caller}`, `event=acked report=${sent.report}`]]);
  }
});

test.each(['author', 'assignment', 'owner', 'unlinked', 'cycle'] as const)('exact reviewer result refuses an invalid prior round report: %s', async problem => {
  const f = setup(testContext());
  const { first, result } = await secondRound(f, false);
  const next = JSON.parse(result.stdout);
  const author = problem === 'author' || problem === 'cycle' ? 'r-other' : first.name;
  f.bd(['comments', 'add', first.review, `event=report kind=done head=${first.head}\n\nDo not disclose`, '--actor', author]);
  const report = f.history(first.review).at(-1);
  assert.ok(report);
  if (problem === 'assignment') f.bd(['update', first.review, '--assignee', 'r-other']);
  if (problem === 'owner') f.bd(['update', first.review, '--set-metadata', 'session=t-other']);
  if (problem === 'unlinked') f.bd(['update', next.review, '--set-metadata', 'review_previous=']);
  if (problem === 'cycle') f.bd(['update', first.review, '--set-metadata', `review_previous=${first.review}`]);

  const { stdout, stderr } = await f.run(['agent', 'result', first.name, '--report', String(report.id)], {}, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /^error=report_mismatch\b/);
  assert.doesNotMatch(stderr, /Do not disclose/);
});

test('reviewer findings do not replace an empty sent snapshot with later notes', async () => {
  const f = setup(testContext());
  const { review, name, address, head } = JSON.parse((await f.start()).stdout);
  f.bd(['update', review, '--notes', '']);
  await f.run(['agent', 'report', '--kind', 'done', '--head', head, '--file', f.input('No findings at this head.')],
    { HC_TERMINAL_ID: address, BEADS_ACTOR: name });
  f.bd(['update', review, '--notes', 'Later findings']);

  assert.equal((await f.run(['agent', 'result', name])).stdout, 'No findings at this head.');
});

test('reviewer results leave reports pending until the owner explicitly acknowledges them', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start()).stdout);
  f.bd(['update', out.review, '--notes', '## Findings\n- one']);
  f.bd(['comments', 'add', out.review, `event=report kind=done head=${out.head}`, '--actor', out.name]);
  f.bd(['comments', 'add', out.review, `event=report kind=done head=${out.head}`, '--actor', out.name]);
  const reports = f.history(out.review).filter((c) => c.text.startsWith('event=report'));
  const findings = ['agent', 'result', out.name, '--json'];
  const expected = { name: out.name, review: out.review, head: out.head, findings: '## Findings\n- one' };
  assert.deepEqual(JSON.parse((await f.run(findings)).stdout), { ...expected, reports: reports.map(report => report.id) });
  assert.deepEqual(JSON.parse((await f.run(findings)).stdout), { ...expected, reports: reports.map(report => report.id) });
  for (const report of reports) {
    assert.ok(!f.history(out.review).some(c => c.text === `event=acked report=${report.id}`));
    await f.run(['task', 'ack', out.review, '--report', report.id]);
    const acks = f.history(out.review).filter((c) => c.text === `event=acked report=${report.id}`);
    assert.equal(acks.length, 1);
    assert.equal(acks[0]?.author, `o-${caller}`);
  }
  f.bd(['comments', 'add', out.review, `event=report kind=blocked head=${out.head}`, '--actor', out.name]);
  const blocked = f.history(out.review).findLast((c) => c.text.includes('kind=blocked'));
  const wake = JSON.parse((await f.run(['agent', 'watch', out.name, '--json'])).stdout);
  assert.deepEqual([wake.bead, wake.status, wake.report], [out.review, 'blocked', blocked?.id]);
  await f.run(['agent', 'result', out.name], {}, 1);
  assert.equal(f.history(out.review).some((c) => c.text === `event=acked report=${blocked?.id}`), false);
});

for (const kind of ['question', 'failed']) {
  test(`agent watch wakes on a reviewer ${kind} report`, async () => {
    const f = setup(testContext());
    const out = JSON.parse((await f.start()).stdout);
    const launched = f.state().find(({ address }) => address === out.address);
    assert.ok(launched);
    f.save(f.worker, { ...launched, state: 'finished' });
    f.bd(['comments', 'add', out.review, `event=report kind=${kind} head=${out.head}`, '--actor', out.name]);
    const report = f.history(out.review).at(-1);
    const wake = JSON.parse((await f.run(['agent', 'watch', out.name, '--json'])).stdout);
    assert.deepEqual(wake, { name: out.name, bead: out.review, report: report?.id, status: kind });
  });
}

test('agent report accepts the seven-character prefix of the pinned review head', async () => {
  const f = setup(testContext());
  const out = JSON.parse((await f.start()).stdout);
  const head = f.git(out.worktree, 'rev-parse', 'HEAD').slice(0, 7);
  const report = await f.run(['agent', 'report', '--kind', 'done', '--head', head, '--file', f.input('No findings.'), '--json'],
    { BEADS_ACTOR: out.name, HC_TERMINAL_ID: out.address, ORCH_BEAD: out.review });
  const recorded = JSON.parse(report.stdout);
  assert.deepEqual([recorded.bead, recorded.kind, recorded.head], [out.review, 'done', head]);
});

test.each(['question', 'failed', 'blocked'])('agent result names a later reviewer %s after done', async kind => {
  const f = setup(testContext());
  const out = JSON.parse((await f.start()).stdout);
  for (const report of ['done', kind]) {
    f.bd(['comments', 'add', out.review, `event=report kind=${report} head=${out.head}\n\nEvidence`, '--actor', out.name]);
  }
  const result = await f.run(['agent', 'result', out.name], {}, 1);
  assert.ok(result.stderr.includes('kind=' + kind), result.stderr);
});

test('reviewer findings refuse a finished reviewer with no done report', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start()).stdout);
  const launched = f.state().find(({ address }) => address === out.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished' });
  assert.match((await f.run(['agent', 'result', out.name], {}, 1)).stderr, /^error=review_incomplete message=".*cannot report/);
});

test('reviewer close removes only its terminal and detached checkout, never the worker checkout or branch', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start()).stdout);
  await f.run(['agent', 'close', out.name]);
  assert.equal(f.show(out.review).status, 'closed');
  assert.ok(!existsSync(out.worktree));
  assert.deepEqual(f.state().map(({ address }) => address), [caller, f.worker.address]);
  assert.ok(existsSync(f.wt));
  assert.ok(f.git(f.repo, 'rev-parse', '--verify', 'refs/heads/feature'));
  assert.match(f.history(out.review).at(-1)?.text ?? '', /^event=reaped stopped=browser,reviewer,worktree$/);
});

test('a closed reviewer resumes its saved session in a recreated checkout on the next round', async () => {
  const f = setup(testContext());
  const first = JSON.parse((await f.start(['--harness', 'pi', '--model', 'openai/gpt-6'])).stdout);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, labels: { ...launched.labels, resume: 'pi --session review-session' } });
  await f.run(['agent', 'close', first.name]);
  assert.deepEqual([f.show(first.review).metadata.resume_kind, f.show(first.review).metadata.resume_session], ['pi', 'review-session']);
  assert.ok(!existsSync(first.worktree));
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const next = JSON.parse((await f.run(['agent', 'round', '--json', first.name, '--target', head], f.env)).stdout);
  assert.deepEqual(f.calls('run').at(-1)?.slice(-6, -1), ['pi', '--session', 'review-session', '--model', 'openai/gpt-6']);
  assert.equal(f.git(first.worktree, 'rev-parse', 'HEAD'), head);
  const bead = f.show(next.review);
  assert.deepEqual([bead.status, bead.assignee, bead.metadata.review_from, bead.metadata.review_previous, bead.metadata.resume_session],
    ['in_progress', first.name, f.git(f.wt, 'rev-parse', first.head + '^{tree}'), first.review, undefined]);
  assert.notEqual(f.show(bead.metadata.scoped_epic).status, 'closed');
});

test('a reviewer closed without a session label warns and its next round starts fresh', async () => {
  const f = setup(testContext());
  const first = JSON.parse((await f.start(['--harness', 'pi', '--model', 'openai/gpt-6'])).stdout);
  assert.match((await f.run(['agent', 'close', first.name])).stderr, /has no resumable session/);
  const ask = await f.run(['agent', 'send', first.name, '--file', f.input('Why?')], {}, 1);
  assert.match(ask.stderr, /resume_session_missing/);
  assert.ok(!existsSync(first.worktree));
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const out = await f.run(['agent', 'round', first.name, '--target', f.git(f.wt, 'rev-parse', 'HEAD')], f.env);
  assert.match(out.stderr, /starting a fresh reviewer/);
  assert.ok(!f.calls('run').at(-1)?.includes('--session'));
});

test('reviewer findings return all seven blockers across headings verbatim', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start()).stdout);
  const notes = [
    '## Findings', '## Code Review Summary', '',
    '### Correctness', '- B1 [BLOCKER] stale cache', '- B2 [BLOCKER] duplicate writes', '- B3 [BLOCKER] missing rollback', '',
    '### Compatibility', '- B4 [BLOCKER] drops existing values', '- B5 [BLOCKER] rejects empty input', '',
    '## Coverage', '- B6 [BLOCKER] no timeout case', '- B7 [BLOCKER] no restart case', '',
  ].join('\n');
  f.bd(['update', out.review, '--notes', notes]);
  reportDone(f, out, 'The full findings are in the notes.');
  assert.equal((await f.run(['agent', 'result', out.name])).stdout, notes);
});

test('reviewer findings use the done report body verbatim when notes are blank', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start()).stdout);
  f.bd(['update', out.review, '--notes', ' \n ']);
  const body = '## Summary\n\n- Fix duplicate records.\n  Follow-up detail.';
  reportDone(f, out, body);
  assert.equal((await f.run(['agent', 'result', out.name])).stdout, body);
});

test('reviewer findings refuse when both notes and the done report body are empty', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const out = JSON.parse((await f.start()).stdout);
  reportDone(f, out);
  const result = await f.run(['agent', 'result', out.name], {}, 1);
  assert.match(result.stderr, /^error=review_incomplete message="no findings recorded/);
  assert.equal(result.stdout, '');
});

test('failed reviewer round rolls back round bead and closes an empty mode-off epic', async () => {
  const ctx = testContext();
  const f = modeOffSetup(ctx);
  const first = JSON.parse((await f.startReview()).stdout);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished', labels: { ...launched.labels, resume: '' } });
  const out = await f.run(['agent', 'round', first.name, '--target', first.head], { ...f.env, AGENT_FAULT: 'missing-program' }, 7);
  assert.match(out.stderr, /not_installed/);
  assert.equal(f.show(f.epic).status, 'closed');
});

test('a mode-off review survives compaction and closed questions without authorizing another round', async () => {
  const f = modeOffSetup(testContext());
  const first = JSON.parse((await f.startReview()).stdout);
  const launched = f.state().find(t => t.address === first.address);
  assert.ok(launched);
  const context = (await f.run(['epic', 'context'])).stdout;
  assert.ok(context.includes(first.review) && context.includes('orch task show'));
  const record = JSON.parse((await f.run(['task', 'show', first.review, '--json'])).stdout);
  assert.match(record.design, /Review the plan/);
  assert.equal(record.metadata.review_head, first.head);
  reportDone(f, first, 'Missing rollback.');
  const resume = 'codex resume review-session';
  f.save(f.worker, { ...launched, labels: { ...launched.labels, resume } });
  await f.run(['agent', 'close', first.name]);
  const ask = ['agent', 'send', first.name, '--file', f.input('Why did this block?')];
  mkdirSync(first.worktree);
  assert.match((await f.run(ask, {}, 1)).stderr, /worktree_mismatch/);
  rmdirSync(first.worktree);
  for (let n = 0; n < 2; n++) {
    assert.match((await f.run(ask)).stderr, /without write authority/);
    const term = f.state().find(t => t.name === first.name);
    assert.ok(term && term.argv.includes('review-session'));
    assert.equal(term.labels['orch-role'], 'reviewer');
    const env = { BEADS_ACTOR: first.name, ORCH_BEAD: first.review, HC_TERMINAL_ID: term.address };
    const fallback = (await f.run(['agent', 'context'], env)).stdout;
    assert.match(fallback, /fallback .*read-only[\s\S]*Why did this block/);
    assert.equal(f.show(first.review).status, 'closed');
    assert.equal(f.show(f.epic).status, 'closed');
    await f.run(ask);
    assert.equal((await f.run(['agent', 'result', first.name])).stdout, 'Missing rollback.');
    assert.match((await f.run(['agent', 'round', first.name, '--target', first.head], f.env, 1)).stderr, /review_conversation_open/);
    f.save(f.worker, { ...term, state: 'finished', labels: { ...term.labels, resume } });
    const moved = first.worktree + '-old';
    renameSync(first.worktree, moved);
    mkdirSync(first.worktree);
    assert.match((await f.run(['agent', 'revive', term.address], {}, 1)).stderr, /worktree_mismatch/);
    assert.match((await f.run(ask, {}, 1)).stderr, /worktree_mismatch/);
    rmdirSync(first.worktree);
    renameSync(moved, first.worktree);
    await f.run(['agent', 'close', first.name]);
    assert.equal(existsSync(first.worktree), false);
  }
  const next = JSON.parse((await f.run(['agent', 'round', '--json', first.name, '--target', first.head], f.env)).stdout);
  assert.equal(f.show(next.review).metadata.round, 2);
});

test('a failed conversation round never certifies cleanup of a retained checkout', async () => {
  const f = modeOffSetup(testContext());
  f.bd(['close', f.epic]);
  const env = { PI_SESSION_ID: 'scope' };
  await f.run(['mode', 'on'], env);
  const first = JSON.parse((await f.runIn(f.repo, ['agent', 'start', 'reviewer', '--json', '--target', f.git(f.repo,'rev-parse','main'),
    '--file', f.input('Review work.'), '--author','claude', ...f.codex], env)).stdout);
  const launched = f.state().find(t => t.address === first.address);
  assert.ok(launched);
  f.save({ ...launched, state: 'finished', labels: { ...launched.labels, resume: '' } });
  const out = await f.run(['agent','round',first.name,'--target',first.head], { ...env, AGENT_FAULT: 'missing-program' }, 7);
  assert.match(out.stderr, /review cleanup unconfirmed/);
  assert.ok(existsSync(first.worktree));
  const epic = f.show(first.review).metadata.scoped_epic;
  assert.equal(f.show(epic).status, 'open');
  const rounds = JSON.parse(f.bd(['list','--all','--metadata-field','scoped_epic='+epic,'--json']));
  assert.equal(rounds.length, 2);
  for (const row of rounds) assert.equal(f.history(row.id).some(e => e.text.startsWith('event=reaped')), false);
});

test('Claude aliases respect scope, author policy and explicit effort', async () => {
  const f = setup(testContext());
  const dir = join(f.dir, 'home', 'orch');
  mkdirSync(dir);
  writeFileSync(join(dir, 'config.toml'), `
[claude]
harness = "claude"
model = "claude-opus-5-6"
effort = "medium"
[claude.review.main]
model = "claude-sonnet-5-6"
effort = "high"
[gemini]
harness = "agy"
model = "gemini-4-neon"
enabled = false
[review.visual]
order = ["gemini", "claude"]
allow_author = true
optional = true
`);
  const text = (await f.run(['config', 'show'])).stdout;
  assert.equal(text, readFileSync(join(dir, 'config.toml'), 'utf8'));
  const cfg = JSON.parse((await f.run(['config', 'show', '--json'])).stdout);
  assert.deepEqual(cfg.review.visual.order, ['gemini','claude']);
  const start = ['agent','start','reviewer','--task',f.task];
  assert.match((await f.run([...start,'--model','gemini'],f.env,1)).stderr, /alias_disabled/);
  assert.match((await f.run([...start,'--model','claude'],f.env,1)).stderr, /same_family/);
  assert.equal(f.calls('run').length, 0);
  await f.run([...start,'--model','claude','--scope','visual'],f.env);
  assert.deepEqual(f.calls('run').at(-1)!.slice(-6,-1), ['claude','--model','claude-opus-5-6','--effort','medium']);
  await f.run([...start,'--model','claude','--scope','api','--confirm-same-model-family','--effort','low'],f.env);
  assert.deepEqual(f.calls('run').at(-1)!.slice(-6,-1), ['claude','--model','claude-sonnet-5-6','--effort','low']);
});
