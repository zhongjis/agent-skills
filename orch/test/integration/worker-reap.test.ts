import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { caller } from '../fixtures/agent.ts';
import { setup } from '../fixtures/worker-reap.ts';

import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync, symlinkSync } from 'node:fs';
import { url } from '../fixtures/settle-github.ts';

test('worker reap --full refuses before close and checks root/home, metadata/branch/repo/terminal binding and assignee before any destructive action',async () =>{
  const ctx = testContext();
 const f=setup(ctx),args=f.args;await f.run(args,{},1);f.close();await f.run(args,{HC_TERMINAL_ID:''},1);await f.run(['worker','reap'],{},2);
 for(const path of ['/',join(f.dir,'home')]) { f.set('worktree',path);await f.run(args,{},1); }
 f.set('worktree',f.wt);
 f.bd(['update',f.b,'--unset-metadata','worktree','--unset-metadata','branch']);await f.run(args,{},1);f.set('worktree',f.repo);await f.run(args,{},1);
 f.set('worktree',f.wt);f.set('branch','other');await f.run(args,{},1);f.set('branch','feature');
 const other=join(f.dir,'another-repo');mkdirSync(other);f.git(other,'init','-q');f.set('repo',other);await f.run(args,{},1);f.set('repo',f.repo);
 f.git(f.wt,'switch','-qc','renamed');await f.run(args,{},1);f.git(f.wt,'switch','-q','feature');
 f.save(f.terminal(f.name,f.b,{cwd:f.repo}));await f.run(args,{},1);f.save();await f.run(args,{},1);
 assert.equal(f.calls('close','agent-browser').length,0);assert.ok(existsSync(f.wt)&&f.local('feature')&&f.upstream('feature'));
});

test('merged full reap validates authoritative ready/merge ordering, cleanliness, remote tip and split sibling proof',async () =>{
  const ctx = testContext();
 const f=setup(ctx),base=f.git(f.repo,'rev-parse','HEAD');
 f.git(f.wt,'switch','-qc','sibling');f.git(f.wt,'commit','--allow-empty','-qm','sibling');const sibling=f.git(f.wt,'rev-parse','HEAD');
 f.git(f.wt,'switch','-qc','kept');f.git(f.wt,'commit','--allow-empty','-qm','unmerged');f.git(f.wt,'switch','-q','feature');
 f.git(f.wt,'commit','--allow-empty','-qm','primary');const tip=f.git(f.wt,'rev-parse','HEAD');
 f.git(f.wt,'push','-q','origin','sibling','kept');f.close();f.set('merged_sha',base);
 // A merged base by itself cannot prove a squash-merged feature tip.
 await f.run(f.args,{},1);f.comment('event=ready head='+tip,'w-worker');f.comment(`event=merged merged_sha=${base}`);await f.run(f.args,{},1);
 f.comment('event=ready head='+sibling);f.comment('event=merged merged_sha='+base);f.comment('event=ready head='+tip);await f.run(f.args,{},1);
 f.comment('event=ready pr=https://example.invalid/project/pull/1');
 f.comment('event=merged merged_sha='+base);f.comment('event=ready head='+base); // post-merge ready cannot authorize a different tip.
 const dirty=join(f.wt,'untracked');writeFileSync(dirty,'dirty');await f.run(f.args,{},1);rmSync(dirty);await f.run(f.args,{},1); // origin still at base
 f.git(f.wt,'push','-q','origin','feature');
 f.save(f.terminal(f.name,f.b),f.terminal('r-topic',f.b,{state:'finished'}));
 writeFileSync(join(f.repo,'.git/hooks/pre-push'),'#!/bin/sh\nexit 1\n',{mode:0o755});
 const out=await f.run(f.args);assert.match(out.stdout,/kept branch kept/);assert.ok(!existsSync(f.wt));
 assert.ok(!f.local('feature')&&!f.upstream('feature')&&!f.local('sibling')&&!f.upstream('sibling'));
 assert.ok(f.local('kept')&&f.upstream('kept'));assert.equal(f.state().length,1);assert.match(f.history(f.b).at(-1)?.text??'',/sibling-branches/);
 await f.run(f.args); // closed task whose worktree and branch are already gone
});

test('full reap uses ordered legacy ready for a scoped merge without borrowing another PR head', async () => {
  const ctx = testContext();
  const f = setup(ctx), base = f.git(f.repo, 'rev-parse', 'HEAD');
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
  assert.match((await f.run(f.args, {}, 1)).stderr, /no usable orchestrator merged head/);
  f.comment(ready);
  assert.match((await f.run(f.args, {}, 1)).stderr, /no usable orchestrator merged head/);
  f.comment(`event=ready pr=https://example.invalid/project/pull/3 head=${base}`);
  f.comment(`event=merged pr=https://example.invalid/project/pull/3 merged_sha=${sha}`);
  assert.match((await f.run(f.args, {}, 1)).stderr, /branch has commits after the merged head/);
  f.comment(merge);
  assert.match((await f.run(f.args, {}, 1)).stderr, /no usable orchestrator merged head/);

  f.comment(ready);
  f.comment(merge);
  await f.run(f.args);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && !f.upstream('feature'));
});

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const shell = Bun.which('bash');
assert.ok(shell);

for (const late of [false, true]) test(`reap keeps a proven sibling checked out ${late ? 'at branch deletion' : 'after planning'}`, async () => {
  const ctx = testContext();
  const f = setup(ctx), tip = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'switch', '-qc', 'sibling');
  f.git(f.wt, 'switch', '-q', 'feature');
  f.git(f.wt, 'push', '-q', 'origin', 'sibling');
  f.close(); f.set('merged_sha', tip);
  f.comment(`event=ready head=${tip}`); f.comment(`event=merged merged_sha=${tip}`);
  const realGit = process.env['PATH']?.split(':').map((p) => join(p, 'git')).find(existsSync);
  assert.ok(realGit);
  const sibling = join(f.dir, 'other-worktree');
  f.tools.delete('git');
  const trigger = late ? 'branch:-D:sibling' : 'ls-remote:*:refs/heads/sibling';
  writeFileSync(join(f.bin, 'git'), `#!${shell}
for last do :; done
case "$1:$2:$last" in
  ${trigger}) ${quote(realGit)} -C ${quote(f.repo)} worktree add ${quote(sibling)} sibling >/dev/null 2>&1 || exit $? ;;
esac
exec ${quote(realGit)} "$@"
`, { mode: 0o755 });
  const out = await f.run(f.args);
  assert.match(out.stdout, /kept branch sibling: checked out elsewhere/);
  assert.ok(f.local('sibling') && existsSync(sibling));
  if (!late) assert.ok(f.upstream('sibling'));
});

test('reap never deletes a primary branch checked out elsewhere at deletion',async () =>{
  const ctx = testContext();
  const f=setup(ctx); f.close(); const other=join(f.dir,'replacement');
  const real=process.env['PATH']?.split(':').map(p=>join(p,'git')).find(existsSync); assert.ok(real);
  f.tools.delete('git');
  writeFileSync(join(f.bin,'git'),`#!${shell}
if [ "$1:$2" = 'branch:-D' ]; then ${quote(real)} worktree add ${quote(other)} feature >/dev/null || exit $?; fi
exec ${quote(real)} "$@"
`,{mode:0o755});
  assert.match((await f.run([...f.args,'--keep-remote'],{},3)).stderr,/primary branch checked out elsewhere/);
  assert.ok(existsSync(other) && f.local('feature') && f.upstream('feature'));
});

test('reap refuses a ref changed immediately before Git starts branch deletion', async () => {
  const ctx = testContext();
  const f = setup(ctx); f.close();
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'updated tip');
  const tip = f.git(f.repo, 'rev-parse', 'main');
  const realGit = process.env['PATH']?.split(':').map((p) => join(p, 'git')).find(existsSync);
  assert.ok(realGit);
  f.tools.delete('git');
  writeFileSync(join(f.bin, 'git'), `#!${shell}
if [ "$1:$2" = 'branch:-D' ]; then
  GIT_CONFIG_COUNT=0 ${quote(realGit)} update-ref refs/heads/feature ${quote(tip)} || exit $?
fi
exec ${quote(realGit)} "$@"
`, {mode:0o755});
  assert.match((await f.run([...f.args, '--keep-remote'], {}, 3)).stderr, /local tip changed/);
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), tip);
});

test('worker reap keeps unpushed work: keep-remote requires clean pushed head and leaves that remote evidence in place',async () =>{
  const ctx = testContext();
 const f=setup(ctx);f.close();const args=[...f.args,'--keep-remote'];
 writeFileSync(join(f.wt,'change'),'x');await f.run(args,{},1);rmSync(join(f.wt,'change'));
 f.git(f.wt,'commit','--allow-empty','-qm','unpublished');await f.run(args,{},1);f.git(f.wt,'push','-q','origin','feature');await f.run(args);
 assert.ok(f.upstream('feature')&&!f.local('feature')&&!existsSync(f.wt));
});

test('ported cleanup requires closed/succeeded, distinct destination and reverse-applicable nonempty tracked plus untracked diff',async () =>{
  const ctx = testContext();
 const f=setup(ctx),args=[...f.args,'--ported',f.repo]; await f.run(args,{},1);f.close();await f.run(args,{},1);
 f.comment('event=settled result=succeeded');await f.run(args,{},1);writeFileSync(join(f.wt,'patch.txt'),'result');await f.run(args,{},1);
 await f.run([...f.args,'--ported',f.wt],{},1);writeFileSync(join(f.repo,'patch.txt'),'result');await f.run(args);
 assert.ok(!existsSync(f.wt)&&!f.local('feature')&&f.upstream('feature')&&existsSync(join(f.repo,'patch.txt')));
});

test('ported patch alone does not authorize deleting unpublished commits',async () =>{
  const ctx = testContext();
  const f=setup(ctx); f.close();f.comment('event=settled result=succeeded');
  writeFileSync(join(f.wt,'feature.txt'),'unique');f.git(f.wt,'add','.');f.git(f.wt,'commit','-qm','unported commit');
  for (const cwd of [f.wt,f.repo]) writeFileSync(join(cwd,'patch'),'ported');
  assert.match((await f.run([...f.args,'--ported',f.repo],{},1)).stderr,/lacks committed work/);
  assert.ok(existsSync(f.wt) && f.local('feature'));
});

export function breakReap(f: ReturnType<typeof setup>) {
  const realGit = process.env['PATH']?.split(':').map((p) => join(p,'git')).find(existsSync);
  assert.ok(realGit);
  f.tools.delete('git');
  const git = quote(realGit);
  const marker = quote(join(f.dir, 'deleted'));
  writeFileSync(join(f.bin,'git'), `#!${shell}
case "$REAP_BREAK:$1:$2" in
  push:push:*|worktree:worktree:remove|branch:branch:-D) exit 65 ;;
  readback:ls-remote:*) if [ -e ${marker} ]; then exit 65; fi ;;
  readback:push:*) ${git} "$@" && : > ${marker}; exit 65 ;;
esac
exec ${git} "$@"
`,{mode:0o755});

}

async function interruptedLease(f: ReturnType<typeof setup>) {
 f.close(); const tip=f.git(f.repo,'rev-parse','feature'); f.comment(`event=merged head=${tip} merged_sha=${tip} target=main pr=${url}`);
 const before=f.git(f.repo,'rev-parse','feature');f.git(f.repo,'commit','--allow-empty','-qm','interloper');const after=f.git(f.repo,'rev-parse','main');
 const realGit=process.env['PATH']?.split(':').map(p=>join(p,'git')).find(existsSync);assert.ok(realGit);
 f.tools.delete('git');
 writeFileSync(join(f.bin,'git'),`#!${shell}
if [ "$1" = push ]; then
  for arg do
    case "$arg" in --force-with-lease=*) lease=$arg; break ;; esac
  done
  [ "$lease" = ${quote(`--force-with-lease=refs/heads/feature:${before}`)} ] || exit 52
  ${quote(realGit)} --git-dir ${quote(f.remote)} fetch ${quote(f.repo)} main:refs/heads/feature
fi
exec ${quote(realGit)} "$@"
`,{mode:0o755});
 await f.run(f.args,{},1);assert.equal(f.git(f.remote,'rev-parse','feature'),after);assert.ok(existsSync(f.wt)&&f.local('feature'));assert.equal(f.calls('close','agent-browser').length,0);
 rmSync(join(f.bin,'git'));
 return { before, after };
}

test('full reap uses the primary squash proof without ready when a sibling merged last', async () => {
  const ctx = testContext();
  const f = setup(ctx);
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
  await f.run(f.args, {}, 1);
  f.comment(`${merged} head=${tip.slice(0, 12)}`);
  await f.run(f.args, {}, 1);
  f.comment(`${merged} head=${f.git(f.repo, 'rev-parse', 'main')}`);
  assert.match((await f.run(f.args, {}, 1)).stderr, /branch has commits after the merged head/);
  f.comment(`${merged.replace('target=release', 'target=main')} head=${tip}`);
  assert.match((await f.run(f.args, {}, 1)).stderr, /no verified merge on main/);
  f.comment(`${merged} head=${tip}`);
  f.comment(`event=ready pr=https://example.invalid/project/pull/2 head=${kept}`);
  f.comment(`event=merged pr=https://example.invalid/project/pull/3 merged_sha=${siblingMerge} target=release`);
  f.comment(`event=merged pr=https://example.invalid/project/pull/4 head=${sibling} merged_sha=${siblingMerge} target=release`);
  f.set('merged_sha', siblingMerge);
  const out = await f.run(f.args);
  assert.match(out.stdout, /kept branch kept/);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && !f.upstream('feature'));
  assert.ok(!f.local('sibling') && !f.upstream('sibling'));
  assert.ok(f.local('kept') && f.upstream('kept'));
});

test('reap preserves a sibling checked out elsewhere before retry', async () => {
  const ctx = testContext();
  const f = setup(ctx), tip = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'switch', '-qc', 'sibling');
  f.git(f.wt, 'switch', '-q', 'feature');
  f.git(f.wt, 'push', '-q', 'origin', 'sibling');
  f.close(); f.set('merged_sha', tip);
  f.comment(`event=ready head=${tip}`); f.comment(`event=merged merged_sha=${tip}`);
  breakReap(f);
  await f.run(f.args, { REAP_BREAK: 'push' }, 1);
  f.git(f.repo, 'worktree', 'add', join(f.dir, 'sibling-checkout'), 'sibling');
  assert.match((await f.run(f.args)).stdout, /sibling: checked out elsewhere/);
  assert.ok(f.local('sibling') && f.upstream('sibling'));
});

test('reap refuses a retry when the upstream base no longer contains the merge', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'merge');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  f.close(); f.set('merged_sha', f.git(f.repo, 'rev-parse', 'HEAD'));
  breakReap(f);
  await f.run(f.args, { REAP_BREAK: 'push' }, 1);
  f.git(f.repo, 'push', '-qf', 'origin', 'HEAD^:refs/heads/main');
  assert.match((await f.run(f.args, {}, 1)).stderr, /no verified merge on main/);
  assert.ok(existsSync(f.wt) && f.upstream('feature'));
});

for (const present of [true, false]) test(`reap retains its old lease with checkout ${present ? 'present' : 'removed'}`, async () => {
  const ctx = testContext();
  const f = setup(ctx); const { after } = await interruptedLease(f);
  if (!present) f.git(f.repo, 'worktree', 'remove', f.wt);
  assert.match((await f.run(f.args, {}, 1)).stderr, /remote tip changed/);
  assert.equal(f.git(f.remote, 'rev-parse', 'feature'), after);
  assert.ok(f.local('feature'));
  assert.equal(f.calls('close', 'agent-browser').length, 0);
});

test('reap refuses a changed local ref despite an already absent remote ref', async () => {
  const ctx = testContext();
  const f = setup(ctx); const { before, after } = await interruptedLease(f);
  f.git(f.repo, 'worktree', 'remove', f.wt);
  f.git(f.remote, 'update-ref', '-d', 'refs/heads/feature');
  f.git(f.repo, 'update-ref', 'refs/heads/feature', after, before);
  assert.match((await f.run(f.args, {}, 1)).stderr, /without a matching merged head/);
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), after);
});

test('reap reports uncertainty when remote deletion succeeds but readback is unavailable', async () => {
  const ctx = testContext();
  const f = setup(ctx); f.close(); breakReap(f);
  const tip = f.git(f.repo, 'rev-parse', 'feature');
  f.comment(`event=merged head=${tip} merged_sha=${tip} target=main pr=${url}`);
  await f.run(f.args, { REAP_BREAK: 'readback' }, 3);
  assert.equal(f.upstream('feature'), false);
  assert.ok(existsSync(f.wt) && f.local('feature'));
  await f.run(f.args);
});

test('keep-remote accepts distinct GitHub URL forms for the same repository', async () => {
  const ctx = testContext();
  const f = setup(ctx); f.close();
  f.git(f.repo, 'remote', 'set-url', '--push', 'origin', 'https://github.com/fixture/target.git');
  await f.run([...f.args, '--keep-remote']);
  assert.ok(f.upstream('feature') && !f.local('feature'));
});

test('reap refuses a changed push destination on retry', async () => {
  const ctx = testContext();
  const f = setup(ctx); await interruptedLease(f);
  f.git(f.repo, 'remote', 'set-url', '--push', 'origin', f.repo);
  assert.match((await f.run(f.args, {}, 1)).stderr, /push destination is not the authorized/);
  assert.ok(f.local('feature') && f.upstream('feature'));
});

test('reap refuses absence proved on a fetch mirror instead of the push repository', async () => {
  const ctx = testContext();
  const f = setup(ctx), source = f.git(f.repo,'config','remote.origin.url');
  const mirror = join(f.dir,'mirror.git'), tip = f.git(f.repo,'rev-parse','feature');
  f.git(f.repo,'clone','-q','--bare','--single-branch','--branch','main',f.remote,mirror);
  f.git(f.repo,'commit','--allow-empty','-qm','remote feature advanced');
  const advanced = f.git(f.repo,'rev-parse','main');
  f.git(f.repo,'push','-q','origin','main:refs/heads/feature');
  f.close(); f.set('merged_sha',tip);
  const push = 'ssh://git@github.com/fixture/target.git';
  f.git(f.repo,'config',`url.${mirror}.insteadOf`,source);
  f.git(f.repo,'config',`url.${push}.pushInsteadOf`,source);
  assert.equal(f.git(f.repo,'remote','get-url','--push','origin'),push);
  assert.equal(f.upstream('feature'),false);
  assert.match((await f.run(f.args,{},1)).stderr,/fetch and push destinations differ/);
  assert.equal(f.git(f.remote,'rev-parse','feature'),advanced);
  assert.ok(f.local('feature') && existsSync(f.wt));
});

test('reap reconciles an already absent leased remote ref', async () => {
  const ctx = testContext();
  const f = setup(ctx); await interruptedLease(f);
  f.git(f.repo, 'worktree', 'remove', f.wt);
  f.git(f.remote, 'update-ref', '-d', 'refs/heads/feature');
  await f.run(f.args);
  assert.ok(!f.local('feature') && !f.upstream('feature'));
  const stopped = /^event=reaped stopped=([^\n]+)/.exec(f.history(f.b).at(-1)?.text ?? '')?.[1]?.split(',');
  assert.deepEqual(stopped?.sort(), ['branch', 'worktree']);
});

function v2Plan(f: ReturnType<typeof setup>) {
  const dir=join(f.dir,'state','reap'); mkdirSync(dir,{recursive:true});
  const root=realpathSync(f.wt), key=JSON.stringify([caller,f.b,root,f.name]);
  const file=join(dir,`${createHash('sha256').update(key).digest('hex')}.json`);
  const operation=randomUUID(), tip=f.git(f.wt,'rev-parse','HEAD');
  writeFileSync(join(f.git(f.wt,'rev-parse','--absolute-git-dir'),'orch-reap-identity'),operation);
  writeFileSync(file,JSON.stringify({repo:realpathSync(f.repo),branch:'feature',options:JSON.stringify(['feature',true,null]),operation,generation:1,remote:'origin',abandoned:false,
    refs:[{name:'feature',tip,remote:null}],terminals:[],resources:[],composePending:false,worktreeRemoved:false}));
  return file;
}

for (const stage of ['worktree', 'branch']) test(`reap refuses a replacement terminal after interruption at ${stage}`, async () => {
  const ctx = testContext();
  const f = setup(ctx); f.close(); breakReap(f);
  const args = [...f.args, '--keep-remote'];
  f.comment(`event=dispatched agent=${f.name} terminal=addr-original`);
  await f.run(args, { REAP_BREAK: stage }, 3);
  const replacement = f.terminal(f.name, f.b, { address: 'addr-replacement' });
  f.save(replacement);
  assert.match((await f.run(args, {}, 1)).stderr, /replacement terminal/);
  assert.ok(f.state().some(s => s.address === replacement.address));
});

test('reap retries and remains idempotent through an aliased removed worktree path', async () => {
  const ctx = testContext();
  const f = setup(ctx); f.close(); breakReap(f);
  const alias = join(f.dir, 'alias');
  symlinkSync(f.dir, alias, 'dir');
  f.set('worktree', join(alias, 'checkout with spaces'));
  f.set('repo', join(alias, 'repo'));
  const args = f.args, tip=f.git(f.repo,'rev-parse','feature');
  f.comment(`event=merged head=${tip} merged_sha=${tip} target=main pr=${url}`);
  await f.run(args, { REAP_BREAK: 'branch' }, 3);
  await f.run(args); await f.run(args);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && !f.upstream('feature'));
});

test('reap rescans the live checkout after an empty Compose scan on the first attempt', async () => {
  const ctx = testContext();
  const f = setup(ctx); f.close(); breakReap(f);
  const args = [...f.args, '--keep-remote'];
  await f.run(args, { REAP_BREAK: 'worktree' }, 3);
  await f.run(args, { AGENT_COMPOSE: f.wt });
  assert.deepEqual(f.calls('rm', 'docker').map(call => call.at(-1)), ['ps-mine']);
  assert.equal(f.calls('close', 'agent-browser').length, 2);
});

test('reap refuses new uncommitted work before retrying resource cleanup', async () => {
  const ctx = testContext();
  const f = setup(ctx); f.close(); breakReap(f);
  const args = [...f.args, '--keep-remote'];
  await f.run(args, { REAP_BREAK: 'worktree' }, 3);
  writeFileSync(join(f.wt, 'keep-me'), 'uncommitted');
  assert.match((await f.run(args, {}, 1)).stderr, /uncommitted work/);
  assert.ok(existsSync(join(f.wt, 'keep-me')) && f.local('feature'));
});

test('full reap refuses when a v2 reap journal is present and ignores unrelated malformed files', async () => {
  const ctx = testContext();
  const f = setup(ctx, { bind: false });
  f.close();
  // bd records whole seconds; make the legacy checkout unambiguously older than the close.
  const birth = statSync(f.git(f.wt, 'rev-parse', '--absolute-git-dir')).birthtimeMs;
  fixtureClosedAt(f, new Date((Math.floor(birth / 1000) + 1) * 1000).toISOString());
  const file = v2Plan(f);
  const args = [...f.args, '--keep-remote'];
  assert.match((await f.run(args, {}, 1)).stderr, /v2 reap journal present: inspect .*\.json/);
  assert.ok(existsSync(file) && existsSync(f.wt) && f.local('feature'));
  rmSync(file);
  writeFileSync(join(f.dir, 'state', 'reap', 'corrupt.json'), '{not-json');
  writeFileSync(join(f.dir, 'state', 'reap', 'other.json'), JSON.stringify({ repo: realpathSync(f.repo), branch: 'feature' }));
  assert.match((await f.run(args, {}, 1)).stderr, /another cleanup identity: inspect .*other\.json/);
  assert.ok(existsSync(f.wt) && f.local('feature'));
  rmSync(join(f.dir, 'state', 'reap', 'other.json'));
  await f.run(args);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && f.upstream('feature'));
});

test('journal-free retry refuses a recreated checkout with the same Git admin path, branch and head',async () =>{
  const ctx = testContext();
  const f=setup(ctx); f.close(); breakReap(f); const args=[...f.args,'--keep-remote'];
  const admin = f.git(f.wt, 'rev-parse', '--absolute-git-dir'), head = f.git(f.wt, 'rev-parse', 'HEAD');
  await f.run(args,{REAP_BREAK:'worktree'},3);
  f.git(f.repo,'worktree','remove',f.wt);f.git(f.repo,'worktree','add',f.wt,'feature');
  assert.equal(f.git(f.wt, 'rev-parse', '--absolute-git-dir'), admin);
  assert.equal(f.git(f.wt, 'rev-parse', 'HEAD'), head);
  assert.match((await f.run(args,{},1)).stderr,/replacement worktree: checkout identity changed/);
  assert.ok(existsSync(f.wt) && f.local('feature') && f.upstream('feature'));
});

test('reap accepts a bound checkout when the filesystem reports zero birthtime', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.close();
  const admin = f.git(f.wt, 'rev-parse', '--absolute-git-dir');
  const shim = join(f.dir, 'no-birthtime.mjs');
  writeFileSync(shim, `import fs from 'node:fs/promises';
const realLstat = fs.lstat;
fs.lstat = async (path, ...options) => {
  const result = await realLstat(path, ...options);
  if (path === ${JSON.stringify(admin)}) result.birthtimeMs = 0;
  return result;
};`);
  await f.run([...f.args, '--keep-remote'], { BUN_OPTIONS: `--preload=${shim}` });
  assert.ok(!existsSync(f.wt) && !f.local('feature') && f.upstream('feature'));
});

test('legacy reap refuses a checkout recreated in the same recorded second as close', async () => {
  const ctx = testContext();
  const f = setup(ctx, { bind: false });
  f.close();
  f.git(f.repo, 'worktree', 'remove', f.wt);
  f.git(f.repo, 'worktree', 'add', f.wt, 'feature');
  const birth = statSync(f.git(f.wt, 'rev-parse', '--absolute-git-dir')).birthtimeMs;
  const closed = new Date(Math.floor(birth / 1000) * 1000).toISOString();
  fixtureClosedAt(f, closed);
  assert.match((await f.run([...f.args, '--keep-remote'], {}, 1)).stderr, /cannot prove checkout predates task close/);
  assert.ok(existsSync(f.wt) && f.local('feature') && f.upstream('feature'));
});

function fixtureClosedAt(f: ReturnType<typeof setup>, closed: string) {
  f.interceptBd(async (args, next) => {
    const output = await next();
    if (args[0] !== 'show' || args[1] !== f.b || output.code !== 0) return output;
    const rows: readonly { readonly closed_at?: string }[] = JSON.parse(output.stdout);
    return { ...output, stdout: JSON.stringify(rows.map(row => ({ ...row, closed_at: closed }))) };
  });
}

test('missing checkout never authorizes keep-remote recovery',async () =>{
  const ctx = testContext();
  const f=setup(ctx);f.close();breakReap(f); const args=[...f.args,'--keep-remote'];
  await f.run(args,{REAP_BREAK:'branch'},3);
  assert.match((await f.run(args,{},1)).stderr,/missing worktree/);assert.ok(f.local('feature') && f.upstream('feature'));
});
