import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'bun:test';
import { actor, agentHarness, caller } from '../fixtures/agent.ts';
import { testContext } from '../fixtures/context.ts';

function setup() {
  const f = agentHarness(testContext());
  const [owner] = f.state();
  assert.ok(owner);
  const author = { ...owner, address: 't-author', argv: ['claude'], status: { state: 'idle', app: 'claude-code' } };
  f.save(author);
  const file = f.input('Assess the design.');
  let bdCalls = 0, counting = true;
  f.interceptBd((args, next) => { if (counting) bdCalls++; return next(args); });
  const run = (args: readonly string[], env: NodeJS.ProcessEnv = {}, status = 0) =>
    f.runIn(f.repo, ['agent', ...args], { HC_TERMINAL_ID: author.address, ...env }, status);
  const attempt = (flags: readonly string[] = [], env: NodeJS.ProcessEnv = {}, status = 0) =>
    run(['start', 'council', '--file', file, ...(flags.includes('--harness') ? [] : ['--harness', 'codex', '--model', 'gpt-6']), ...flags], env, status);
  const start = async (flags: readonly string[] = [], env: NodeJS.ProcessEnv = {}) => {
    const out = await attempt(flags, env);
    const [, name, answer, head] = /^name=(\S+) answer=(.+) head=([a-f\d]+)\n$/.exec(out.stdout) ?? [];
    assert.ok(name && answer && head, out.stdout);
    const term = f.state().find(entry => entry.name === name);
    assert.ok(term);
    return { name, answer, head, term };
  };
  const worktrees = () => f.git(f.repo, 'worktree', 'list', '--porcelain');
  /** Starts or updates the author's epic; councils then read its max without beads. */
  const startEpic = async (flags: readonly string[]) => {
    f.git(f.repo, 'config', 'remote.origin.url', 'git@github.com:fixture/repo.git');
    counting = false;
    try { await f.runIn(f.repo, ['epic', 'start', '--name', 'cap', '--mode', 'watch', ...flags], { HC_TERMINAL_ID: author.address }); }
    finally { counting = true; }
  };
  return { ...f, author, file, run, start, attempt, worktrees, startEpic, bdCalls: () => bdCalls };
}

test('consult starts a pinned detached checkout in the next family without beads', async () => {
  const f = setup();
  const base = f.git(f.repo, 'rev-parse', 'HEAD');
  f.git(f.repo, 'commit', '-qm', 'later', '--allow-empty');
  writeFileSync(join(f.repo, 'uncommitted'), 'not visible');
  const { name, answer, head, term } = await f.start(['--target', base]);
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

test('consult starts Pi with --model and its brief in one launch and records the model without beads', async () => {
  const f = setup();
  const { answer, term } = await f.start(['--harness', 'pi', '--model', 'openai/gpt-6']);
  assert.deepEqual(term.argv.slice(-4, -1), ['pi', '--model', 'openai/gpt-6']);
  assert.ok(term.argv.at(-1)?.includes(answer));
  assert.equal(f.calls('send').length, 0);
  const row = JSON.parse(readFileSync(join(dirname(answer), 'consult.json'), 'utf8'));
  assert.deepEqual([row.kind, row.model, row.family], ['pi', 'openai/gpt-6', 'gpt']);
  assert.equal(f.bdCalls(), 0);
});

test('consult requires a kind and model, refuses the caller family and starts Copilot', async () => {
  const f = setup();
  for (const flags of [['--harness', 'codex'], ['--model', 'gpt-6']]) {
    assert.match((await f.run(['start', 'council', '--file', f.file, ...flags], {}, 2)).stderr, /(?:run: |next=")orch agent start council --help"?\n$/);
  }
  for (const flags of [['--harness', 'claude', '--model', 'opus'], ['--harness', 'pi', '--model', 'anthropic/claude-x'], ['--harness', 'copilot', '--model', 'claude-sonnet-5.5']]) {
    assert.match((await f.attempt(flags, {}, 1)).stderr, /^error=same_family /);
  }
  assert.match((await f.attempt([], { HC_TERMINAL_ID: caller }, 1)).stderr, /next="Pass --author/);
  const copilot = await f.start(['--harness', 'copilot', '--model', 'gpt-6']);
  assert.equal(copilot.name, 'c-copilot');
  assert.deepEqual(copilot.term.argv.slice(-5, -1), ['copilot', '--model', 'gpt-6', '-i']);
  assert.equal((await f.start(['--author', 'gpt', '--harness', 'claude', '--model', 'opus'], { HC_TERMINAL_ID: caller })).name, 'c-claude');
});

test('a Claude caller can confirm a Claude council alongside Codex on the same commit', async () => {
  const f = setup();
  const model = ['--harness', 'claude', '--model', 'opus'];
  const before = f.worktrees();
  const refused = await f.attempt(model, {}, 1);
  assert.match(refused.stderr, /^error=same_family .*caller's family claude.*next=".*--confirm-same-model-family/);
  assert.equal(f.worktrees(), before);
  assert.equal(f.calls('run').length, 0);
  assert.equal((await f.run(['ls', '--role', 'council', '--json'])).stdout.trim(), '[]');
  const started = await f.attempt([...model, '--confirm-same-model-family', '--json']);
  assert.match(started.stderr, /^warning=same_family /m);
  const claude = JSON.parse(started.stdout);
  assert.equal(claude.name, 'c-claude');
  assert.equal(claude.head, (await f.start()).head);
  const row = JSON.parse(readFileSync(join(dirname(claude.answer), 'consult.json'), 'utf8'));
  assert.deepEqual([row.excluded, row.sameFamily], ['claude', true]);
  const lines = (await f.run(['ls', '--role', 'council'])).stdout;
  assert.match(lines, /^name=c-claude .*same_family=true/m);
  assert.match(lines, /^name=c-codex .*same_family=false/m);
});

for (const author of ['gpt', 'w-investigator']) {
  test(`council trusts explicit author ${author} rather than the caller`, async () => {
    const f = setup();
    const investigator = f.terminal('w-investigator', '', { labels: { orch: f.author.address }, argv: ['codex'], status: { state: 'idle', app: 'codex' } });
    f.save(f.author, investigator);
    const out = await f.start(['--author', author, '--harness', 'claude', '--model', 'opus']);
    const row = JSON.parse(readFileSync(join(dirname(out.answer), 'consult.json'), 'utf8'));
    assert.deepEqual([row.excluded, row.sameFamily, f.bdCalls()], ['gpt', false, 0]);
  });
}

test('council refuses a named author outside the known fleet', async () => {
  const f = setup();
  assert.match((await f.attempt(['--author', 'w-missing'], {}, 1)).stderr, /^error=author_agent_not_found /);
});

for (const malformed of [false, true]) {
  test(`council refuses an owned Pi author's ${malformed ? 'malformed' : 'missing'} family data without Beads`, async () => {
    const f = setup();
    const author = f.terminal('w-unreadable', '', { labels: { orch: f.author.address, resume: 'pi --session example' } });
    if (malformed) {
      const dir = join(f.dir, 'home', '.pi', 'agent', 'sessions', 'fixture');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'record_example.jsonl'), '{ malformed\n');
    }
    f.save(f.author, author);
    const out = await f.attempt(['--author', author.name], {}, 1);
    assert.match(out.stderr, /^error=author_family_unknown .*next="Pass --author <family>/);
    assert.equal(f.bdCalls(), 0);
  });
}

test('a worker-named top-level caller is detected from its terminal alone', async () => {
  const f = setup();
  f.save({ ...f.author, name: 'w-local', argv: ['pi'], status: { state: 'idle', app: 'pi' } });
  const out = await f.attempt(['--json'], {}, 1);
  assert.deepEqual(JSON.parse(out.stderr).error, { code: 'model_family_unknown', exit: 1, message: 'cannot read the caller family', next: 'Pass --author <agent|family>.', retry: false });
  assert.equal(f.bdCalls(), 0);
});

test('consult start refuses dispatched callers, unsupported hosts and non-Git cwd', async () => {
  const f = setup();
  const worker = f.terminal('w-caller', '', { address: 't-worker' });
  f.save(f.author, worker);
  assert.match((await f.attempt([], { HC_TERMINAL_ID: worker.address }, 1)).stderr, /role_denied/);
  assert.match((await f.attempt([], { HC_TERMINAL_ID: '' }, 1)).stderr, /no supported orchestration host/);
  assert.match((await f.attempt([], { T3_MCP_URL: 'fixture' }, 1)).stderr, /T3 Code/);
  assert.match((await f.runIn(f.dir, ['agent', 'start', 'council', '--file', f.file, '--harness', 'codex', '--model', 'gpt-6'], { HC_TERMINAL_ID: f.author.address }, 1)).stderr, /^error=invalid_consult_checkout message="consult needs a Git repository/);
  assert.equal(f.bdCalls(), 0);
});

test('consult start never answers a Copilot folder-trust dialog', async () => {
  const f = setup();
  const clock = join(f.dir, 'fast-clock.mjs');
  writeFileSync(clock, "import timers from 'node:timers/promises';timers.setTimeout=async()=>{};");
  const out = await f.attempt(['--harness', 'copilot', '--model', 'gpt-6'], { BUN_OPTIONS: `--preload=${clock}`, AGENT_FAULT: 'copilot-trust' }, 3);
  assert.match(out.stderr, /council c-copilot launched as new-\S+ but its first turn is unconfirmed/);
  assert.equal(f.calls('keys').length, 0);
});

test('consult missing program rolls back and an uncertain launch keeps the checkout', async () => {
  const f = setup();
  const before = f.worktrees();
  assert.match((await f.attempt([], { AGENT_FAULT: 'missing-program' }, 7)).stderr, /not_installed/);
  assert.equal(f.worktrees(), before);
  assert.match((await f.attempt([], { AGENT_FAULT: 'after-launch' }, 3)).stderr, /uncertain/);
  const retained = f.state().find(entry => entry.name === 'c-codex');
  assert.ok(retained && f.worktrees().includes(retained.cwd));
  assert.equal(f.bdCalls(), 0);
});

test('consult serializes parallel starts and enforces the epic max without beads', async () => {
  const f = setup();
  await f.startEpic(['--max', '2']);
  const started = await Promise.all([f.start(), f.start()]);
  assert.deepEqual(started.map(row => row.name).sort(), ['c-codex', 'c-codex-2']);
  assert.match((await f.attempt([], {}, 4)).stderr, /error=no_slot message="2 of max 2 working/);
  assert.equal(f.bdCalls(), 0);
});

test('consult does not reuse the name of a gone consultant owned by another caller', async () => {
  const f = setup();
  const { name } = await f.start();
  await f.run(['close', name]);
  const next = await f.start(['--author', 'claude'], { HC_TERMINAL_ID: caller });
  assert.equal(next.name, `${name}-2`);
  const rows = JSON.parse((await f.run(['ls', '--role', 'council', '--json'], { HC_TERMINAL_ID: caller })).stdout);
  assert.deepEqual(rows.map((row: { readonly name: string }) => row.name), [next.name]);
});

test('consult shares Agy exclusivity with other terminals', async () => {
  const f = setup();
  const agy = ['--harness', 'agy', '--model', 'gemini-3-pro'];
  const running = f.terminal('w-other-agy', '', { status: { state: 'idle', app: 'agy' } });
  f.save(f.author, running);
  assert.match((await f.attempt(agy, {}, 1)).stderr, /agy_busy/);
  f.save(f.author);
  assert.equal((await f.start(agy)).name, 'c-agy');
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
  const waiting = f.run(['watch', name, '--timeout', '2s']);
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
  const next = `orch agent screen ${name}`;
  for (const [status, code, why] of [
    ['idle', 'no_answer', 'idle without an answer'], ['blocked', 'dialog', 'blocked'], ['error', 'dialog', 'error'], ['gone', 'gone', 'gone'],
  ] as const) {
    if (status === 'gone') f.save(f.author);
    else f.save(f.author, { ...term, status: { state: status, app: 'codex' } });
    const message = `${name}: ${why}; inspect with ${next}`;
    assert.equal((await f.run(['watch', name], {}, 1)).stderr.trim(), `error=${code} message="${message}" next="${next}"`);
    assert.deepEqual(JSON.parse((await f.run(['watch', name, '--json'], {}, 1)).stderr), {
      error: { code, exit: 1, message, next, retry: false },
    });
    assert.match((await f.run(['send', name, '--file', f.file], {}, 1)).stderr, new RegExp(`^error=${code} message=".*${why}`));
  }
  assert.equal(f.bdCalls(), 0);
});

test('consult wait times out pending and ask refuses working, background and compacting agents', async () => {
  const f = setup();
  const { name, term, answer } = await f.start(['--harness', 'pi', '--model', 'openai/gpt-6']);
  writeFileSync(answer, 'Answer already on disk');
  for (const state of [term, { ...term, status: { state: 'idle' }, labels: { ...term.labels, bg: '1' } },
    { ...term, status: { state: 'idle' }, screen: 'Compacting context...' }]) {
    f.save(f.author, state);
    const args = ['watch', name, '--timeout', '10ms'];
    const env = { AGENT_CONTEXT: 'screen' };
    const message = `${name}: answer pending after 10ms`;
    const next = `orch agent watch ${name}`;
    assert.equal((await f.run(args, env, 6)).stderr.trim(), `error=timeout message="${message}" next="${next}"`);
    assert.deepEqual(JSON.parse((await f.run([...args, '--json'], env, 6)).stderr), {
      error: { code: 'timeout', exit: 6, message, next, retry: true },
    });
    assert.match((await f.run(['send', name, '--file', f.file], { AGENT_CONTEXT: 'screen' }, 1)).stderr, /working/);
  }
  assert.equal(f.bdCalls(), 0);
});

test('consult ask allocates the next answer path without replacing earlier answers', async () => {
  const f = setup();
  const { name, term, answer } = await f.start(['--harness', 'claude', '--model', 'opus', '--confirm-same-model-family']);
  writeFileSync(answer, 'First answer');
  f.save(f.author, { ...term, status: { state: 'idle', app: 'claude-code' } });
  const { name: busyName } = await f.start(['--harness', 'agy', '--model', 'gemini-3-pro']);
  const asks = ['send', name, '--file', f.file];
  await f.startEpic(['--max', '1']);
  assert.match((await f.run(asks, {}, 4)).stderr, new RegExp(busyName));
  await f.startEpic([]);
  const next = (await f.run(asks)).stdout.trim();
  assert.equal(next, join(dirname(answer), 'answer-2.md'));
  assert.equal(readFileSync(answer, 'utf8'), 'First answer');
  assert.equal(f.state().find(entry => entry.name === name)?.labels['orch-consult'], '2');
  const row = JSON.parse(readFileSync(join(dirname(answer), 'consult.json'), 'utf8'));
  assert.deepEqual([row.excluded, row.sameFamily], ['claude', true]);
  assert.equal(f.bdCalls(), 0);
});

test('the council can recover its current private question until close, without losing answers', async () => {
  const f = setup();
  const { name, term, answer } = await f.start();
  const question = (prompt: string | undefined) => {
    const path = /Read the current question from ("[^"\n]+")/.exec(prompt ?? '')?.[1];
    assert.ok(path, prompt);
    return JSON.parse(path) as string;
  };
  const first = question(term.argv.at(-1));
  assert.equal(readFileSync(first, 'utf8'), 'Assess the design.');
  assert.equal(statSync(first).mode & 0o777, 0o600);
  writeFileSync(answer, 'First answer');
  f.save(f.author, { ...term, status: { state: 'idle' } });
  await f.run(['send', name, '--file', f.input('What did we miss?')]);
  const second = question(f.calls('send').at(-1)?.at(-1));
  assert.notEqual(second, first);
  assert.equal(readFileSync(second, 'utf8'), 'What did we miss?');
  await f.run(['close', name]);
  assert.equal(existsSync(first), false);
  assert.equal(existsSync(second), false);
  assert.equal(readFileSync(answer, 'utf8'), 'First answer');
});

test('consult follow-up recreates the private question directory when absent', async () => {
  const f = setup();
  const { name, term, answer } = await f.start();
  const questions = join(dirname(answer), 'questions');
  rmSync(questions, { recursive: true });
  writeFileSync(answer, 'Prior answer');
  f.save(f.author, { ...term, status: { state: 'idle' } });
  await f.run(['send', name, '--file', f.input('What next?')]);
  const path = join(questions, 'question-2.md');
  assert.equal(readFileSync(path, 'utf8'), 'What next?');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(questions).mode & 0o777, 0o700);
});

test('consult list recovers the last answer for a gone consultant', async () => {
  const f = setup();
  const { name, term, answer, head } = await f.start();
  writeFileSync(answer, 'First answer');
  f.save(f.author, { ...term, status: { state: 'idle' } });
  const next = (await f.run(['send', name, '--file', f.file])).stdout.trim();
  f.save(f.author);
  assert.deepEqual(JSON.parse((await f.run(['ls', '--role', 'council', '--json'])).stdout), [{ name, address: null, role: 'council', question: 2, harness: 'codex', family: 'gpt', status: 'gone', same_family: false, head, answer: next }]);
  assert.equal(f.bdCalls(), 0);
});

test('consult list leaves same-family unknown when no choice was recorded', async () => {
  const f = setup();
  const { answer } = await f.start();
  const path = join(dirname(answer), 'consult.json');
  const { excluded: _excluded, sameFamily: _sameFamily, ...old } = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify(old));
  const [row] = JSON.parse((await f.run(['ls', '--role', 'council', '--json'])).stdout);
  assert.equal(row.same_family, 'unknown');
});

test('consult close refuses a foreign owner, removes its resources, and keeps answers on repeat', async () => {
  const f = setup();
  const before = f.worktrees();
  const { name, term, answer } = await f.start();
  writeFileSync(answer, 'Keep me');
  assert.match((await f.run(['close', name], { HC_TERMINAL_ID: caller }, 1)).stderr, /^error=agent_owner_mismatch message=".*belongs to another owner/);
  assert.ok(existsSync(term.cwd));
  await f.run(['close', name]);
  await f.run(['close', name]);
  assert.ok(!f.state().some(entry => entry.address === term.address));
  assert.equal(f.worktrees(), before);
  assert.equal(existsSync(term.cwd), false);
  assert.equal(readFileSync(answer, 'utf8'), 'Keep me');
  assert.equal(JSON.parse((await f.run(['status', name, '--json'])).stdout).result, 'available');
  assert.equal((await f.run(['watch', name, '--timeout', '1s'])).stdout.trim(), answer);
  assert.equal((await f.run(['result', name])).stdout.trim(), 'Keep me');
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
  assert.deepEqual(started, { role: 'council', address: term.address, question: 1, name, answer, head: f.git(f.repo, 'rev-parse', 'HEAD') });
  writeFileSync(answer, 'First answer');
  f.save(f.author, { ...term, status: { state: 'idle' } });
  assert.deepEqual(JSON.parse((await f.run(['watch', name, '--json'])).stdout), { name, status: 'answered', question: 1, answer });
  const result = JSON.parse((await f.run(['result', name, '--json'])).stdout);
  assert.deepEqual([result.question, result.text, result.answer], [1, 'First answer', answer]);
  const second = join(dirname(answer), 'answer-2.md');
  assert.deepEqual(JSON.parse((await f.run(['send', name, '--file', f.file, '--json'])).stdout), { name, question: 2, answer: second });
  writeFileSync(second, 'Second answer');
  assert.deepEqual(JSON.parse((await f.run(['close', name, '--json'])).stdout), { name, stopped: true, answers_kept: 2 });
  assert.deepEqual(JSON.parse((await f.run(['close', name, '--json'])).stdout), { name, stopped: false, answers_kept: 2 });
});

test('a closed council resumes its saved Codex session in a recreated checkout for the next question', async () => {
  const f = setup();
  const { name, term, answer, head } = await f.start();
  const id = '01a29806-3ebe-7861-b969-e0958b837f91';
  writeFileSync(answer, 'First answer');
  f.save(f.author, { ...term, status: { state: 'idle' }, labels: { ...term.labels, resume: `codex --no-daemon resume ${id}` } });
  await f.run(['close', name]);
  const saved = JSON.parse(readFileSync(join(dirname(answer), 'consult.json'), 'utf8'));
  assert.deepEqual([saved.resume_kind, saved.resume_session], ['codex', id]);
  assert.equal(existsSync(term.cwd), false);
  const next = JSON.parse((await f.run(['send', name, '--file', f.input('What next?'), '--json'])).stdout);
  assert.deepEqual([next.question, next.answer], [2, join(dirname(answer), 'answer-2.md')]);
  const relaunched = f.state().find(entry => entry.name === name);
  assert.ok(relaunched);
  assert.deepEqual(relaunched.argv.slice(relaunched.argv.indexOf('codex'), relaunched.argv.indexOf('codex') + 4), ['codex', '--no-daemon', 'resume', id]);
  assert.equal(relaunched.labels['orch-consult'], '2');
  assert.equal(f.git(term.cwd, 'rev-parse', 'HEAD'), head);
  assert.match(relaunched.argv.at(-1) ?? '', /question-2\.md/);
});

test('a council closed without a session label stays gone for follow-ups', async () => {
  const f = setup();
  const { name, answer } = await f.start();
  writeFileSync(answer, 'First answer');
  assert.match((await f.run(['close', name])).stderr, /has no resumable session/);
  assert.match((await f.run(['send', name, '--file', f.input('What next?')], {}, 1)).stderr, /error=gone/);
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
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--watch --max 1 max=1', '--actor', actor]);
  assert.match((await f.runIn(f.repo, ['agent', 'start', 'worker', '--task', task], {}, 4)).stderr, /c-codex/);
  assert.match((await f.runIn(f.repo, ['agent', 'start', 'reviewer', '--target', 'HEAD', '--file', f.file, '--author', 'claude', '--harness', 'codex', '--model', 'gpt-6'], {}, 4)).stderr, /c-codex/);
});
