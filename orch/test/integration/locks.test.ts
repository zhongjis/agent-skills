import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext, type Context } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { sha256 } from '../../src/exec.ts';
import { fixture } from '../fixtures/session.ts';

const adapter = new URL('../../src/exec.ts', import.meta.url).href;
const prelude = `import { withLocks, run, CommandError } from ${JSON.stringify(adapter)};`;
const python = execFileSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
const poll = { timeout: 5_000 };
const waitForEOF = `await new Promise(done => process.stdin.once('end', done).resume());`;

function launch(ctx: Context, f: ReturnType<typeof fixture>, source: string) {
  const child = spawn(process.execPath, ['-e', prelude + source], {
    env: f.env, cwd: f.dir, detached: true,
  });
  const exit = once(child, 'exit');
  ctx.after(() => { child.kill('SIGKILL'); });
  return { child, exit };
}

function busy(path: string): boolean {
  const probe = spawnSync(python, ['-I', '-c', `import fcntl, sys
with open(sys.argv[1]) as lock:
    try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: print('busy')`, path], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  return probe.stdout.trim() === 'busy';
}

test('lock acquisition ignores Python modules supplied by the checkout', () => {
  const ctx = testContext();
  const f = fixture(ctx);
  writeFileSync(join(f.dir, 'fcntl.py'), 'raise RuntimeError("checkout module imported")');
  const result = spawnSync(process.execPath, ['-e', prelude + `await withLocks({repo:'r'}, async () => console.log('entered'));`], {
    cwd: f.dir, env: { ...f.env, PYTHONPATH: f.dir }, encoding: 'utf8', timeout: 5_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'entered\n');
});

test('a dead waiter releases its earlier lock while the later lock remains held', async () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const holder = launch(ctx, f, `await withLocks({repo:'r'}, async () => { console.log('entered'); ${waitForEOF} });`);
  await once(holder.child.stdout, 'data');
  const waiter = launch(ctx, f, `await withLocks({group:{kind:'epic',id:'e'},repo:'r'}, async () => {});`);
  const locks = join(f.dir, 'state', 'locks');
  const earlier = join(locks, `epic-${sha256('e')}`);
  await ctx.waitFor(() => assert.ok(busy(earlier)), poll);
  waiter.child.kill('SIGKILL');
  assert.deepEqual(await waiter.exit, [null, 'SIGKILL']);
  await ctx.waitFor(() => assert.equal(busy(earlier), false), poll);
  assert.ok(busy(join(locks, `repo-${sha256('r')}`)));
  holder.child.stdin.end();
  assert.deepEqual(await holder.exit, [0, null]);
}, 10_000);

const shutdownCodes = { 'helper loss': 1, SIGTERM: 143, SIGINT: 130, SIGHUP: 129, SIGQUIT: 131 } as const;
for (const cause of ['helper loss', 'SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT'] as const) {
  test(`${cause} cancels a resistant command and its foreground descendant before action cleanup`, async () => {
    const ctx = testContext();
    const f = fixture(ctx);
    // Record the real helper PID without replacing its flock or EOF behavior.
    if (cause === 'helper loss') writeFileSync(join(f.bin, 'python3'), `#!/bin/sh\necho $$ > helper\nexec "${python}" "$@"\n`, { mode: 0o755 });
    const effect = `import os, signal
from pathlib import Path
signal.signal(signal.SIGTERM, signal.SIG_IGN)
leader = os.getpid()
if os.fork() == 0:
    Path('active').write_text(str(leader))
    signal.pause()
else:
    os.wait()`;
    const owner = launch(ctx, f, `import { writeFileSync } from 'node:fs';
try {
  await withLocks({repo:'r'}, async () => {
    try { await run(${JSON.stringify(python)}, ['-I', '-c', ${JSON.stringify(effect)}]); }
    finally { writeFileSync('cleanup', ''); ${waitForEOF} }
  });
} catch (error) {
  if (!(error instanceof CommandError)) throw error;
  process.exitCode = error.code;
}`);
    const active = await ctx.waitFor(() => {
      const pid = Number(readFileSync(join(f.dir, 'active'), 'utf8'));
      assert.ok(pid > 1);
      return pid;
    }, poll);
    ctx.after(() => {
      try { process.kill(-active, 'SIGKILL'); }
      catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error; }
    });
    if (cause === 'helper loss') {
      const helper = Number(readFileSync(join(f.dir, 'helper'), 'utf8'));
      assert.ok(helper > 1);
      process.kill(helper, 'SIGKILL');
    } else {
      // Exercise terminal group delivery, not just a signal directed at Node.
      const pid = owner.child.pid;
      assert.ok(pid && pid > 1);
      process.kill(-pid, cause);
    }
    await ctx.waitFor(() => assert.ok(existsSync(join(f.dir, 'cleanup'))), poll);
    assert.throws(() => process.kill(active, 0), { code: 'ESRCH' });
    // Cleanup can run only after the descendant closes its inherited stdout pipe.
    const lock = join(f.dir, 'state', 'locks', `repo-${sha256('r')}`);
    assert.equal(busy(lock), cause !== 'helper loss');
    owner.child.stdin.end();
    assert.deepEqual(await owner.exit, [shutdownCodes[cause], null]);
    assert.equal(busy(lock), false);
  }, 10_000);
}

test('termination cancels a command group after its leader exits with a descendant holding stdout', async () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const effect = `import os, signal
from pathlib import Path
leader = os.getpid()
if os.fork() == 0:
    Path('leader').write_text(str(leader))
    signal.pause()
else:
    os._exit(0)`;
  const owner = launch(ctx, f, `try {
    await withLocks({repo:'r'}, () => run(${JSON.stringify(python)}, ['-I', '-c', ${JSON.stringify(effect)}]));
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    process.exitCode = error.code;
  }`);
  const leader = await ctx.waitFor(() => {
    const pid = Number(readFileSync(join(f.dir, 'leader'), 'utf8'));
    assert.ok(pid > 1);
    return pid;
  }, poll);
  ctx.after(() => {
    try { process.kill(-leader, 'SIGKILL'); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error; }
  });
  await ctx.waitFor(() => assert.throws(() => process.kill(leader, 0), { code: 'ESRCH' }), poll);
  owner.child.kill('SIGTERM');
  assert.deepEqual(await owner.exit, [143, null]);
}, 10_000);
