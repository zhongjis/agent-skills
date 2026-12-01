import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { actor, agentFixture, caller } from '../fixtures/agent.ts';

const dispatch = new URL('../../src/commands/next-dispatch.ts', import.meta.url).href;
const definition = { branch: 'feature-next', base: 'main', kind: 'codex' } as const;

function fixture(t: TestContext, key = 'ship') {
  const f = agentFixture(t);
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--watch', '--actor', actor]);
  const bead = f.bd(['create', 'Dispatch fixture', '--silent', '--parent', f.epic, '--metadata', JSON.stringify({ key })]);
  const context = { repo: f.wt, owner: caller, bead, epic: f.epic };
  const home = join(f.dir, 'home');
  const env = { HOME: home, PATH: `${f.bin}${delimiter}${process.env['PATH'] ?? ''}`, TMPDIR: f.dir,
    BEADS_DIR: join(f.dir, '.beads'), BEADS_DOLT_AUTO_COMMIT: 'off', HC_TERMINAL_ID: caller,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ORCH_STATE_DIR: join(f.dir, 'state') };
  const action = (name: 'prepareDispatch' | 'provisionDispatch' | 'startDispatch', extra: NodeJS.ProcessEnv = {}, plan: import('../../src/commands/next-dispatch.ts').DispatchDefinition = definition) => {
    const out = spawnSync(process.execPath,
      ['--input-type=module', '--eval', `import { ${name} } from ${JSON.stringify(dispatch)};
       import { CommandError } from ${JSON.stringify(new URL('../../src/adapters/exec.ts', import.meta.url).href)};
       const context = JSON.parse(process.argv[1]);
       try { console.log(JSON.stringify(await ${name}(context, JSON.parse(process.argv[2])))); }
       catch (error) { if (!(error instanceof CommandError)) throw error; console.error(error.message); process.exitCode = error.code; }`,
      JSON.stringify(context), JSON.stringify(plan)], { cwd: f.dir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 45_000 });
    assert.ifError(out.error);
    return out;
  };
  const ok = (out: ReturnType<typeof action>) => {
    assert.equal(out.status, 0, out.stderr || out.stdout);
    return JSON.parse(out.stdout);
  };
  return { ...f, bead, context, action, ok, worktree: join(f.dir, 'home', '.herdr', 'worktrees', 'repo', `w-${key}`) };
}

test('preparation checks the slot again before claiming and allocates around names already in use', t => {
  const f = fixture(t);
  f.save(f.terminal('w-ship', f.bead, { status: { state: 'working' } }));
  const full = f.action('prepareDispatch', { ORCH_MAX: '1' });
  assert.equal(full.status, 4, full.stderr);
  assert.match(full.stderr, /no free slot/);
  f.create('w-ship-2');
  mkdirSync(`${f.worktree}-3`, { recursive: true });

  assert.deepEqual(f.ok(f.action('prepareDispatch')), { worker: 'w-ship-4' });
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--auto', '--actor', actor]);
  assert.deepEqual(f.ok(f.action('prepareDispatch')), { worker: 'w-ship-4' });
  assert.equal(f.metadata(f.bead)['mode'], '--watch');
  assert.equal(f.calls('run').length, 0);
});

test('tracked work refreshes the selected bead before claiming and does not pull an existing claim', t => {
  const f = fixture(t, 'demo-42');
  const ref = 'https://linear.app/fixture/issue/DEMO-42';
  f.bd(['update', f.bead, '--external-ref', ref]);
  const pulls = join(f.dir, 'pulls');
  f.interposeBd(`if (args[0] === 'linear' && args[1] === 'pull') {
    require('node:fs').appendFileSync(${JSON.stringify(pulls)}, JSON.stringify(args) + '\\n');
    bd('update', ${JSON.stringify(f.bead)}, '--description', 'refreshed body');
    console.log(JSON.stringify({ stats: { skipped: 0 } }));
  } else process.stdout.write(bd(...args));`);

  assert.deepEqual(f.ok(f.action('prepareDispatch')), { worker: 'w-demo-42' });
  assert.deepEqual(f.ok(f.action('prepareDispatch')), { worker: 'w-demo-42' });
  assert.deepEqual(JSON.parse(readFileSync(pulls, 'utf8')), ['linear', 'pull', 'DEMO-42', '--json', '--relations']);
  assert.ok(f.history(f.bead).some(({ text }) => text.startsWith('event=note ') && text.includes('refreshed body')));
});

for (const source of ['local', 'tracker'] as const) {
  test(`next retains ${source} task mode when the claim response is lost`, t => {
    const f = agentFixture(t, { commandTimeout: 45_000 });
    f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
    f.bd(['comments', 'add', f.epic, 'event=mode flags=--watch max=none', '--actor', actor]);
    const tracked = source === 'tracker';
    const key = tracked ? 'demo-42' : 'ship';
    const bead = f.bd(['create', 'Dispatch fixture', '--silent', '--parent', f.epic,
      '--metadata', JSON.stringify({ key, ...(tracked ? { mode: '--auto' } : {}) }),
      ...(tracked ? ['--external-ref', 'https://linear.app/fixture/issue/DEMO-42'] : [])]);
    const calls = join(f.dir, 'claims');
    f.interposeBd(`if (args[0] === 'linear' && args[1] === 'pull') {
      bd('update', ${JSON.stringify(bead)}, '--description', 'refreshed body', '--unset-metadata', 'mode', '--unset-metadata', 'key');
      console.log(JSON.stringify({ stats: { skipped: 0 } }));
    } else {
      const result = bd(...args);
      if (args[0] === 'update' && args.includes('--claim')) {
        require('node:fs').appendFileSync(${JSON.stringify(calls)}, 'claim\\n');
        if (process.env.LOSE_CLAIM_RESPONSE) { console.error('lost committed claim response'); process.exit(1); }
      }
      process.stdout.write(result);
    }`);
    const args = ['next', '--json'];
    const env = { ORCH_EPIC: f.epic };
    assert.match(f.run(args, { ...env, LOSE_CLAIM_RESPONSE: '1' }, 1).stderr, /lost committed claim response/);
    const [claimed] = JSON.parse(f.bd(['show', bead, '--json']));
    assert.equal(claimed.assignee, `w-${key}`);
    assert.equal(claimed.metadata.mode, tracked ? '--auto' : '--watch');
    assert.equal(claimed.metadata.key, key);

    f.bd(['comments', 'add', f.epic, 'event=mode flags="--watch --max 2" max=2', '--actor', actor]);
    const retry = JSON.parse(f.run(args, env).stdout);
    assert.equal(retry.kind, 'define-task');
    assert.equal(f.metadata(bead)['mode'], tracked ? '--auto' : '--watch');
    assert.equal(readFileSync(calls, 'utf8'), 'claim\n');
  });
}

test('provisioning resumes a registered checkout after the bead update fails', t => {
  const f = fixture(t);
  f.ok(f.action('prepareDispatch'));
  f.interposeBd(`if (process.env.DISPATCH_FAULT && args[0] === 'update' && args.includes('--if-assignee')) {
    console.error('lost provision write'); process.exit(1);
  } process.stdout.write(bd(...args));`);
  const interrupted = f.action('provisionDispatch', { DISPATCH_FAULT: '1' });
  assert.equal(interrupted.status, 1, interrupted.stderr);
  assert.match(interrupted.stderr, /lost provision write/);
  writeFileSync(join(f.worktree, 'not-orch-owned'), 'do not remove');

  assert.deepEqual(f.ok(f.action('provisionDispatch')), { worktree: f.worktree, worker: 'w-ship', branch: definition.branch, base: definition.base });
  assert.equal(readFileSync(join(f.worktree, 'not-orch-owned'), 'utf8'), 'do not remove');
  assert.equal(f.metadata(f.bead)['mode'], '--watch');
});

test('provisioning never allows a changed envrc and reuses approval for identical bytes', t => {
  const f = fixture(t);
  const original = join(f.repo, '.envrc');
  writeFileSync(original, 'export FIXTURE=source\n');
  f.git(f.repo, 'add', '.envrc');
  f.git(f.repo, 'commit', '-qm', 'track fixture envrc');
  writeFileSync(original, 'export FIXTURE=changed\n');
  const allowLog = join(f.dir, 'direnv-allow');
  writeFileSync(join(f.bin, 'direnv'), `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv[2] === 'status') {
  const path = join(process.cwd(), '.envrc');
  console.log(JSON.stringify({ state: { foundRC: { path, allowed: path === ${JSON.stringify(original)} ? 0 : 1 } } }));
} else if (process.argv[2] === 'allow') appendFileSync(${JSON.stringify(allowLog)}, process.argv[3] + '\\n');
else process.exit(1);
`, { mode: 0o755 });
  f.ok(f.action('prepareDispatch'));
  const held = f.action('provisionDispatch');
  assert.equal(held.status, 2, held.stderr);
  assert.match(held.stderr, /direnv approval required/);
  assert.equal(existsSync(allowLog), false);
  writeFileSync(original, 'export FIXTURE=source\n');

  f.ok(f.action('provisionDispatch'));
  assert.equal(readFileSync(allowLog, 'utf8'), `${f.worktree}\n`);
});

test('an explicit reset uses the freshly fetched remote head on a new checkout of an existing branch', t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', definition.branch, 'main');
  const remote = join(f.dir, 'fixture-remote');
  mkdirSync(remote);
  f.git(remote, 'init', '-qb', definition.branch);
  f.git(remote, 'commit', '--allow-empty', '-qm', 'remote head');
  const head = f.git(remote, 'rev-parse', 'HEAD');
  f.git(f.repo, 'remote', 'add', 'origin', remote);
  f.ok(f.action('prepareDispatch'));

  f.ok(f.action('provisionDispatch', {}, { ...definition, resetToRemote: true }));
  assert.equal(f.git(f.worktree, 'rev-parse', 'HEAD'), head);
});

test('start retries a lost launch response using the existing live receipt, not a second launch', t => {
  const f = fixture(t);
  f.ok(f.action('prepareDispatch'));
  f.ok(f.action('provisionDispatch'));
  const lost = f.action('startDispatch', { AGENT_FAULT: 'after-launch' });
  assert.equal(lost.status, 1, lost.stderr);
  assert.match(lost.stderr, /lost launch response/);
  const worker = f.state().find(({ name }) => name === 'w-ship');
  assert.ok(worker);

  assert.deepEqual(f.ok(f.action('startDispatch')), { address: worker.address });
  assert.deepEqual(f.ok(f.action('startDispatch')), { address: worker.address });
  assert.ok(worker.argv.includes(definition.kind));
  assert.equal(f.calls('run').length, 1);
  assert.equal(f.history(f.bead).filter(({ text }) => text.startsWith('event=dispatched ')).length, 1);
  assert.equal(f.metadata(f.bead)['orch_intent'], undefined);
});
