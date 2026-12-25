import assert from 'node:assert/strict';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { caller } from '../fixtures/agent.ts';
import { setup, modeOffSetup } from '../fixtures/reviewer.ts';
import { commandTimeout } from '../fixtures/timeout.ts';

test('a guarded cross-verb launch permits only one agy without claiming the loser', async () => {
  const ctx = testContext();
  const f = setup(ctx, { real: true });
  f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
  const task = f.bd(['create', 'Unclaimed task', '--silent', '--parent', f.epic, '--metadata', '{"key":"another","mode":"watch","delivery":"pr"}']);
  const env = { ...f.env, AGENT_FIXTURE_DIR: f.dir };
  const [worker, reviewer] = await Promise.all([
    f.concurrent(['agent', 'start', 'worker', '--task', task, '--playbook', 'feature', '--base', 'main', '--harness', 'agy'], env),
    f.concurrent(['agent', 'start', 'reviewer', '--task', f.task, '--harness', 'agy', '--model', 'gemini-3-pro'], env),
  ]);
  assert.deepEqual([worker, reviewer].toSorted(), [0, 1]);
  assert.equal(f.calls('run').length, 1);
  const reviews = JSON.parse(f.bd(['list', '--metadata-field', `review_task=${f.task}`, '--json']));
  assert.equal(reviews.length, reviewer === 0 ? 1 : 0);
  assert.equal(f.show(task).status, worker === 0 ? 'in_progress' : 'open');
}, { timeout: commandTimeout });

test('concurrent reviewer close and epic stop serialize cleanly on the session lock', async () => {
  const ctx = testContext();
  const f = modeOffSetup(ctx, { real: true });
  const started = JSON.parse((await f.startReview()).stdout);
  const env = f.env;
  const [closeCode, offCode] = await Promise.all([
    f.concurrent(['agent', 'close', started.name], env),
    f.concurrent(['epic', 'stop'], env),
  ]);
  assert.deepEqual([closeCode, offCode], [0, 0]);
  assert.equal(f.show(started.review).status, 'closed');
  assert.equal(f.show(f.epic).status, 'closed');
  assert.equal(f.state().find(({ address }) => address === caller)?.labels['orch-context'], '');
}, { timeout: commandTimeout });

test('a closed review accepts a conversation without reopening the review or epic in Beads', async () => {
  const f = modeOffSetup(testContext(), { real: true });
  const first = JSON.parse((await f.startReview()).stdout);
  const term = f.state().find(t => t.address === first.address);
  assert.ok(term);
  f.save(f.worker, { ...term, labels: { ...term.labels, resume: 'codex resume review-session' } });
  await f.run(['agent', 'close', first.name]);
  await f.run(['agent', 'send', first.name, '--file', f.input('Why was this a blocker?')]);
  const resumed = f.state().find(t => t.name === first.name);
  assert.ok(resumed?.argv.includes('review-session'));
  assert.equal(f.show(first.review).status, 'closed');
  assert.equal(f.show(f.epic).status, 'closed');
  await f.run(['agent', 'close', first.name]);
}, { timeout: commandTimeout });
