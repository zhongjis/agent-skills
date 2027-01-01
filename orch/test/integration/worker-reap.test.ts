import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { setup } from '../fixtures/worker-reap.ts';
import { CommandError, run as execRun } from '../../src/exec.ts';
import type { ToolFake, ToolResult } from '../../src/exec.ts';

async function previewReap(keep: boolean) {
  const ctx = testContext();
  const f = setup(ctx);
  const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 60_000)']);
  ctx.after(async () => { child.kill(); await child.exited; });
  f.tools.set('python3', () => ({ code: 0, stdout: `${child.pid}\n`, stderr: '' }));
  if (!keep) {
    f.close();
    f.merged();
  }
  f.save(f.terminal(f.name, f.b));
  const snapshot = () => ({
    bead: f.bd(['show', f.b, '--json']), comments: f.history(f.b), terminals: f.state(),
    local: f.git(f.repo, 'show-ref'), upstream: f.git(f.remote, 'show-ref'),
    worktrees: f.git(f.repo, 'worktree', 'list', '--porcelain'),
  });
  const before = snapshot();
  const args = keep ? ['task', 'reap', f.b, '--keep-agent'] : f.args;
  const { stdout } = await f.run([...args, '--dry-run'], { AGENT_COMPOSE: f.wt, AGENT_LISTENER: `pid=${child.pid}` });
  for (const step of ['browser', 'compose', 'processes']) assert.match(stdout, new RegExp(`^would stop ${step} for ${f.name}$`, 'm'));
  assert.match(stdout, /would comment on .*event=reaped/);
  assert.match(stdout, /dry run: no changes\n$/);
  if (keep) assert.match(stdout, /would label terminal w-topic hibernate=ok/);
  else {
    assert.match(stdout, /would push deletion of origin\/feature/);
    assert.match(stdout, /would stop and remove terminal w-topic/);
    assert.match(stdout, /would remove worktree /);
    assert.match(stdout, /would delete local branch feature/);
  }
  assert.deepEqual(snapshot(), before);
  assert.ok(existsSync(f.wt));
  assert.equal(f.calls('close', 'agent-browser').length, 0);
  assert.equal(f.calls('kill').length + f.calls('rm').length + f.calls('label').length, 0);
  assert.equal(f.calls('rm', 'docker').length, 0);
  for (const kind of ['volume', 'network']) assert.ok(f.calls(kind, 'docker').every(call => call[2] === 'ls'));
  assert.ok(f.calls('ps', 'docker').some(call => call.includes('label=com.docker.compose.project=mine')));
  assert.ok(process.kill(child.pid, 0));
}

test('worker reap dry-run previews full cleanup without mutations', () => previewReap(false));
test('worker reap dry-run previews keep-agent cleanup without mutations', () => previewReap(true));

test('worker reap JSON records the deleted branches and stopped steps', async () => {
  const f = setup(testContext());
  f.close();
  f.merged();
  f.save(f.terminal(f.name, f.b));
  const { stdout } = await f.run([...f.args, '--json']);
  assert.deepEqual(JSON.parse(stdout), {
    task: f.b, dry_run: false, stopped: ['remote-branch', 'browser', 'worker', 'branch', 'worktree'],
    deleted: ['origin/feature', 'feature'], kept: [],
  });
  assert.match(f.history(f.b).at(-1)?.text ?? '', /^event=reaped stopped=remote-branch,browser,worker,branch,worktree$/);
});

test('worker reap --full refuses before close and checks root/home, metadata/branch/repo/terminal binding and assignee before any destructive action',async () =>{
  const ctx = testContext();
 const f=setup(ctx),args=f.args;await f.run(args,{},1);f.close();await f.run(args,{HC_TERMINAL_ID:''},1);await f.run(['task', 'reap'],{},2);
 for(const path of ['/',join(f.dir,'home')]) { f.set('worktree',path);await f.run(args,{},1); }
 f.set('worktree',f.wt);
 f.bd(['update',f.b,'--unset-metadata','worktree','--unset-metadata','branch']);await f.run(args,{},1);f.set('worktree',f.repo);await f.run(args,{},1);
 f.set('worktree',f.wt);f.set('branch','other');await f.run(args,{},1);f.set('branch','feature');
 const other=join(f.dir,'another-repo');mkdirSync(other);f.git(other,'init','-q');f.set('repo',other);await f.run(args,{},1);f.set('repo',f.repo);
 f.git(f.wt,'switch','-qc','renamed');await f.run(args,{},1);f.git(f.wt,'switch','-q','feature');
 f.save(f.terminal(f.name,f.b,{cwd:f.repo}));await f.run(args,{},1);f.save();await f.run(args,{},1);
 assert.equal(f.calls('close','agent-browser').length,0);assert.ok(existsSync(f.wt)&&f.local('feature')&&f.upstream('feature'));
});

test('merged full reap validates cleanliness and removes only the task branch', async () => {
  const f = setup(testContext());
  f.git(f.wt, 'switch', '-qc', 'other');
  f.git(f.wt, 'push', '-q', 'origin', 'other');
  f.git(f.wt, 'switch', '-q', 'feature');
  f.merged();
  f.close();
  const dirty = join(f.wt, 'untracked');
  writeFileSync(dirty, 'dirty');
  assert.match((await f.run(f.args, {}, 1)).stderr, /^error=uncommitted_work /);
  rmSync(dirty);
  f.save(f.terminal(f.name, f.b), f.terminal('r-topic', f.b, { state: 'finished' }));
  writeFileSync(join(f.repo, '.git/hooks/pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await f.run(f.args);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && !f.upstream('feature'));
  assert.ok(f.local('other') && f.upstream('other'));
  assert.equal(f.state().length, 1);
  await f.run(f.args);
});

test('full reap refuses commits outside both the merged head and the landing branch', async () => {
  const f = setup(testContext());
  f.merged();
  f.close();
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'unmerged');
  assert.match((await f.run(f.args, {}, 1)).stderr, /^error=branch_ahead_of_merge /);
  assert.ok(existsSync(f.wt) && f.local('feature') && f.upstream('feature'));
});

test('full reap accepts a tip contained only in the recorded landing branch', async () => {
  const f = setup(testContext());
  f.merged(undefined, 'release');
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'land on release');
  f.git(f.wt, 'push', '-q', 'origin', 'feature', 'feature:release');
  f.close();
  await f.run(f.args);
  assert.ok(!f.local('feature') && !f.upstream('feature') && f.upstream('release'));
});

test('full reap refuses to delete the recorded landing branch', async () => {
  const f = setup(testContext());
  f.close();
  f.set('target', 'feature');
  const out = await f.run([...f.args, '--keep-remote'], {}, 1);
  assert.match(out.stderr, /^error=landing_branch_protected /);
  assert.ok(f.local('feature') && f.upstream('feature'));
});

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const shell = '/bin/sh';
const realGitBin = process.env['PATH']?.split(':').map((p) => join(p, 'git')).find(existsSync);
assert.ok(realGitBin);

async function passthroughGit(args: readonly string[], options: Parameters<ToolFake>[1]): Promise<ToolResult> {
  try {
    const stdout = await execRun(realGitBin!, args, {
      cwd: options.cwd, env: options.env,
      ...(options.input !== undefined ? { input: options.input } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    if (error instanceof CommandError) return { code: error.code, stdout: error.stdout, stderr: error.message };
    throw error;
  }
}

function interceptGit(
  f: ReturnType<typeof setup>,
  inProcess: (args: readonly string[], options: Parameters<ToolFake>[1], next: () => Promise<ToolResult>) => Promise<ToolResult>,
  shellBody: (realGit: string) => string,
): () => void {
  if (!process.env['ORCH_TEST_BIN']) {
    f.tools.set('git', (args, options) => inProcess(args, options, () => passthroughGit(args, options)));
    return () => { f.tools.delete('git'); };
  }
  f.tools.delete('git');
  writeFileSync(join(f.bin, 'git'), `#!${shell}\n${shellBody(realGitBin!)}\nexec ${quote(realGitBin!)} "$@"\n`, { mode: 0o755 });
  return () => { rmSync(join(f.bin, 'git')); };
}

test('reap never deletes a primary branch checked out elsewhere at deletion',async () =>{
  const ctx = testContext();
  const f=setup(ctx); f.close(); const other=join(f.dir,'replacement');
  interceptGit(f, async (args, opts, next) => {
    if (args[0] === 'branch' && args[1] === '-D') {
      const add = await passthroughGit(['worktree', 'add', other, 'feature'], opts);
      if (add.code !== 0) return add;
    }
    return next();
  }, (real) => `if [ "$1:$2" = 'branch:-D' ]; then ${quote(real)} worktree add ${quote(other)} feature >/dev/null || exit $?; fi`);
  assert.match((await f.run([...f.args,'--keep-remote'],{},3)).stderr,/primary branch checked out elsewhere/);
  assert.ok(existsSync(other) && f.local('feature') && f.upstream('feature'));
});

test('reap refuses a ref changed immediately before Git starts branch deletion', async () => {
  const ctx = testContext();
  const f = setup(ctx); f.close();
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'updated tip');
  const tip = f.git(f.repo, 'rev-parse', 'main');
  interceptGit(f, async (args, opts, next) => {
    if (args[0] === 'branch' && args[1] === '-D') {
      const upd = await passthroughGit(['update-ref', 'refs/heads/feature', tip], { ...opts, env: { ...opts.env, GIT_CONFIG_COUNT: '0' } });
      if (upd.code !== 0) return upd;
    }
    return next();
  }, (realGit) => `if [ "$1:$2" = 'branch:-D' ]; then\n  GIT_CONFIG_COUNT=0 ${quote(realGit)} update-ref refs/heads/feature ${quote(tip)} || exit $?\nfi`);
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

test.each(['manual', 'watch', 'dispatch'])('closed %s task without a PR permits verified port cleanup', async mode => {
  const f = setup(testContext());
  f.set('mode', mode);
  if (mode === 'manual') f.set('mode_words', '[]');
  else f.set('delivery', 'local');
  f.close();
  f.comment('event=settled result=succeeded unlanded=yes');
  for (const cwd of [f.wt, f.repo]) writeFileSync(join(cwd, 'patch'), 'ported');
  await f.run([...f.args, '--ported', f.repo]);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && f.upstream('feature'));
});

test('closed dispatch task with a verified merge permits full cleanup', async () => {
  const f = setup(testContext());
  f.set('mode', 'dispatch');
  f.merged();
  f.close();
  await f.run(f.args);
  assert.ok(!f.local('feature') && !f.upstream('feature'));
});

test('legacy local squash still requires settlement', async () => {
  const f = setup(testContext());
  f.set('delivery', 'local-squash');
  f.close();
  assert.match((await f.run(f.args, {}, 1)).stderr, /local_settle_required/);
});

test('ported cleanup requires closed/succeeded, distinct destination and reverse-applicable nonempty tracked plus untracked diff',async () =>{
  const ctx = testContext();
 const f=setup(ctx),args=[...f.args,'--ported',f.repo]; await f.run(args,{},1);f.close();await f.run(args,{},1);
 f.comment('event=settled result=succeeded');await f.run(args,{},1);writeFileSync(join(f.wt,'patch.txt'),'result');await f.run(args,{},1);
 await f.run([...f.args,'--ported',f.wt],{},1);writeFileSync(join(f.repo,'patch.txt'),'result');
 const objects = () => f.git(f.repo, 'cat-file', '--batch-check', '--batch-all-objects');
 const before = objects();
 assert.match((await f.run([...args, '--dry-run'])).stdout, /would remove worktree/);
 assert.equal(objects(), before);
 await f.run(args);
 assert.ok(!existsSync(f.wt)&&!f.local('feature')&&f.upstream('feature')&&existsSync(join(f.repo,'patch.txt')));
});

test('ported patch alone does not authorize deleting unpublished commits',async () =>{
  const ctx = testContext();
  const f=setup(ctx); f.close();f.comment('event=settled result=succeeded');
  writeFileSync(join(f.wt,'feature.txt'),'unique');f.git(f.wt,'add','.');f.git(f.wt,'commit','-qm','unported commit');
  for (const cwd of [f.wt,f.repo]) writeFileSync(join(cwd,'patch'),'ported');
  for (const flags of [[], ['--dry-run']]) {
    assert.match((await f.run([...f.args,'--ported',f.repo,...flags],{},1)).stderr,/lacks committed work/);
  }
  assert.ok(existsSync(f.wt) && f.local('feature'));
});

export function breakReap(f: ReturnType<typeof setup>) {
  const markerPath = join(f.dir, 'deleted');
  const marker = quote(markerPath);
  interceptGit(f, async (args, opts, next) => {
    const mode = opts.env['REAP_BREAK'];
    if ((mode === 'push' && args[0] === 'push')
      || (mode === 'worktree' && args[0] === 'worktree' && args[1] === 'remove')
      || (mode === 'branch' && args[0] === 'branch' && args[1] === '-D')) {
      return { code: 65, stdout: '', stderr: '' };
    }
    if (mode === 'readback' && args[0] === 'ls-remote' && existsSync(markerPath)) {
      return { code: 65, stdout: '', stderr: '' };
    }
    if (mode === 'readback' && args[0] === 'push') {
      const res = await next();
      if (res.code === 0) writeFileSync(markerPath, '');
      return { code: 65, stdout: res.stdout, stderr: res.stderr };
    }
    return next();
  }, (realGit) => {
    const git = quote(realGit);
    return `case "$REAP_BREAK:$1:$2" in
  push:push:*|worktree:worktree:remove|branch:branch:-D) exit 65 ;;
  readback:ls-remote:*) if [ -e ${marker} ]; then exit 65; fi ;;
  readback:push:*) ${git} "$@" && : > ${marker}; exit 65 ;;
esac`;
  });
}

async function interruptedLease(f: ReturnType<typeof setup>) {
 f.close(); f.merged();
 const before=f.git(f.repo,'rev-parse','feature');f.git(f.repo,'commit','--allow-empty','-qm','interloper');const after=f.git(f.repo,'rev-parse','main');
 const clear = interceptGit(f, async (args, opts, next) => {
   if (args[0] === 'push') {
     const lease = args.find((arg) => arg.startsWith('--force-with-lease='));
     if (lease !== `--force-with-lease=refs/heads/feature:${before}`) return { code: 52, stdout: '', stderr: '' };
     await passthroughGit(['--git-dir', f.remote, 'fetch', f.repo, 'main:refs/heads/feature'], opts);
   }
   return next();
 }, (realGit) => `if [ "$1" = push ]; then
  for arg do
    case "$arg" in --force-with-lease=*) lease=$arg; break ;; esac
  done
  [ "$lease" = ${quote(`--force-with-lease=refs/heads/feature:${before}`)} ] || exit 52
  ${quote(realGit)} --git-dir ${quote(f.remote)} fetch ${quote(f.repo)} main:refs/heads/feature
fi`);
 await f.run(f.args,{},1);assert.equal(f.git(f.remote,'rev-parse','feature'),after);assert.ok(existsSync(f.wt)&&f.local('feature'));assert.equal(f.calls('close','agent-browser').length,0);
 clear();
 return { before, after };
}

test('reap refuses a retry when the upstream base no longer contains the merge', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'merge');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  f.close(); f.merged();
  breakReap(f);
  await f.run(f.args, { REAP_BREAK: 'push' }, 1);
  f.git(f.repo, 'push', '-qf', 'origin', 'HEAD^:refs/heads/main');
  assert.match((await f.run(f.args, {}, 1)).stderr, /^error=pr_merge_not_on_target /);
  assert.ok(existsSync(f.wt) && f.upstream('feature'));
});

for (const present of [true, false]) test(`reap refuses an unmerged remote tip with checkout ${present ? 'present' : 'removed'}`, async () => {
  const ctx = testContext();
  const f = setup(ctx); const { after } = await interruptedLease(f);
  if (!present) f.git(f.repo, 'worktree', 'remove', f.wt);
  assert.match((await f.run(f.args, {}, 1)).stderr, /^error=remote_tip_changed /);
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
  assert.match((await f.run(f.args, {}, 1)).stderr, /^error=branch_ahead_of_merge /);
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), after);
});

test('reap reports uncertainty when remote deletion succeeds but readback is unavailable', async () => {
  const ctx = testContext();
  const f = setup(ctx); f.close(); breakReap(f);
  f.merged();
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
  const mirror = join(f.dir,'mirror.git');
  f.git(f.repo,'clone','-q','--bare','--single-branch','--branch','main',f.remote,mirror);
  f.git(f.repo,'commit','--allow-empty','-qm','remote feature advanced');
  const advanced = f.git(f.repo,'rev-parse','main');
  f.git(f.repo,'push','-q','origin','main:refs/heads/feature');
  f.close();
  const push = 'ssh://git@github.com/fixture/target.git';
  f.git(f.repo,'config',`url.${mirror}.insteadOf`,source);
  f.git(f.repo,'config',`url.${push}.pushInsteadOf`,source);
  assert.equal(f.git(f.repo,'remote','get-url','--push','origin'),push);
  assert.equal(f.git(f.repo,'ls-remote','--heads','origin','refs/heads/feature').length>0,false);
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
  const args = f.args;
  f.merged();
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
  assert.match((await f.run(args, {}, 1)).stderr, /^error=uncommitted_work message="refusing: uncommitted work/);
  assert.ok(existsSync(join(f.wt, 'keep-me')) && f.local('feature'));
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

test('missing checkout never authorizes keep-remote recovery',async () =>{
  const ctx = testContext();
  const f=setup(ctx);f.close();breakReap(f); const args=[...f.args,'--keep-remote'];
  await f.run(args,{REAP_BREAK:'branch'},3);
  assert.match((await f.run(args,{},1)).stderr,/missing worktree/);assert.ok(f.local('feature') && f.upstream('feature'));
});
