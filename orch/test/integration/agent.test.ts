import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext, type Context } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { actor, agentHarness, caller } from '../fixtures/agent.ts';

const noTerminal = { HC_TERMINAL_ID: '' };

/** Replaces only the CLI clock; every poll still goes through the fake hc. */
function fastClock(f: ReturnType<typeof agentHarness>) {
  const clock = join(f.dir, 'fast-clock.mjs');
  writeFileSync(clock, "import timers from 'node:timers/promises';timers.setTimeout=async()=>{};");
  return { BUN_OPTIONS: `--preload=${clock}` };
}

function setup(ctx: Context, name = 'w-agent', app = 'pi') {
  const f = agentHarness(ctx);
  const bead = f.create(name);
  const term = f.terminal(name, bead, { status: { state: 'idle', app } });
  f.save(term);
  return { ...f, name, bead, term, fast: fastClock(f) };
}

test('agent models lists each harness through its own command or names /model', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const fake = (kind: string, script: string) => {
    f.tools.delete(kind);
    writeFileSync(join(f.bin, kind), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  };
  const models = async (kind: string) => JSON.parse((await f.run(['agent', 'models', '--json', '--harness', kind])).stdout);
  fake('pi', `if (process.argv[2] !== '--list-models') process.exit(2);\nconsole.log('provider model context\\nfixture gpt-mini 16K\\ngoogle-vertex flash 32K\\nopencode sonnet 16K\\nopencode-go fast 16K\\nllama-swap local 16K');`);
  assert.deepEqual(await models('pi'), { harness: 'pi', installed: true, listable: true,
    models: [{ id: 'fixture/gpt-mini', family: 'gpt' }, { id: 'google-vertex/flash', family: 'gemini' }] });

  const codex = JSON.stringify({ models: [
    { slug: 'gpt-6', display_name: 'gpt-6', visibility: 'list', supported_in_api: true },
    { slug: 'gpt-6-mini', display_name: 'gpt-6-mini', visibility: 'list', supported_in_api: true },
    { slug: 'gpt-internal', display_name: 'internal', visibility: 'hide', supported_in_api: false },
  ] });
  fake('codex', `if (process.argv.slice(2).join(' ') !== 'debug models') process.exit(2);\nconsole.log(${JSON.stringify(codex)});`);
  assert.deepEqual(await models('codex'), { harness: 'codex', installed: true, listable: true,
    models: [{ id: 'gpt-6', family: 'gpt', name: 'gpt-6' }, { id: 'gpt-6-mini', family: 'gpt', name: 'gpt-6-mini' }] });
  fake('codex', "console.log('not json');");
  const broken = await models('codex');
  assert.deepEqual([broken.listable, broken.models], [false, []]);
  assert.match(broken.hint, /\/model/);

  fake('agy', `if (process.argv[2] !== 'models') process.exit(2);\nconsole.log('Fetching available models...\\n\\ngemini-4-neon-high Gemini 4 Neon (High)\\ngemini-4-neon-xhigh Gemini 4 Neon (XHigh)\\n');`);
  assert.deepEqual(await models('agy'), { harness: 'agy', installed: true, listable: true, models: [
    { id: 'gemini-4-neon-high', family: 'gemini', name: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-xhigh', family: 'gemini', name: 'Gemini 4 Neon (XHigh)' },
  ] });
  fake('agy', "console.log('Fetching available models...');");
  assert.equal((await models('agy')).listable, false);
  fake('agy', "console.error('Error: Please sign in to view available models. Launch the CLI without arguments to sign in.');process.exit(1);");
  const signedOut = await models('agy');
  assert.deepEqual([signedOut.listable, signedOut.models], [false, []]);
  assert.match(signedOut.hint, /sign in.*\/model/);

  // Malformed output on exit 0 is not a model list; an empty or all-hidden Codex list is.
  for (const [kind, script] of [
    ['pi', "console.log('No models available');"],
    ['pi', "console.log('provider model context\\nfixture gpt-mini 16K\\nNo models available');"],
    ['agy', "console.log('No models available');"],
    ['codex', `console.log(${JSON.stringify(JSON.stringify({ models: [{ slug: 7, visibility: 'list' }] }))});`],
    ['codex', `console.log(${JSON.stringify(JSON.stringify({ models: [{ slug: 'gpt-6', visibility: 'unexpected' }] }))});`],
  ] as const) {
    fake(kind, script);
    const row = await models(kind);
    assert.deepEqual([kind, row.listable, row.models], [kind, false, []], script);
    assert.match(row.hint, /\/model/);
  }
  fake('codex', `console.log(${JSON.stringify(JSON.stringify({ models: [] }))});`);
  assert.deepEqual(await models('codex'), { harness: 'codex', installed: true, listable: true, models: [] });
  fake('codex', `console.log(${JSON.stringify(JSON.stringify({ models: [{ slug: 'internal', visibility: 'hide' }] }))});`);
  assert.deepEqual(await models('codex'), { harness: 'codex', installed: true, listable: true, models: [] });

  for (const kind of ['claude', 'copilot']) {
    const row = await models(kind);
    assert.deepEqual([row.harness, row.installed, row.listable, row.models], [kind, true, false, []]);
    assert.match(row.hint, new RegExp(`open ${kind} and run /model`));
  }
  fake('grok', String.raw`console.log('Available models:\n  - default\n  * grok-4.7 (default)\n  - gemini-4-neon');`);
  assert.deepEqual((await models('grok')).models, [{ id: 'grok-4.7', family: 'grok' }, { id: 'gemini-4-neon', family: 'gemini' }]);
  assert.match((await f.run(['agent','models','--harness','grok'])).stdout, /^grok\n +Model +Family\n +grok-4.7 +grok/);
  const all = JSON.parse((await f.run(['agent', 'models', '--json'])).stdout);
  assert.deepEqual(all.map((row: { readonly harness: string }) => row.harness), ['pi', 'claude', 'codex', 'agy', 'copilot', 'grok']);
});

test('agent status reports harness, model family, status, turn, bead and worktree', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const facts = JSON.parse((await f.run(['agent', 'status', f.name, '--json'])).stdout);
  assert.deepEqual(facts, { role: 'worker', name: f.name, address: f.term.address, result: 'pending', harness: 'pi', family: 'unknown', state: 'live', status: 'idle', turn: 1, bead: f.bead, worktree: f.wt });
  for (const [app, model, family] of [['claude-code', '', 'claude'], ['codex', '', 'gpt'], ['agy', '', 'gemini'], ['pi', 'openai/gpt-6', 'gpt'], ['copilot', 'google-vertex/flash', 'gemini'], ['copilot', 'vendor/other', 'claude']] as const) {
    f.save({ ...f.term, status: { state: 'idle', app }, labels: { ...f.term.labels, model } });
    assert.match((await f.run(['agent', 'status', f.name])).stdout, new RegExp(`family=${family} `));
  }
  const sessions = join(f.dir, 'home', '.pi', 'agent', 'sessions', 'wt');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, 'date_s-2.jsonl'), '{"type":"model_change","provider":"anthropic","modelId":"claude"}\n{"type":"model_change","provider":"google","modelId":"gemini"}\n');
  f.save({ ...f.term, labels: { ...f.term.labels, resume: 'pi --session s-2' } });
  assert.equal(JSON.parse((await f.run(['agent', 'status', f.name, '--json'], noTerminal)).stdout).family, 'gemini');
});

test('agent status and slots treat an idle Pi agent with background tasks as working', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const env = { AGENT_CONTEXT: 'screen' };
  f.save({ ...f.term, screen: 'done\n◉ 2 bg tasks' });
  const facts = JSON.parse((await f.run(['agent', 'status', f.name, '--json'], env)).stdout);
  assert.equal(facts.status, 'working'); assert.equal(facts.bg, 2);
  const listed = JSON.parse((await f.run(['agent', 'ls', '--role', 'worker', '--json'], env)).stdout);
  assert.equal(listed[0].status, facts.status);
  const busy = f.terminal('c-pi', '', { status: { state: 'idle', app: 'pi' }, screen: '◉ 1 bg task' });
  const other = f.terminal('w-other', f.create('w-other'), { status: { state: 'idle', app: 'pi' }, screen: 'prompt' });
  f.save(other, busy);
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--watch --max 1 max=1', '--actor', actor]);
  await f.run(['agent', 'send', 'w-other', '--file', f.input('continue')], env, 4);
});

test('agent self info reads any caller without beads and reserves self for info', async () => {
  const f = setup(testContext());
  const [owner] = f.state();
  assert.ok(owner);
  const plain = { ...owner, address: 't-plain', name: 'plain', argv: ['codex'], labels: { model: 'gpt-6' } };
  const worker = { ...f.term, labels: { ...f.term.labels, model: 'google/gemini-3' } };
  f.save(plain, worker);
  let calls = 0;
  f.interceptBd((args, next) => { calls++; return next(args); });
  for (const [term, kind, model, family] of [[owner, 'pi', '', 'unknown'], [plain, 'codex', 'gpt-6', 'gpt'], [worker, 'pi', 'google/gemini-3', 'gemini']] as const) {
    const env = { HC_TERMINAL_ID: term.address };
    assert.deepEqual(JSON.parse((await f.run(['agent', 'status', 'self', '--json'], env)).stdout), {
      role: 'self', name: term.name, address: term.address, harness: kind, model, family, state: term.state, status: term.status.state,
    });
    assert.match((await f.run(['agent', 'screen', 'self'], env, 1)).stderr, /^error=self_requires_status /);
  }
  assert.equal(calls, 0);
});

test('consultant terminals accept inspection and stopping but refuse bead-backed agent verbs', async () => {
  const f = setup(testContext(), 'c-pi');
  f.save({ ...f.term, screen: 'consultant screen' });
  let calls = 0;
  f.interceptBd((args, next) => { calls++; return next(args); });
  assert.equal(JSON.parse((await f.run(['agent', 'status', f.name, '--json'])).stdout).bead, '');
  assert.match((await f.run(['agent', 'screen', f.name], { AGENT_CONTEXT: 'screen' })).stdout, /consultant screen/);
  const file = f.input('answer this');
  for (const verb of [['compact'], ['revive']]) {
    assert.match((await f.run(['agent', verb[0]!, f.name, ...verb.slice(1)], {}, 1)).stderr, /council/);
  }
  for (const mode of ['--clear', '--handoff']) {
    await f.run(['agent', 'send', f.name, mode, '--file', file], {}, 2);
  }
  await f.run(['agent', 'interrupt', f.name]);
  await f.run(['agent', 'kill', f.name]);
  assert.equal(f.state().some(term => term.name === f.name), false);
  assert.equal(calls, 0);
});

test('agent screen caps the screen and refuses an agent of another orchestrator', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  await f.run(['agent', 'screen', f.name, '--lines', '9000']);
  assert.deepEqual(f.calls('read').at(-1)?.slice(2), [f.term.address, '--lines', '500']);
  f.save({ ...f.term, labels: { ...f.term.labels, orch: 't-someone-else' } });
  assert.match((await f.run(['agent', 'screen', f.name], {}, 1)).stderr, /^error=agent_owner_mismatch message=".*belongs to another owner/);
});

test('skill names cannot carry instructions or paths', async () => {
  const f = setup(testContext());
  for (const skill of ['../tdd', 'a b', '/new', 'tdd\nnext', '$name']) {
    assert.match((await f.run(['agent', 'send', f.name, '--skill', skill, '--file', f.input('work')], {}, 2)).stderr, /bare skill name/);
  }
  assert.equal(f.history(f.bead).length, 0);
});

test('native skill send leaves a working Grok instruction pending until idle', async () => {
  const f = setup(testContext(), 'w-agent', 'grok');
  const args = ['agent', 'send', f.name, '--skill', 'address-comments', '--file', f.input('private body')];
  const env = { AGENT_CONTEXT: 'grok' };
  const term = { ...f.term, screen: '╭────╮\n│ ❯  │\n╰────╯' };
  f.save({ ...term, status: { state: 'working', app: 'grok' } });
  assert.match((await f.run(args, env, 1)).stderr, /idle/);
  assert.equal(f.calls('keys').length, 0);
  assert.match(f.history(f.bead).at(-1)?.text ?? '', /skill=address-comments\n\nprivate body/);
  f.save(term);
  await f.run(args, env);
  assert.equal(f.calls('keys').length, 1);
});

test('native skill send types one Claude pointer only at an empty prompt', async () => {
  const f = setup(testContext(), 'w-agent', 'claude-code');
  const args = ['agent', 'send', f.name, '--skill', 'address-comments', '--file', f.input('private body')];
  const env = { AGENT_CONTEXT: 'claude' };
  for (const draft of ['draft', '\ncontinued']) {
    f.save({ ...f.term, screen: '────\n❯ ' + draft + '\n────' });
    assert.match((await f.run(args, env, 1)).stderr, /prompt/);
  }
  assert.equal(f.calls('keys').length, 0);
  assert.match(f.history(f.bead).at(-1)?.text ?? '', /skill=address-comments\n\nprivate body/);
  f.save({ ...f.term, status: { state: 'working', app: 'claude' }, screen: '────\n❯ \n────' });
  await f.run(args, env);
  const line = f.calls('keys')[0]?.slice(3, -1).map(k => k === 'space' ? ' ' : k).join('') ?? '';
  assert.ok(line.startsWith('/address-comments ') && line.includes(f.bead) && !line.includes('private body'));
  assert.equal(f.calls('send').length, 0);
});

test('steer records the full instruction once and delivers only a pointer', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const text = 'Long instructions ; $(false)\nprivate second line';
  const out = JSON.parse((await f.run(['agent', 'send', '--json', f.name, '--file', f.input(text)])).stdout);
  const [comment] = f.history(f.bead);
  assert.deepEqual(out, { address: f.term.address, result: 'working', instruction: comment?.id });
  assert.ok(f.calls('send')[0]?.at(-1)?.includes(String(out.instruction)));
  assert.equal(comment?.author, actor);
  assert.equal(comment?.text, `event=re-instructed agent=${f.name} terminal=${f.term.address}\n\n${text}`);
  const sent = f.calls('send')[0]?.at(-1) ?? '';
  assert.ok(sent.includes(f.bead));
  assert.ok(!sent.includes('private second line') && !sent.includes('$skill:'));
  f.save({ ...f.term, screen: 'Previous response' });
  await f.run(['agent', 'send', f.name, '--file', f.input('fresh round'), '--clear'], { AGENT_CONTEXT: 'pi' });
  const fresh = f.calls('send').at(-1)?.at(-1) ?? '';
  assert.ok(fresh.includes(f.bead));
  assert.match(fresh, /orch agent context/);
  assert.doesNotMatch(fresh, /bd (prime|show)|orchestrate-worker/);
  assert.doesNotMatch(fresh, /\$skill:/);
});

test('steer acknowledges a report only after confirmed delivery', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.bd(['comments', 'add', f.bead, 'event=report kind=ready-local head=abcdef1', '--actor', f.name]);
  const report = f.history(f.bead).at(-1);
  assert.ok(report);
  const args = ['agent', 'send', f.name, '--file', f.input('work'), '--ack'];
  assert.match((await f.run([...args, 'missing'], {}, 1)).stderr, /^error=ack_report_mismatch message=".*report on the current bead/);
  f.save({ ...f.term, status: { state: 'working', app: 'pi' } });
  assert.match((await f.run([...args, String(report.id)], { ...f.fast, AGENT_FAULT: 'stuck' }, 3)).stderr, /not confirmed/);
  assert.equal(f.history(f.bead).filter(({ text }) => text.startsWith('event=acked')).length, 0);
  f.save(f.term);
  await f.run([...args, String(report.id)]);
  assert.equal(f.history(f.bead).at(-1)?.text, `event=acked report=${report.id}`);
});

test('reviving steer leaves its report pending when old-terminal removal fails', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.bd(['comments', 'add', f.bead, 'event=report kind=ready-local head=abcdef1', '--actor', f.name]);
  const report = f.history(f.bead).at(-1);
  assert.ok(report);
  f.save({ ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'pi --session s1' } });
  const args = ['agent', 'send', f.name, '--file', f.input('work'), '--ack', String(report.id)];
  assert.match((await f.run(args, { AGENT_FAULT: 'rm-fail' }, 3)).stderr, /delivery confirmed but could not remove/);
  assert.equal(f.history(f.bead).some(({ text }) => text.startsWith('event=acked')), false);
});

test('steer refuses an instruction that starts with a slash before recording it', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  assert.match((await f.run(['agent', 'send', f.name, '--file', f.input('  /new')], {}, 1)).stderr, /slash_text/);
  assert.equal(f.history(f.bead).length, 0);
  assert.equal(f.calls('send').length, 0);
});

test('steer refuses an agent blocked on a dialog before recording it', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.save({ ...f.term, status: { state: 'blocked', app: 'pi' } });
  const prefix = ['agent', 'send', f.name];
  const next = `orch agent screen ${f.name}`;
  const message = `blocked: ${f.name} is blocked on a dialog`;
  assert.match((await f.run([...prefix], {}, 2)).stderr, /file/);
  assert.equal((await f.run([...prefix, '--file', f.input('continue')], {}, 1)).stderr.trim(),
    `error=agent_blocked message="${message}" next="${next}"`);
  for (const flags of [['compact'], ['send', '--clear', '--file', f.input('handoff')], ['send', '--handoff', '--file', f.input('handoff')]]) {
    assert.equal((await f.run(['agent', flags[0]!, f.name, ...flags.slice(1)], {}, 1)).stderr.trim(),
      `error=agent_blocked message="${message}" next="${next}"`);
    assert.deepEqual(JSON.parse((await f.run(['agent', flags[0]!, f.name, ...flags.slice(1), '--json'], {}, 1)).stderr), {
      error: { code: 'agent_blocked', exit: 1, message, next, retry: false },
    });
  }
  assert.equal(f.history(f.bead).length, 0);
  assert.equal(f.calls('send').length, 0);
});

test('steer exits 3 when delivery is not confirmed and never resends', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const args = ['agent', 'send', f.name, '--file', f.input('work')];
  assert.match((await f.run(args, { ...f.fast, AGENT_FAULT: 'stuck' }, 3)).stderr, /not confirmed/);
  assert.equal(f.calls('send').length, 1);
  assert.match((await f.run(args, { AGENT_FAULT: 'send-gone' }, 3)).stderr, /uncertain/);
});

test('steer never answers a Copilot folder-trust dialog on a running agent', async () => {
  const ctx = testContext();
  const f = setup(ctx, 'w-agent', 'copilot');
  f.save({ ...f.term, turn: 0 });
  const args = ['agent', 'send', f.name, '--file', f.input('work')];
  assert.match((await f.run(args, { ...f.fast, AGENT_FAULT: 'copilot-trust' }, 3)).stderr, /not confirmed/);
  assert.equal(f.calls('keys').length, 0);
});

test('Claude worker clear sends the context pointer after /new', async () => {
  const f = setup(testContext(), 'w-agent', 'claude-code');
  f.save({ ...f.term, screen: 'Previous response' });
  await f.run(['agent', 'send', f.name, '--clear', '--file', f.input('Continue with the latest change.')], { AGENT_CONTEXT: 'claude' });
  const typed = f.calls('keys').map((call) => call.slice(3, -1).join(''));
  assert.deepEqual(typed, ['/new']);
  const prompt = f.calls('send').at(-1)?.at(-1) ?? '';
  assert.match(prompt, /orch agent context/);
  assert.doesNotMatch(prompt, /check-work|SKILL\.md|orchestrate-worker/);
});

test('Copilot clear refuses the unverified context flow before sending instructions', async () => {
  const f = setup(testContext(), 'r-agent', 'copilot');
  const out = await f.run(['agent', 'send', f.name, '--clear', '--file', f.input('Review the latest change.')], {}, 1);
  assert.match(out.stderr, /^error=context_flow_unverified /);
  assert.equal(f.calls('send').length, 0);
  assert.equal(f.calls('keys').length, 0);
});

test('steer revival never answers a Copilot folder-trust dialog on the relaunched terminal', async () => {
  const ctx = testContext();
  const f = setup(ctx, 'w-agent', 'copilot');
  f.save({ ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'copilot --resume=s1' } });
  const out = await f.run(['agent', 'send', f.name, '--file', f.input('resume the fix')], { ...f.fast, AGENT_FAULT: 'copilot-trust' }, 3);
  assert.match(out.stderr, /revived w-agent as new-\S+ but its turn is unconfirmed/);
  assert.equal(f.calls('keys').length, 0);
});

test('agent self info stays terminal-only for an unlabeled Copilot worker during a beads outage', async () => {
  const f = setup(testContext(), 'w-agent', 'copilot');
  let calls = 0;
  f.interceptBd(() => { calls++; return { code: 1, stdout: '', stderr: 'database unavailable\n' }; });
  const facts = JSON.parse((await f.run(['agent', 'status', 'self', '--json'], { HC_TERMINAL_ID: f.term.address })).stdout);
  assert.deepEqual([facts.harness, facts.model, facts.family], ['copilot', '', 'unknown']);
  assert.equal(calls, 0);
});

test('agent status falls back to the model recorded on the current bead for its own kind', async () => {
  const ctx = testContext();
  const f = setup(ctx, 'r-agent', 'copilot');
  const family = async () => JSON.parse((await f.run(['agent', 'status', f.name, '--json'])).stdout).family;
  f.bd(['update', f.bead, '--set-metadata', 'reviewer=copilot', '--set-metadata', 'model_id=gpt-6.2-sol', '--set-metadata', 'model=gpt']);
  assert.equal(await family(), 'gpt');
  f.save({ ...f.term, labels: { ...f.term.labels, model: 'google-vertex/flash' } });
  assert.equal(await family(), 'gemini');
  f.save(f.term);
  f.bd(['update', f.bead, '--set-metadata', 'reviewer=claude']);
  assert.equal(await family(), 'unknown');
});

for (const kind of ['question', 'failed']) {
  test(`agent status shows a reviewer ${kind} report as blocked`, async () => {
    const f = setup(testContext(), 'r-agent');
    const head = f.git(f.wt, 'rev-parse', 'HEAD');
    f.bd(['update', f.bead, '--set-metadata', `review_head=${head}`]);
    f.bd(['comments', 'add', f.bead, `event=report kind=${kind} head=${head}`, '--actor', f.name]);
    const status = JSON.parse((await f.run(['agent', 'status', f.name, '--json'])).stdout);
    assert.deepEqual([status.result, status.report_kind], ['blocked', kind]);
  });
}

test('steer at the slot cap refuses an idle agent with exit 4 before recording it', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const busy = f.terminal('w-busy', f.create('w-busy'), { status: { state: 'working' } });
  f.save(f.term, busy);
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--watch --max 1 max=1', '--actor', actor]);
  await f.run(['agent', 'send', f.name, '--file', f.input('continue')], {}, 4);
  assert.equal(f.history(f.bead).length, 0);
});

test('steer revives a finished resumable agent first and removes the old terminal after it works', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const old = { ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'pi --session s1' } };
  f.save(old);
  const out = JSON.parse((await f.run(['agent', 'send', '--json', f.name, '--file', f.input('resume the fix')])).stdout);
  const replacement = f.state().find(({ address }) => address === out.address);
  assert.ok(replacement);
  assert.ok(replacement.argv.join(' ').includes('pi --session s1'));
  assert.ok(!f.state().some(({ address }) => address === old.address));
  assert.match(f.history(f.bead)[0]?.text ?? '', /^event=re-instructed agent=w-agent session=s1 kind=pi /);
});

test('steer preserves a failed replacement terminal when the launch exit was not 127', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.save({ ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'pi --session s1' } });
  const out = await f.run(['agent', 'send', f.name, '--file', f.input('resume the fix')], { AGENT_FAULT: 'finished-launch' }, 3);
  assert.match(out.stderr, /^error=uncertain message=".*process finished/);
  assert.deepEqual(f.state().filter(({ name }) => name === f.name).map(({ state }) => state), ['finished', 'finished']);
});

test('context changes refuse a working agent until it is interrupted', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.save({ ...f.term, status: { state: 'working', app: 'pi' }, screen: 'Previous response\nctx: 63%' });
  for (const verb of [['compact'], ['send', '--clear', '--file', f.input('next phase')], ['send', '--handoff', '--file', f.input('next phase')]]) {
    assert.match((await f.run(['agent', verb[0]!, f.name, ...verb.slice(1)], { AGENT_CONTEXT: 'pi' }, 1)).stderr, /interrupt w-agent first/);
  }
  assert.deepEqual(JSON.parse((await f.run(['agent', 'interrupt', f.name, '--json'])).stdout), { agent: f.name, status: 'idle' });
  assert.equal(f.calls('interrupt').length, 1);
  const compact = await f.run(['agent', 'compact', f.name, '--file', f.input('keep the failing test'), '--json'], { AGENT_CONTEXT: 'pi' });
  assert.deepEqual(JSON.parse(compact.stdout), { agent: f.name, context: 'compacted' });
  assert.deepEqual(f.calls('keys').at(-1)?.slice(3, 11), [...'/compact']);
});

test('Pi background work blocks compact, new, and handoff changes', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.save({ ...f.term, labels: { ...f.term.labels, bg: '1', model: 'openai/gpt-5' } });
  for (const verb of [['compact'], ['send', '--clear', '--file', f.input('next')], ['send', '--handoff', '--file', f.input('next')]]) {
    assert.match((await f.run(['agent', verb[0]!, f.name, ...verb.slice(1)], {}, 1)).stderr, /interrupt w-agent first/);
  }
  assert.equal(f.calls('keys').length, 0);
});

test('an unconfirmed compaction exits 3', async () => {
  const ctx = testContext();
  const f = setup(ctx, 'w-agent', 'pi');
  f.save({ ...f.term, screen: 'Previous response\nctx: 63%' });
  assert.match((await f.run(['agent', 'compact', f.name], { ...f.fast, AGENT_CONTEXT: 'compact-stuck' }, 3)).stderr, /no evidence/);
});

test('Pi new restarts with the bead bootstrap when /new exits Pi', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.save({ ...f.term, screen: 'Previous response\nctx: 63%' });
  const out = JSON.parse((await f.run(['agent', 'send', f.name, '--clear', '--file', f.input('Do this once'), '--json'], { AGENT_CONTEXT: 'pi-exit' })).stdout);
  assert.notEqual(out.address, f.term.address);
  assert.ok(!f.state().some(({ address }) => address === f.term.address));
  const replacement = f.state().find(({ name }) => name === f.name);
  assert.ok(replacement);
  assert.equal(out.result, 'working');
  assert.ok(replacement.argv.at(-1)?.includes(`event=re-instructed comment ${out.instruction}`));
  assert.equal(f.calls('send').length, 0);
  assert.equal(f.history(f.bead).length, 1);
});

test('handoff recovers through a preloaded Pi prompt and a Claude context pointer', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.save({ ...f.term, screen: 'Previous response\nctx: 63%' });
  const args = ['agent', 'send', f.name, '--handoff'];
  const pi = await f.run([...args, '--file', f.input('Phase two: wire the API'), '--json'], { AGENT_CONTEXT: 'pi' });
  assert.deepEqual(JSON.parse(pi.stdout), { address: f.term.address, result: 'working', instruction: f.history(f.bead)[0]?.id });
  assert.match(f.history(f.bead)[0]?.text ?? '', /^event=re-instructed agent=w-agent .*handoff=true\n\nPhase two: wire the API$/);
  assert.deepEqual(f.calls('keys').at(-1)?.slice(2), [f.term.address, 'enter']);
  const piPrompt = f.calls('keys').at(-2)?.slice(3, -1).map((key) => key === 'space' ? ' ' : key.startsWith('shift+') ? key.slice(6).toUpperCase() : key).join('') ?? '';
  assert.match(piPrompt, /orch agent context/);
  assert.doesNotMatch(piPrompt, /orchestrate-worker/);
  const claude = { ...f.term, status: { state: 'idle', app: 'claude-code' }, screen: 'Previous response' };
  f.save(claude);
  const handoff = await f.run([...args, '--file', f.input('Phase three')], { AGENT_CONTEXT: 'claude' });
  assert.equal(handoff.stdout, `agent ${f.name}: handed off\n`);
  const typed = f.calls('keys').slice(-2).map((call) => call.slice(3, -1).map((key) => key === 'space' ? ' ' : key.startsWith('shift+') ? key.slice(6).toUpperCase() : key).join(''));
  assert.match(typed[0] ?? '', /^\/handoff/);
  assert.equal(typed[1], '/new');
  const sent = f.calls('send').at(-1)?.at(-1) ?? '';
  assert.match(sent, /\/tmp\/fixture-handoff\.md.*orch agent context/);
  assert.doesNotMatch(sent, /bd (prime|show)|orchestrate-worker/);
});

test('stop exits 3 when the kill is not proven and removes a proven stop', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const args = ['agent', 'kill', f.name];
  const env = { AGENT_FAULT: 'kill-ignored' };
  const next = `orch agent status ${f.name}`;
  const message = `stop_unknown: ${f.name} (${f.term.address}) is still live after hc kill`;
  assert.equal((await f.run(args, env, 3)).stderr.trim(), `error=uncertain message="${message}" next="${next}" retry=false`);
  assert.deepEqual(JSON.parse((await f.run([...args, '--json'], env, 3)).stderr), {
    error: { code: 'uncertain', exit: 3, message, next, retry: false },
  });
  assert.ok(f.state().some(({ address }) => address === f.term.address));
  assert.deepEqual(JSON.parse((await f.run([...args, '--json'])).stdout), { agent: f.name, stopped: true });
  assert.ok(!f.state().some(({ address }) => address === f.term.address));
});

test('revive rebuilds the promptless resume argv for herdr-app and refuses a duplicate', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const env = [`PATH=/shim dir:${f.bin}`, `AGENT_BROWSER_NAMESPACE=${f.name}`, 'AGENT_BROWSER_IDLE_TIMEOUT_MS=300000', `ORCH_BEAD=${f.bead}`, `BEADS_DIR=${join(f.dir, '.beads')}`, `BEADS_ACTOR=${f.name}`];
  const old = { ...f.term, state: 'finished', parent: 't-gone', argv: ['env', ...env, 'pi', 'bootstrap prompt'],
    labels: { ...f.term.labels, resume: 'env IGNORE=1 pi --session s-2', hibernated: '1', 'orch.in': 'stale', hibernate: 'ok', space: 'keep' } };
  f.save(old);
  const address = JSON.parse((await f.run(['agent', 'revive', '--json', old.address], noTerminal)).stdout).address;
  const replacement = f.state().find((s) => s.address === address);
  assert.deepEqual(replacement?.argv, ['env', ...env, 'pi', '--session', 's-2']);
  assert.deepEqual(replacement?.labels, { orch: caller, 'orch-context': 'orch:worker', space: 'keep', hibernate: 'ok' });
  assert.equal(replacement?.parent, null);
  assert.ok(!f.state().some((s) => s.address === old.address));
  f.save({ ...old }, { ...f.term, address: 'addr-live' });
  assert.match((await f.run(['agent', 'revive', old.address], noTerminal, 1)).stderr, /name_taken/);
  assert.equal(f.calls('run').length, 1);
});

test('revive removes a replacement missing its program and keeps the original terminal', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  f.save({ ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'pi --session s1' } });
  const out = await f.run(['agent', 'revive', f.term.address], { ...noTerminal, AGENT_FAULT: 'missing-program' }, 7);
  assert.equal(out.stderr.trim(), `error=not_installed message="pi (${f.name})"`);
  assert.deepEqual(f.state().map(({ address }) => address), [caller, f.term.address]);
});

test('revive resumes Codex from its resume label and refuses a label for another harness', async () => {
  const ctx = testContext();
  const f = setup(ctx, 'w-agent', 'codex');
  f.save({ ...f.term, state: 'finished', status: { state: 'done', app: 'codex' }, labels: { ...f.term.labels, resume: 'pi --session x' } });
  assert.match((await f.run(['agent', 'revive', f.term.address], noTerminal, 1)).stderr, /resume_kind_mismatch/);
  assert.equal(f.calls('run').length, 0);
  f.save({ ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'codex --no-daemon resume 01a29800-e516-7b91-b542-ae094a9dec07' } });
  const address = JSON.parse((await f.run(['agent', 'revive', '--json', f.term.address], noTerminal)).stdout).address;
  assert.deepEqual(f.state().find((s) => s.address === address)?.argv.slice(-4), ['codex', '--no-daemon', 'resume', '01a29800-e516-7b91-b542-ae094a9dec07']);
  assert.match(f.history(f.bead).at(-1)?.text ?? '', new RegExp(`^event=rebound agent=w-agent terminal=${address}$`));
});

test('a worker terminal may read but not mutate agents', async () => {
  const ctx = testContext();
  const f = setup(ctx);
  const worker = f.terminal('w-caller', f.bead, { address: 't-worker-caller' });
  f.save(f.term, worker);
  f.bd(['comments','add',f.bead,'event=report kind=question head=abcdef1','--actor',f.name]);
  const env = { HC_TERMINAL_ID: worker.address };
  assert.doesNotMatch((await f.run(['agent', 'status', f.name], env)).stdout, /report=|report_kind=/);
  await f.run(['inbox','wait'], env, 1);
  assert.match((await f.run(['agent', 'interrupt', f.name], { HC_TERMINAL_ID: worker.address }, 1)).stderr, /role_denied/);
});

test('exact worker result reads the requested report across re-instructions', async () => {
  const f = setup(testContext());
  f.bd(['comments', 'add', f.bead, 'event=report kind=question head=abcdef1\n\nFirst report', '--actor', f.name]);
  const first = f.history(f.bead).at(-1);
  assert.ok(first);
  await f.run(['agent', 'send', f.name, '--file', f.input('Check again')]);
  f.bd(['comments', 'add', f.bead, 'event=report kind=done head=abcdef1\n\nSecond report', '--actor', f.name]);

  const { stdout } = await f.run(['agent', 'result', f.name, '--report', String(first.id), '--json']);
  assert.deepEqual(JSON.parse(stdout), { bead: f.bead, name: f.name, kind: 'question', head: 'abcdef1', report: String(first.id), body: 'First report' });
  assert.equal(f.history(f.bead).some(c => c.text === `event=acked report=${first.id}`), false);
});

test.each(['author', 'assignment', 'recipient'] as const)('exact worker result refuses a report with the wrong %s', async mismatch => {
  const f = setup(testContext());
  const other = f.create('w-other');
  const outsider = f.terminal('peer', '', { address: 't-peer', labels: {} });
  f.save(f.term, outsider);
  const bead = mismatch === 'assignment' ? other : f.bead;
  f.bd(['comments', 'add', bead, 'event=report kind=question head=abcdef1\n\nNot for you', '--actor', mismatch === 'author' ? 'w-other' : f.name]);
  const report = f.history(bead).at(-1);
  assert.ok(report);

  const result = await f.run(['agent', 'result', f.name, '--report', String(report.id)], mismatch === 'recipient' ? { HC_TERMINAL_ID: outsider.address } : {}, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, mismatch === 'recipient' ? /^error=agent_owner_mismatch\b/ : /^error=report_mismatch\b/);
  assert.doesNotMatch(result.stderr, /Not for you/);
});

test('agent send --ack refuses a report by a different author on the current assignment', async () => {
  const f = setup(testContext());
  f.bd(['comments', 'add', f.bead, 'event=report kind=done head=abcdef1', '--actor', 'w-other']);
  const report = f.history(f.bead).at(-1);
  assert.ok(report);

  const result = await f.run(['agent', 'send', f.name, '--file', f.input('Check again'), '--ack', String(report.id)], {}, 1);
  assert.match(result.stderr, /ack_report_mismatch/);
  assert.deepEqual(f.history(f.bead), [report]);
});

test('every lookup of a polling worker wait can be cancelled by its timeout', async () => {
  const f = setup(testContext());
  const bd = f.tools.get('bd')!;
  const startup: string[] = [];
  const uncancellable: string[] = [];
  let polling = false;
  f.tools.set('bd', async (args, options) => {
    polling ||= args[0] === 'comments';
    if (!options.signal) (polling ? uncancellable : startup).push(args.join(' '));
    return bd(args, options);
  });
  await f.run(['agent', 'watch', f.name, '--timeout', '100ms', '--json'], {}, 6);
  assert.ok(polling);
  assert.deepEqual(uncancellable, []);
  // Startup resolves the epic once, not again before the first poll.
  assert.equal(startup.filter(call => call === `show ${f.epic} --json`).length, 1, startup.join('\n'));
});

test('worker wait and result follow the current instruction and close retains the assignment', async () => {
  const f = setup(testContext());
  const { name, bead, term } = f;
  const list = async () => JSON.parse((await f.run(['agent', 'ls', '--role', 'worker', '--json'])).stdout);
  assert.deepEqual(await list(), [{ name, role: 'worker', status: 'idle', address: term.address, bead }]);
  const report = () => f.run(['agent', 'report', '--kind', 'done', '--head', f.git(f.wt, 'rev-parse', 'HEAD'), '--file', f.input('evidence'), '--json'],
    { BEADS_ACTOR: name, HC_TERMINAL_ID: term.address });
  await report();
  await f.run(['agent', 'send', name, '--file', f.input('Check again')]);
  const wait = ['agent', 'watch', name, '--timeout', '50ms', '--json'];
  assert.equal(JSON.parse((await f.run(wait, {}, 6)).stderr).error.code, 'timeout');
  await f.run(['agent', 'result', name], {}, 6);
  const { comment } = JSON.parse((await report()).stdout);
  assert.equal(JSON.parse((await f.run(wait)).stdout).report, comment);
  const result = JSON.parse((await f.run(['agent', 'result', name, '--json'])).stdout);
  assert.deepEqual([result.bead, result.report, result.body], [bead, comment, 'evidence']);
  await f.run(['agent', 'close', name]);
  assert.deepEqual(await list(), [{ name, role: 'worker', status: 'gone', address: null, bead }]);
  assert.equal(JSON.parse(f.bd(['show', bead, '--json']))[0].assignee, name);
  const gone = JSON.parse((await f.run(['agent', 'status', name, '--json'])).stdout);
  assert.deepEqual([gone.status, gone.result, gone.report], ['gone', 'available', comment]);
  assert.equal(JSON.parse((await f.run(wait)).stdout).report, comment);
  assert.equal(f.git(f.wt, 'branch', '--show-current'), 'feature');
});

test('a closed worker resumes its saved session in its checkout on the next send', async () => {
  const f = setup(testContext());
  f.save({ ...f.term, labels: { ...f.term.labels, resume: 'pi --session s-closed' } });
  await f.run(['agent', 'close', f.name]);
  const meta = JSON.parse(f.bd(['show', f.bead, '--json']))[0].metadata;
  assert.deepEqual([meta.resume_kind, meta.resume_session], ['pi', 's-closed']);
  assert.match((await f.run(['agent', 'send', f.name, '--clear', '--file', f.input('continue')], {}, 2)).stderr, /is closed/);
  const out = JSON.parse((await f.run(['agent', 'send', '--json', f.name, '--file', f.input('continue')])).stdout);
  const replacement = f.state().find(({ address }) => address === out.address);
  assert.deepEqual([replacement?.cwd, replacement?.argv.slice(-4, -1)], [realpathSync(f.wt), ['pi', '--session', 's-closed']]);
  assert.match(f.history(f.bead).at(-1)?.text ?? '', new RegExp(`^event=rebound agent=${f.name} terminal=${out.address}$`));
});

test('a closed worker refuses to resume in a replacement checkout', async () => {
  const f = setup(testContext());
  f.save({ ...f.term, labels: { ...f.term.labels, resume: 'pi --session s-closed' } });
  await f.run(['agent', 'close', f.name]);
  const recorded = '00000000-0000-4000-8000-000000000001';
  f.bd(['update', f.bead, '--set-metadata', `checkout_identity=${recorded}`]);
  const marker = join(f.git(f.wt, 'rev-parse', '--absolute-git-dir'), 'orch-checkout-identity');
  const send = ['agent', 'send', f.name, '--file', f.input('Explain'), '--json'];
  for (const content of [undefined, `${f.bead} 00000000-0000-4000-8000-000000000002`]) {
    if (content) writeFileSync(marker, content);
    assert.equal(JSON.parse((await f.run(send, {}, 1)).stderr).error.code, 'worktree_replaced');
  }
  assert.equal(f.calls('run').length, 0);
  writeFileSync(marker, `${f.bead} ${recorded}`);
  await f.run(send);
});

test('killing a resumed worker does not restore its earlier close receipt', async () => {
  const f = setup(testContext());
  f.save({ ...f.term, labels: { ...f.term.labels, resume: 'pi --session old-session' } });
  await f.run(['agent', 'close', f.name]);
  const send = ['agent', 'send', f.name, '--file', f.input('continue')];
  await f.run(send);
  await f.run(['agent', 'kill', f.name]);
  assert.match((await f.run(send, {}, 1)).stderr, /resume_session_missing/);
});

test('a worker closed without a session label refuses to resume on send', async () => {
  const f = setup(testContext());
  assert.match((await f.run(['agent', 'close', f.name])).stderr, /has no resumable session/);
  assert.match((await f.run(['agent', 'send', f.name, '--file', f.input('continue')], {}, 1)).stderr, /resume_session_missing/);
  assert.equal(f.calls('run').length, 0);
});

test('agent notes replaces the current assignment notepad verbatim', async () => {
  const f = setup(testContext());
  f.bd(['update', f.bead, '--notes', 'Old notes']);
  const contents = '## Plan\nKeep `$HOME` literal.\n\n## Now\nReady.\n';
  const env = { BEADS_ACTOR: f.name, HC_TERMINAL_ID: f.term.address };
  await f.run(['agent', 'notes', '--file', f.input(contents)], env);
  const task = JSON.parse((await f.run(['task', 'show', f.bead, '--json'])).stdout);
  assert.equal(task.notes, contents);
});

test('agent notes rejects an empty notepad without replacing existing notes', async () => {
  const f = setup(testContext());
  f.bd(['update', f.bead, '--notes', 'Keep these notes']);
  const out = await f.run(['agent', 'notes', '--file', f.input('  \n'), '--json'], { BEADS_ACTOR: f.name, HC_TERMINAL_ID: f.term.address }, 2);
  assert.equal(JSON.parse(out.stderr).error.code, 'usage');
  assert.match(JSON.parse(out.stderr).error.message, /notes must not be empty/);
  const task = JSON.parse((await f.run(['task', 'show', f.bead, '--json'])).stdout);
  assert.equal(task.notes, 'Keep these notes');
});

test('agent notes denies a non-worker caller', async () => {
  const f = setup(testContext());
  const out = await f.run(['agent', 'notes', '--file', f.input('Not my notes'), '--json'], { BEADS_ACTOR: f.name, HC_TERMINAL_ID: caller }, 1);
  assert.equal(JSON.parse(out.stderr).error.code, 'role_denied');
});

test('worker write commands reject fallback, missing, ambiguous and conflicting assignments', async () => {
  const f = setup(testContext());
  const file = f.input('# Follow up');
  const followUp = ['task', 'follow-up', '--file', file];
  const notes = ['agent', 'notes', '--file', file];
  const report = ['agent', 'report', '--kind', 'done', '--head', 'a'.repeat(40), '--file', file];
  const env = { BEADS_ACTOR: f.name, HC_TERMINAL_ID: f.term.address, ORCH_BEAD: f.bead };
  const refuseWrites = async (callerEnv: NodeJS.ProcessEnv) => {
    for (const args of [followUp, report, notes]) {
      const out = await f.run([...args, '--json'], callerEnv, 1);
      assert.equal(JSON.parse(out.stderr).error.code, 'not_assigned');
    }
  };
  f.bd(['close', f.bead, '--actor', f.name]);
  await refuseWrites(env);
  assert.match((await f.run(['agent', 'context'], env)).stdout, /^assignment: fallback \(read-only\)$/m);
  await refuseWrites({ ...env, ORCH_BEAD: undefined });
  const active = f.create(f.name);
  const other = f.create(f.name);
  await refuseWrites(env);
  f.bd(['close', other, '--actor', f.name]);
  const conflict = f.create('w-conflict');
  await refuseWrites({ ...env, BEADS_ACTOR: 'w-conflict', ORCH_BEAD: conflict });
  assert.deepEqual([f.history(f.bead), f.history(active), f.history(other), f.history(conflict)], [[], [], [], []]);
  assert.deepEqual(JSON.parse(f.bd(['list', '--status', 'deferred', '--json'])), []);
});

test('ambiguous assignments refuse send before recording an instruction', async () => {
  const f = setup(testContext());
  const other = f.create(f.name);
  const env = { BEADS_ACTOR: f.name, HC_TERMINAL_ID: f.term.address, ORCH_BEAD: f.bead };
  for (const args of [['agent', 'context'], ['task', 'follow-up', '--file', f.input('# Follow up')]]) {
    assert.match((await f.run(args, env, 1)).stderr, args[0] === 'agent' ? /^error=ambiguous_assignment / : /^error=not_assigned /);
  }
  const out = await f.run(['agent', 'send', f.name, '--file', f.input('do not send'), '--json'], {}, 1);
  assert.equal(JSON.parse(out.stderr).error.code, 'ambiguous_assignment');
  assert.deepEqual([f.history(f.bead), f.history(other), f.calls('send')], [[], [], []]);
});

test('a name selects only the owned agent and refuses ambiguous replacements before mutation', async () => {
  const f = setup(testContext());
  const other = { ...f.term, address: 't-other', labels: { orch: 'other-owner' } };
  f.save(other, f.term);
  await f.run(['agent', 'interrupt', f.name]);
  assert.equal(f.calls('interrupt')[0]?.[2], f.term.address);
  f.save(f.term, { ...f.term, address: 't-second' });
  const out = await f.run(['agent', 'kill', f.name], {}, 1);
  assert.match(out.stderr, /ambiguous_agent/);
  assert.equal(f.calls('kill').length, 0);
});

test('context changes cannot deliver twice or start from unknown activity', async () => {
  const f = setup(testContext());
  const args = ['agent', 'send', f.name, '--file', f.input('test'), '--clear'];
  await f.run([...args, '--handoff'], {}, 2);
  f.save({ ...f.term, status: { app: 'pi', state: 'unknown' } });
  await f.run(args, {}, 1);
  assert.deepEqual([f.calls('keys'), f.calls('send'), f.history(f.bead)], [[], [], []]);
});

test('epic status follows the replacement agent and the oldest unacknowledged report', async () => {
  const f = setup(testContext());
  f.bd(['comments', 'add', f.bead, `event=dispatched agent=${f.name} terminal=old result=working`, '--actor', actor]);
  for (const kind of ['blocked', 'done']) f.bd(['comments', 'add', f.bead, `event=report kind=${kind} head=abcdef1`, '--actor', f.name]);
  const [, first, second] = f.history(f.bead);
  await f.run(['task', 'ack', f.bead, '--report', String(second?.id)]);
  const view = JSON.parse((await f.run(['epic', 'status', f.epic, '--live', '--json'])).stdout);
  assert.deepEqual([view.tasks[0].terminal, view.tasks[0].live], [f.term.address, 'idle']);
  assert.deepEqual(view.attention, [{ task: f.bead, reason: 'report_waiting', comment: first?.id }]);
});

for (const status of ['open', 'blocked', 'closed']) {
  test(`resume a saved worker conversation when bead status is ${status} without changing its status`, async () => {
    const f = setup(testContext());
    f.save({ ...f.term, labels: { ...f.term.labels, resume: 'pi --session saved-conversation' } });
    await f.run(['agent', 'close', f.name]);
    f.bd(['update', f.bead, '--status', status]);
    const project = join(realpathSync(f.dir), 'home', '.herdr', 'worktrees', 'repo', f.name);
    if (status === 'closed') {
      mkdirSync(join(project, '..'), { recursive: true });
      f.bd(['update', f.bead, '--set-metadata', 'worktree=' + join(f.dir, 'unexpected')]);
      const mismatch = await f.run(['agent', 'send', f.name, '--file', f.input('Explain')], {}, 1);
      assert.match(mismatch.stderr, /worktree_mismatch/);
      assert.equal(f.calls('run').length, 0);
      f.bd(['update', f.bead, '--set-metadata', 'worktree=' + project]);
    }
    const out = await f.run(['agent', 'send', '--json', f.name, '--file', f.input('Explain your findings')]);
    assert.match(out.stderr, new RegExp(`warning: bead ${f.bead} is ${status}`));
    const term = f.state().find(t => t.address === JSON.parse(out.stdout).address);
    assert.equal(term?.cwd, realpathSync(status === 'closed' ? project : f.wt));
    assert.deepEqual(term?.argv.slice(-3, -1), ['--session', 'saved-conversation']);
    assert.match(term?.argv.at(-1) ?? '', /conversation only/);
    if (status === 'closed') {
      assert.ok(term);
      f.save({ ...term, state: 'finished', labels: { ...term.labels, resume: 'pi --session saved-conversation' } });
      const follow = await f.run(['agent', 'send', '--json', f.name, '--file', f.input('Explain again')]);
      const next = f.state().find(t => t.address === JSON.parse(follow.stdout).address);
      assert.ok(next);
      assert.deepEqual(next.argv.slice(-3, -1), ['--session', 'saved-conversation']);
      f.save({ ...next, state: 'finished', labels: { ...next.labels, resume: 'pi --session saved-conversation' } });
      const revived = await f.run(['agent', 'revive', '--json', next.address], noTerminal);
      assert.deepEqual(f.state().find(t => t.address === JSON.parse(revived.stdout).address)?.argv.slice(-2), ['--session', 'saved-conversation']);
      assert.ok(existsSync(project));
      await f.run(['agent', 'close', f.name]);
      assert.ok(!existsSync(project));
    }
    assert.equal(JSON.parse(f.bd(['show', f.bead, '--json']))[0].status, status);
  });
}
