import { parseEvent } from '../../src/events.ts';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { actor, caller, decisionFixture } from '../fixtures/decision-db.ts';

test('task logs validate event names, fields, head, claims and long input before writing', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx), id = f.create('Notes');
  const invalidName = await f.run(['task', 'log', id, '--event', 'unknown']);
  assert.equal(invalidName.status, 1);
  assert.match(invalidName.stderr, /^error=invalid_event_name .* next="orch task log \S+ --event <note\|queued/);
  const invalidField = await f.run(['task', 'log', id, '--event', 'note', '--field', 'broken']);
  assert.equal(invalidField.status, 1);
  assert.match(invalidField.stderr, /^error=invalid_event_field .* next="orch task log \S+ --event note --field <key>=<value>/);
  for (const fields of [['note', 'event=x'], ['note', 'x=a', 'x=b'], ['blocked', 'reason=needs-user'], ['ready'], ['ready', 'head=no'], ['ready', 'head=abcdef0'], ['claims', 'head=abcdef0', 'result=bad'], ['decided', 'by=user', 'q=Q', 'a=A']]) {
    assert.equal((await f.run(['task', 'log', id, '--event', fields[0]!, ...fields.slice(1).flatMap(field => ['--field', field])])).status, 1, fields.join(' '));
  }
  assert.match((await f.run(['task', 'log', id, '--event', 'decided', '--field', 'by=orchestrator', '--field', 'q=Q', '--field', 'a=A'])).stderr, /^error=invalid_event_name .* next="orch task answer \S+ --by orchestrator --file <path\|->"/);
  for (const value of ['line\nbreak', 'x'.repeat(201)]) {
    const out = await f.run(['task', 'log', id, '--event', 'note', '--field', `phase=${value}`]);
    assert.equal(out.status, 2); assert.match(out.stderr, /phase= must be one line .* --file/);
  }
  const file = join(f.dir, 'body'); writeFileSync(file, 'Long\nbody');
  assert.equal(f.history(id).length, 0);
  f.bd(['update', id, '--set-metadata', 'mode=watch', '--set-metadata', 'delivery=pr', '--set-metadata', 'target=main', '--set-metadata', 'prs=["https://github.com/fixture/target/pull/7"]']);
  for (const fields of [['note'], ['queued'], ['blocked', 'reason=infra'], ['ready', 'head=abcdef0', 'pr=https://github.com/fixture/target/pull/7', 'target=main'], ['claims', 'head=abcdef0', 'result=clear']]) {
    const out = await f.run(['task', 'log', id, '--event', fields[0]!, ...fields.slice(1).flatMap(field => ['--field', field]), '--file', file]); assert.equal(out.status, 0, out.stderr);
  }
  assert.ok(f.history(id).every((c) => c.author === actor && c.text.endsWith('Long\nbody')));
});

test('task log refuses a malformed readiness PR URL before writing', async () => {
  const f = decisionFixture(testContext()), task = f.create('Malformed PR');
  const pr = 'https://example.test/fixture/target/pull/7';
  f.bd(['update', task, '--set-metadata', 'target=main', '--set-metadata', `prs=${JSON.stringify([pr])}`]);
  const out = await f.run(['task', 'log', task, '--event', 'ready', '--field', 'head=abcdef0', '--field', `pr=${pr}`, '--field', 'target=main', '--json']);
  assert.equal(out.status, 1);
  assert.equal(JSON.parse(out.stderr).error.code, 'ready_scope_missing');
  assert.deepEqual(f.history(task), []);
});

test('task log refuses readiness without a target field before writing', async () => {
  const f = decisionFixture(testContext()), task = f.create('Missing target field');
  const pr = 'https://github.com/fixture/target/pull/7';
  f.bd(['update', task, '--set-metadata', 'target=main', '--set-metadata', `prs=${JSON.stringify([pr])}`]);
  const out = await f.run(['task', 'log', task, '--event', 'ready', '--field', 'head=abcdef0', '--field', `pr=${pr}`, '--json']);
  assert.equal(out.status, 1);
  assert.equal(JSON.parse(out.stderr).error.code, 'ready_scope_missing');
  assert.deepEqual(f.history(task), []);
});

test('task questions refuse concurrent asks, stale answers, superseded answers and worker impostors', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx), id = f.create('Question'), file = join(f.dir, 'question');
  writeFileSync(file, 'Which option?');
  const ask = () => f.run(['task', 'ask', id, '--file', file]);
  const first = await ask(); assert.equal(first.status, 0, first.stderr);
  const question = first.stdout.trim().slice('question='.length);
  const firstComment = f.history(id)[0]!;
  const concurrent = await ask();
  assert.equal(concurrent.status, 1);
  assert.match(concurrent.stderr, /^error=question_already_open /);
  const answer = (q: string, extra = {}) => f.run(['task', 'answer', id, '--question', q, '--by', 'user', '--file', file], extra);
  assert.equal((await answer('stale')).status, 1);
  assert.equal((await answer(question, { HC_TERMINAL_ID: 't-worker' })).status, 1);
  assert.equal((await answer(question)).status, 0);
  assert.equal(f.metadata(id)['blocked_reason'], undefined);
  assert.equal((await answer(question)).status, 1);
  assert.equal((await ask()).status, 0);
  assert.equal((await answer(question)).status, 1);
  const current = f.history(id).at(-1)!;
  const open = f.metadata(id)['blocked_question'];
  assert.equal((await answer(String(firstComment.id))).status, 1);
  assert.equal((await answer(String(current.id))).status, 0);
  assert.equal(parseEvent(f.history(id).at(-1)!)?.fields.get('question'), open);
  assert.equal((await answer(String(current.id))).status, 1);
  const fake = f.create('Impostor');
  f.bd(['comments', 'add', fake, 'event=blocked reason=needs-user question=fake', '--actor', 'w-impostor']);
  f.bd(['update', fake, '--set-metadata', 'blocked_reason=needs-user', '--set-metadata', 'blocked_question=fake']);
  assert.equal((await f.run(['task', 'answer', fake, '--question', 'fake', '--by', 'user', '--file', file])).status, 1);
});

test('task answer without --question records an orchestrator decision from its Question and Answer sections', async () => {
  const f = decisionFixture(testContext()), task = f.create('Decision'), file = join(f.dir, 'decision');
  writeFileSync(file, '## Question\nWhich store?\n\n## Answer\nUse SQLite\n');
  const out = await f.run(['task', 'answer', task, '--by', 'orchestrator', '--file', file, '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { task, question: null, by: 'orchestrator', released: false, decisions: 1 });
  const [decision] = f.history(task);
  assert.ok(decision);
  const event = parseEvent(decision);
  assert.equal(event?.name, 'decided');
  assert.deepEqual([...event?.fields ?? []], [['by', 'orchestrator'], ['q', 'Which store?'], ['a', 'Use SQLite']]);
  assert.equal(decision.author, actor);
  // Earlier owners count. User answers and worker comments do not.
  for (const [text, author] of [['by=orchestrator q=a a=b', 'o-previous'], ['question=q by=user q=a a=b', actor], ['by=orchestrator q=a a=b', 'w-task']]) {
    f.bd(['comments', 'add', task, `event=decided ${text}`, '--actor', author!]);
  }
  const args = ['task', 'answer', task, '--by', 'orchestrator', '--file', file, '--json'];
  assert.equal(JSON.parse((await f.run(args)).stdout).decisions, 3);
  const asked = JSON.parse((await f.run(['task', 'ask', task, '--file', file, '--json'])).stdout).question;
  assert.equal(JSON.parse((await f.run([...args, '--question', asked])).stdout).decisions, 4);
  assert.equal(JSON.parse((await f.run(args)).stdout).decisions, 5);
});

test('task answer without --question refuses a user author or a file without both sections before writing', async () => {
  const f = decisionFixture(testContext()), task = f.create('Decision'), file = join(f.dir, 'decision');
  writeFileSync(file, '## Question\nWhich store?\n\n## Answer\nUse SQLite\n');
  assert.match((await f.run(['task', 'answer', task, '--by', 'user', '--file', file])).stderr, /^error=usage .*--question/);
  writeFileSync(file, '## Question\nWhich store?\n');
  const missing = await f.run(['task', 'answer', task, '--by', 'orchestrator', '--file', file]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /## Question and ## Answer/);
  assert.equal(f.history(task).length, 0);
});

test('task ack acknowledges only a report on the same bead', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx);
  const epic = f.create('Epic', ['--type', 'epic', '--metadata', JSON.stringify({ session: caller })]);
  const task = f.create('Task', ['--parent', epic, '--assignee', 'w-task']);
  const foreign = f.create('Other task', ['--parent', epic, '--assignee', 'w-other']);
  f.bd(['comments', 'add', foreign, 'event=report kind=done head=abcdef1', '--actor', 'w-other']);
  const report = f.history(foreign).at(-1);
  assert.ok(report);
  const legacy = await f.run(['task', 'log', foreign, '--event', 'acked', '--field', `report=${report.id}`, '--json']);
  assert.equal(legacy.status, 1);
  assert.deepEqual(JSON.parse(legacy.stderr), { error: { code: 'use_task_ack', exit: 1, message: 'acknowledge a report with orch task ack',
    next: `orch task ack ${foreign} --report <report-id>`, retry: false } });
  const wrongTask = await f.run(['task', 'ack', task, '--report', String(report.id)]);
  assert.equal(wrongTask.status, 1);
  assert.match(wrongTask.stderr, /error=not_a_report.*report comment on this bead/);
  const ack = await f.run(['task', 'ack', foreign, '--report', String(report.id), '--json']);
  assert.equal(ack.status, 0, ack.stderr);
  assert.deepEqual(JSON.parse(ack.stdout), { task: foreign, acked: String(report.id) });
  assert.equal(f.history(foreign).at(-1)?.text, `event=acked report=${report.id}`);
});

test('task ack refuses a same-bead comment that is not a report', async () => {
  const f = decisionFixture(testContext());
  const task = f.create('Task', ['--metadata', JSON.stringify({ session: caller }), '--assignee', 'w-task']);
  f.bd(['comments', 'add', task, 'event=note', '--actor', 'w-task']);
  const [note] = f.history(task);
  assert.ok(note);
  const out = await f.run(['task', 'ack', task, '--report', String(note.id), '--json']);
  assert.equal(out.status, 1);
  assert.deepEqual(JSON.parse(out.stderr), { error: { code: 'not_a_report', exit: 1,
    message: 'ack requires the ID of a report comment on this bead', next: null, retry: false } });
  assert.equal(f.history(task).length, 1);
});

test('task log JSON returns the recorded comment ID and event name', async () => {
  const f = decisionFixture(testContext()), task = f.create('Task');
  const out = await f.run(['task', 'log', task, '--event', 'queued', '--field', 'phase=dispatch', '--json']);
  assert.equal(out.status, 0, out.stderr);
  const [comment] = f.history(task);
  assert.ok(comment);
  assert.deepEqual(JSON.parse(out.stdout), { comment: String(comment.id), event: 'queued' });
});

test('task ask JSON identifies the open hold', async () => {
  const f = decisionFixture(testContext()), task = f.create('Task'), file = join(f.dir, 'question');
  writeFileSync(file, 'Which option?');
  const out = await f.run(['task', 'ask', task, '--file', file, '--json']);
  assert.equal(out.status, 0, out.stderr);
  const question = f.metadata(task)['blocked_question'];
  assert.equal(typeof question, 'string');
  assert.deepEqual(JSON.parse(out.stdout), { task, question, held: true });
});

test('task answer JSON identifies the author and released hold', async () => {
  const f = decisionFixture(testContext()), task = f.create('Task'), file = join(f.dir, 'answer');
  writeFileSync(file, 'Use option B');
  const ask = await f.run(['task', 'ask', task, '--file', file]);
  assert.equal(ask.status, 0, ask.stderr);
  const question = ask.stdout.trim().slice('question='.length);
  const out = await f.run(['task', 'answer', task, '--question', question, '--by', 'orchestrator', '--file', file, '--json']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { task, question, by: 'orchestrator', released: true, decisions: 1 });
});

test('task answer requires an explicit author', async () => {
  const f = decisionFixture(testContext()), task = f.create('Task');
  const out = await f.run(['task', 'answer', task, '--question', 'pending', '--file', join(f.dir, 'answer')]);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /--by\nrun: orch task answer --help\n$/);
});

for (const state of ['question is not open', 'already answered']) {
  test(`task answer reports stale_question when ${state}`, async () => {
    const f = decisionFixture(testContext()), task = f.create('Task'), file = join(f.dir, 'answer');
    writeFileSync(file, 'Use option A');
    if (state === 'already answered') {
      f.bd(['comments', 'add', task, 'event=blocked reason=needs-user question=pending', '--actor', actor]);
      f.bd(['comments', 'add', task, 'event=decided question=pending by=user', '--actor', actor]);
      f.bd(['update', task, '--set-metadata', 'blocked_reason=needs-user', '--set-metadata', 'blocked_question=pending']);
    }
    const args = ['task', 'answer', task, '--question', 'pending', '--by', 'user', '--file', file];
    const message = `stale answer: ${state}`;
    const text = await f.run(args);
    assert.equal(text.status, 1);
    assert.equal(text.stderr.trim(), `error=stale_question message=${JSON.stringify(message)}`);
    const json = await f.run([...args, '--json']);
    assert.equal(json.status, 1);
    assert.deepEqual(JSON.parse(json.stderr), { error: { code: 'stale_question', exit: 1, message, next: null, retry: false } });
  });
}

test('task log encoding round trips embedded quotes and event-like fields', async () => {
  const ctx = testContext();
  const f = decisionFixture(ctx), id = f.create('Encoding');
  const value = 'middle"quote with detail=not-a-field';
  const out = await f.run(['task', 'log', id, '--event', 'note', '--field', `detail=${value}`]);
  assert.equal(out.status, 0, out.stderr);
  const event = f.history(id).at(-1);
  assert.ok(event);
  assert.deepEqual([...parseEvent(event)?.fields ?? []], [['detail', value]]);
});
