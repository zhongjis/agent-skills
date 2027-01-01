import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { testContext } from '../fixtures/context.ts';
import { sessionFixture, terminal } from '../fixtures/session.ts';

test('manual default, saved permission, overrides and reset after off', async () => {
  const f = sessionFixture(testContext(), { terminalLabels: { resume: 'pi --session first' } });
  const env = { PI_SESSION_ID: 'first' };
  const enable = async (...args: string[]) => JSON.parse((await f.run(['mode', 'on', ...args, '--json'], env)).stdout).settings;
  assert.deepEqual(await enable('--max', '2'), { mode: 'manual', track: false, max: '2' });
  for (const mode of ['auto', 'manual', 'watch']) {
    await enable('--' + mode);
    assert.equal((await enable()).mode, mode);
  }
  await f.run(['mode', 'off'], env);
  assert.deepEqual(await enable(), { mode: 'manual', track: false });
  assert.match((await f.run(['mode', 'on', '--mode', 'dispatch'], env)).stderr, /manual.*handoff/);
  assert.match((await f.run(['task', 'add', '--delivery', 'local'], env)).stderr, /manual.*watch.*auto/);
});

for (const [variable, command] of [
  ['CODEX_THREAD_ID', 'codex --no-daemon resume'],
  ['ANTIGRAVITY_CONVERSATION_ID', 'agy --conversation='],
  ['COPILOT_AGENT_SESSION_ID', 'copilot --resume='],
  ['PI_SESSION_ID', 'pi --session'],
  ['CLAUDE_CODE_SESSION_ID', 'claude --resume'],
] as const) test(`${variable} keeps settings across compaction and terminal replacement without sharing a live owner`, async () => {
  const f = sessionFixture(testContext(), { terminalLabels: { resume: command + ' first' } });
  const env = { [variable]: 'first' };
  const status = ['mode','status','--json'];
  const enabled = await f.run(['mode','on','--mode','auto','--max','2','--track','--json'], env);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(f.read().beads.length, 0);
  const next = { ...env, HC_TERMINAL_ID: 't-next' };
  assert.match((await f.run(status, next)).stderr, /conversation_in_use/);
  const owner = JSON.parse(enabled.stdout).owner;
  f.save({ ...f.read(), terminalLabels: { 'orch-owner': owner, resume: 'stale' } });
  for (const args of [status, ['epic','watch','--once'], ['epic','start','--name','duplicate'], ['agent','start','worker','--task','x'], ['mode','off']]) {
    assert.match((await f.run(args)).stderr, /identity_missing/);
  }
  assert.equal(f.read().beads.length, 0);
  assert.equal((await f.run(status,env)).stdout, enabled.stdout);
  assert.match((await f.run(status, { [variable]: 'fork' })).stderr, /identity_mismatch/);
  assert.match((await f.run(status, { ...env, PI_SESSION_ID: 'b', CODEX_THREAD_ID: 'c' })).stderr, /identity_ambiguous/);
  assert.equal((await f.run(['mode','on','--mode','auto','--json'], env)).stdout, enabled.stdout);
  f.save({ ...f.read(), terminalStates: { [terminal]: 'finished' } });
  assert.equal((await f.run(status, next)).stdout, enabled.stdout);
  assert.match((await f.run(['epic','context'], next)).stdout, /--auto --max 2 --track/);
  const opened = await f.run(['epic','start','--name','demo'], next);
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(f.read().beads[0]?.metadata['session'], JSON.parse(enabled.stdout).owner);
  assert.match((await f.run(['epic','context'], next)).stdout, /--auto --max 2 --track/);
  assert.equal((await f.run(['epic','start','--name','demo','--mode','watch'], next)).status, 0);
  assert.deepEqual(JSON.parse((await f.run(status, next)).stdout).settings, {mode:'watch', max:'2', track:true});
  assert.equal((await f.run(['mode','on','--mode','dispatch'], next)).status, 2);
  assert.equal(JSON.parse((await f.run(status, next)).stdout).settings.max, '2');
  assert.equal((await f.run(['mode','on','--clear-max','--clear-track'], next)).status, 0);
  assert.deepEqual(JSON.parse((await f.run(status, next)).stdout).settings, {mode:'watch', track:false});
  assert.equal((await f.run(['epic','start','--name','demo','--mode','manual'], next)).status, 0);
  assert.deepEqual(JSON.parse((await f.run(status, next)).stdout).settings, { mode: 'manual', track: false });
  f.save({ ...f.read(), outage: true });
  assert.equal((await f.run(['mode','off'], next)).status, 0);
  assert.equal(JSON.parse((await f.run(status, next)).stdout).settings, null);
  f.save({ ...f.read(), outage: false });
  assert.equal((await f.run(['epic','context'], next)).stdout, '');
});

test('a fork gets no grants, and unsafe or invalid activation does not claim the host', async () => {
  const f = sessionFixture(testContext(), { terminalLabels: { resume: 'pi --session a' } });
  const env = { PI_SESSION_ID: 'a' };
  assert.equal((await f.run(['mode','on','--max','0'], env)).status, 2);
  assert.equal((await f.run(['mode','resume'], env)).stdout, '');
  assert.equal((await f.run(['mode','on','--mode','auto'], env)).status, 0);
  f.save({ ...f.read(), terminalLabels: { resume: 'pi --session b' } });
  assert.equal((await f.run(['mode','resume'], { PI_SESSION_ID:'b' })).stdout, '');
  assert.match((await f.run(['mode','resume'], env)).stdout, /--auto/);
  f.save({ ...f.read(), terminalLabels: { resume: 'pi --session a', orch: 'parent' } });
  assert.match((await f.run(['mode','on'], env)).stderr, /role_denied/);
  assert.equal((await f.run(['mode','resume'], env)).stdout, '');
});

test('legacy work keeps its owner when a verified caller asks to enable conversation mode', async () => {
  const f = sessionFixture(testContext(), { terminalLabels: { resume: 'pi --session a' } });
  await f.run(['epic','start','--name','legacy']);
  const before = f.read();
  assert.match((await f.run(['mode','on'], { PI_SESSION_ID:'a' })).stderr, /legacy_work_open/);
  assert.deepEqual(f.read(), before);
});

test('a deliberate switch frees the previous terminal without dropping its mode', async () => {
  const f = sessionFixture(testContext());
  const first = { PI_SESSION_ID: 'original' };
  const enabled = await f.run(['mode','on','--mode','auto','--json'], first);
  const owner = JSON.parse(enabled.stdout).owner;
  f.save({ ...f.read(), terminalLabels: { 'orch-owner': owner } });
  const switched = await f.run(['mode','resume'], { PI_SESSION_ID: 'fresh' });
  assert.equal(switched.status, 0, switched.stderr);
  assert.equal(switched.stdout, '');
  f.save({ ...f.read(), terminalLabels: {} });
  const restored = await f.run(['mode','resume'], { ...first, HC_TERMINAL_ID: 'replacement' });
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /--auto/);
});
