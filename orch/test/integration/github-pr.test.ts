import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inspectRelease, readPr } from '../../src/commands/github-pr.ts';
import { fixture } from '../fixtures/session.ts';

const service = `#!${process.execPath}
const fs = require('node:fs'), a = process.argv.slice(2), file = process.env.PR_FIXTURE;
const db = JSON.parse(fs.readFileSync(file));
const out = value => console.log(JSON.stringify(value));
const url = a.find(s => s.startsWith('https:')), p = db.prs[url?.split('/').at(-1) || '1'];
const merged = p.state === 'MERGED';
if (process.argv[1].endsWith('pr-wait')) {
  out({state:p.state,head_sha:p.head,merge_commit_sha:merged?p.sha:null,merge_queue_state:p.queue,merge_state:'CLEAN',checks:{status:'green',buckets:{ci:'pass'}},bots:{bot:'done'},bot_state_hash:'bot',unresolved_threads:0,bot_window_started_at:1,status:merged?'merged':'ready',exit_code:0});
} else if (a[0] === 'pr' && a[1] === 'view') {
  out({url,baseRefName:p.branch,state:p.state,headRefOid:p.head,mergeCommit:merged?{oid:p.sha}:null,mergedAt:merged?p.at:null,isDraft:false,mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',autoMergeRequest:null,reviewDecision:'APPROVED'});
} else if(a.some(v=>v.includes('/git/ref/heads/'))) out({object:{sha:db.tip}});
else if(a.some(v=>v.includes('/contents/'))) { const c=a.find(v=>v.includes('/contents/')); process.stdout.write(db.files?.[decodeURIComponent(c.split('/contents/')[1].split('?')[0])] ?? db.yaml); }
else if(a.some(v=>v.includes('/jobs?'))) out([{total_count:db.jobs.length,jobs:db.jobs}]);
else if(a.some(v=>v.includes('/actions/runs?'))) {
  out([{total_count:db.runs.length,workflow_runs:db.runs}]);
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
  const context = () => ({ cwd, url: 'https://github.com/Example/Demo/pull/1' });
  const pr = () => ({ branch:'main', head: root, state: 'OPEN', sha, at: new Date().toISOString(), queue: null as string | null });
  const db = { tip, yaml, prs: {'1':pr()},
    runs:[] as Record<string, unknown>[], jobs:[] as Record<string, unknown>[] };
  const write = () => writeFileSync(filename, JSON.stringify(db));
  const waiter = join(f.bin, 'pr-wait');
  for (const tool of [waiter, join(f.bin, 'gh')]) writeFileSync(tool, service, { mode: 0o755 });
  const env = { ...process.env };
  Object.assign(process.env, f.env, { ORCH_PR_WAIT: waiter, PR_FIXTURE: filename });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });
  write();
  return { ...f, db, cwd, context, write, root, sha, tip, git };
}





test('workflow release uses ordered push branch filters rather than the mere presence of an environment', async t => {
  const f = setup(t,workflow), ctx = f.context(); f.db.prs[1].state = 'MERGED';
  f.db.yaml = workflow.replace('[main]', "['**', '!mai[n]']"); f.write();
  const pr = await readPr(ctx.url);
  assert.equal(await inspectRelease(ctx,pr),'not-configured');
  f.db.yaml = workflow.replace('[main]', "['**', '!mai[n]', 'mai+n?']"); f.write();
  assert.equal(await inspectRelease(ctx,pr),'pending');
});

test('push deployment waits for the bound run and all environment jobs, including a later descendant deploy', async t => {
  const f = setup(t,workflow), ctx = f.context(); f.db.prs[1].state = 'MERGED'; f.write();
  const pr = await readPr(ctx.url);
  assert.equal(await inspectRelease(ctx, pr),'pending');
  // No run is missing evidence: it stays pending and holds at the hour instead of counting as not deployed.
  assert.equal(await inspectRelease(ctx, {...pr,mergedAt:Date.now()-610_000}),'pending');
  assert.equal(await inspectRelease(ctx, {...pr,mergedAt:Date.now()-3_600_001}),'held');
  f.db.runs = [{path,id:7,head_sha:f.root,status:'completed',conclusion:'success'}]; f.write();
  assert.equal(await inspectRelease(ctx,pr),'pending'); // older deploy is not proof
  f.db.runs = [{path,id:8,head_sha:f.tip,status:'in_progress',conclusion:null}]; f.write();
  assert.equal(await inspectRelease(ctx,pr),'pending');
  assert.equal(await inspectRelease(ctx,{...pr,mergedAt:Date.now()-3_610_000}),'held');
  f.db.runs = [{path,id:8,head_sha:f.tip,status:'completed',conclusion:'failure'}];
  f.db.jobs = [{name:'tests',status:'completed',conclusion:'success'},{name:'Stage (east)',status:'completed',conclusion:'success'},{name:'Ship linux',status:'completed',conclusion:'failure'}]; f.write();
  assert.equal(await inspectRelease(ctx,pr),'held');
  f.db.runs[0] = {...f.db.runs[0],conclusion:'success'}; f.db.jobs[2] = {name:'Ship linux',status:'completed',conclusion:'success'}; f.write();
  assert.equal(await inspectRelease(ctx,pr),'deployed');
  f.db.runs[0] = {...f.db.runs[0], head_sha:f.sha};
  f.db.jobs[2] = {name:'Ship linux',status:'completed',conclusion:'skipped'}; f.write();
  assert.equal(await inspectRelease(ctx,pr),'not-deployed');
  f.db.runs.unshift({path,id:9,head_sha:f.tip,status:'completed',conclusion:'skipped'});
  f.db.jobs[2] = {name:'Ship linux',status:'completed',conclusion:'failure'}; f.write();
  assert.equal(await inspectRelease(ctx,pr),'held'); // a different skipped build cannot clear this failure
});

test('a push workflow that calls a local reusable workflow with an environment waits for that deploy', async t => {
  const caller = 'on:\n  push:\n    branches: [main]\njobs:\n  verify:\n    uses: ./.github/workflows/verify.yml\n  app:\n    needs: verify\n    uses: ./.github/workflows/railway-app.yml\n';
  const f = setup(t, caller), ctx = f.context(); f.db.prs[1].state = 'MERGED';
  Object.assign(f.db, { files: {
    '.github/workflows/verify.yml': 'on: workflow_call\njobs:\n  test:\n    runs-on: linux\n',
    '.github/workflows/railway-app.yml': 'on: workflow_call\njobs:\n  deploy:\n    environment: runtime-production\n    runs-on: linux\n',
  } });
  f.db.runs = [{path,id:5,head_sha:f.sha,status:'in_progress',conclusion:null}];
  f.db.jobs = [{name:'verify / test',status:'completed',conclusion:'success'},{name:'app / deploy',status:'in_progress',conclusion:null}]; f.write();
  const pr = await readPr(ctx.url);
  assert.equal(await inspectRelease(ctx, pr), 'pending');
  f.db.runs = [{path,id:5,head_sha:f.sha,status:'completed',conclusion:'success'}];
  f.db.jobs[1] = {name:'app / deploy',status:'completed',conclusion:'success'}; f.write();
  assert.equal(await inspectRelease(ctx, pr), 'deployed');
});
