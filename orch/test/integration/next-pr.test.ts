import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { authorizedTarget, inspectRelease, inspectReservation, inspectTarget, readAuthorizedPr, readPr, verifyOnTarget, withPrTransaction, type PrContext, type TargetCache } from '../../src/commands/next-pr.ts';
import { fixture } from '../fixtures/session.ts';

const service = `#!${process.execPath}
const fs = require('node:fs'), a = process.argv.slice(2), file = process.env.PR_FIXTURE;
fs.appendFileSync(file+'.calls', JSON.stringify(a)+'\\n');
const db = JSON.parse(fs.readFileSync(file));
const out = value => console.log(JSON.stringify(value));
const url = a.find(s => s.startsWith('https:')), p = db.prs[url?.split('/').at(-1) || '1'];
const merged = p.state === 'MERGED';
if (process.argv[1].endsWith('pr-wait')) {
  out({state:p.state,head_sha:p.head,merge_commit_sha:merged?p.sha:null,merge_queue_state:p.queue,merge_state:'CLEAN',checks:{status:'green',buckets:{ci:'pass'}},bots:{bot:'done'},bot_state_hash:'bot',unresolved_threads:0,bot_window_started_at:1,status:merged?'merged':'ready',exit_code:0});
} else if (a[0] === 'pr' && a[1] === 'view') {
  out({url,baseRefName:p.branch,state:p.state,headRefOid:p.head,mergeCommit:merged?{oid:p.sha}:null,mergedAt:merged?p.at:null,isDraft:false,mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',autoMergeRequest:null,reviewDecision:'APPROVED'});
} else if (a[0] === 'pr' && a[1] === 'merge') {
  db.merges.push(a);
  if(p.after === 'queue') p.queue = 'QUEUED';
  if(p.after === 'merge') p.state = 'MERGED';
  fs.writeFileSync(file,JSON.stringify(db));
  if (p.after === 'fail') process.exit(1);
} else if (a.includes('graphql')) out({data:{repository:{squashMergeAllowed: db.squash,mergeQueue: db.policy === null?null:{configuration:{mergeMethod:db.policy}}}}});
else if(a.some(v=>v.includes('/git/ref/heads/'))) out({object:{sha:db.tip}});
else if(a.some(v=>v.includes('/compare/'))) out({merge_base_commit:{sha:p.sha}});
else if(a.some(v=>v.includes('/contents/'))) process.stdout.write(db.yaml);
else if(a.some(v=>v.includes('/jobs?'))) out([{total_count:db.jobs.length,jobs:db.jobs}]);
else if(a.some(v=>v.includes('/actions/runs?'))) {
  const rows = a.at(-1).includes('status=') ? (a.at(-1).endsWith('status=queued')?db.busy:[]) : db.runs;
  out([{total_count:rows.length,workflow_runs:rows}]);
} else { console.error('unexpected gh',a);process.exit(2); }`;
const path = '.github/workflows/deploy.yml';
const workflow = 'on:\n  push:\n    branches: [main]\njobs:\n  tests:\n    runs-on: linux\n  stage:\n    name: Stage\n    environment: staging\n  prod:\n    name: Ship ${{ matrix.os }}\n    environment: production\n';
function setup(t: TestContext, yaml = '') {
  const f = fixture(t), filename = join(f.dir, 'github.json');
  const cwd = join(f.dir, 'repo'); mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8', env: f.env }).trim();
  git('init', '-qb', 'main'); git('remote', 'add', 'origin', 'git@github.com:Example/Demo.git'); git('commit', '--allow-empty', '-qm', 'root'); const root = git('rev-parse', 'HEAD');
  if (yaml) { mkdirSync(join(cwd, '.github/workflows'), { recursive: true }); writeFileSync(join(cwd, path), yaml); git('add', '.'); }
  git('commit', '--allow-empty', '-qm', 'integrated'); const sha = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'next'); const tip = git('rev-parse', 'HEAD');
  const context = (num: number): PrContext => ({ cwd, source:cwd, repo:'example/demo', url: `https://github.com/Example/Demo/pull/${num}`, head: root, bead: `task-${num}`, epic: `epic-${num}`, branch: 'main' });
  const pr = () => ({ branch:'main', head: root, state: 'OPEN', sha, at: new Date().toISOString(), queue: null as string | null, after: 'queue' });
  const db = { tip, yaml, prs: {'1':pr(),'2':pr(),'3':pr()}, squash:true, policy:null as string | null, merges:[] as string[][],
    runs:[] as Record<string, unknown>[], busy:[] as Record<string, unknown>[], jobs:[] as Record<string, unknown>[] };
  const write = () => writeFileSync(filename, JSON.stringify(db));
  const sync = () => Object.assign(db, JSON.parse(readFileSync(filename, 'utf8')));
  const waiter = join(f.bin, 'pr-wait');
  for (const tool of [waiter, join(f.bin, 'gh')]) writeFileSync(tool, service, { mode: 0o755 });
  const env = process.env;
  process.env = { ...env, ...f.env, ORCH_PR_WAIT: waiter, PR_FIXTURE: filename };
  t.after(() => { process.env = env; });
  write();
  const calls = () => existsSync(filename+'.calls') ? readFileSync(filename+'.calls','utf8').trimEnd().split('\n').map((line): string[] => JSON.parse(line)) : [];
  return { ...f, db, cwd, context, write, sync, root, sha, tip, git, calls };
}

test('a worker PR URL cannot authorize a fork, even if origin transport rewrites to it', async t => {
  const f = setup(t);
  f.git('config', 'url.https://github.com/foreign/.insteadOf', 'git@github.com:Example/');
  const target = await authorizedTarget(f.cwd, 'main');
  const ctx = { ...f.context(1), ...target, url:'https://github.com/foreign/Demo/pull/1' };
  await assert.rejects(readAuthorizedPr(ctx), /not authorized/);
  await assert.rejects(withPrTransaction(ctx, tx => tx.merge()), /not authorized/);
  assert.deepEqual(f.calls(), []); // no PR lookup, policy query or mutation
});

test('transaction rechecks the authorized source and live destination branch', async t => {
  const f = setup(t), ctx = { ...f.context(1), ...await authorizedTarget(f.cwd, 'main') };
  f.git('remote', 'set-url', 'origin', 'https://github.com/another/demo.git');
  await assert.rejects(withPrTransaction(ctx, tx => tx.merge()), /source origin changed/);
  assert.deepEqual(f.calls(), []);
  f.git('remote', 'set-url', 'origin', 'ssh://git@github.com/Example/Demo.git');
  f.db.prs[1].branch = 'other'; f.write();
  await assert.rejects(readAuthorizedPr(ctx), /PR target changed/);
  await assert.rejects(withPrTransaction(ctx, tx => tx.merge()), /PR target changed/);
  f.sync(); assert.deepEqual(f.db.merges, []);
});

test('reservation-only reads skip Actions; viable siblings share one poll but merge ignores a stale poll', async t => {
  const f = setup(t), one = f.context(1), two = f.context(2), cache: TargetCache = new Map();
  const [a,b] = await Promise.all([readAuthorizedPr(one),readAuthorizedPr(two)]);
  const polls = () => f.calls().filter(args => args.some(v => v.includes('/actions/runs?')));
  await inspectReservation(one,a); assert.equal(polls().length,0);
  await Promise.all([inspectTarget(one,a,cache),inspectTarget(two,b,cache)]);
  const observed = polls(); assert.ok(observed.length > 0);
  assert.equal(new Set(observed.map(args => args.at(-1))).size, observed.length);
  f.db.busy = [{name:'Release'}]; f.write();
  assert.equal((await inspectTarget(two,b,cache)).busy, false);
  assert.equal((await withPrTransaction(two,tx => tx.merge())).kind, 'reserved');
  f.sync(); assert.deepEqual(f.db.merges, []);
});

test('preview of an external merge needs no local merge object or deploy command', async t => {
  const f = setup(t), ctx = f.context(1);
  f.db.prs[1].state = 'MERGED'; f.db.prs[1].sha = 'a'.repeat(40); f.db.tip = 'b'.repeat(40); f.write();
  assert.throws(() => f.git('cat-file','-e',f.db.prs[1].sha));
  const pr = await readAuthorizedPr(ctx);
  assert.equal(await inspectRelease({cwd:ctx.cwd,dryRun:true},pr,undefined), 'pending');
  assert.throws(() => f.git('cat-file','-e',f.db.prs[1].sha));
});

test('concurrent owners cannot both enqueue, and an external merge does not replace the active fence', async t => {
  const f = setup(t); f.db.policy = 'SQUASH'; f.write();
  const outcomes = await Promise.all([1, 2].map(n => withPrTransaction(f.context(n), tx => tx.merge())));
  assert.deepEqual(outcomes.map(o => o.kind).sort(), ['queued', 'reserved']);
  const n = outcomes[0]?.kind === 'queued' ? 1 : 2, other = n === 1 ? 2 : 1;
  f.sync(); assert.deepEqual(f.db.merges, [['pr','merge',`https://github.com/example/demo/pull/${n}`,'--match-head-commit',f.root]]);
  f.db.prs[other].state = 'MERGED'; f.write();
  assert.equal((await withPrTransaction(f.context(other), tx => tx.reconcile())).kind, 'merged');
  await withPrTransaction(f.context(other), tx => tx.release()); // caller already recorded this PR's release
  assert.equal((await inspectTarget(f.context(3), await readPr(f.context(3).url))).reserved, true);
  f.db.prs[n].queue = null; f.write();
  assert.equal((await withPrTransaction(f.context(n), tx => tx.reconcile())).kind, 'dequeued');
  assert.equal((await inspectTarget(f.context(3), await readPr(f.context(3).url))).reserved, false);
});

for (const response of ['ok','fail']) test(`unproven merge response (${response}) retains intent; restart observes without retrying`, async t => {
  const f = setup(t), ctx = f.context(1); f.db.prs[1].after = response; f.write();
  assert.equal((await withPrTransaction(ctx, tx => tx.merge())).kind, 'unknown-state');
  assert.equal((await withPrTransaction(ctx, tx => tx.merge())).kind, 'unknown-state');
  f.sync(); assert.deepEqual(f.db.merges, [['pr','merge','https://github.com/example/demo/pull/1','--squash','--match-head-commit',f.root]]);
  f.db.prs[1].state = 'MERGED'; f.db.tip = f.root; f.write();
  assert.equal((await withPrTransaction(ctx, tx => tx.reconcile())).kind, 'unknown-state'); // SHA is not on target
  f.db.tip = f.tip; f.write();
  assert.equal(await verifyOnTarget({cwd:ctx.cwd}, await readPr(ctx.url)), true);
  assert.equal((await withPrTransaction(ctx, tx => tx.reconcile())).kind, 'merged');
});

test('queue merge at an unexpected head keeps a releasing fence and repeatable mismatch evidence', async t => {
  const f = setup(t), ctx = f.context(1); f.db.prs[1].queue = 'QUEUED'; f.write();
  await withPrTransaction(ctx, tx => tx.reconcile());
  f.db.prs[1].head = f.tip; f.db.prs[1].state = 'MERGED'; f.write();
  for (let retry = 0; retry < 2; retry++) {
    const observed = await withPrTransaction(ctx, tx => tx.reconcile());
    assert.equal(observed.kind, 'merged'); assert.ok(observed.unexpectedHead); assert.equal(observed.pr.head, f.tip);
  }
  assert.equal((await inspectTarget(ctx, await readPr(ctx.url))).own, 'releasing');
});

test('deployment run or non-squash queue refuses mutation', async t => {
  const f = setup(t), ctx = f.context(1); f.db.busy = [{name:'Release'}]; f.write();
  assert.equal((await withPrTransaction(ctx, tx => tx.merge())).kind, 'reserved');
  f.db.busy = []; f.db.policy = 'MERGE'; f.write();
  assert.equal((await withPrTransaction(ctx, tx => tx.merge())).kind, 'needs-user');
  f.sync(); assert.deepEqual(f.db.merges, []);
});

test('explicit release check receives exact SHA and literal argv, remains pending on failure, never executes on dry-run or after deadline', async t => {
  const f = setup(t), ctx = f.context(1); f.db.prs[1].state = 'MERGED'; f.write();
  const pr = await readPr(ctx.url), marker = join(f.dir,'marker'), literal = 'a; echo $(whoami)';
  const argv = [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], process.env.ORCH_MERGE_SHA+process.argv[2])', marker, literal];
  assert.equal(await inspectRelease({cwd:ctx.cwd,dryRun:true}, pr, argv), 'pending'); assert.ok(!existsSync(marker));
  assert.equal(await inspectRelease(ctx, { ...pr, mergedAt: Date.now()-3_600_001 }, argv), 'held'); assert.ok(!existsSync(marker));
  assert.equal(await inspectRelease(ctx, pr, argv), 'deployed'); assert.equal(readFileSync(marker,'utf8'),f.sha+literal);
  assert.equal(await inspectRelease(ctx, pr, [process.execPath,'-e','process.exit(3)']), 'pending');
  await assert.rejects(inspectRelease(ctx, pr, 'touch marker'), /argv array/);
  assert.equal(await inspectRelease(ctx, pr, undefined), 'not-configured');
});

test('workflow release uses ordered push branch filters rather than the mere presence of an environment', async t => {
  const f = setup(t,workflow), ctx = f.context(1); f.db.prs[1].state = 'MERGED';
  f.db.yaml = workflow.replace('[main]', "['**', '!mai[n]']"); f.write();
  const pr = await readPr(ctx.url);
  assert.equal(await inspectRelease(ctx,pr,undefined),'not-configured');
  f.db.yaml = workflow.replace('[main]', "['**', '!mai[n]', 'mai+n?']"); f.write();
  assert.equal(await inspectRelease(ctx,pr,undefined),'pending');
});

test('push deployment waits for the bound run and all environment jobs, including a later descendant deploy', async t => {
  const f = setup(t,workflow), ctx = f.context(1); f.db.prs[1].state = 'MERGED'; f.write();
  const pr = await readPr(ctx.url);
  assert.equal(await inspectRelease(ctx, pr, undefined),'pending');
  assert.equal(await inspectRelease(ctx, {...pr,mergedAt:Date.now()-610_000}, undefined),'not-deployed');
  f.db.runs = [{path,id:7,head_sha:f.root,status:'completed',conclusion:'success'}]; f.write();
  assert.equal(await inspectRelease(ctx,pr,undefined),'pending'); // older deploy is not proof
  f.db.runs = [{path,id:8,head_sha:f.tip,status:'in_progress',conclusion:null}]; f.write();
  assert.equal(await inspectRelease(ctx,pr,undefined),'pending');
  assert.equal(await inspectRelease(ctx,{...pr,mergedAt:Date.now()-3_610_000},undefined),'held');
  f.db.runs = [{path,id:8,head_sha:f.tip,status:'completed',conclusion:'failure'}];
  f.db.jobs = [{name:'tests',status:'completed',conclusion:'success'},{name:'Stage (east)',status:'completed',conclusion:'success'},{name:'Ship linux',status:'completed',conclusion:'failure'}]; f.write();
  assert.equal(await inspectRelease(ctx,pr,undefined),'held');
  f.db.runs[0] = {...f.db.runs[0],conclusion:'success'}; f.db.jobs[2] = {name:'Ship linux',status:'completed',conclusion:'success'}; f.write();
  assert.equal(await inspectRelease(ctx,pr,undefined),'deployed');
  f.db.runs[0] = {...f.db.runs[0], head_sha:f.sha};
  f.db.jobs[2] = {name:'Ship linux',status:'completed',conclusion:'skipped'}; f.write();
  assert.equal(await inspectRelease(ctx,pr,undefined),'not-deployed');
  f.db.runs.unshift({path,id:9,head_sha:f.tip,status:'completed',conclusion:'skipped'});
  f.db.jobs[2] = {name:'Ship linux',status:'completed',conclusion:'failure'}; f.write();
  assert.equal(await inspectRelease(ctx,pr,undefined),'held'); // a different skipped build cannot clear this failure
});
