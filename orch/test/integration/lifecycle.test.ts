import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { actor, agentHarness, caller } from '../fixtures/agent.ts';
import { setupSettlement, url } from '../fixtures/settle-github.ts';

async function permission() {
  const f = await setupSettlement(agentHarness(testContext()), { pr: false });
  const terminal = f.state().find(t => t.name === f.name);
  assert.ok(terminal);
  const worker = { HC_TERMINAL_ID: terminal.address, BEADS_ACTOR: f.name };
  const report = (kind: string, status = 0, { flags = [], head = f.tip, body = 'evidence' }: { flags?: string[]; head?: string; body?: string } = {}) =>
    f.run(['agent', 'report', '--kind', kind, '--head', head, '--file', f.input(body), ...flags], worker, status);
  const settle = (status = 0, flags: string[] = []) => f.run(['task', 'settle', f.bead, ...flags], {}, status);
  const mode = (value: string, words: string) => f.run(['task', 'mode', f.bead, value, '--file', f.input(words)]);
  await mode('manual', 'Keep it local');
  return { ...f, worker, report, settle, mode };
}

test('permission follows the same commit from manual to watch to auto with release excluded', async () => {
  const f = await permission();
  const flags = ['--pr', url];
  await f.report('ready-local');
  await f.report('pushed', 1);
  await f.report('pr-opened', 1, { flags });
  await f.settle(1);
  await f.mode('watch', 'Open a PR');
  await f.report('pushed');
  await f.report('pr-opened', 0, { flags });
  await f.settle(1);
  await f.mode('auto', 'Merge it, do not release');
  assert.match((await f.run(['agent', 'context'], f.worker)).stdout, /Merge it, do not release/);
  f.squash();
  await f.settle(1);
  await f.settle(1, ['--file', f.input('  ')]);
  await f.settle(0, ['--file', f.input('User: do not release')]);
  assert.equal(f.status(), 'closed');
});

test('permission unlanded requires a reason, retains the branch and releases a dependent', async () => {
  const f = await permission();
  const next = f.bd(['create', 'Dependent', '--parent', f.epic, '--silent']).trim();
  f.bd(['dep', 'add', next, f.bead]);
  const ready = async () => (await f.run(['task', 'ls', '--ready'])).stdout.includes(next);
  await f.report('ready-local');
  await f.settle(1, ['--unlanded']);
  assert.equal(await ready(), false);
  await f.settle(0, ['--unlanded', '--file', f.input('That is all; release dependent')]);
  assert.equal(await ready(), true);
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), f.tip);
});

test('permission planned done at push and PR limits checks no later step', async () => {
  const f = await permission();
  await f.mode('watch', 'Push only');
  f.bd(['update', f.bead, '--set-metadata', 'review_plan=' + JSON.stringify({ harness: 'codex', model: 'gpt-6', scopes: ['api'], rounds: 2, focus: 'Inspect' })]);
  await f.report('done');
  await f.mode('watch', 'Open the PR, do not wait for checks');
  Object.assign(f.prState, { isDraft: true }); f.host.save();
  await f.report('done', 0, { flags: ['--pr', url] });
});

test('permission unlanded refuses closed PRs but ignores replacements and accepts an open PR', async () => {
  const f = await permission();
  await f.mode('watch', 'Only open the PR');
  await f.report('pr-opened', 0, { flags: ['--pr', url] });
  f.prState.state = 'CLOSED'; f.host.save();
  const reason = ['--unlanded', '--file', f.input('Only open the PR')];
  await f.settle(1, reason);
  const replacement = url.replace(/7$/, '8');
  f.host.db.prs[replacement] = { ...f.prState, url: replacement, state: 'OPEN' }; f.host.save();
  await f.report('pr-opened', 0, { flags: ['--pr', replacement, '--replaces', url] });
  await f.settle(0, reason);
  assert.ok(f.upstream('feature'));
});

test('manual done checks clean HEAD; question, failed and blocked remain reports', async () => {
  const f = await permission();
  assert.match((await f.run(['agent', 'context'], f.worker)).stdout, /task mode: manual/);
  for (const kind of ['question', 'failed', 'blocked']) {
    await f.report(kind);
    const last = f.history(f.bead).at(-1);
    assert.ok(last);
    assert.match(last.text, new RegExp('kind=' + kind));
  }
  assert.match((await f.report('done', 1, { head: 'abcdef1' })).stderr, /HEAD/);
  writeFileSync(join(f.wt, 'extra'), 'dirty');
  assert.match((await f.report('done', 1)).stderr, /clean/);
  rmSync(join(f.wt, 'extra'));
  await f.report('done');
  await f.settle(1);
  assert.ok(existsSync(f.wt));
});

test('unreadable PR holds both merged and unlanded settlement', async () => {
  const f = await permission();
  await f.mode('watch', 'Only open a PR');
  await f.report('pr-opened', 0, { flags: ['--pr', url] });
  delete f.host.db.prs[url]; f.host.save();
  await f.settle(3);
  await f.settle(3, ['--unlanded', '--file', f.input('Only open a PR')]);
  assert.equal(f.status(), 'in_progress');
});

test('settle closes the worker-claimed task after a squash merge and cleans up worktree, local and remote branch', async () => {
  const ctx = testContext();
  const f = await setupSettlement(agentHarness(ctx));
  assert.match((await f.run(['task', 'settle', f.bead], {}, 1)).stderr, /no verified merged PR/);
  assert.equal(f.status(), 'in_progress');
  const merged = f.squash();
  const out = await f.run(['task', 'settle', f.bead]);
  assert.match(out.stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
  const events = (JSON.parse(f.bd(['comments', f.bead, '--json'])) as { text: string }[]).map(c => c.text).join('\n');
  assert.match(events, new RegExp(`event=merged sha=${merged} merged_sha=${merged} head=${f.tip} target=main pr=${url}`));
  assert.ok(!existsSync(f.wt), 'worktree removed');
  assert.equal(f.git(f.repo, 'branch', '--list', 'feature'), '');
  assert.ok(!f.upstream('feature'), 'remote branch deleted');
  const again = await f.run(['task', 'settle', f.bead]);
  assert.match(again.stdout, /cleanup done/);
  assert.equal(f.bd(['comments', f.bead, '--json']).match(/event=settled/g)?.length, 1);
});

test.each(['watch', 'auto'])('legacy %s/pr requires the recorded target even on a stack', async mode => {
  const f = await setupSettlement(agentHarness(testContext()));
  const parent = f.create('w-parent');
  f.bd(['update', parent, '--set-metadata', 'branch=parent', '--set-metadata', 'target=main']);
  f.bd(['update', f.bead, '--set-metadata', 'target=parent', '--set-metadata', 'mode=' + mode]);
  f.git(f.repo, 'push', '-q', 'origin', 'main:parent');
  f.prState.baseRefName = 'parent';
  f.prState.state = 'MERGED';
  f.host.save();
  const args = ['task', 'settle', f.bead];
  if (mode === 'auto') {
    assert.match((await f.run(args, {}, 1)).stderr, /release_evidence_missing/);
    args.push('--file', f.input('Release verified at merge SHA'));
  }
  f.squash();
  assert.match((await f.run(args, {}, 1)).stderr, /^error=pr_merge_not_on_target /);
  assert.equal(f.status(), 'in_progress');
  f.git(f.repo, 'push', '-q', 'origin', 'main:parent');
  const result = JSON.parse((await f.run([...args, '--json'])).stdout);
  assert.equal(result.merged[0].target, 'parent');
  assert.deepEqual(result.cleanup.pending, []);
  assert.equal(f.status(), 'closed');
  assert.ok(!existsSync(f.wt) && f.upstream('parent'));
});

test('settle rejects a merge with a different PR base', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  f.prState.baseRefName = 'parent';
  f.squash();
  const args = ['task', 'settle', f.bead];
  assert.match((await f.run(args, {}, 1)).stderr, /pr_target_mismatch/);
  assert.equal(f.status(), 'in_progress');
});

test('settle dry-run proves the merge and plans cleanup without closing or changing resources', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  const merged = f.squash();
  const tree = f.git(f.repo, 'rev-parse', 'HEAD^{tree}');
  const fresh = f.git(f.host.remote, 'commit-tree', tree, '-p', merged, '-m', 'uncached authoritative tip');
  f.git(f.host.remote, 'update-ref', 'refs/heads/main', fresh, merged);
  const snapshot = () => ({
    bead: f.bd(['show', f.bead, '--json']), comments: f.history(f.bead), terminals: f.state(),
    local: f.git(f.repo, 'show-ref'), upstream: f.git(f.host.remote, 'show-ref'),
    objects: f.git(f.repo, 'cat-file', '--batch-check', '--batch-all-objects'),
    worktrees: f.git(f.repo, 'worktree', 'list', '--porcelain'),
  });
  const before = snapshot();
  assert.ok(!before.objects.includes(fresh));
  const args = ['task', 'settle', f.bead, '--dry-run'];
  const { stdout } = await f.run(args);
  assert.match(stdout, new RegExp(`verified merge ${merged} in main`));
  assert.match(stdout, new RegExp(`would close ${f.bead}`));
  assert.match(stdout, /would comment on .*event=merged/);
  assert.match(stdout, /^would remove worktree .+$/m);
  assert.match(stdout, /dry run: no changes\n$/);
  const json = await f.run([...args, '--json']);
  assert.deepEqual(JSON.parse(json.stdout), {
    task: f.bead, result: 'succeeded', dry_run: true,
    merged: [{ pr: url, merge_sha: merged, head: f.tip, target: 'main', in_target: true }],
    closed: [f.bead], cleanup: { done: [], planned: ['remote-branch', 'browser', 'worker', 'branch', 'worktree'], pending: [] }, next: null,
  });
  assert.equal(f.status(), 'in_progress');
  assert.deepEqual(snapshot(), before);
  assert.ok(existsSync(f.wt));
  assert.equal(f.calls('close', 'agent-browser').length, 0);
});

test('settle and reap use the authoritative slash-named landing branch', async () => {
  const ctx = testContext();
  const f = await setupSettlement(agentHarness(ctx)), target = 'release/train%2Fnext';
  f.bd(['update', f.bead, '--set-metadata', `target=${target}`]);
  f.git(f.repo, 'switch', '-qc', target);
  f.git(f.repo, 'merge', '-q', '--squash', 'feature');
  f.git(f.repo, 'commit', '-qm', 'merge for the release train');
  f.git(f.repo, 'push', '-q', 'origin', target);
  Object.assign(f.prState, { state: 'MERGED', baseRefName: target, mergeCommit: { oid: f.git(f.repo, 'rev-parse', 'HEAD') } });
  f.host.save();
  const out = await f.run(['task', 'settle', f.bead]);
  assert.match(out.stdout, /cleanup done/);
  assert.ok(!existsSync(f.wt) && !f.upstream('feature') && f.upstream(target));
});

test('settle refuses a task of another session', async () => {
  const ctx = testContext();
  const f = await setupSettlement(agentHarness(ctx));
  const epic = f.bd(['create', 'Other session', '--silent', '--type', 'epic', '--metadata', JSON.stringify({ session: 't-elsewhere' })]).trim();
  const foreign = f.bd(['create', 'Foreign task', '--silent', '--parent', epic]).trim();
  const out = await f.run(['task', 'settle', foreign], {}, 1);
  assert.match(out.stderr, /^error=task_not_in_session message="[^\n]*not a task of this terminal's session/);
});

test('a succeeded local task without a PR closes but keeps its worktree and branch as the deliverable', async () => {
  const ctx = testContext();
  const f = await setupSettlement(agentHarness(ctx), { pr: false });
  f.bd(['update', f.bead, '--set-metadata', 'delivery=none']);
  const out = await f.run(['task', 'settle', f.bead, '--unlanded', '--file', f.input('Local only')]);
  assert.match(out.stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
  assert.ok(existsSync(f.wt) && f.git(f.repo, 'branch', '--list', 'feature') !== '' && f.upstream('feature'));
});

test('settle verifies the source, canonical PR and configured target before closing', async () => {
  const ctx = testContext();
  const f=await setupSettlement(agentHarness(ctx)); f.squash(); const args=['task','settle',f.bead];
  f.bd(['update',f.bead,'--set-metadata','prs=["https://github.com/other/target/pull/7"]']);
  assert.match((await f.run(args,{},1)).stderr,/not authorized/);
  f.bd(['update',f.bead,'--unset-metadata','prs','--set-metadata','target=release']);
  f.git(f.repo, 'push', '-q', 'origin', 'HEAD^:refs/heads/release');
  assert.match((await f.run(args,{},1)).stderr,/^error=pr_target_mismatch /);
  f.prState.url=url.replace('pull/7','pull/8'); f.host.save();
  assert.match((await f.run(args,{},1)).stderr,/no verified merged PR/);
  assert.equal(f.status(),'in_progress');
});

test('published settlement refuses without a recorded landing target', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  f.squash();
  f.bd(['update', f.bead, '--unset-metadata', 'target']);
  const out = await f.run(['task', 'settle', f.bead], {}, 1);
  assert.match(out.stderr, /^error=pr_target_missing /);
  assert.equal(f.status(), 'in_progress');
});

test('settle proves every active split PR, excludes replaced reports and ignores outsiders', async () =>{
  const ctx = testContext();
  const f=await setupSettlement(agentHarness(ctx)); f.squash(); const args=['task','settle',f.bead];
  const split=url.replace('/7','/8'), old=url.replace('/7','/6');
  const previous = f.bd(['create','Previous session','--silent','--type','epic','--metadata','{"session":"t-earlier"}']);
  f.bd(['update',f.bead,'--parent',previous]);
  f.bd(['comments','add',f.bead,'event=dispatched agent=w-earlier','--actor','o-t-earlier']);
  f.bd(['comments','add',f.bead,'event=dispatched agent=w-outsider','--actor','w-earlier']);
  for(const [who,fields] of [['w-earlier',`pr=${old}`],['w-earlier',`pr=${split} replaces=${old}`],['w-outsider',`replaces=${split}`]] as const) f.bd(['comments','add',f.bead,`event=report kind=pr-opened ${fields}`,'--actor',who]);
  f.bd(['update',f.bead,'--parent',f.epic,'--set-metadata',`prs=${JSON.stringify([url,split])}`]);
  f.host.db.prs[split]={...f.prState,url:split,state:'OPEN'}; f.host.save();
  assert.match((await f.run(args,{},1)).stderr,/no verified merged PR/);
  assert.ok(!f.history(f.bead).some(e=>e.text.startsWith('event=merged')));
  f.host.db.prs[split].state='MERGED';f.host.save(); await f.run(args);
  assert.equal(f.history(f.bead).filter(e=>e.text.startsWith('event=merged')).length,2);
});

test('reports keep the current PRs on the task through replacement, return, splits and a new worker', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  const [second, third] = [url.replace('/7', '/8'), url.replace('/7', '/9')] as const;
  const current = (): string[] => JSON.parse(f.bd(['show', f.bead, '--json']))[0].metadata.prs;
  const report = (name: string, flags: readonly string[], status = 0) => f.run(['agent', 'report', '--kind', 'pr-opened', '--head', f.tip, '--file', f.input('opened'), ...flags],
    { HC_TERMINAL_ID: `addr-${name}`, BEADS_ACTOR: name, ORCH_BEAD: f.bead }, status);
  assert.deepEqual(current(), [url]);
  await report(f.name, ['--pr', second, '--replaces', url]);
  assert.deepEqual(current(), [second]);
  await report(f.name, ['--pr', second, '--replaces', url]);
  assert.deepEqual(current(), [second]);
  await report(f.name, ['--pr', url, '--replaces', second]);
  assert.deepEqual(current(), [url]);
  await report(f.name, ['--pr', second]);
  assert.deepEqual(current(), [url, second]);

  f.save(f.terminal('w-next', f.bead));
  f.bd(['update', f.bead, '--assignee', 'w-next', '--actor', f.name]);
  f.bd(['comments', 'add', f.bead, 'event=dispatched agent=w-next terminal=addr-w-next kind=pi result=working', '--actor', actor]);
  await report('w-next', ['--pr', third, '--replaces', url]);
  assert.deepEqual(current(), [second, third]);
  assert.match((await report('w-next', ['--pr', third, '--replaces', url.replace('/7', '/99')], 1)).stderr, /^error=replacement_pr_unknown /);
  assert.deepEqual(current(), [second, third]);
});

test('a task without recorded PRs takes them from its log until the next PR report', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  const split = url.replace('/7', '/8');
  f.bd(['update', f.bead, '--unset-metadata', 'prs']);
  await f.run(['agent', 'report', '--kind', 'pr-opened', '--head', f.tip, '--pr', split, '--file', f.input('split')],
    { HC_TERMINAL_ID: `addr-${f.name}`, BEADS_ACTOR: f.name, ORCH_BEAD: f.bead });
  assert.deepEqual(JSON.parse(f.bd(['show', f.bead, '--json']))[0].metadata.prs, [url, split]);
});

test.each([true, false])('settle unlanded=%s refuses a recorded PR no worker reported', async unlanded => {
  const f = await setupSettlement(agentHarness(testContext()));
  f.squash();
  const unreported = url.replace('/7', '/8');
  f.host.db.prs[unreported] = { ...f.prState, url: unreported }; f.host.save();
  f.bd(['update', f.bead, '--set-metadata', `prs=${JSON.stringify([url, unreported])}`]);
  const out = await f.run(['task', 'settle', f.bead, ...(unlanded ? ['--unlanded', '--file', f.input('retain branch')] : [])], {}, 1);
  assert.match(out.stderr, /no worker of .* reported .*pull\/8/);
  assert.equal(f.status(), 'in_progress');
});

test('settle refuses published work without a PR', async () =>{
  const ctx = testContext();
  const f=await setupSettlement(agentHarness(ctx),{pr:false}); f.bd(['comments','add',f.bead,`event=report kind=pushed head=${f.tip}`,'--actor',f.name]);
  assert.match((await f.run(['task','settle',f.bead],{},1)).stderr,/^error=published_pr_missing message="published work has no recorded PR/);
  assert.equal(f.status(),'in_progress');
});

test('settle pins the GitHub tip despite a rewritten transport, refuses replace-object ancestry and fetches a new tip', async () =>{
  const ctx = testContext();
  const f=await setupSettlement(agentHarness(ctx)), sha=f.squash(), args=['task','settle',f.bead];
  f.git(f.repo,'config',`url.${f.host.remote}.insteadOf`,f.host.source);
  const tree=f.git(f.repo,'rev-parse','HEAD^{tree}');
  const orphan=f.git(f.repo,'commit-tree',tree,'-m','unrelated authoritative tip');
  f.git(f.repo,'push','origin',`${orphan}:refs/heads/side`);
  f.git(f.repo,'replace',orphan,f.git(f.repo,'commit-tree',tree,'-p',sha,'-m','forged parent'));
  f.git(f.repo,'merge-base','--is-ancestor',sha,orphan); // would pass if local replacements were trusted
  f.host.db.tip=orphan;f.host.save();
  assert.match((await f.run(args,{},1)).stderr,/not on GitHub/); assert.equal(f.status(),'in_progress');
  f.host.db.tip='a'.repeat(40); f.host.save();
  assert.match((await f.run(args,{},3)).stderr,/not our ref|couldn't find remote ref/); assert.equal(f.status(),'in_progress');
  // Merge exists locally. The newer authoritative tip exists only in the transport's object store,
  // not at the advertised main ref. Fetching main, or skipping fetch on a merge cache hit, cannot work.
  f.host.db.tip=f.git(f.host.remote,'commit-tree',tree,'-p',sha,'-m','fresh authoritative tip'); f.host.save();
  assert.equal(f.git(f.repo,'cat-file','--batch-check', '--batch-all-objects').includes(f.host.db.tip),false);
  const out=await f.run(args); assert.equal(f.status(),'closed');
  assert.match(out.stdout,/cleanup pending:.*\nworker: origin push destination/); // transport rewrite cannot authorize deleting a different repository's refs
  assert.equal(f.git(f.repo,'cat-file','-t',f.host.db.tip),'commit');
});

test('settle cleanup tolerates a remote branch the host already deleted', async () => {
  const ctx = testContext();
  const f = await setupSettlement(agentHarness(ctx));
  f.squash();
  f.git(f.repo, 'push', '-q', 'origin', ':refs/heads/feature');
  const out = await f.run(['task', 'settle', f.bead]);
  assert.match(out.stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
  assert.ok(!existsSync(f.wt));
});

test('cancel closes the review and releases the worker but retains delivery assets', async () =>{
  const ctx = testContext();
  const f=await setupSettlement(agentHarness(ctx)), worktree=join(f.dir,'detached-review');
  f.git(f.repo,'worktree','add','--detach',worktree,f.tip);
  const review=f.bd(['create','Review','--silent','--parent',f.epic,'--metadata',JSON.stringify({session:caller,review_agent:'r-review',review_task:f.bead,review_head:f.tip,repo:f.repo,worktree})]);
  f.bd(['update',review,'--claim','--actor','r-review']);
  const { stdout } = await f.run(['task','cancel',f.bead,'--file',f.input('User stopped work'),'--json']);
  assert.deepEqual(JSON.parse(stdout), { task: f.bead, ending: 'canceled', broken_dependencies: [],
    kept: { worktree: f.wt, branch: 'feature', prs: [url] }, ticket: null });
  assert.ok(f.upstream('feature') && !f.state().some(t => t.name === f.name));
  assert.equal(JSON.parse(f.bd(['show',review,'--json']))[0].status,'closed');
  assert.ok(!existsSync(worktree) && existsSync(f.wt)); assert.equal(f.status(),'closed');
});

test('replacing a started task retains the branch and PR and closes its completed batch', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  const batch = f.bd(['create', 'Batch', '--parent', f.epic, '--silent', '--metadata', '{"batch":true}']);
  f.bd(['dep', 'remove', f.bead, f.epic]);
  f.bd(['dep', 'add', f.bead, batch, '--type', 'parent-child']);
  const next = f.bd(['create', 'New approach', '--parent', f.epic, '--silent']);
  const replace = ['task', 'cancel', f.bead, '--replaced-by', next, '--json'];
  await f.run([...replace, '--replaced-by', f.bead], {}, 1);
  assert.equal(f.status(), 'in_progress');
  const result = JSON.parse((await f.run(replace)).stdout);
  assert.equal(result.ending, 'replaced');
  assert.deepEqual(result.kept, { worktree: f.wt, branch: 'feature', prs: [url] });
  assert.ok(existsSync(f.wt) && f.upstream('feature') && !f.state().some(t => t.name === f.name));
  assert.equal(JSON.parse(f.bd(['show', batch, '--json']))[0].status, 'closed');
  assert.deepEqual(JSON.parse((await f.run(replace)).stdout), result);
});

for (const state of ['removed', 'detached']) test(`cancel releases the bound agent after a post-close interruption with a ${state} checkout`, async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  if (state === 'removed') f.git(f.repo, 'worktree', 'remove', f.wt);
  else f.git(f.wt, 'checkout', '-q', '--detach');
  const args = ['task', 'cancel', f.bead, '--file', f.input('Stop'), '--json'];
  const worker = f.terminal(f.name, f.bead);
  f.save({ ...worker, argv: ['env', 'ORCH_BEAD=other-1', 'pi'] });
  await f.run(args, {}, 3);
  assert.equal(f.status(), 'closed');
  assert.ok(f.state().some(t => t.name === f.name));
  f.save(worker);
  const result = await f.run(args, { AGENT_COMPOSE: state === 'removed' ? f.repo : f.wt });
  assert.equal(JSON.parse(result.stdout).ending, 'canceled');
  assert.equal(JSON.parse(f.bd(['show', f.bead, '--json']))[0].metadata.cleanup_pending, undefined);
  assert.equal(f.calls('ps', 'docker').length, 0);
  assert.ok(!f.state().some(t => t.name === f.name));
  assert.equal(existsSync(f.wt), state === 'detached');
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), f.tip);
});

test('cancel rejects open children, conflicting edges and changed replacements before writing', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  const child = f.bd(['create', 'Child', '--parent', f.bead, '--silent']);
  const next = f.bd(['create', 'Next', '--parent', f.epic, '--silent']);
  const other = f.bd(['create', 'Other', '--parent', f.epic, '--silent']);
  const args = ['task', 'cancel', f.bead, '--replaced-by', next];
  const unchanged = async (flags: string[], code: string) => {
    const snapshot = () => [f.bd(['show', f.bead, '--json']), f.history(f.bead), f.state()];
    const before = snapshot();
    assert.ok((await f.run(flags, {}, 1)).stderr.includes(code));
    assert.deepEqual(snapshot(), before);
  };
  await unchanged(['task', 'cancel', f.bead, '--file', f.input('Drop')], 'open_children');
  f.bd(['close', child]);
  f.bd(['dep', 'add', f.bead, other]);
  await unchanged([...args, '--replaced-by', other], 'dependency_conflict');
  await f.run(args);
  await unchanged([...args, '--replaced-by', other], 'replacement_mismatch');
});

test('settle on a review bead names orch agent close', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  const review = f.bd(['create', 'Review', '--silent', '--metadata', JSON.stringify({ session: caller, review_agent: 'r-review', review_head: f.tip, repo: f.repo, worktree: f.repo })]);
  assert.match((await f.run(['task', 'settle', review], {}, 1)).stderr, new RegExp(`^error=settle_review_bead .* next="orch agent close r-review"`));
});

test('settle dry-run plans closing a review without changing the bead, checkout, or terminal', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  const worktree = join(f.dir, 'review-preview');
  const reviewer = 'r-preview';
  f.git(f.repo, 'worktree', 'add', '--detach', worktree, f.tip);
  const review = f.bd(['create', 'Review', '--silent', '--parent', f.epic, '--metadata', JSON.stringify({
    session: caller, review_agent: reviewer, review_task: f.bead, review_head: f.tip, repo: f.repo, worktree, scoped_epic: f.epic,
  })]);
  f.bd(['update', review, '--claim', '--actor', reviewer]);
  const earlier = f.bd(['create', 'Earlier review', '--silent', '--parent', f.epic, '--metadata', JSON.stringify({
    session: caller, review_agent: 'r-earlier', review_task: f.bead, review_head: f.tip, repo: f.repo, worktree: join(f.dir, 'review-earlier'), scoped_epic: f.epic,
  })]);
  f.bd(['update', earlier, '--claim', '--actor', 'r-earlier']);
  f.save(f.terminal(f.name, f.bead), f.terminal(reviewer, review, { cwd: worktree }));
  const snapshot = () => ({
    bead: f.bd(['show', review, '--json']), comments: f.history(review), epic: f.history(f.epic), terminals: f.state(),
    worktrees: f.git(f.repo, 'worktree', 'list', '--porcelain'),
  });
  const before = snapshot();
  const { stdout } = await f.run(['task', 'settle', f.bead, '--unlanded', '--file', f.input('Local only'), '--dry-run']);
  assert.match(stdout, new RegExp(`^would close review ${review}$`, 'm'));
  assert.match(stdout, /^would stop and remove terminal r-preview /m);
  assert.match(stdout, /^would remove worktree .*review-preview$/m);
  assert.match(stdout, new RegExp(`^would close review ${earlier}$`, 'm'));
  assert.equal(stdout.match(new RegExp(`^would close epic ${f.epic} once no other review or open task remains$`, 'gm'))?.length, 1);
  assert.deepEqual(snapshot(), before);
  assert.ok(existsSync(worktree));
  assert.equal(f.calls('close', 'agent-browser').length, 0);
  assert.equal(f.calls('kill').length + f.calls('rm').length, 0);
});

test('settle dry-run checks review checkout ownership without closing the review', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  const review = f.bd(['create', 'Review', '--silent', '--parent', f.epic, '--metadata', JSON.stringify({
    session: caller, review_agent: 'r-review', review_task: f.bead, review_head: f.tip, repo: f.repo, worktree: f.wt,
  })]);
  f.bd(['update', review, '--claim', '--actor', 'r-review']);
  const before = f.bd(['show', review, '--json']);
  const { stdout } = await f.run(['task', 'settle', f.bead, '--unlanded', '--file', f.input('Local only'), '--dry-run', '--json']);
  assert.equal(JSON.parse(stdout).next, `orch task settle ${f.bead} --dry-run`);
  assert.deepEqual(JSON.parse(stdout).cleanup.pending, [{
    guard: 'shared_checkout', branch: null, step: review,
    message: `${f.wt} is on a branch, not a detached review checkout`,
  }]);
  assert.equal(f.bd(['show', review, '--json']), before);
  assert.deepEqual(f.history(review), []);
  assert.ok(existsSync(f.wt));
});

test('settle resumes cleanup for a closed review without an owner reaped receipt', async () => {
  const ctx = testContext();
  const f = await setupSettlement(agentHarness(ctx)), worktree = join(f.dir,'review-checkout'), reviewer = 'r-review';
  f.git(f.repo,'worktree','add','--detach',worktree,f.tip);
  const review = f.bd(['create','Review','--silent','--parent',f.epic,'--metadata',JSON.stringify({session:caller,review_agent:reviewer,review_task:f.bead,review_head:f.tip,repo:f.repo,worktree})]);
  f.bd(['close',review,'--actor',reviewer]);
  f.bd(['comments','add',review,'event=reaped stopped=worktree','--actor','o-elsewhere']);
  f.bd(['comments','add',review,'event=reaped-later stopped=worktree','--actor',actor]);
  const args = ['task','settle',f.bead,'--unlanded','--file',f.input('Local only')];
  f.git(f.repo,'worktree','lock',worktree);
  assert.match((await f.run(args)).stdout,/cleanup pending/);
  assert.ok(existsSync(worktree));
  f.git(f.repo,'worktree','unlock',worktree);
  assert.match((await f.run(args)).stdout,/cleanup done/);
  assert.ok(!existsSync(worktree));
  // A later assignment of this reviewer must not turn the completed cleanup into pending work.
  const next = f.bd(['create','Other task review','--silent','--parent',f.epic]);
  f.bd(['update',next,'--claim','--actor',reviewer]);
  assert.match((await f.run(args)).stdout,/cleanup done/);
  assert.equal(f.history(review).filter(e=>e.author===actor && /^event=reaped /.test(e.text)).length,1);
});

test('settle reconciles completed ref deletion after an interruption before the reaped receipt', async () =>{
  const ctx = testContext();
  const f=await setupSettlement(agentHarness(ctx)); f.squash(); const args=['task','settle',f.bead];
  f.interceptBd((argv, next) => {
    const file = argv.indexOf('--file');
    if (argv[0] === 'comments' && argv[1] === 'add' && file !== -1 && readFileSync(argv[file + 1] ?? '', 'utf8').startsWith('event=reaped')) {
      return { code: 65, stdout: '', stderr: '' };
    }
    return next();
  });
  assert.match((await f.run(args)).stdout,/cleanup pending/); assert.ok(!existsSync(f.wt) && !f.upstream('feature'));
  f.interceptBd(undefined); assert.match((await f.run(args)).stdout,/cleanup done/);
  assert.equal(f.history(f.bead).filter(e=>e.text.startsWith('event=reaped')).length,1);
});

test('settle removes a clean checkout behind a squash-merged PR head', async () => {
  const f = await setupSettlement(agentHarness(testContext()));
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'review fix');
  f.prState.headRefOid = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'push', '-q', 'origin', 'feature');
  f.squash();
  f.git(f.wt, 'switch', '--detach', '-q', f.tip);
  f.git(f.wt, 'branch', '-f', 'feature', f.tip);
  f.git(f.wt, 'switch', '-q', 'feature');
  const args = ['task', 'settle', f.bead];
  assert.match((await f.run(args)).stdout, /cleanup done/);
  assert.ok(!existsSync(f.wt) && !f.upstream('feature'));
  assert.equal(f.git(f.repo, 'branch', '--list', 'feature'), '');
});

test('dirty merged work stays intact and cleanup resumes after the settled receipt', async () =>{
  const ctx = testContext();
  const f=await setupSettlement(agentHarness(ctx)); f.squash();const file=join(f.wt,'dirty'), args=['task','settle',f.bead];
  writeFileSync(file,'not committed');
  const { stdout } = await f.run([...args, '--json']);
  assert.deepEqual(JSON.parse(stdout).cleanup.pending, [{ guard: 'uncommitted_work', branch: null, step: 'worker', message: 'refusing: uncommitted work' }]);
  assert.equal(JSON.parse(stdout).next, `orch task settle ${f.bead}`);
  assert.equal(f.status(),'closed'); assert.ok(existsSync(file) && f.upstream('feature'));
  rmSync(file);assert.match((await f.run(args)).stdout,/cleanup done/); assert.ok(!existsSync(f.wt));
  assert.equal(f.history(f.bead).filter(e=>e.text.startsWith('event=settled')).length,1);
});
