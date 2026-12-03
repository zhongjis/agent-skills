import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { actor, agentFixture, caller } from '../fixtures/agent.ts';
import { commandTimeout } from '../fixtures/timeout.ts';

function setup(t:TestContext) {
  const f=agentFixture(t),name='w-topic',b=f.create(name),remote=join(f.dir,'origin.git');
  mkdirSync(remote);f.git(remote,'init','--bare','-q');f.git(f.repo,'remote','add','origin',remote);f.git(f.repo,'push','-q','origin','main','feature');
  const args=['worker','reap',b,'--full','feature'];
  const close=()=>f.bd(['close',b,'--actor',name]);
  const comment=(s:string,author=actor)=>f.bd(['comments','add',b,s,'--actor',author]);
  const set=(k:string,v:string)=>f.bd(['update',b,'--set-metadata',`${k}=${v}`]);
  const local=(name:string)=>f.git(f.repo,'branch','--list',name).length>0;
  const upstream=(name:string)=>f.git(f.repo,'ls-remote','--heads','origin',`refs/heads/${name}`).length>0;
  return {...f,b,name,args,close,comment,set,local,upstream,remote};
}
function detached(t: TestContext, cwd: string, bead?: string) {
  const child = spawn(process.execPath, ['-e', 'process.on("message", () => process.send("alive"))'], {
    cwd, detached: true, env: bead === undefined ? {} : { ORCH_BEAD: bead }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(async () => { if (child.kill()) await once(child, 'exit'); });
  assert.ok(child.pid);
  return child;
}

async function assertAlive(t: TestContext, child: ReturnType<typeof detached>) {
  let reply: unknown;
  child.once('message', (value) => { reply = value; });
  child.send('ping', () => undefined);
  await t.waitFor(() => assert.equal(reply, 'alive'), { timeout: 5_000 });
}

test('keep-agent preserves worker and worktree, hibernates only confirmed non-Codex and removes only listeners inside checkout',async t=>{
 const f=setup(t),args=['worker','reap',f.b,'--keep-agent'];
 const term=f.terminal(f.name,f.b), child=detached(t,f.wt,f.b);
 const outside=detached(t,f.repo), inside=detached(t,f.wt), nonListener=detached(t,f.wt,f.b);
 f.save({...term,argv:['env','X=1','pi','read /usr/bin/codex']});
 const cwd=process.cwd();
 try {
   process.chdir(f.wt);
   f.run(args,{AGENT_LISTENER:`pid=${child.pid} pid=${process.pid} pid=${outside.pid} pid=${inside.pid}`,AGENT_COMPOSE:f.wt});
 } finally { process.chdir(cwd); }
 for (const survivor of [outside, inside, nonListener]) await assertAlive(t, survivor);
 await t.waitFor(() => assert.equal(child.signalCode, 'SIGTERM'), { timeout: 5_000 });
 assert.deepEqual(f.calls('rm','docker')[0]?.slice(2),['-f','-v','ps-mine']);
 assert.ok(f.calls('volume','docker').flat().includes('volume-mine'));assert.ok(f.calls('network','docker').flat().includes('network-mine'));
 assert.ok(!f.calls('rm','docker').flat().includes('ps-foreign'));
 assert.equal(f.state().at(-1)?.labels['hibernate'],'ok');
 for(const [app,exe,expected] of [['pi','codex',''],['claude-code','unknown','ok'],['mystery','unknown',undefined]] as const) {
   f.save({...term,argv:['env','X=1',exe,'look /bin/codex'],status:{state:'idle',app}});f.run(args);assert.equal(f.state().at(-1)?.labels['hibernate'],expected);
 }
 assert.ok(existsSync(f.wt)&&f.local('feature')&&f.upstream('feature'));
});
test('full reap stops only the exact marked bead regardless of cwd and protects a marked caller', async t => {
  const f = setup(t);
  f.close();
  const victim = detached(t, f.repo, f.b);
  const unmarked = detached(t, f.wt), otherBead = detached(t, f.wt, `${f.b}-x`);
  const home = join(f.dir, 'home');
  const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
  // Start both the launcher and the CLI with the marker in their original environment.
  const launcher = spawn(process.execPath, ['-e', `
    const out = require('node:child_process').spawnSync(process.execPath, process.argv.slice(1), {
      stdio: 'inherit', timeout: ${commandTimeout},
    });
    if (out.error) throw out.error;
    process.exit(out.status ?? 1);
  `, cli, ...f.args, '--keep-remote'], {
    cwd: f.dir, stdio: 'inherit', signal: t.signal,
    env: {
      HOME: home, PATH: `${f.bin}:${process.env['PATH'] ?? ''}`, TMPDIR: f.dir, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
      BEADS_DIR: join(f.dir,'.beads'), BEADS_ACTOR: 'fixture', BEADS_DOLT_AUTO_COMMIT: 'off', HC_TERMINAL_ID: caller,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ORCH_STATE_DIR: join(f.dir,'state'), AGENT_FIXTURE_DIR: f.dir,
      ORCH_BEAD: f.b,
    },
  });
  assert.deepEqual(await once(launcher, 'close'), [0, null]);
  await t.waitFor(() => assert.equal(victim.signalCode, 'SIGTERM'), { timeout: 5_000 });
  for (const survivor of [unmarked, otherBead]) await assertAlive(t, survivor);
  assert.match(f.history(f.b).at(-1)?.text ?? '', /^event=reaped stopped=.*\bprocesses\b/);
});
test('worker reap --full refuses before close and checks root/home, metadata/branch/repo/terminal binding and assignee before any destructive action',t=>{
 const f=setup(t),args=f.args;f.run(args,{},1);f.close();f.run(args,{HC_TERMINAL_ID:''},1);f.run(['worker','reap'],{},2);
 for(const path of ['/',join(f.dir,'home')]) { f.set('worktree',path);f.run(args,{},1); }
 f.set('worktree',f.wt);
 f.bd(['update',f.b,'--unset-metadata','worktree','--unset-metadata','branch']);f.run(args,{},1);f.set('worktree',f.repo);f.run(args,{},1);
 f.set('worktree',f.wt);f.set('branch','other');f.run(args,{},1);f.set('branch','feature');
 const other=join(f.dir,'another-repo');mkdirSync(other);f.git(other,'init','-q');f.set('repo',other);f.run(args,{},1);f.set('repo',f.repo);
 f.git(f.wt,'switch','-qc','renamed');f.run(args,{},1);f.git(f.wt,'switch','-q','feature');
 f.save(f.terminal(f.name,f.b,{cwd:f.repo}));f.run(args,{},1);f.save();f.run(args,{},1);
 assert.equal(f.calls('close','agent-browser').length,0);assert.ok(existsSync(f.wt)&&f.local('feature')&&f.upstream('feature'));
});
test('merged full reap validates authoritative ready/merge ordering, cleanliness, remote tip and split sibling proof',t=>{
 const f=setup(t),base=f.git(f.repo,'rev-parse','HEAD');
 f.git(f.wt,'switch','-qc','sibling');f.git(f.wt,'commit','--allow-empty','-qm','sibling');const sibling=f.git(f.wt,'rev-parse','HEAD');
 f.git(f.wt,'switch','-qc','kept');f.git(f.wt,'commit','--allow-empty','-qm','unmerged');f.git(f.wt,'switch','-q','feature');
 f.git(f.wt,'commit','--allow-empty','-qm','primary');const tip=f.git(f.wt,'rev-parse','HEAD');
 f.git(f.wt,'push','-q','origin','sibling','kept');f.close();f.set('merged_sha',base);
 // A merged base by itself cannot prove a squash-merged feature tip.
 f.run(f.args,{},1);f.comment('event=ready head='+tip,'w-worker');f.comment(`event=merged merged_sha=${base}`);f.run(f.args,{},1);
 f.comment('event=ready head='+sibling);f.comment('event=merged merged_sha='+base);f.comment('event=ready head='+tip);f.run(f.args,{},1);
 f.comment('event=ready pr=https://example.invalid/project/pull/1');
 f.comment('event=merged merged_sha='+base);f.comment('event=ready head='+base); // post-merge ready cannot authorize a different tip.
 const dirty=join(f.wt,'untracked');writeFileSync(dirty,'dirty');f.run(f.args,{},1);rmSync(dirty);f.run(f.args,{},1); // origin still at base
 f.git(f.wt,'push','-q','origin','feature');
 f.save(f.terminal(f.name,f.b),f.terminal('r-topic',f.b,{state:'finished'}));
 writeFileSync(join(f.repo,'.git/hooks/pre-push'),'#!/bin/sh\nexit 1\n',{mode:0o755});
 const out=f.run(f.args);assert.match(out.stdout,/kept branch kept/);assert.ok(!existsSync(f.wt));
 assert.ok(!f.local('feature')&&!f.upstream('feature')&&!f.local('sibling')&&!f.upstream('sibling'));
 assert.ok(f.local('kept')&&f.upstream('kept'));assert.equal(f.state().length,1);assert.match(f.history(f.b).at(-1)?.text??'',/sibling-branches/);
 f.run(f.args); // closed task whose worktree and branch are already gone
});
test('full reap uses ordered legacy ready for a scoped merge without borrowing another PR head', (t) => {
  const f = setup(t), base = f.git(f.repo, 'rev-parse', 'HEAD');
  writeFileSync(join(f.wt, 'feature.txt'), 'feature');
  f.git(f.wt, 'add', 'feature.txt');
  f.git(f.wt, 'commit', '-qm', 'feature');
  const tip = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.repo, 'merge', '-q', '--squash', 'feature');
  f.git(f.repo, 'commit', '-qm', 'squash feature');
  const sha = f.git(f.repo, 'rev-parse', 'HEAD');
  f.git(f.repo, 'push', '-q', 'origin', 'main', 'feature');
  f.close(); f.set('merged_sha', sha);

  const merge = `event=merged pr=https://example.invalid/project/pull/1 merged_sha=${sha}`;
  const ready = `event=ready head=${tip}`;
  f.comment(`event=ready pr=https://example.invalid/project/pull/2 head=${tip}`);
  f.comment(merge);
  assert.match(f.run(f.args, {}, 1).stderr, /no usable orchestrator merged head/);
  f.comment(ready);
  assert.match(f.run(f.args, {}, 1).stderr, /no usable orchestrator merged head/);
  f.comment(`event=ready pr=https://example.invalid/project/pull/3 head=${base}`);
  f.comment(`event=merged pr=https://example.invalid/project/pull/3 merged_sha=${sha}`);
  assert.match(f.run(f.args, {}, 1).stderr, /branch has commits after the merged head/);
  f.comment(merge);
  assert.match(f.run(f.args, {}, 1).stderr, /no usable orchestrator merged head/);

  f.comment(ready);
  f.comment(merge);
  f.run(f.args);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && !f.upstream('feature'));
});
test('full reap uses the primary squash proof without ready when a sibling merged last', (t) => {
  const f = setup(t);
  f.git(f.repo, 'switch', '-qc', 'release');
  const commit = (file: string) => {
    writeFileSync(join(f.wt, file), file);
    f.git(f.wt, 'add', file);
    f.git(f.wt, 'commit', '-qm', file);
    return f.git(f.wt, 'rev-parse', 'HEAD');
  };
  const squash = (branch: string) => {
    f.git(f.repo, 'merge', '-q', '--squash', branch);
    f.git(f.repo, 'commit', '-qm', `squash ${branch}`);
    return f.git(f.repo, 'rev-parse', 'HEAD');
  };
  f.git(f.wt, 'switch', '-qc', 'sibling');
  const sibling = commit('sibling.txt');
  f.git(f.wt, 'switch', '-qc', 'kept', 'main');
  const kept = commit('kept.txt');
  f.git(f.wt, 'switch', '-q', 'feature');
  const tip = commit('feature.txt');
  const primaryMerge = squash('feature'), siblingMerge = squash('sibling');
  assert.notEqual(tip, primaryMerge);
  f.git(f.repo, 'push', '-q', 'origin', 'feature', 'sibling', 'kept', 'release');
  f.close(); f.set('merged_sha', primaryMerge);
  const primary = 'pr=https://example.invalid/project/pull/1';
  const merged = `event=merged ${primary} target=release merged_sha=${primaryMerge}`;
  f.comment(`${merged} head=${tip}`, 'w-worker');
  f.run(f.args, {}, 1);
  f.comment(`${merged} head=${tip.slice(0, 12)}`);
  f.run(f.args, {}, 1);
  f.comment(`${merged} head=${f.git(f.repo, 'rev-parse', 'main')}`);
  assert.match(f.run(f.args, {}, 1).stderr, /branch has commits after the merged head/);
  f.comment(`${merged.replace('target=release', 'target=main')} head=${tip}`);
  assert.match(f.run(f.args, {}, 1).stderr, /no verified merge on main/);
  f.comment(`${merged} head=${tip}`);
  f.comment(`event=ready pr=https://example.invalid/project/pull/2 head=${kept}`);
  f.comment(`event=merged pr=https://example.invalid/project/pull/3 merged_sha=${siblingMerge} target=release`);
  f.comment(`event=merged pr=https://example.invalid/project/pull/4 head=${sibling} merged_sha=${siblingMerge} target=release`);
  f.set('merged_sha', siblingMerge);
  const out = f.run(f.args);
  assert.match(out.stdout, /kept branch kept/);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && !f.upstream('feature'));
  assert.ok(!f.local('sibling') && !f.upstream('sibling'));
  assert.ok(f.local('kept') && f.upstream('kept'));
});
for (const late of [false, true]) test(`reap keeps a proven sibling checked out ${late ? 'at branch deletion' : 'after planning'}`, (t) => {
  const f = setup(t), tip = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'switch', '-qc', 'sibling');
  f.git(f.wt, 'switch', '-q', 'feature');
  f.git(f.wt, 'push', '-q', 'origin', 'sibling');
  f.close(); f.set('merged_sha', tip);
  f.comment(`event=ready head=${tip}`); f.comment(`event=merged merged_sha=${tip}`);
  const realGit = process.env['PATH']?.split(':').map((p) => join(p, 'git')).find(existsSync);
  assert.ok(realGit);
  const sibling = join(f.dir, 'other-worktree');
  writeFileSync(join(f.bin, 'git'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2), git = ${JSON.stringify(realGit)};
if (${late} ? args[0] === 'branch' && args[1] === '-D' && args.at(-1) === 'sibling'
  : args[0] === 'ls-remote' && args.at(-1) === 'refs/heads/sibling') {
  const out = spawnSync(git, ['-C', ${JSON.stringify(f.repo)}, 'worktree', 'add', ${JSON.stringify(sibling)}, 'sibling']);
  if (out.status) process.exit(out.status);
}
const out = spawnSync(git, args, { stdio: 'inherit' });
process.exit(out.status ?? 1);
`, { mode: 0o755 });
  const out = f.run(f.args);
  assert.match(out.stdout, /kept branch sibling: checked out elsewhere/);
  assert.ok(f.local('sibling') && existsSync(sibling));
  if (!late) assert.ok(f.upstream('sibling'));
});

function breakReap(f: ReturnType<typeof setup>) {
  const realGit = process.env['PATH']?.split(':').map((p) => join(p,'git')).find(existsSync);
  assert.ok(realGit);
  writeFileSync(join(f.bin,'git'), `#!${process.execPath}
const {spawnSync}=require('node:child_process');
const args=process.argv.slice(2);
if (process.env.REAP_BREAK==='push' && args[0]==='push') process.exit(65);
if (process.env.REAP_BREAK==='worktree' && args[0]==='worktree' && args[1]==='remove') process.exit(65);
if (process.env.REAP_BREAK==='branch' && args[0]==='branch' && args[1]==='-D') process.exit(65);
const result=spawnSync(${JSON.stringify(realGit)},args,{stdio:'inherit'});
process.exit(result.status??1);
`,{mode:0o755});

}

for (const stage of ['worktree', 'branch']) test(`reap refuses a replacement terminal after interruption at ${stage}`, (t) => {
  const f = setup(t); f.close(); breakReap(f);
  const args = [...f.args, '--keep-remote'];
  f.run(args, { REAP_BREAK: stage }, 65);
  const replacement = f.terminal(f.name, f.b, { address: 'addr-replacement' });
  f.save(replacement);
  assert.match(f.run(args, {}, 1).stderr, /replacement terminal/);
  assert.ok(f.state().some(s => s.address === replacement.address));
});

test('reap retries and remains idempotent through an aliased removed worktree path', (t) => {
  const f = setup(t); f.close(); breakReap(f);
  const alias = join(f.dir, 'alias');
  symlinkSync(f.dir, alias, 'dir');
  f.set('worktree', join(alias, 'checkout with spaces'));
  f.set('repo', join(alias, 'repo'));
  const args = [...f.args, '--keep-remote'];
  f.run(args, { REAP_BREAK: 'branch' }, 65);
  f.run(args);
  f.run(args);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && f.upstream('feature'));
});

test('full reap records completed stages once after an interrupted reopened generation', (t) => {
  const f = setup(t);
  f.close();
  f.comment('event=reaped stopped=worktree,branch\n\ncleanup=previous-generation');
  f.bd(['reopen', f.b]); f.set('gen', '2'); f.close();
  f.save(f.terminal(f.name, f.b), f.terminal('r-topic', f.b, { state: 'finished' }));
  breakReap(f);
  const args = [...f.args, '--keep-remote'];
  f.run(args, { REAP_BREAK: 'branch', AGENT_COMPOSE: f.wt }, 65);
  f.run(args);
  assert.ok(!f.local('feature') && f.upstream('feature'));
  assert.equal(f.calls('close', 'agent-browser').length, 1);
  const stopped = /^event=reaped stopped=([^\n]+)/.exec(f.history(f.b)[1]?.text ?? '')?.[1]?.split(',');
  assert.deepEqual(stopped?.sort(), ['branch', 'browser', 'compose', 'reviewer', 'worker', 'worktree']);
  f.run(args);
  assert.equal(f.history(f.b).length, 2);
});

test('reap rescans the live checkout after an empty Compose scan on the first attempt', (t) => {
  const f = setup(t); f.close(); breakReap(f);
  const args = [...f.args, '--keep-remote'];
  f.run(args, { REAP_BREAK: 'worktree' }, 65);
  f.run(args, { AGENT_COMPOSE: f.wt });
  assert.deepEqual(f.calls('rm', 'docker').map(call => call.at(-1)), ['ps-mine']);
  assert.equal(f.calls('close', 'agent-browser').length, 2);
});

test('reap preserves a saved sibling checked out elsewhere before retry', (t) => {
  const f = setup(t), tip = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'switch', '-qc', 'sibling');
  f.git(f.wt, 'switch', '-q', 'feature');
  f.git(f.wt, 'push', '-q', 'origin', 'sibling');
  f.close(); f.set('merged_sha', tip);
  f.comment(`event=ready head=${tip}`); f.comment(`event=merged merged_sha=${tip}`);
  breakReap(f);
  f.run(f.args, { REAP_BREAK: 'push' }, 65);
  f.git(f.repo, 'worktree', 'add', join(f.dir, 'sibling-checkout'), 'sibling');
  assert.match(f.run(f.args).stdout, /sibling: checked out elsewhere/);
  assert.ok(f.local('sibling') && f.upstream('sibling'));
});

test('reap refuses a retry when the upstream base no longer contains the merge', (t) => {
  const f = setup(t);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'merge');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  f.close(); f.set('merged_sha', f.git(f.repo, 'rev-parse', 'HEAD'));
  breakReap(f);
  f.run(f.args, { REAP_BREAK: 'push' }, 65);
  f.git(f.repo, 'push', '-qf', 'origin', 'HEAD^:refs/heads/main');
  assert.match(f.run(f.args, {}, 1).stderr, /no verified merge on main/);
  assert.ok(existsSync(f.wt) && f.upstream('feature'));
});

test('reap refuses a replacement worktree even with the same branch and tip', (t) => {
  const f = setup(t); f.close(); breakReap(f);
  const args = [...f.args, '--keep-remote'];
  f.run(args, { REAP_BREAK: 'worktree' }, 65);
  f.git(f.repo, 'worktree', 'remove', f.wt);
  f.git(f.repo, 'worktree', 'add', f.wt, 'feature');
  assert.match(f.run(args, {}, 1).stderr, /replacement worktree/);
  assert.ok(existsSync(f.wt));
});

for (const keepRemote of [true, false]) test(`reap resumes ${keepRemote ? 'keep-remote' : 'merged cleanup'} with the saved primary ref already absent`, (t) => {
  const f = setup(t); f.close(); breakReap(f);
  f.set('merged_sha', f.git(f.repo, 'rev-parse', 'main'));
  const args = keepRemote ? [...f.args, '--keep-remote'] : f.args;
  f.run(args, { REAP_BREAK: 'worktree' }, 65);
  f.git(f.repo, 'update-ref', '-d', 'refs/heads/feature');
  f.run(args);
  assert.ok(!existsSync(f.wt));
  assert.equal(f.upstream('feature'), keepRemote);
});

test('reap preserves completed Compose evidence when process discovery fails', (t) => {
  const f = setup(t); f.close();
  const tool = 'python3';
  const real = process.env['PATH']?.split(':').map((p) => join(p, tool)).find(existsSync);
  assert.ok(real);
  writeFileSync(join(f.bin, tool), `#!${process.execPath}
const {spawnSync}=require('node:child_process');
if (process.argv.at(-1) === ${JSON.stringify(`ORCH_BEAD=${f.b}`)}) process.exit(65);
const result=spawnSync(${JSON.stringify(real)},process.argv.slice(2),{stdio:'inherit'});
process.exit(result.status??1);
`, { mode: 0o755 });
  const args = [...f.args, '--keep-remote'];
  f.run(args, { AGENT_COMPOSE: f.wt }, 65);
  rmSync(join(f.bin, tool));
  f.run(args);
  assert.equal(f.calls('rm', 'docker').length, 1);
  assert.match(f.history(f.b)[0]?.text ?? '', /^event=reaped stopped=browser,compose,worktree,branch/);
});

for (const failure of ['container', 'volume']) test(`reap warns about Compose orphans after interruption at ${failure}`, (t) => {
  const f = setup(t); f.close();
  const docker = join(f.bin, 'docker');
  writeFileSync(docker, `#!${process.execPath}
const {existsSync,writeFileSync}=require('node:fs');
const removed=existsSync('container-removed');
const [cmd, sub]=process.argv.slice(2);
if (cmd==='ps' && sub==='-a' && !removed) console.log('mine\\t'+process.env.AGENT_COMPOSE);
if (cmd==='ps' && sub==='-aq' && !removed) console.log('container');
if (cmd==='rm') {
  writeFileSync('container-removed','');
  if (process.env.REAP_BREAK==='container') process.exit(65);
}
if (cmd==='volume' && sub==='ls') {
  if (process.env.REAP_BREAK==='volume') process.exit(65);
  if (!existsSync('volume-removed')) console.log('volume');
}
if (cmd==='volume' && sub==='rm') writeFileSync('volume-removed','');
`, { mode: 0o755 });
  const args = [...f.args, '--keep-remote'];
  f.run(args, { AGENT_COMPOSE: f.wt, REAP_BREAK: failure }, 65);
  assert.match(f.run(args).stderr, /Compose cleanup incomplete: unverified volumes or networks may remain/);
  const stopped = failure === 'volume' ? 'browser,compose,worktree,branch' : 'browser,worktree,branch';
  assert.match(f.history(f.b)[0]?.text ?? '', new RegExp(`^event=reaped stopped=${stopped}`));
  assert.ok(!existsSync(join(f.dir, 'volume-removed')));
});

test('reap refuses a ref changed immediately before Git starts branch deletion', (t) => {
  const f = setup(t); f.close();
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'updated tip');
  const tip = f.git(f.repo, 'rev-parse', 'main');
  const realGit = process.env['PATH']?.split(':').map((p) => join(p, 'git')).find(existsSync);
  assert.ok(realGit);
  writeFileSync(join(f.bin, 'git'), `#!${process.execPath}
const {spawnSync}=require('node:child_process');
const args=process.argv.slice(2), git=${JSON.stringify(realGit)};
if (args[0]==='branch' && args[1]==='-D') {
  const env={...process.env,GIT_CONFIG_COUNT:'0'};
  const changed=spawnSync(git,['update-ref','refs/heads/feature',${JSON.stringify(tip)}],{env,stdio:'inherit'});
  if (changed.status) process.exit(changed.status);
}
const result=spawnSync(git,args,{stdio:'inherit'});
process.exit(result.status??1);
`, {mode:0o755});
  assert.match(f.run([...f.args, '--keep-remote'], {}, 1).stderr, /local tip changed/);
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), tip);
});

test('worker reap keeps unpushed work: keep-remote requires clean pushed head and leaves that remote evidence in place',t=>{
 const f=setup(t);f.close();const args=[...f.args,'--keep-remote'];
 writeFileSync(join(f.wt,'change'),'x');f.run(args,{},1);rmSync(join(f.wt,'change'));
 f.git(f.wt,'commit','--allow-empty','-qm','unpublished');f.run(args,{},1);f.git(f.wt,'push','-q','origin','feature');f.run(args);
 assert.ok(f.upstream('feature')&&!f.local('feature')&&!existsSync(f.wt));
});
test('abandonment requires an authentic latest settlement on a closed task with no later activity', t => {
  const f = setup(t); f.close();
  f.comment('event=settled result=abandoned', 'w-impostor'); f.run(f.args, {}, 1);
  f.comment('event=settled result=abandoned');
  f.comment('event=dispatched agent=w-topic'); f.run(f.args, {}, 1);
  f.comment('event=settled result=abandoned'); f.bd(['reopen', f.b]); f.run(f.args, {}, 1);
  assert.ok(existsSync(f.wt) && f.upstream('feature'));
});

function interruptedLease(f: ReturnType<typeof setup>) {
 f.close(); f.comment('event=settled result=abandoned');
 const before=f.git(f.repo,'rev-parse','feature');f.git(f.repo,'commit','--allow-empty','-qm','interloper');const after=f.git(f.repo,'rev-parse','main');
 const realGit=process.env['PATH']?.split(':').map(p=>join(p,'git')).find(existsSync);assert.ok(realGit);
 writeFileSync(join(f.bin,'git'),`#!${process.execPath}\nconst {spawnSync}=require('node:child_process'),args=process.argv.slice(2);if(args[0]==='push'){const lease=args.find(a=>a.startsWith('--force-with-lease='));if(lease!==${JSON.stringify(`--force-with-lease=refs/heads/feature:${before}`)})process.exit(52);spawnSync(${JSON.stringify(realGit)},['--git-dir',${JSON.stringify(f.remote)},'fetch',${JSON.stringify(f.repo)},'main:refs/heads/feature']);}const out=spawnSync(${JSON.stringify(realGit)},args,{stdio:'inherit'});process.exit(out.status??1);\n`,{mode:0o755});
 f.run(f.args,{},1);assert.equal(f.git(f.remote,'rev-parse','feature'),after);assert.ok(existsSync(f.wt)&&f.local('feature'));assert.equal(f.calls('close','agent-browser').length,0);
 rmSync(join(f.bin,'git'));
 return { before, after };
}

for (const present of [true, false]) test(`reap retains its old lease with checkout ${present ? 'present' : 'removed'}`, t => {
  const f = setup(t); const { after } = interruptedLease(f);
  if (!present) f.git(f.repo, 'worktree', 'remove', f.wt);
  assert.match(f.run(f.args, {}, 1).stderr, /remote tip changed/);
  assert.equal(f.git(f.remote, 'rev-parse', 'feature'), after);
  assert.ok(f.local('feature'));
  assert.equal(f.calls('close', 'agent-browser').length, 0);
});

test('reap refuses a saved abandonment invalidated by a later report', t => {
  const f = setup(t); interruptedLease(f);
  f.comment('event=report kind=ready-local', f.name);
  assert.match(f.run(f.args, {}, 1).stderr, /abandonment is no longer authorized/);
  assert.ok(existsSync(f.wt));
});

test('reap refuses a changed local ref despite an already absent remote ref', t => {
  const f = setup(t); const { before, after } = interruptedLease(f);
  f.git(f.repo, 'worktree', 'remove', f.wt);
  f.git(f.remote, 'update-ref', '-d', 'refs/heads/feature');
  f.git(f.repo, 'update-ref', 'refs/heads/feature', after, before);
  assert.match(f.run(f.args, {}, 1).stderr, /local tip changed/);
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), after);
});

test('reap refuses a changed push destination on retry', t => {
  const f = setup(t); interruptedLease(f);
  f.git(f.repo, 'remote', 'set-url', '--push', 'origin', f.repo);
  assert.match(f.run(f.args, {}, 1).stderr, /origin must use the same fetch and push destination/);
  assert.ok(f.local('feature') && f.upstream('feature'));
});

test('reap uses the named remote across retries without persisting or re-rewriting its URL', t => {
  const f = setup(t); f.close(); breakReap(f);
  f.comment('event=settled result=abandoned');
  const decoy = join(f.dir, 'decoy.git');
  f.git(f.dir, 'clone', '-q', '--bare', f.remote, decoy);
  const alias = 'fixture://user:secret@example.invalid/origin';
  f.git(f.repo, 'remote', 'set-url', 'origin', alias);
  f.git(f.repo, 'config', `url.${f.remote}.insteadOf`, alias);
  f.git(f.repo, 'config', `url.${decoy}.insteadOf`, f.remote);
  f.git(f.repo, 'config', `url.${decoy}.pushInsteadOf`, 'unrelated:');
  f.run(f.args, { REAP_BREAK: 'push' }, 65);
  const state = join(f.dir, 'state', 'reap');
  const [file] = readdirSync(state);
  assert.ok(file);
  const plan = readFileSync(join(state, file), 'utf8');
  assert.equal(JSON.parse(plan).remote, 'origin');
  for (const value of [alias, f.remote, decoy]) assert.ok(!plan.includes(value));
  f.run(f.args);
  assert.ok(!f.upstream('feature'));
  assert.ok(f.git(decoy, 'show-ref', '--verify', 'refs/heads/feature'));
});

test('reap refuses a relative origin shared by two different checkouts', t => {
  const f = setup(t); f.close();
  f.comment('event=settled result=abandoned');
  for (const path of [f.repo, f.wt]) f.git(path, 'clone', '-q', '--bare', f.remote, 'relative.git');
  f.git(f.repo, 'remote', 'set-url', 'origin', './relative.git');
  assert.match(f.run(f.args, {}, 1).stderr, /worktree-independent origin/);
  for (const path of [f.repo, f.wt]) assert.ok(f.git(join(path, 'relative.git'), 'show-ref', '--verify', 'refs/heads/feature'));
});

test('reap refuses new uncommitted work before replaying saved effects', t => {
  const f = setup(t); f.close(); breakReap(f);
  const args = [...f.args, '--keep-remote'];
  f.run(args, { REAP_BREAK: 'worktree' }, 65);
  writeFileSync(join(f.wt, 'keep-me'), 'uncommitted');
  assert.match(f.run(args, {}, 1).stderr, /uncommitted work/);
  assert.ok(existsSync(join(f.wt, 'keep-me')) && f.local('feature'));
});

test('reap reconciles an already absent leased remote ref', t => {
  const f = setup(t); interruptedLease(f);
  f.git(f.repo, 'worktree', 'remove', f.wt);
  f.git(f.remote, 'update-ref', '-d', 'refs/heads/feature');
  f.run(f.args);
  assert.ok(!f.local('feature') && !f.upstream('feature'));
  const stopped = /^event=reaped stopped=([^\n]+)/.exec(f.history(f.b).at(-1)?.text ?? '')?.[1]?.split(',');
  assert.deepEqual(stopped?.sort(), ['branch', 'remote-branch', 'worktree']);
});

test('keep-remote retry refuses removal after losing publication proof', t => {
  const f = setup(t); f.close(); breakReap(f);
  const args = [...f.args, '--keep-remote'];
  f.run(args, { REAP_BREAK: 'branch' }, 65);
  f.git(f.remote, 'update-ref', '-d', 'refs/heads/feature');
  f.run(args, {}, 128);
  assert.ok(f.local('feature'));
});

test('keep-remote rechecks its saved tip when the local ref is absent but the checkout survives', t => {
  const f = setup(t); f.close(); breakReap(f);
  const args = [...f.args, '--keep-remote'];
  f.run(args, { REAP_BREAK: 'worktree' }, 65);
  f.git(f.repo, 'update-ref', '-d', 'refs/heads/feature');
  f.git(f.remote, 'update-ref', '-d', 'refs/heads/feature');
  f.run(args, {}, 128);
  assert.ok(existsSync(f.wt));
});

test('ported retry can verify the patch after its pinned primary ref disappears', t => {
  const f = setup(t); f.close(); breakReap(f);
  f.comment('event=settled result=succeeded');
  writeFileSync(join(f.wt, 'patch.txt'), 'result');
  writeFileSync(join(f.repo, 'patch.txt'), 'result');
  const args = [...f.args, '--ported', f.repo];
  f.run(args, { REAP_BREAK: 'worktree' }, 65);
  f.git(f.repo, 'update-ref', '-d', 'refs/heads/feature');
  f.run(args);
  assert.ok(!existsSync(f.wt) && f.upstream('feature'));
});

test('ported cleanup requires closed/succeeded, distinct destination and reverse-applicable nonempty tracked plus untracked diff',t=>{
 const f=setup(t),args=[...f.args,'--ported',f.repo]; f.run(args,{},1);f.close();f.run(args,{},1);
 f.comment('event=settled result=succeeded');f.run(args,{},1);writeFileSync(join(f.wt,'patch.txt'),'result');f.run(args,{},1);
 f.run([...f.args,'--ported',f.wt],{},1);writeFileSync(join(f.repo,'patch.txt'),'result');f.run(args);
 assert.ok(!existsSync(f.wt)&&!f.local('feature')&&f.upstream('feature')&&existsSync(join(f.repo,'patch.txt')));
});
