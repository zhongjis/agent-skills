import assert from 'node:assert/strict';
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { actor, agentFixture, caller } from '../fixtures/agent.ts';

import { bindFixtureCheckout, github, url } from '../fixtures/settle-github.ts';

// Acceptance test for the task lifecycle tail through the real verbs: a real bd database and real Git
// (with a squash merge), faking only the hc and GitHub edges. The fakes elsewhere once let any
// orchestrator close a worker's claim and hand-set merge metadata, which hid that this path never worked.
function setup(t: TestContext, { pr = true } = {}) {
  const f = agentFixture(t), name = 'w-topic', bead = f.create(name);
  bindFixtureCheckout(f, bead);
  const host = github(f);
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  writeFileSync(join(f.wt, 'feature.txt'), 'feature');
  f.git(f.wt, 'add', 'feature.txt'); f.git(f.wt, 'commit', '-qm', 'feature');
  const tip = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'push', '-q', 'origin', 'feature');
  f.bd(['comments', 'add', bead, `event=dispatched agent=${name} terminal=addr-${name} kind=pi result=working`, '--actor', actor]);
  const term = f.terminal(name, bead); f.save(term);
  const prState = {url,state:'OPEN',headRefOid:tip,baseRefName:'main',mergeCommit:{oid:tip}};
  host.db.prs[url] = prState; host.save();
  const report = f.input('Opened the PR; checks passed.');
  const worker = { HC_TERMINAL_ID: term.address, BEADS_ACTOR: name, ORCH_BEAD: bead };
  f.run(['worker', 'report', ...(pr ? ['--kind', 'pr-opened', '--pr', url] : ['--kind', 'done']), '--head', tip, '--file', report], worker);
  const squash = () => {
    f.git(f.repo, 'merge', '-q', '--squash', 'feature'); f.git(f.repo, 'commit', '-qm', 'feature (#7)');
    const sha = f.git(f.repo, 'rev-parse', 'HEAD'); f.git(f.repo, 'push', '-q', 'origin', 'main');
    Object.assign(prState, { state: 'MERGED', mergeCommit:{oid:sha} }); host.save();
    return sha;
  };
  const status = () => (JSON.parse(f.bd(['show', bead, '--json'])) as { status: string }[])[0]?.status;
  const upstream = (branch: string) => f.git(f.repo, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`).length > 0;
  return { ...f, host, prState, name, bead, tip, squash, status, upstream };
}

test('offline v3 lifecycle dispatches a Linear bug, reviews it, waits on its PR and settles', t => {
  const f = agentFixture(t), host = github(f);
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
  f.run(['session', 'init', 'delivery', '--mode', '--auto']);
  const bead = f.bd(['create', 'Fix fixture', '--silent', '--type', 'bug', '--parent', f.epic,
    '--external-ref', 'https://linear.app/fixture/issue/DEMO-9', '--metadata', '{"key":"demo-9"}']);
  f.interposeBd(`if (args[0] === 'linear' && args[1] === 'pull' && args[2] === 'DEMO-9') console.log('{"stats":{"skipped":0}}');
else process.stdout.write(bd(...args));`);
  assert.equal(f.run(['task', 'ready', '--epic', f.epic]).stdout.trim(), bead);
  const { address, branch, name, worktree } = JSON.parse(f.run(['worker', 'start', bead, '--base', 'main']).stdout);
  const worker = f.state().find(term => term.address === address);
  assert.ok(worker);
  f.save({ ...worker, status: { state: 'idle', app: 'pi' } });
  writeFileSync(join(worktree, 'fix.txt'), 'fixed');
  f.git(worktree, 'add', 'fix.txt'); f.git(worktree, 'commit', '-qm', 'fix');
  const head = f.git(worktree, 'rev-parse', 'HEAD');
  const diff = join(f.bin, 'review-diff.sh');
  writeFileSync(diff, `#!${process.execPath}\nconst { execFileSync } = require('node:child_process');
const base = execFileSync('git', ['merge-base', 'main', ${JSON.stringify(head)}], {cwd:process.argv[2],encoding:'utf8'}).trim();
console.log(JSON.stringify({from:base,size:{level:'low',files:1}}));`, { mode: 0o755 });
  const review = JSON.parse(f.run(['reviewer', 'start', '--task', bead, '--kind', 'codex', '--not', 'claude'], { ORCH_REVIEW_DIFF: diff }).stdout);
  f.run(['worker', 'report', '--kind', 'done', '--head', head, '--file', f.input('No blockers.')], { HC_TERMINAL_ID: review.address, ORCH_BEAD: review.review, BEADS_ACTOR: review.name });
  assert.match(f.run(['reviewer', 'findings', review.review]).stdout, /No blockers/);
  f.run(['reviewer', 'close', review.review]);
  f.git(worktree, 'push', '-q', 'origin', branch);
  f.run(['worker', 'report', '--kind', 'pr-opened', '--head', head, '--pr', url, '--file', f.input('Fixture PR.')], { HC_TERMINAL_ID: address, ORCH_BEAD: bead, BEADS_ACTOR: name });
  host.db.prs[url] = { url, state: 'OPEN', baseRefName: 'main', headRefOid: head, mergeCommit: null }; host.save();
  const snapshot = JSON.parse(f.runIn(f.repo, ['pr', 'wait', bead, '--once', '--json']).stdout);
  assert.deepEqual([snapshot.status, snapshot.head_sha], ['ready', head]);
  f.git(f.repo, 'merge', '-q', '--squash', branch); f.git(f.repo, 'commit', '-qm', 'fix (#7)');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  host.db.prs[url] = { url, state: 'MERGED', baseRefName: 'main', headRefOid: head, mergeCommit: { oid: f.git(f.repo, 'rev-parse', 'HEAD') } }; host.save();
  // Observe the actual close, but present it at the same whole second as checkout creation.
  const birth = statSync(f.git(worktree, 'rev-parse', '--absolute-git-dir')).birthtimeMs;
  const closed = new Date(Math.floor(birth / 1000) * 1000).toISOString();
  f.interposeBd(`const output = bd(...args);
if (args[0] === 'show' && args[1] === ${JSON.stringify(bead)}) {
  const rows = JSON.parse(output);
  for (const row of rows) if (row.status === 'closed') row.closed_at = ${JSON.stringify(closed)};
  console.log(JSON.stringify(rows));
} else process.stdout.write(output);`);
  assert.match(f.run(['task', 'settle', bead, '--result', 'succeeded']).stdout, /cleanup done/);
  assert.equal(JSON.parse(f.bd(['show', bead, '--json']))[0].status, 'closed');
  assert.ok(!existsSync(worktree));
});

test('offline v3 lifecycle covers local-only task delivery and standalone scoped review auto-close', t => {
  const f = agentFixture(t);
  f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
  f.run(['session', 'init', 'local', '--mode', '']);
  const taskFile = f.input('# Local cleanup\n\n## Description\nTidy local docs.\n\n## Acceptance\n- Docs updated.\n\n## Design\nKeep local.\n');
  const { bead } = JSON.parse(f.run(['task', 'add', '--file', taskFile], { ORCH_EPIC: f.epic }).stdout);
  assert.ok(bead);
  const { address, name, worktree } = JSON.parse(f.run(['worker', 'start', bead, '--base', 'main']).stdout);
  const worker = f.state().find(term => term.address === address);
  assert.ok(worker);
  f.save({ ...worker, status: { state: 'idle', app: 'pi' } });
  writeFileSync(join(worktree, 'local.txt'), 'done');
  f.git(worktree, 'add', 'local.txt');
  f.git(worktree, 'commit', '-qm', 'local work');
  const head = f.git(worktree, 'rev-parse', 'HEAD');
  const diff = join(f.bin, 'review-diff.sh');
  writeFileSync(diff, `#!${process.execPath}\nconst { execFileSync } = require('node:child_process');
const base = execFileSync('git', ['merge-base', 'main', ${JSON.stringify(head)}], {cwd:process.argv[2],encoding:'utf8'}).trim();
console.log(JSON.stringify({from:base,size:{level:'low',files:1}}));`, { mode: 0o755 });
  const rev = JSON.parse(f.run(['reviewer', 'start', '--task', bead, '--kind', 'codex', '--not', 'claude'], { ORCH_REVIEW_DIFF: diff }).stdout);
  f.run(['worker', 'report', '--kind', 'done', '--head', head, '--file', f.input('Clean local branch.')], { HC_TERMINAL_ID: rev.address, ORCH_BEAD: rev.review, BEADS_ACTOR: rev.name });
  assert.match(f.run(['reviewer', 'findings', rev.review]).stdout, /Clean local branch/);
  f.run(['reviewer', 'close', rev.review]);
  assert.match(f.run(['task', 'settle', bead, '--result', 'succeeded']).stdout, /cleanup done/);
  assert.equal(JSON.parse(f.bd(['show', bead, '--json']))[0].status, 'closed');
  assert.ok(existsSync(worktree));

  // Standalone scoped review opens a scoped epic and auto-closes it when the review closes.
  f.run(['session', 'off']);
  const initOut = f.run(['session', 'init', 'review-only', '--scoped']).stdout;
  const scopedEpic = /export ORCH_EPIC=(\S+)/.exec(initOut)?.[1] ?? '';
  assert.ok(scopedEpic);
  const scopedEnv = { ORCH_EPIC: scopedEpic };
  const mainHead = f.git(f.repo, 'rev-parse', 'main');
  const standalone = JSON.parse(f.runIn(f.repo, ['reviewer', 'start', '--target', mainHead, '--brief-file', f.input('Audit main.'), '--kind', 'codex', '--not', 'claude'], scopedEnv).stdout);
  f.run(['worker', 'report', '--kind', 'done', '--head', mainHead, '--file', f.input('No findings.')], { HC_TERMINAL_ID: standalone.address, ORCH_BEAD: standalone.review, BEADS_ACTOR: standalone.name });
  assert.match(f.run(['reviewer', 'findings', standalone.review], scopedEnv).stdout, /No findings/);
  f.run(['reviewer', 'close', standalone.review], scopedEnv);
  assert.equal(JSON.parse(f.bd(['show', scopedEpic, '--json']))[0].status, 'closed');
});

test('settle closes the worker-claimed task after a squash merge and cleans up worktree, local and remote branch', t => {
  const f = setup(t);
  assert.match(f.run(['task', 'settle', f.bead, '--result', 'succeeded'], {}, 1).stderr, /no verified merged PR/);
  assert.equal(f.status(), 'in_progress');
  const merged = f.squash();
  const out = f.run(['task', 'settle', f.bead, '--result', 'succeeded']);
  assert.match(out.stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
  const events = (JSON.parse(f.bd(['comments', f.bead, '--json'])) as { text: string }[]).map(c => c.text).join('\n');
  assert.match(events, new RegExp(`event=merged sha=${merged} merged_sha=${merged} head=${f.tip} target=main pr=${url}`));
  assert.ok(!existsSync(f.wt), 'worktree removed');
  assert.equal(f.git(f.repo, 'branch', '--list', 'feature'), '');
  assert.ok(!f.upstream('feature'), 'remote branch deleted');
  const again = f.run(['task', 'settle', f.bead, '--result', 'succeeded']);
  assert.match(again.stdout, /cleanup done/);
  assert.equal(f.bd(['comments', f.bead, '--json']).match(/event=settled/g)?.length, 1);
});

test('settle and reap use the authoritative slash-named landing branch', t => {
  const f = setup(t), target = 'release/train%2Fnext';
  f.git(f.repo, 'switch', '-qc', target);
  f.git(f.repo, 'merge', '-q', '--squash', 'feature');
  f.git(f.repo, 'commit', '-qm', 'merge for the release train');
  f.git(f.repo, 'push', '-q', 'origin', target);
  Object.assign(f.prState, { state: 'MERGED', baseRefName: target, mergeCommit: { oid: f.git(f.repo, 'rev-parse', 'HEAD') } });
  f.host.save();
  const out = f.run(['task', 'settle', f.bead, '--result', 'succeeded']);
  assert.match(out.stdout, /cleanup done/);
  assert.ok(!existsSync(f.wt) && !f.upstream('feature') && f.upstream(target));
});

test('settle preserves a signal exit before writing merge or close receipts', t => {
  const f = setup(t);
  f.squash();
  const out = f.run(['task', 'settle', f.bead, '--result', 'succeeded'], { SETTLE_INTERRUPT: '1' }, 143);
  assert.match(out.stderr, /interrupted by SIGTERM/);
  assert.equal(f.status(), 'in_progress');
  assert.ok(!f.history(f.bead).some(e => /^event=(merged|settled|reaped)\b/.test(e.text)));
});

test('settle cleanup tolerates a remote branch the host already deleted', t => {
  const f = setup(t);
  f.squash();
  f.git(f.repo, 'push', '-q', 'origin', ':refs/heads/feature');
  const out = f.run(['task', 'settle', f.bead, '--result', 'succeeded']);
  assert.match(out.stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
  assert.ok(!existsSync(f.wt));
});

test('non-success settles preserve the claim, worktree and branches', t => {
  const f = setup(t);
  for (const result of ['failed','blocked','uncertain']) {
    const args = ['task','settle',f.bead,'--result',result];
    assert.match(f.run(args).stdout, /cleanup done/); f.run(args);
    assert.equal(f.status(), 'in_progress');
    assert.equal(JSON.parse(f.bd(['show',f.bead,'--json']))[0].assignee,f.name);
    assert.ok(existsSync(f.wt) && f.upstream('feature') && f.git(f.repo,'branch','--list','feature'));
    assert.equal(f.history(f.bead).filter(e => e.text === 'event=settled result='+result).length,1);
  }
});

test('non-success settlement closes its open review without releasing the worker', t=>{
  const f=setup(t), worktree=join(f.dir,'detached-review');
  f.git(f.repo,'worktree','add','--detach',worktree,f.tip);
  const review=f.bd(['create','Review','--silent','--parent',f.epic,'--metadata',JSON.stringify({session:caller,review_agent:'r-review',review_task:f.bead,review_head:f.tip,repo:f.repo,worktree})]);
  f.bd(['update',review,'--claim','--actor','r-review']);
  assert.match(f.run(['task','settle',f.bead,'--result','blocked']).stdout,/cleanup done/);
  assert.equal(JSON.parse(f.bd(['show',review,'--json']))[0].status,'closed');
  assert.ok(!existsSync(worktree) && existsSync(f.wt)); assert.equal(f.status(),'in_progress');
});

test('settle resumes cleanup for a closed review without an owner reaped receipt', t => {
  const f = setup(t), worktree = join(f.dir,'review-checkout'), reviewer = 'r-review';
  f.git(f.repo,'worktree','add','--detach',worktree,f.tip);
  const review = f.bd(['create','Review','--silent','--parent',f.epic,'--metadata',JSON.stringify({session:caller,review_agent:reviewer,review_task:f.bead,review_head:f.tip,repo:f.repo,worktree})]);
  f.bd(['close',review,'--actor',reviewer]);
  f.bd(['comments','add',review,'event=reaped stopped=worktree','--actor','o-elsewhere']);
  f.bd(['comments','add',review,'event=reaped-later stopped=worktree','--actor',actor]);
  const args = ['task','settle',f.bead,'--result','blocked'];
  f.git(f.repo,'worktree','lock',worktree);
  assert.match(f.run(args).stdout,/cleanup pending/);
  assert.ok(existsSync(worktree));
  f.git(f.repo,'worktree','unlock',worktree);
  assert.match(f.run(args).stdout,/cleanup done/);
  assert.ok(!existsSync(worktree));
  // A later assignment of this reviewer must not turn the completed cleanup into pending work.
  const next = f.bd(['create','Other task review','--silent','--parent',f.epic]);
  f.bd(['update',next,'--claim','--actor',reviewer]);
  assert.match(f.run(args).stdout,/cleanup done/);
  assert.equal(f.history(review).filter(e=>e.author===actor && /^event=reaped /.test(e.text)).length,1);
});

test('settle refuses a task of another session', t => {
  const f = setup(t);
  const epic = f.bd(['create', 'Other session', '--silent', '--type', 'epic', '--metadata', JSON.stringify({ session: 't-elsewhere' })]).trim();
  const foreign = f.bd(['create', 'Foreign task', '--silent', '--parent', epic]).trim();
  const out = f.run(['task', 'settle', foreign, '--result', 'failed'], {}, 1);
  assert.match(out.stderr, /not a task of this terminal's session/);
});

test('a succeeded local task without a PR closes but keeps its worktree and branch as the deliverable', t => {
  const f = setup(t, { pr: false });
  const out = f.run(['task', 'settle', f.bead, '--result', 'succeeded']);
  assert.match(out.stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
  assert.ok(existsSync(f.wt) && f.git(f.repo, 'branch', '--list', 'feature') !== '' && f.upstream('feature'));
});

test('settle verifies the source, canonical PR and configured target before closing', t => {
  const f=setup(t); f.squash(); const args=['task','settle',f.bead,'--result','succeeded'];
  f.bd(['update',f.bead,'--set-metadata','prs=["https://github.com/other/target/pull/7"]']);
  assert.match(f.run(args,{},1).stderr,/not authorized/);
  f.bd(['update',f.bead,'--unset-metadata','prs','--set-metadata','orch_definition={"landing":{"target":"release"}}']);
  assert.match(f.run(args,{},1).stderr,/target mismatch/);
  f.prState.url=url.replace('pull/7','pull/8'); f.host.save();
  assert.match(f.run(args,{},1).stderr,/no verified merged PR/);
  assert.equal(f.status(),'in_progress');
});

test('settle proves every active split PR, excludes replaced reports and ignores outsiders', t=>{
  const f=setup(t); f.squash(); const args=['task','settle',f.bead,'--result','succeeded'];
  const split=url.replace('/7','/8'), old=url.replace('/7','/6');
  const previous = f.bd(['create','Previous session','--silent','--type','epic','--metadata','{"session":"t-earlier"}']);
  f.bd(['update',f.bead,'--parent',previous]);
  f.bd(['comments','add',f.bead,'event=dispatched agent=w-earlier','--actor','o-t-earlier']);
  f.bd(['comments','add',f.bead,'event=dispatched agent=w-outsider','--actor','w-earlier']);
  for(const [who,fields] of [['w-earlier',`pr=${old}`],['w-earlier',`pr=${split} replaces=${old}`],['w-outsider',`replaces=${split}`]] as const) f.bd(['comments','add',f.bead,`event=report kind=pr-opened ${fields}`,'--actor',who]);
  f.bd(['update',f.bead,'--parent',f.epic]);
  f.host.db.prs[split]={...f.prState,url:split,state:'OPEN'}; f.host.save();
  assert.match(f.run(args,{},1).stderr,/no verified merged PR/);
  assert.ok(!f.history(f.bead).some(e=>e.text.startsWith('event=merged')));
  f.host.db.prs[split].state='MERGED';f.host.save(); f.run(args);
  assert.equal(f.history(f.bead).filter(e=>e.text.startsWith('event=merged')).length,2);
});

test('settle refuses published work without a PR', t=>{
  const f=setup(t,{pr:false}); f.bd(['comments','add',f.bead,`event=report kind=pushed head=${f.tip}`,'--actor',f.name]);
  assert.match(f.run(['task','settle',f.bead,'--result','succeeded'],{},1).stderr,/no recorded PR/);
  assert.equal(f.status(),'in_progress');
});

test('settle pins the GitHub tip despite a rewritten transport, refuses replace-object ancestry and fetches a new tip', t=>{
  const f=setup(t), sha=f.squash(), args=['task','settle',f.bead,'--result','succeeded'];
  f.git(f.repo,'config',`url.${f.host.remote}.insteadOf`,f.host.source);
  const tree=f.git(f.repo,'rev-parse','HEAD^{tree}');
  const orphan=f.git(f.repo,'commit-tree',tree,'-m','unrelated authoritative tip');
  f.git(f.repo,'push','origin',`${orphan}:refs/heads/side`);
  f.git(f.repo,'replace',orphan,f.git(f.repo,'commit-tree',tree,'-p',sha,'-m','forged parent'));
  f.git(f.repo,'merge-base','--is-ancestor',sha,orphan); // would pass if local replacements were trusted
  f.host.db.tip=orphan;f.host.save();
  assert.match(f.run(args,{},1).stderr,/not on GitHub/); assert.equal(f.status(),'in_progress');
  f.host.db.tip='a'.repeat(40); f.host.save();
  assert.match(f.run(args,{},1).stderr,/not our ref|couldn't find remote ref/); assert.equal(f.status(),'in_progress');
  // Merge exists locally. The newer authoritative tip exists only in the transport's object store,
  // not at the advertised main ref. Fetching main, or skipping fetch on a merge cache hit, cannot work.
  f.host.db.tip=f.git(f.host.remote,'commit-tree',tree,'-p',sha,'-m','fresh authoritative tip'); f.host.save();
  assert.equal(f.git(f.repo,'cat-file','--batch-check', '--batch-all-objects').includes(f.host.db.tip),false);
  const out=f.run(args); assert.equal(f.status(),'closed');
  assert.match(out.stdout,/cleanup pending:.*\nworker: origin push destination/); // transport rewrite cannot authorize deleting a different repository's refs
  assert.equal(f.git(f.repo,'cat-file','-t',f.host.db.tip),'commit');
});

test('settle retries a batch parent after child close and serializes concurrent retries',async t=>{
  const f=setup(t,{pr:false});
  const batch=f.bd(['create','batch','--silent','--type','epic','--parent',f.epic,'--metadata','{"batch":true}']);
  f.bd(['update',f.bead,'--parent',batch]);
  f.bd(['update',batch,'--claim','--actor','w-other']);
  const args=['task','settle',f.bead,'--result','succeeded'];
  f.run([...args,'--unknown'],{},2);
  f.run(args,{},3);
  assert.equal(f.status(),'closed');
  assert.notEqual(JSON.parse(f.bd(['show',batch,'--json']))[0].status,'closed');
  f.bd(['update',batch,'--assignee',actor,'--actor','w-other']);
  assert.deepEqual(await Promise.all([f.concurrent(args,{}),f.concurrent(args,{})]),[0,0]);
  assert.equal(JSON.parse(f.bd(['show',batch,'--json']))[0].status,'closed');
  assert.equal(f.history(f.bead).filter(e=>e.text.startsWith('event=settled')).length,1);
});

test('settle reconciles completed ref deletion after an interruption before the reaped receipt',t=>{
  const f=setup(t); f.squash(); const args=['task','settle',f.bead,'--result','succeeded'];
  f.interposeBd(`if(args[0]==='comments' && args[1]==='add' && readFileSync(args[args.indexOf('--file')+1],'utf8').startsWith('event=reaped'))process.exit(65); process.stdout.write(bd(...args));`);
  assert.match(f.run(args).stdout,/cleanup pending/); assert.ok(!existsSync(f.wt) && !f.upstream('feature'));
  rmSync(join(f.bin,'bd')); assert.match(f.run(args).stdout,/cleanup done/);
  assert.equal(f.history(f.bead).filter(e=>e.text.startsWith('event=reaped')).length,1);
});

test('dirty merged work stays intact and cleanup resumes after the settled receipt',t=>{
  const f=setup(t); f.squash();const file=join(f.wt,'dirty'), args=['task','settle',f.bead,'--result','succeeded'];
  writeFileSync(file,'not committed'); assert.match(f.run(args).stdout,/cleanup pending/);
  assert.equal(f.status(),'closed'); assert.ok(existsSync(file) && f.upstream('feature'));
  rmSync(file);assert.match(f.run(args).stdout,/cleanup done/); assert.ok(!existsSync(f.wt));
  assert.equal(f.history(f.bead).filter(e=>e.text.startsWith('event=settled')).length,1);
});
