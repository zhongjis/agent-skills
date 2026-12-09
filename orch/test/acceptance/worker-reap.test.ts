import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { testContext, type Context } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { commandTimeout } from '../fixtures/timeout.ts';
import { setup } from '../fixtures/worker-reap.ts';

function detached(ctx: Context, cwd: string, bead?: string) {
  const child = spawn(process.execPath, ['-e', 'process.on("message", () => process.send("alive"))'], {
    cwd, detached: true, env: bead === undefined ? {} : { ORCH_BEAD: bead }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  ctx.after(async () => { if (child.kill()) await once(child, 'exit'); });
  assert.ok(child.pid);
  return child;
}

async function assertAlive(ctx: Context, child: ReturnType<typeof detached>) {
  let reply: unknown;
  child.once('message', (value) => { reply = value; });
  child.send('ping', () => undefined);
  await ctx.waitFor(() => assert.equal(reply, 'alive'), { timeout: 5_000 });
}

test('keep-agent preserves worker and worktree, hibernates only confirmed non-Codex and removes only listeners inside checkout',async () =>{
  const ctx = testContext();
 const f=setup(ctx, { real: true }),args=['worker','reap',f.b,'--keep-agent'];
 const term=f.terminal(f.name,f.b), child=detached(ctx,f.wt,f.b);
 const outside=detached(ctx,f.repo), inside=detached(ctx,f.wt), nonListener=detached(ctx,f.wt,f.b);
 f.save({...term,argv:['env',`ORCH_BEAD=${f.b}`,'X=1','pi','read /usr/bin/codex']});
 // Reap protects its own children; the marked listener must be a sibling of orch.
 assert.equal(await f.concurrent(args,{AGENT_LISTENER:`pid=${child.pid} pid=${process.pid} pid=${outside.pid} pid=${inside.pid}`,AGENT_COMPOSE:realpathSync(f.wt)}),0);
 for (const survivor of [outside, inside, nonListener]) await assertAlive(ctx, survivor);
 await ctx.waitFor(() => assert.equal(child.signalCode, 'SIGTERM'), { timeout: 5_000 });
 assert.deepEqual(f.calls('rm','docker')[0]?.slice(2),['-f','-v','ps-mine']);
 assert.ok(f.calls('volume','docker').flat().includes('volume-mine'));assert.ok(f.calls('network','docker').flat().includes('network-mine'));
 assert.ok(!f.calls('rm','docker').flat().includes('ps-foreign'));
 assert.equal(f.state().at(-1)?.labels['hibernate'],'ok');
 for(const [app,exe,expected] of [['pi','codex',''],['claude-code','unknown','ok'],['mystery','unknown',undefined]] as const) {
   f.save({...term,argv:['env',`ORCH_BEAD=${f.b}`,'X=1',exe,'look /bin/codex'],status:{state:'idle',app}});await f.run(args);assert.equal(f.state().at(-1)?.labels['hibernate'],expected);
 }
 assert.ok(existsSync(f.wt)&&f.local('feature')&&f.upstream('feature'));
}, { timeout: commandTimeout });

test('full reap stops only the exact marked bead regardless of cwd and protects a marked caller', async () => {
  const ctx = testContext();
  const f = setup(ctx, { real: true });
  f.close();
  const victim = detached(ctx, f.repo, f.b);
  const unmarked = detached(ctx, f.wt), otherBead = detached(ctx, f.wt, `${f.b}-x`);
  const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
  // Start both the launcher and the CLI with the marker in their original environment.
  const launcher = spawn(process.execPath, ['-e', `
    const out = require('node:child_process').spawnSync(process.execPath, process.argv.slice(1), {
      stdio: 'inherit', timeout: ${commandTimeout},
    });
    if (out.error) throw out.error;
    process.exit(out.status ?? 1);
  `, cli, ...f.args, '--keep-remote'], {
    cwd: f.dir, stdio: 'inherit', signal: ctx.signal,
    env: { ...f.env, AGENT_FIXTURE_DIR: f.dir, ORCH_BEAD: f.b },
  });
  assert.deepEqual(await once(launcher, 'close'), [0, null]);
  await ctx.waitFor(() => assert.equal(victim.signalCode, 'SIGTERM'), { timeout: 5_000 });
  for (const survivor of [unmarked, otherBead]) await assertAlive(ctx, survivor);
  assert.match(f.history(f.b).at(-1)?.text ?? '', /^event=reaped stopped=.*\bprocesses\b/);
}, { timeout: commandTimeout });
