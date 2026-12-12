import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'bun:test';
import { agentHarness, caller } from '../fixtures/agent.ts';
import { testContext } from '../fixtures/context.ts';

function setup() {
  const f = agentHarness(testContext());
  const [owner] = f.state();
  assert.ok(owner);
  const author = { ...owner, address: 't-author', argv: ['claude'], status: { state: 'idle', app: 'claude-code' } };
  f.save(author);
  const file = f.input('Assess the design.');
  let bdCalls = 0;
  f.interceptBd((args, next) => { bdCalls++; return next(args); });
  const run = (args: readonly string[], env: NodeJS.ProcessEnv = {}, status = 0) =>
    f.runIn(f.repo, ['consult', ...args], { HC_TERMINAL_ID: author.address, ...env }, status);
  const attempt = (flags: readonly string[] = [], env: NodeJS.ProcessEnv = {}, status = 0) => run(['start', '--brief-file', file, ...flags], env, status);
  const start = async (flags: readonly string[] = [], env: NodeJS.ProcessEnv = {}) => {
    const out = await attempt(flags, env);
    const [, name, answer, head] = /^name=(\S+) answer=(.+) head=([a-f\d]+)\n$/.exec(out.stdout) ?? [];
    assert.ok(name && answer && head, out.stdout);
    const term = f.state().find(entry => entry.name === name);
    assert.ok(term);
    return { name, answer, head, term };
  };
  const worktrees = () => f.git(f.repo, 'worktree', 'list', '--porcelain');
  return { ...f, author, file, run, start, attempt, worktrees, bdCalls: () => bdCalls };
}

test('consult starts a pinned detached checkout in the next family without beads', async () => {
  const f = setup();
  const base = f.git(f.repo, 'rev-parse', 'HEAD');
  f.git(f.repo, 'commit', '-qm', 'later', '--allow-empty');
  writeFileSync(join(f.repo, 'uncommitted'), 'not visible');
  const { name, answer, head, term } = await f.start(['--at', base]);
  assert.equal(name, 'c-codex');
  assert.equal(head, base);
  assert.equal(f.git(term.cwd, 'rev-parse', 'HEAD'), base);
  assert.equal(f.git(term.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.equal(existsSync(join(term.cwd, 'uncommitted')), false);
  assert.equal(dirname(term.cwd), realpathSync(dirname(answer)));
  assert.equal(term.labels['orch'], f.author.address);
  assert.equal(term.labels['orch-consult'], '1');
  assert.equal(term.labels['orch-context'], undefined);
  assert.ok(term.argv.includes(`AGENT_BROWSER_NAMESPACE=${name}`));
  assert.ok(!term.argv.some(arg => /^(?:BEADS_ACTOR|ORCH_BEAD)=/.test(arg)));
  assert.equal(f.bdCalls(), 0);
});

test('consult verifies the explicit Pi model before delivery and records it without beads', async () => {
  const f = setup();
  const { answer, term } = await f.start(['--kind', 'pi', '--model', 'openai/gpt-6']);
  assert.equal(term.labels['model'], 'openai/gpt-6');
  assert.equal(term.argv.at(-1), 'openai/gpt-6');
  const row = JSON.parse(readFileSync(join(dirname(answer), 'consult.json'), 'utf8'));
  assert.deepEqual([row.model, row.family], ['openai/gpt-6', 'gpt']);
  assert.equal(f.bdCalls(), 0);
});

test('consult replaces an excluded Pi default before delivering its brief', async () => {
  const f = setup();
  const { term } = await f.start(['--kind', 'pi'], { AGENT_PI_DEFAULT: 'anthropic/claude-x' });
  assert.equal(term.labels['model'], 'openai/gpt-6');
  assert.deepEqual(f.state().filter(entry => entry.name === term.name).map(entry => entry.address), [term.address]);
});

test('consult refuses invalid model selection, the caller family, and unverified Copilot', async () => {
  const f = setup();
  for (const [flags, status, why] of [
    [['--model', 'gpt-6'], 2, /--model requires --kind/],
    [['--kind', 'claude'], 1, /same_family/],
    [['--kind', 'pi', '--model', 'anthropic/claude-x'], 1, /same_family/],
    [['--kind', 'copilot'], 1, /model_unverified/],
  ] as const) assert.match((await f.attempt(flags, {}, status)).stderr, why);
  assert.match((await f.attempt([], { HC_TERMINAL_ID: caller }, 1)).stderr, /pass --not/);
  assert.equal((await f.start(['--not', 'gpt'], { HC_TERMINAL_ID: caller })).name, 'c-claude');
});

test('consult start refuses dispatched callers, unsupported hosts and non-Git cwd', async () => {
  const f = setup();
  const worker = f.terminal('w-caller', '', { address: 't-worker' });
  f.save(f.author, worker);
  assert.match((await f.attempt([], { HC_TERMINAL_ID: worker.address }, 1)).stderr, /role_denied/);
  assert.match((await f.attempt([], { HC_TERMINAL_ID: '' }, 1)).stderr, /no supported orchestration host/);
  assert.match((await f.attempt([], { T3_MCP_URL: 'fixture' }, 1)).stderr, /T3 Code/);
  assert.match((await f.runIn(f.dir, ['consult', 'start', '--brief-file', f.file], { HC_TERMINAL_ID: f.author.address }, 1)).stderr, /^error=invalid_consult_checkout message="consult needs a Git repository/);
  assert.equal(f.bdCalls(), 0);
});

test('consult missing program rolls back and an uncertain launch keeps the checkout', async () => {
  const f = setup();
  const before = f.worktrees();
  assert.match((await f.attempt(['--kind', 'codex'], { AGENT_FAULT: 'missing-program' }, 7)).stderr, /not_installed/);
  assert.equal(f.worktrees(), before);
  assert.match((await f.attempt(['--kind', 'codex'], { AGENT_FAULT: 'after-launch' }, 3)).stderr, /uncertain/);
  const retained = f.state().find(entry => entry.name === 'c-codex');
  assert.ok(retained && f.worktrees().includes(retained.cwd));
  assert.equal(f.bdCalls(), 0);
});

test('consult serializes parallel starts and enforces ORCH_MAX without beads', async () => {
  const f = setup();
  const started = await Promise.all([f.start(), f.start()]);
  assert.deepEqual(started.map(row => row.name).sort(), ['c-codex', 'c-codex-2']);
  assert.match((await f.attempt([], { ORCH_MAX: '2' }, 4)).stderr, /error=no_slot message="2 of max 2 working/);
  assert.equal(f.bdCalls(), 0);
});

test('consult does not reuse the name of a gone consultant owned by another caller', async () => {
  const f = setup();
  const { name } = await f.start();
  await f.run(['close', name]);
  const next = await f.start(['--not', 'claude'], { HC_TERMINAL_ID: caller });
  assert.equal(next.name, `${name}-2`);
  const rows = JSON.parse((await f.run(['list', '--json'], { HC_TERMINAL_ID: caller })).stdout);
  assert.deepEqual(rows.map((row: { readonly name: string }) => row.name), [next.name]);
});

test('consult shares Agy exclusivity with other terminals including automatic pick', async () => {
  const f = setup();
  const running = f.terminal('w-other-agy', '', { status: { state: 'idle', app: 'agy' } });
  f.save(f.author, running);
  assert.match((await f.attempt(['--kind', 'agy'], {}, 1)).stderr, /agy_busy/);
  for (const kind of ['codex', 'pi']) {
    f.tools.delete(kind);
    unlinkSync(join(f.bin, kind));
  }
  const git = Bun.which('git');
  assert.ok(git, 'git on PATH');
  if (!existsSync(join(f.bin, 'git'))) symlinkSync(git, join(f.bin, 'git'));
  const isolatedPath = `${f.bin}:/usr/bin:/bin`;
  assert.match((await f.attempt([], { PATH: isolatedPath }, 1)).stderr, /no installed consultant/);
  f.save(f.author);
  assert.equal((await f.start([], { PATH: isolatedPath })).name, 'c-agy');
});

test('consult wait wakes from a host event and prints the non-empty answer path', async () => {
  const f = setup();
  const { name, answer, term } = await f.start();
  const hc = f.tools.get('hc');
  assert.ok(hc);
  const subscribed = Promise.withResolvers<void>();
  const changed = Promise.withResolvers<void>();
  f.tools.set('hc', async (args, call) => {
    if (args[0] !== 'events') return hc(args, call);
    assert.deepEqual(args, ['events', '--label', `orch=${f.author.address}`, '--json']);
    const signal = call.signal;
    signal?.addEventListener('abort', () => changed.resolve(), { once: true });
    subscribed.resolve();
    await changed.promise;
    return { code: 0, stdout: JSON.stringify({ type: 'terminal.status', address: term.address }) + '\n', stderr: '' };
  });
  const waiting = f.run(['wait', name, '--timeout', '2s']);
  await Promise.race([subscribed.promise, waiting]);
  writeFileSync(answer, 'Answer');
  f.save(f.author, { ...term, status: { state: 'done', app: 'codex' } });
  changed.resolve();
  assert.equal((await waiting).stdout.trim(), answer);
  assert.equal(f.bdCalls(), 0);
});

test('consult wait and ask refuse idle without an answer, blocked, and gone', async () => {
  const f = setup();
  const { name, term, answer } = await f.start();
  writeFileSync(answer, '');
  const next = `orch agent ${name} read`;
  for (const [status, code, why] of [
    ['idle', 'no_answer', 'idle without an answer'], ['blocked', 'dialog', 'blocked'], ['error', 'dialog', 'error'], ['gone', 'gone', 'gone'],
  ] as const) {
    if (status === 'gone') f.save(f.author);
    else f.save(f.author, { ...term, status: { state: status, app: 'codex' } });
    const message = `${name}: ${why}; inspect with ${next}`;
    assert.equal((await f.run(['wait', name], {}, 1)).stderr.trim(), `error=${code} message="${message}" next="${next}"`);
    assert.deepEqual(JSON.parse((await f.run(['wait', name, '--json'], {}, 1)).stderr), {
      error: { code, exit: 1, message, next, retry: false },
    });
    assert.match((await f.run(['ask', name, '--file', f.file], {}, 1)).stderr, new RegExp(`^error=${code} message=".*${why}`));
  }
  assert.equal(f.bdCalls(), 0);
});

test('consult wait times out pending and ask refuses working, background and compacting agents', async () => {
  const f = setup();
  const { name, term, answer } = await f.start(['--kind', 'pi']);
  writeFileSync(answer, 'Answer already on disk');
  for (const state of [term, { ...term, status: { state: 'idle' }, labels: { ...term.labels, bg: '1' } },
    { ...term, status: { state: 'idle' }, screen: 'Compacting context...' }]) {
    f.save(f.author, state);
    const args = ['wait', name, '--timeout', '10ms'];
    const env = { AGENT_CONTEXT: 'screen' };
    const message = `${name}: answer pending after 10ms`;
    const next = `orch consult wait ${name}`;
    assert.equal((await f.run(args, env, 6)).stderr.trim(), `error=pending message="${message}" next="${next}"`);
    assert.deepEqual(JSON.parse((await f.run([...args, '--json'], env, 6)).stderr), {
      error: { code: 'pending', exit: 6, message, next, retry: true },
    });
    assert.match((await f.run(['ask', name, '--file', f.file], { AGENT_CONTEXT: 'screen' }, 1)).stderr, /working/);
  }
  assert.equal(f.bdCalls(), 0);
});

test('consult ask allocates the next answer path without replacing earlier answers', async () => {
  const f = setup();
  const { name, term, answer } = await f.start();
  writeFileSync(answer, 'First answer');
  f.save(f.author, { ...term, status: { state: 'idle', app: 'codex' } });
  const { name: busyName } = await f.start(['--kind', 'agy']);
  const asks = ['ask', name, '--file', f.file];
  assert.match((await f.run(asks, { ORCH_MAX: '1' }, 4)).stderr, new RegExp(busyName));
  const next = (await f.run(asks)).stdout.trim();
  assert.equal(next, join(dirname(answer), 'answer-2.md'));
  assert.equal(readFileSync(answer, 'utf8'), 'First answer');
  assert.equal(f.state().find(entry => entry.name === name)?.labels['orch-consult'], '2');
  assert.equal(f.bdCalls(), 0);
});

test('consult list recovers the last answer for a gone consultant', async () => {
  const f = setup();
  const { name, term, answer, head } = await f.start();
  writeFileSync(answer, 'First answer');
  f.save(f.author, { ...term, status: { state: 'idle' } });
  const next = (await f.run(['ask', name, '--file', f.file])).stdout.trim();
  f.save(f.author);
  assert.deepEqual(JSON.parse((await f.run(['list', '--json'])).stdout), [{ name, kind: 'codex', family: 'gpt', status: 'gone', head, answer: next }]);
  assert.equal(f.bdCalls(), 0);
});

test('consult close refuses a foreign owner, removes its resources, and keeps answers on repeat', async () => {
  const f = setup();
  const before = f.worktrees();
  const { name, term, answer } = await f.start();
  writeFileSync(answer, 'Keep me');
  assert.match((await f.run(['close', name], { HC_TERMINAL_ID: caller }, 1)).stderr, /^error=consult_owner_mismatch message=".*does not belong/);
  assert.ok(existsSync(term.cwd));
  await f.run(['close', name]);
  await f.run(['close', name]);
  assert.ok(!f.state().some(entry => entry.address === term.address));
  assert.equal(f.worktrees(), before);
  assert.equal(existsSync(term.cwd), false);
  assert.equal(readFileSync(answer, 'utf8'), 'Keep me');
  assert.ok(f.calls('close', 'agent-browser').some(call => call.includes('--all')));
  assert.ok(readFileSync(join(f.dir, 'agent.log'), 'utf8').includes(JSON.stringify(['namespace', name])));
  assert.equal(f.bdCalls(), 0);
});

test('consult JSON describes the answer path through a start, wait, ask and close', async () => {
  const f = setup();
  const started = JSON.parse((await f.attempt(['--json'])).stdout);
  const name = 'c-codex';
  const term = f.state().find(entry => entry.name === name);
  assert.ok(term);
  const answer = started.answer;
  assert.equal(typeof answer, 'string');
  assert.equal(join(realpathSync(dirname(answer)), basename(answer)), join(dirname(term.cwd), 'answer-1.md'));
  assert.deepEqual(started, { name, answer, head: f.git(f.repo, 'rev-parse', 'HEAD') });
  writeFileSync(answer, 'First answer');
  f.save(f.author, { ...term, status: { state: 'idle' } });
  assert.deepEqual(JSON.parse((await f.run(['wait', name, '--json'])).stdout), { name, status: 'answered', answer });
  const second = join(dirname(answer), 'answer-2.md');
  assert.deepEqual(JSON.parse((await f.run(['ask', name, '--file', f.file, '--json'])).stdout), { name, question: 2, answer: second });
  writeFileSync(second, 'Second answer');
  assert.deepEqual(JSON.parse((await f.run(['close', name, '--json'])).stdout), { name, stopped: true, answers_kept: 2 });
  assert.deepEqual(JSON.parse((await f.run(['close', name, '--json'])).stdout), { name, stopped: false, answers_kept: 2 });
});

test('consult close never removes a checkout on a branch', async () => {
  const f = setup();
  const { name, term } = await f.start();
  f.git(term.cwd, 'switch', '-qc', 'preserve');
  assert.match((await f.run(['close', name], {}, 1)).stderr, /not a detached consult checkout/);
  assert.equal(f.git(term.cwd, 'symbolic-ref', '--short', 'HEAD'), 'preserve');
  assert.equal(f.bdCalls(), 0);
});

test('a working consultant consumes a slot for worker and reviewer start', async () => {
  const f = setup();
  const busy = f.terminal('c-codex', '', { status: { state: 'working' }, labels: { orch: caller, 'orch-consult': '1' } });
  f.save(f.author, busy);
  const task = f.create('w-existing');
  const env = { ORCH_MAX: '1' };
  assert.match((await f.runIn(f.repo, ['worker', 'start', task], env, 4)).stderr, /c-codex/);
  assert.match((await f.runIn(f.repo, ['reviewer', 'start', '--target', 'HEAD', '--brief-file', f.file, '--not', 'claude'], env, 4)).stderr, /c-codex/);
});
