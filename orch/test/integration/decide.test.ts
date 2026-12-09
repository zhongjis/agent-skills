import { parseEvent } from '../../src/events.ts';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { actor, decisionFixture } from '../fixtures/decision-db.ts';

test('task notes validate event names, fields, head, claims and long input before writing', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx), id = f.create('Notes');
  for (const fields of [['unknown'], ['note', 'broken'], ['note', 'event=x'], ['note', 'x=a', 'x=b'], ['blocked', 'reason=needs-user'], ['ready'], ['ready', 'head=no'], ['claims', 'head=abcdef0', 'result=bad'], ['decided', 'by=user', 'q=Q', 'a=A']]) {
    assert.equal((await f.run(['task', 'note', id, ...fields])).status, 1, fields.join(' '));
  }
  for (const value of ['line\nbreak', 'x'.repeat(201)]) {
    const out = await f.run(['task', 'note', id, 'note', '--body', value]);
    assert.equal(out.status, 2); assert.match(out.stderr, /--body-file/);
  }
  for (const value of ['line\nbreak', 'x'.repeat(201)]) {
    const out = await f.run(['task', 'note', id, 'note', `phase=${value}`]);
    assert.equal(out.status, 2); assert.match(out.stderr, /phase= must be one line .* --file/);
  }
  const file = join(f.dir, 'body'); writeFileSync(file, 'Long\nbody');
  assert.equal((await f.run(['task', 'note', id, 'note', '--body', 'short', '--body-file', file])).status, 2);
  assert.equal(f.history(id).length, 0);
  for (const fields of [['note'], ['queued'], ['blocked', 'reason=infra'], ['ready', 'head=abcdef0', 'fallback=local'], ['claims', 'head=abcdef0', 'result=clear'], ['decided', 'by=orchestrator', 'q=Q', 'a=A']]) {
    const out = await f.run(['task', 'note', id, ...fields, '--file', file]); assert.equal(out.status, 0, out.stderr);
  }
  assert.ok(f.history(id).every((c) => c.author === actor && c.text.endsWith('Long\nbody')));
});

test('task questions refuse concurrent asks, stale answers, superseded answers and worker impostors', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx), id = f.create('Question'), file = join(f.dir, 'question');
  writeFileSync(file, 'Which option?');
  const ask = () => f.run(['task', 'ask', id, '--file', file]);
  const first = await ask(); assert.equal(first.status, 0, first.stderr);
  const question = first.stdout.trim().slice('question='.length);
  assert.equal((await ask()).status, 1);
  const answer = (q: string, extra = {}) => f.run(['task', 'answer', id, '--question', q, '--file', file], extra);
  assert.equal((await answer('stale')).status, 1);
  assert.equal((await answer(question, { HC_TERMINAL_ID: 't-worker' })).status, 1);
  assert.equal((await answer(question)).status, 0);
  assert.equal(f.metadata(id)['blocked_reason'], undefined);
  assert.equal((await answer(question)).status, 1);
  assert.equal((await ask()).status, 0);
  assert.equal((await answer(question)).status, 1);
  const fake = f.create('Impostor');
  f.bd(['comments', 'add', fake, 'event=blocked reason=needs-user question=fake', '--actor', 'w-impostor']);
  f.bd(['update', fake, '--set-metadata', 'blocked_reason=needs-user', '--set-metadata', 'blocked_question=fake']);
  assert.equal((await f.run(['task', 'answer', fake, '--question', 'fake', '--file', file])).status, 1);
});

test('task note acknowledges only a report on the same bead', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx);
  const task = f.create('Task'), foreign = f.create('Other task');
  f.bd(['comments', 'add', foreign, 'event=report kind=done head=abcdef1', '--actor', 'w-other']);
  const report = f.history(foreign).at(-1);
  assert.ok(report);
  const note = (id: string) => f.run(['task', 'note', id, 'acked', `report=${report.id}`]);
  assert.equal((await note(task)).status, 1);
  assert.equal((await note(foreign)).status, 0);
  assert.equal(f.history(foreign).at(-1)?.text, `event=acked report=${report.id}`);
});

test('task note encoding round trips embedded quotes and event-like fields', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx), id = f.create('Encoding');
  const value = 'middle"quote with detail=not-a-field';
  const out = await f.run(['task', 'note', id, 'note', `detail=${value}`]);
  assert.equal(out.status, 0, out.stderr);
  const event = f.history(id).at(-1);
  assert.ok(event);
  assert.deepEqual([...parseEvent(event)?.fields ?? []], [['detail', value]]);
});
