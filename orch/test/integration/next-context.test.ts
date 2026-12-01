import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { AnswerByKind } from '../../src/state/types.ts';
import { agentFixture, caller } from '../fixtures/agent.ts';

const driver = `
  import { executeContext } from ${JSON.stringify(new URL('../../src/commands/next-context.ts', import.meta.url).href)};
  import { CommandError } from ${JSON.stringify(new URL('../../src/adapters/exec.ts', import.meta.url).href)};
  const [owner, agent, bead, action, instruction] = process.argv.slice(1);
  try {
    console.log(JSON.stringify(await executeContext({ owner, agent, bead, op: 'fixture-operation' }, { action, instruction })));
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    console.error(error.message);
    process.exitCode = error.code;
  }
`;
const instruction = 'Continue fixing the edge case.\nKeep the existing regression check.';

function setup(t: TestContext, kind = 'pi', text = instruction) {
  const f = agentFixture(t);
  const agent = 'w-context';
  const bead = f.create(agent);
  const term = f.terminal(agent, bead, { status: { state: 'idle', app: kind }, screen: 'Previous response\nctx: 63%' });
  f.save(term);
  const context = (action: AnswerByKind['context']['action'], target = kind) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', driver, caller, agent, bead, action, text], {
      cwd: f.dir, encoding: 'utf8', timeout: 30_000,
      env: {
        HOME: join(f.dir, 'home'), TMPDIR: f.dir, PATH: `${f.bin}:${process.env['PATH'] ?? ''}`,
        BEADS_DIR: join(f.dir, '.beads'), BEADS_ACTOR: 'fixture', BEADS_DOLT_AUTO_COMMIT: 'off',
        HC_TERMINAL_ID: caller, ORCH_STATE_DIR: join(f.dir, 'state'), AGENT_CONTEXT: target,
      },
    });
    assert.ifError(result.error);
    return result;
  };
  const sent = () => f.history(bead).filter(({ text }) => text.startsWith('event=re-instructed '));
  return { ...f, bead, term, context, sent };
}

test('compact holds while the agent reports compaction despite idle status, then permits ordinary delivery without retyping', (t) => {
  const f = setup(t);
  const during = f.context('compact');
  assert.equal(during.status, 2, during.stderr);
  assert.match(during.stderr, /compaction/);
  f.save({ ...f.term, screen: 'Compacted 8 messages\nctx: 30%' });
  const after = f.context('compact');
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(JSON.parse(after.stdout), { kind: 'send', instruction, fresh: false });
  assert.equal(f.calls('keys').length, 1);
  assert.equal(f.calls('send').length, 0);
});

test('new does not treat a stale reset message or unchanged idle status as a fresh session', (t) => {
  const f = setup(t);
  f.save({ ...f.term, screen: 'New session started\nctx: 50%' });
  const stale = f.context('new');
  assert.equal(stale.status, 2, stale.stderr);
  assert.match(stale.stderr, /no evidence/);
  f.save({ ...f.term, screen: 'New session started\nctx: 2%' });
  const fresh = f.context('new');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(JSON.parse(fresh.stdout), { kind: 'send', instruction, fresh: true });
  assert.equal(f.calls('keys').length, 1);
});

test('Pi handoff submits its proven editor prompt once and records a normal re-instruction receipt', (t) => {
  const f = setup(t);
  for (let retry = 0; retry < 2; retry++) {
    const result = f.context('handoff');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { kind: 'delivered' });
  }
  const [relay] = f.sent();
  assert.equal(f.sent().length, 1);
  assert.ok(relay && relay.text.endsWith(instruction));
  const receipt = /\breceipt=(\S+)/.exec(relay.text)?.[1];
  assert.ok(receipt);
  const completed = f.metadata(f.bead)['orch_sent'];
  assert.ok(Array.isArray(completed) && completed.includes(receipt));
  assert.deepEqual(f.calls('keys').at(-1)?.slice(2), [f.term.address, 'enter']);
  assert.equal(f.calls('keys').length, 2);
  assert.equal(f.calls('send').length, 0);
});

test('Pi handoff does not submit Enter again after losing the first response', (t) => {
  const f = setup(t);
  const lost = f.context('handoff', 'lost-enter');
  assert.equal(lost.status, 2, lost.stderr);
  const retry = f.context('handoff');
  assert.equal(retry.status, 2, retry.stderr);
  assert.match(retry.stderr, /no completion proof/);
  assert.equal(f.calls('keys').length, 2);
  assert.equal(f.sent().length, 1);
});

test('Claude handoff types a bead pointer and relays the full instruction with the saved document path', (t) => {
  const repair = `${instruction}\n${'Preserve the focused behavior.\n'.repeat(150)}`;
  const f = setup(t, 'claude', repair);
  const oldPath = '/tmp/unrelated.md';
  f.save({ ...f.term, screen: `Earlier output: ${oldPath}\nPrevious response` });
  const first = f.context('handoff');
  assert.equal(first.status, 0, first.stderr);
  const retry = f.context('handoff');
  assert.equal(retry.status, 0, retry.stderr);
  const plan = JSON.parse(retry.stdout);
  assert.equal(plan.kind, 'send');
  assert.equal(plan.fresh, true);
  assert.match(plan.instruction, /\/tmp\/fixture-handoff\.md/);
  assert.ok(plan.instruction.endsWith(repair));
  assert.ok(!plan.instruction.includes(oldPath));
  const [handoff] = f.calls('keys');
  assert.ok(handoff);
  assert.ok(handoff.length < 100, `handoff used ${handoff.length - 3} keys for a ${repair.length}-character instruction`);
  assert.ok(handoff.slice(3).join('').includes(f.bead));
  assert.equal(f.calls('keys').length, 2);
  f.run(['send', f.term.name, f.bead, '--text-file', f.input(plan.instruction), '--op', 'fixture-operation', '--new-context']);
  assert.equal(f.sent().length, 1);
  assert.ok(f.sent()[0]?.text.endsWith(repair));
});

test('Pi /new exit starts a verified replacement once and delivers through its bootstrap', (t) => {
  const f = setup(t);
  for (let retry = 0; retry < 2; retry++) {
    const result = f.context('new', 'pi-exit');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { kind: 'delivered' });
  }
  assert.equal(f.calls('run').length, 1);
  assert.equal(f.calls('send').length, 0);
  assert.deepEqual(f.calls('rm').at(-1)?.slice(2), [f.term.address]);
  assert.ok(f.sent()[0]?.text.endsWith(instruction));
  assert.equal(f.sent().length, 1);
});
