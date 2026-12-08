import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { actor, agentFixture, caller } from '../fixtures/agent.ts';

const noTerminal = { HC_TERMINAL_ID: '' };

/** Replaces only the CLI clock; every poll still goes through the fake hc. */
function fastClock(f: ReturnType<typeof agentFixture>) {
  const clock = join(f.dir, 'fast-clock.mjs');
  writeFileSync(clock, "import timers from 'node:timers/promises';import {syncBuiltinESMExports} from 'node:module';timers.setTimeout=async()=>{};syncBuiltinESMExports();");
  return { NODE_OPTIONS: `--import=${clock}` };
}

function setup(t: TestContext, name = 'w-agent', app = 'pi') {
  const f = agentFixture(t);
  const bead = f.create(name);
  const term = f.terminal(name, bead, { status: { state: 'idle', app } });
  f.save(term);
  return { ...f, name, bead, term, fast: fastClock(f) };
}

test('agent models filters Pi providers and identifies missing Copilot verification', t => {
  const f = setup(t);
  writeFileSync(join(f.bin, 'pi'), `#!${process.execPath}\nif (process.argv[2] !== '--list-models') process.exit(2);\nconsole.log('provider model context\\nfixture gpt-mini 16K\\ngoogle-vertex flash 32K\\nopencode sonnet 16K\\nopencode-go fast 16K\\nllama-swap local 16K');`, { mode: 0o755 });
  const pi = JSON.parse(f.run(['agent', 'models', 'pi']).stdout);
  assert.equal(pi.defaultFamily, 'unknown');
  assert.deepEqual(pi.models, [{ id: 'fixture/gpt-mini', family: 'gpt' }, { id: 'google-vertex/flash', family: 'gemini' }]);
  const copilot = JSON.parse(f.run(['agent', 'models', 'copilot']).stdout);
  assert.equal(copilot.modelLabelSupported, false);
});

test('agent info reports kind, model family, status, turn, bead and worktree', t => {
  const f = setup(t);
  const facts = JSON.parse(f.run(['agent', f.name, 'info', '--json']).stdout);
  assert.deepEqual(facts, { name: f.name, address: f.term.address, kind: 'pi', family: 'unknown', state: 'live', status: 'idle', turn: 1, bead: f.bead, worktree: f.wt });
  for (const [app, model, family] of [['claude-code', '', 'claude'], ['codex', '', 'gpt'], ['agy', '', 'gemini'], ['pi', 'openai/gpt-6', 'gpt'], ['copilot', 'google-vertex/flash', 'gemini'], ['copilot', 'vendor/other', 'claude']] as const) {
    f.save({ ...f.term, status: { state: 'idle', app }, labels: { ...f.term.labels, model } });
    assert.match(f.run(['agent', f.name, 'info']).stdout, new RegExp(`family=${family} `));
  }
  const sessions = join(f.dir, 'home', '.pi', 'agent', 'sessions', 'wt');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, 'date_s-2.jsonl'), '{"type":"model_change","provider":"anthropic","modelId":"claude"}\n{"type":"model_change","provider":"google","modelId":"gemini"}\n');
  f.save({ ...f.term, labels: { ...f.term.labels, resume: 'pi --session s-2' } });
  assert.equal(JSON.parse(f.run(['agent', f.name, 'info', '--json'], noTerminal).stdout).family, 'gemini');
});

test('agent info and slots treat an idle Pi agent with background tasks as working', t => {
  const f = setup(t);
  const env = { AGENT_CONTEXT: 'screen' };
  f.save({ ...f.term, screen: 'done\n◉ 2 bg tasks' });
  const facts = JSON.parse(f.run(['agent', f.name, 'info', '--json'], env).stdout);
  assert.equal(facts.status, 'working'); assert.equal(facts.bg, 2);
  const busy = f.terminal('w-busy', f.create('w-busy'), { status: { state: 'idle', app: 'pi' }, screen: '◉ 1 bg task' });
  const other = f.terminal('w-other', f.create('w-other'), { status: { state: 'idle', app: 'pi' }, screen: 'prompt' });
  f.save(other, busy);
  f.run(['agent', 'w-other', 'steer', '--file', f.input('continue')], { ...env, ORCH_MAX: '1' }, 4);
});

test('agent read caps the screen and refuses an agent of another orchestrator', t => {
  const f = setup(t);
  f.run(['agent', f.name, 'read', '--lines', '9000']);
  assert.deepEqual(f.calls('read').at(-1)?.slice(2), [f.term.address, '--lines', '500']);
  f.save({ ...f.term, labels: { ...f.term.labels, orch: 't-someone-else' } });
  assert.match(f.run(['agent', f.name, 'read'], {}, 1).stderr, /belongs to t-someone-else/);
});

test('steer records the full instruction once and delivers only a pointer', t => {
  const f = setup(t);
  const text = 'Long instructions ; $(false)\nprivate second line';
  const out = JSON.parse(f.run(['agent', f.name, 'steer', '--file', f.input(text)]).stdout);
  assert.deepEqual(out, { address: f.term.address, result: 'working' });
  const [comment] = f.history(f.bead);
  assert.equal(comment?.author, actor);
  assert.equal(comment?.text, `event=re-instructed agent=${f.name} terminal=${f.term.address}\n\n${text}`);
  const sent = f.calls('send')[0]?.at(-1) ?? '';
  assert.ok(sent.includes(f.bead));
  assert.ok(!sent.includes('private second line') && !sent.includes('$skill:'));
  f.save({ ...f.term, status: { state: 'idle', app: 'pi' } });
  f.run(['agent', f.name, 'steer', '--file', f.input('fresh round'), '--new-context']);
  const fresh = f.calls('send').at(-1)?.at(-1) ?? '';
  assert.ok(fresh.includes(f.bead));
  assert.deepEqual(fresh.match(/\$skill:[\w-]+/g), ['$skill:orchestrate-worker', '$skill:review-a', '$skill:verify']);
});

test('steer acknowledges a report only after confirmed delivery', t => {
  const f = setup(t);
  f.bd(['comments', 'add', f.bead, 'event=report kind=ready-local head=abcdef1', '--actor', f.name]);
  const report = f.history(f.bead).at(-1);
  assert.ok(report);
  const args = ['agent', f.name, 'steer', '--file', f.input('work'), '--ack'];
  assert.match(f.run([...args, 'missing'], {}, 1).stderr, /report on the current bead/);
  f.save({ ...f.term, status: { state: 'working', app: 'pi' } });
  assert.match(f.run([...args, String(report.id)], { ...f.fast, AGENT_FAULT: 'stuck' }, 3).stderr, /not confirmed/);
  assert.equal(f.history(f.bead).filter(({ text }) => text.startsWith('event=acked')).length, 0);
  f.save(f.term);
  f.run([...args, String(report.id)]);
  assert.equal(f.history(f.bead).at(-1)?.text, `event=acked report=${report.id}`);
});

test('reviving steer leaves its report pending when old-terminal removal fails', t => {
  const f = setup(t);
  f.bd(['comments', 'add', f.bead, 'event=report kind=ready-local head=abcdef1', '--actor', f.name]);
  const report = f.history(f.bead).at(-1);
  assert.ok(report);
  f.save({ ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'pi --session s1' } });
  const args = ['agent', f.name, 'steer', '--file', f.input('work'), '--ack', String(report.id)];
  assert.match(f.run(args, { AGENT_FAULT: 'rm-fail' }, 3).stderr, /delivery confirmed but could not remove/);
  assert.equal(f.history(f.bead).some(({ text }) => text.startsWith('event=acked')), false);
});

test('generic revival refuses a Pi reviewer before launching with stale model proof', t => {
  const f = setup(t, 'r-test');
  f.save({ ...f.term, argv: ['env', `ORCH_BEAD=${f.bead}`, 'sh'], status: { state: 'idle', app: 'shell' }, state: 'finished', labels: { ...f.term.labels, resume: 'pi --session s1' } });
  assert.match(f.run(['agent', f.term.address, 'revive'], {}, 1).stderr, /model_unverified/);
  assert.match(f.run(['agent', f.name, 'steer', '--file', f.input('work')], {}, 1).stderr, /model_unverified/);
  assert.equal(f.calls('run').length, 0);
});

test('steer refuses an instruction that starts with a slash before recording it', t => {
  const f = setup(t);
  assert.match(f.run(['agent', f.name, 'steer', '--file', f.input('  /new')], {}, 1).stderr, /slash_text/);
  assert.equal(f.history(f.bead).length, 0);
  assert.equal(f.calls('send').length, 0);
});

test('steer refuses an agent blocked on a dialog before recording it', t => {
  const f = setup(t);
  f.save({ ...f.term, status: { state: 'blocked', app: 'pi' } });
  assert.match(f.run(['agent', f.name, 'steer', '--file', f.input('continue')], {}, 1).stderr, /blocked/);
  assert.equal(f.history(f.bead).length, 0);
  assert.equal(f.calls('send').length, 0);
});

test('steer exits 3 when delivery is not confirmed and never resends', t => {
  const f = setup(t);
  const args = ['agent', f.name, 'steer', '--file', f.input('work')];
  assert.match(f.run(args, { ...f.fast, AGENT_FAULT: 'stuck' }, 3).stderr, /not confirmed/);
  assert.equal(f.calls('send').length, 1);
  assert.match(f.run(args, { AGENT_FAULT: 'send-gone' }, 3).stderr, /uncertain/);
});

test('steer at the slot cap refuses an idle agent with exit 4 before recording it', t => {
  const f = setup(t);
  const busy = f.terminal('w-busy', f.create('w-busy'), { status: { state: 'working' } });
  f.save(f.term, busy);
  f.run(['agent', f.name, 'steer', '--file', f.input('continue')], { ORCH_MAX: '1' }, 4);
  assert.equal(f.history(f.bead).length, 0);
});

test('steer revives a finished resumable agent first and removes the old terminal after it works', t => {
  const f = setup(t);
  const old = { ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'pi --session s1' } };
  f.save(old);
  const out = JSON.parse(f.run(['agent', f.name, 'steer', '--file', f.input('resume the fix')]).stdout);
  const replacement = f.state().find(({ address }) => address === out.address);
  assert.ok(replacement);
  assert.ok(replacement.argv.join(' ').includes('pi --session s1'));
  assert.ok(!f.state().some(({ address }) => address === old.address));
  assert.match(f.history(f.bead)[0]?.text ?? '', /^event=re-instructed agent=w-agent session=s1 kind=pi /);
});

test('steer preserves a failed replacement terminal when the launch exit was not 127', t => {
  const f = setup(t);
  f.save({ ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'pi --session s1' } });
  const out = f.run(['agent', f.name, 'steer', '--file', f.input('resume the fix')], { AGENT_FAULT: 'finished-launch' }, 3);
  assert.match(out.stderr, /^uncertain: .*terminal finished/);
  assert.deepEqual(f.state().filter(({ name }) => name === f.name).map(({ state }) => state), ['finished', 'finished']);
});

test('context changes refuse a working agent until it is interrupted', t => {
  const f = setup(t);
  f.save({ ...f.term, status: { state: 'working', app: 'pi' }, screen: 'Previous response\nctx: 63%' });
  for (const verb of [['compact'], ['new'], ['handoff', '--file', f.input('next phase')]]) {
    assert.match(f.run(['agent', f.name, ...verb], { AGENT_CONTEXT: 'pi' }, 1).stderr, /interrupt first/);
  }
  f.run(['agent', f.name, 'interrupt']);
  assert.equal(f.calls('interrupt').length, 1);
  assert.match(f.run(['agent', f.name, 'compact', '--file', f.input('keep the failing test')], { AGENT_CONTEXT: 'pi' }).stdout, /compacted/);
  assert.deepEqual(f.calls('keys').at(-1)?.slice(3, 11), [...'/compact']);
});

test('Pi background work blocks compact, new, handoff, and model changes', t => {
  const f = setup(t);
  f.save({ ...f.term, labels: { ...f.term.labels, bg: '1', model: 'openai/gpt-5' } });
  for (const verb of [['compact'], ['new'], ['handoff', '--file', f.input('next')], ['model', 'openai/gpt-5']]) {
    assert.match(f.run(['agent', f.name, ...verb], {}, 1).stderr, /interrupt first/);
  }
  assert.equal(f.calls('keys').length, 0);
});

test('Pi and Copilot reviewers refuse new and handoff before touching the terminal', t => {
  const f = setup(t, 'r-context');
  for (const app of ['pi', 'copilot']) {
    f.save({ ...f.term, argv: ['env', app], status: { state: 'idle', app } });
    for (const verb of [['new'], ['handoff', '--file', f.input('next')]]) {
      assert.match(f.run(['agent', f.name, ...verb], {}, 1).stderr, app === 'pi'
        ? /model_unverified:.*orch reviewer round/ : /model_unverified:.*Copilot reviewers are unsupported/);
    }
  }
  assert.equal(f.calls('keys').length, 0);
  assert.equal(f.history(f.bead).length, 0);
});

test('an unconfirmed compaction exits 3', t => {
  const f = setup(t, 'w-agent', 'pi');
  f.save({ ...f.term, screen: 'Previous response\nctx: 63%' });
  assert.match(f.run(['agent', f.name, 'compact'], { ...f.fast, AGENT_CONTEXT: 'compact-stuck' }, 3).stderr, /no evidence/);
});

test('Pi new restarts with the bead bootstrap when /new exits Pi', t => {
  const f = setup(t);
  f.save({ ...f.term, screen: 'Previous response\nctx: 63%' });
  const out = JSON.parse(f.run(['agent', f.name, 'new'], { AGENT_CONTEXT: 'pi-exit' }).stdout);
  assert.notEqual(out.address, f.term.address);
  assert.ok(!f.state().some(({ address }) => address === f.term.address));
  const replacement = f.state().find(({ address }) => address === out.address);
  assert.match(replacement?.argv.at(-1) ?? '', new RegExp(`bd show ${f.bead} --json, and work that bead.*ulw$`));
  f.save({ ...f.term, screen: 'Previous response\nctx: 63%' });
  assert.equal(JSON.parse(f.run(['agent', f.name, 'new'], { AGENT_CONTEXT: 'pi' }).stdout).address, f.term.address);
});

test('handoff records the instruction and submits Pi\'s preloaded prompt; Claude takes three steps', t => {
  const f = setup(t);
  f.save({ ...f.term, screen: 'Previous response\nctx: 63%' });
  f.run(['agent', f.name, 'handoff', '--file', f.input('Phase two: wire the API')], { AGENT_CONTEXT: 'pi' });
  assert.match(f.history(f.bead)[0]?.text ?? '', /^event=re-instructed agent=w-agent .*handoff=true\n\nPhase two: wire the API$/);
  assert.deepEqual(f.calls('keys').at(-1)?.slice(2), [f.term.address, 'enter']);
  const claude = { ...f.term, status: { state: 'idle', app: 'claude-code' }, screen: 'Previous response' };
  f.save(claude);
  f.run(['agent', f.name, 'handoff', '--file', f.input('Phase three')], { AGENT_CONTEXT: 'claude' });
  const typed = f.calls('keys').slice(-2).map((call) => call.slice(3, -1).map((key) => key === 'space' ? ' ' : key.startsWith('shift+') ? key.slice(6).toUpperCase() : key).join(''));
  assert.match(typed[0] ?? '', /^\/handoff/);
  assert.equal(typed[1], '/new');
  assert.match(f.calls('send').at(-1)?.at(-1) ?? '', /\/tmp\/fixture-handoff\.md/);
});

test('stop exits 3 when the kill is not proven and removes a proven stop', t => {
  const f = setup(t);
  assert.match(f.run(['agent', f.name, 'stop'], { AGENT_FAULT: 'kill-ignored' }, 3).stderr, /stop_unknown/);
  assert.ok(f.state().some(({ address }) => address === f.term.address));
  f.run(['agent', f.name, 'stop']);
  assert.ok(!f.state().some(({ address }) => address === f.term.address));
});

test('revive rebuilds the promptless resume argv for herdr-app and refuses a duplicate', t => {
  const f = setup(t);
  const env = [`PATH=/shim dir:${f.bin}`, `ORCH_BEAD=${f.bead}`, `BEADS_DIR=${join(f.dir, '.beads')}`, `BEADS_ACTOR=${f.name}`];
  const old = { ...f.term, state: 'finished', parent: 't-gone', argv: ['env', ...env, 'pi', 'bootstrap prompt'],
    labels: { ...f.term.labels, resume: 'env IGNORE=1 pi --session s-2', hibernated: '1', 'orch.in': 'stale', hibernate: 'ok', space: 'keep' } };
  f.save(old);
  const address = JSON.parse(f.run(['agent', old.address, 'revive'], noTerminal).stdout).address;
  const replacement = f.state().find((s) => s.address === address);
  assert.deepEqual(replacement?.argv, ['env', ...env, 'pi', '--session', 's-2']);
  assert.deepEqual(replacement?.labels, { orch: caller, 'orch-context': 'orch:worker', space: 'keep', hibernate: 'ok' });
  assert.equal(replacement?.parent, null);
  assert.ok(!f.state().some((s) => s.address === old.address));
  f.save({ ...old }, { ...f.term, address: 'addr-live' });
  assert.match(f.run(['agent', old.address, 'revive'], noTerminal, 1).stderr, /name_taken/);
  assert.equal(f.calls('run').length, 1);
});

test('revive removes a replacement missing its program and keeps the original terminal', t => {
  const f = setup(t);
  f.save({ ...f.term, state: 'finished', labels: { ...f.term.labels, resume: 'pi --session s1' } });
  const out = f.run(['agent', f.term.address, 'revive'], { ...noTerminal, AGENT_FAULT: 'missing-program' }, 7);
  assert.equal(out.stderr.trim(), `not_installed: pi (${f.name})`);
  assert.deepEqual(f.state().map(({ address }) => address), [caller, f.term.address]);
});

test('revive never revives Codex', t => {
  const f = setup(t);
  for (const change of [{ status: { state: 'done', app: 'codex' }, labels: { ...f.term.labels, resume: 'pi --session x' } }, { labels: { ...f.term.labels, resume: 'codex resume xyz' } }]) {
    f.save({ ...f.term, state: 'finished', ...change });
    assert.match(f.run(['agent', f.term.address, 'revive'], noTerminal, 1).stderr, /never revives Codex/);
  }
  assert.equal(f.calls('run').length, 0);
});

test('model switches a Pi agent to an explicit model id, confirmed by its label, and refuses fixed kinds', t => {
  const f = setup(t);
  assert.match(f.run(['agent', f.name, 'model', 'openai/gpt-6']).stdout, /openai\/gpt-6 \(gpt\)/);
  assert.equal(f.state().find(({ name }) => name === f.name)?.labels['model'], 'openai/gpt-6');
  assert.deepEqual(f.calls('keys').at(-1)?.slice(3, 14), [...'/mode-model'].map((key) => key));
  f.save({ ...f.term, labels: { ...f.term.labels, model: 'anthropic/claude' } });
  assert.match(f.run(['agent', f.name, 'model', 'openai/gpt-6'], { ...f.fast, AGENT_FAULT: 'model-ignored' }, 3).stderr, /does not show model/);
  f.save({ ...f.term, status: { state: 'idle', app: 'claude-code' } });
  assert.match(f.run(['agent', f.name, 'model', 'openai/gpt-6'], {}, 1).stderr, /fixed_kind/);
});

test('a worker terminal may read but not mutate agents', t => {
  const f = setup(t);
  const worker = f.terminal('w-caller', f.bead, { address: 't-worker-caller' });
  f.save(f.term, worker);
  f.run(['agent', f.name, 'info'], { HC_TERMINAL_ID: worker.address });
  assert.match(f.run(['agent', f.name, 'interrupt'], { HC_TERMINAL_ID: worker.address }, 1).stderr, /role_denied/);
});
