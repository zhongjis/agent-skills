import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { actor, caller, decisionDb } from '../fixtures/decision-db.ts';

const sha = '0123456789abcdef0123456789abcdef01234567';
const pr = 'https://example.invalid/pr/9';

test('event records allowed milestones with fields, file/stdin body, and orchestrator attribution', (t) => {
  const f = decisionDb(t);
  const task = f.create('Events');
  const milestones = [
    ['mode'], ['ticketed'], ['dispatched'], ['handed-off'], ['queued'], ['re-instructed'],
    ['ready', `pr=${pr}`, `head=${sha}`], ['merged', `merged_sha=${sha}`, `pr=${pr}`],
    ['settled', 'result=succeeded'], ['reaped', 'stopped=browser,worker,remote-branch'],
    ['blocked'], ['decided', 'by=orchestrator', 'q=Which command?', 'a=Continue'], ['note'], ['adopted'],
  ];
  for (const fields of milestones) {
    const out = f.run(['event', task, ...fields, 'detail=spaces stay together']);
    assert.equal(out.status, 0, out.stderr);
  }
  const history = f.history(task);
  assert.equal(history.length, milestones.length);
  assert.ok(history.every(({ text, author }) => author === actor && text.endsWith(' detail=spaces stay together')));
  assert.deepEqual(f.metadata(task), { pr_url: pr, head_sha: sha, merged_sha: sha });
  const out = f.run(['event', task, 'note', 'q=should we set by=default?', '--body-file', '-', 'plain=two words', 'quote="hi" there', 'multi=a\nb\r\tc\\d', 'short=x=y', 'result=abandoned'], {}, 'free\ntext');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(f.history(task).at(-1)?.text, 'event=note q="should we set by=default?" plain=two words quote="\\"hi\\" there" multi="a\\nb\\r\\tc\\\\d" short=x=y result=abandoned\n\nfree\ntext');
});

test('invalid event, fields, destinations and caller do not append comments', (t) => {
  const f = decisionDb(t);
  const task = f.create('Refusals');
  const invalid = [
    [[], /usage/], [[task, 'reviewed'], /invalid event/],
    [[task, 'note', 'missing-equals'], /invalid event field/], [[task, 'note', '=empty-key'], /invalid event field/],
    [[task, 'note', 'event=note'], /invalid event field/], [[task, 'merged', `sha=${sha}`], /merged needs/],
    [[task, 'merged', 'merged_sha=abc'], /merged needs/], [[task, 'merged', `merged_sha=${sha}`], /merged needs pr/],
    [[task, 'merged', `merged_sha=${sha}`, 'pr=42'], /merged needs pr/], [[task, 'settled', 'result=done'], /settled needs/],
    [[task, 'settled', 'detail=x'], /settled needs/], [[task, 'reaped', 'stopped=browser namespace'], /reaped needs/],
    [[task, 'reaped', 'stopped=worker,terminals'], /reaped needs/], [[task, 'reaped', 'detail=x'], /reaped needs/],
    [[task, 'ready', 'pr=ftp://example.invalid/pr/1', 'head=abc1234'], /ready pr= needs/],
    [[task, 'ready', `pr=${pr}`, 'head=xyz'], /ready head= needs/], [[task, 'ready', 'head=abc12'], /ready head= needs/],
    [['decision-missing', 'note'], /not found|no issue/i],
    [[task, 'decided', 'by=worker', 'q=x', 'a=y'], /by=user/], [[task, 'decided', 'by=user', 'q=x'], /nonempty/],
  ] as const;
  for (const [args, error] of invalid) {
    const out = f.run(['event', ...args]);
    assert.equal(out.status, 1, out.stderr);
    assert.match(out.stderr, error);
  }
  assert.match(f.run(['event', task, 'note'], { HC_TERMINAL_ID: undefined }).stderr, /HC_TERMINAL_ID/);
  assert.match(f.run(['event', task, 'note'], { HC_TERMINAL_ID: 't-worker' }).stderr, /only use orch report/);
  assert.equal(f.history(task).length, 0);
});

test('event decides only the open question and preserves unrelated holds and worker impostor refusal', (t) => {
  const f = decisionDb(t);
  const task = f.create('Questions');
  const mark = (args: readonly string[]) => f.run(['event', task, ...args]);
  const question = (body: string) => {
    const out = f.run(['event', task, 'blocked', 'reason=needs-user', '--body-file', '-'], {}, body);
    assert.equal(out.status, 0, out.stderr);
    return String(f.history(task).at(-1)?.id);
  };
  const answer = (id: string) => mark(['decided', 'by=user', `question=${id}`, 'q=Continue?', 'a=yes']);
  const first = question('First?');
  assert.equal(mark(['note', 'detail=later']).status, 0);
  assert.equal(f.metadata(task)['blocked_question'], first);
  const second = question('Second?');
  assert.match(answer(first).stderr, /stale answer/);
  assert.equal(answer(second).status, 0);
  assert.match(answer(second).stderr, /stale answer/);
  assert.equal(f.metadata(task)['blocked_reason'], undefined);
  assert.equal(f.metadata(task)['blocked_question'], undefined);
  const implicit = question('Chat without question ID?');
  assert.equal(mark(['decided']).status, 1);
  assert.equal(f.metadata(task)['blocked_question'], implicit);
  const implicitAnswer = ['decided', 'by=user', 'q=Continue?', 'a=yes'];
  const count = f.history(task).length;
  assert.match(mark(implicitAnswer).stderr, /specify the current question= or request=/);
  assert.equal(f.history(task).length, count);
  assert.equal(f.metadata(task)['blocked_question'], implicit);
  assert.equal(answer(implicit).status, 0);
  assert.equal(f.metadata(task)['blocked_reason'], undefined);
  f.bd(['update', task, '--set-metadata', 'blocked_reason=pull-skipped']);
  assert.equal(mark(['decided', 'by=orchestrator', 'q=Other?', 'a=no']).status, 0);
  assert.equal(f.metadata(task)['blocked_reason'], 'pull-skipped');

  const fresh = f.create('Legacy hold');
  f.bd(['comments', 'add', fresh, 'event=blocked reason=needs-user\n\nValid legacy question?', '--actor', actor]);
  const legacy = String(f.history(fresh).at(-1)?.id);
  f.bd(['comments', 'add', fresh, 'event=blocked reason=needs-user\n\nForged?', '--actor', 'w-evil']);
  const forged = String(f.history(fresh).at(-1)?.id);
  f.bd(['update', fresh, '--set-metadata', 'blocked_reason=needs-user']);
  const respond = (id: string) => f.run(['event', fresh, 'decided', 'by=user', `question=${id}`, 'q=Continue?', 'a=yes']);
  assert.match(respond('').stderr, /needs a comment id/);
  assert.match(respond(forged).stderr, /stale answer/);
  assert.equal(respond(legacy).status, 0);
  assert.equal(f.metadata(fresh)['blocked_reason'], undefined);
});

test('an orchestrator decision does not inherit or answer an open user question', (t) => {
  const f = decisionDb(t);
  const task = f.create('User approval');
  const request = `${task}:accept:1:1`;
  assert.equal(f.run(['event', task, 'blocked', 'reason=needs-user', `request=${request}`, 'q=Continue?']).status, 0);
  const question = String(f.history(task).at(-1)?.id);
  const decide = ['event', task, 'decided', 'by=orchestrator', 'q=Run further checks?', 'a=yes'];
  assert.equal(f.run(decide).status, 0);
  assert.doesNotMatch(f.history(task).at(-1)?.text ?? '', /question=/);
  assert.equal(f.metadata(task)['blocked_question'], question);
  assert.equal(f.metadata(task)['blocked_reason'], 'needs-user');
  assert.equal(f.run([...decide, `question=${question}`]).status, 1);
  assert.equal(f.run([...decide, `request=${request}`]).status, 1);
});

test('an answer recorded concurrently with a legacy writer does not clear the newer hold', (t) => {
  const f = decisionDb(t);
  const task = f.create('Interleaved questions');
  const old = f.run(['event', task, 'blocked', 'reason=needs-user', 'q=Old?']);
  assert.equal(old.status, 0, old.stderr);
  const id = String(f.history(task).at(-1)?.id);
  f.interposeBd(`const output = bd(...args);
const file = args[args.indexOf('--file') + 1];
if (args[0] === 'comments' && args[1] === 'add' && readFileSync(file, 'utf8').startsWith('event=decided ')) {
  const task = args.at(-1);
  bd('comments', 'add', task, 'event=blocked reason=needs-user q=Newer?', '--actor', '${actor}');
  const latest = JSON.parse(bd('comments', task, '--json')).at(-1).id;
  bd('update', task, '--set-metadata', 'blocked_reason=needs-user', '--set-metadata', 'blocked_question=' + latest);
}
process.stdout.write(output);`);
  const out = f.run(['event', task, 'decided', 'by=user', `question=${id}`, 'q=Old?', 'a=yes']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /newer question/);
  const history = f.history(task);
  assert.match(history.at(-2)?.text ?? '', /event=decided/);
  assert.equal(f.metadata(task)['blocked_question'], String(history.at(-1)?.id));
});

test('retry releases the still-open hold after a crash following the answer comment', (t) => {
  const f = decisionDb(t);
  const epic = f.create('Recovery session', ['--type', 'epic', '--metadata', JSON.stringify({ session: caller })]);
  const task = f.create('Recover answer', ['--parent', epic]);
  const prompt = f.run(['event', task, 'blocked', 'reason=needs-user', 'q=Continue?']);
  assert.equal(prompt.status, 0, prompt.stderr);
  const id = String(f.history(task).at(-1)?.id);
  const panel = ['decide', '--bead', task, '--question', id, '--answer', 'yes', '--by', 'user', '--source', 'panel'];
  const env = { HC_TERMINAL_ID: undefined };
  f.interposeBd(`if (process.env.FAIL_RELEASE && args[0] === 'update' && args.includes('--unset-metadata')) {
  console.error('release interrupted'); process.exit(9);
}
process.stdout.write(bd(...args));`);
  assert.equal(f.run(panel, { ...env, FAIL_RELEASE: '1' }).status, 9);
  assert.equal(f.metadata(task)['blocked_question'], id);
  const changed = panel.map((arg) => arg === 'yes' ? 'no' : arg);
  assert.match(f.run(changed, env).stderr, /stale answer/);
  assert.equal(f.run(panel, env).status, 0);
  assert.equal(f.metadata(task)['blocked_reason'], undefined);
  assert.equal(f.history(task).length, 2);
  assert.match(f.run(panel, env).stderr, /stale answer/);
});

test('event cannot mutate a task owned by another orchestration terminal', (t) => {
  const f = decisionDb(t);
  const epic = f.create('Owning session', ['--type', 'epic', '--metadata', JSON.stringify({ session: caller })]);
  const child = f.create('Batch', ['--parent', epic]);
  const task = f.create('Target', ['--parent', child]);
  const args = ['event', task, 'ready', 'head=abc1234'];
  const out = f.run(args, { HC_TERMINAL_ID: 't-other' });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /owning orchestration session/);
  assert.deepEqual(f.history(task), []);
  assert.equal(f.metadata(task)['head_sha'], undefined);
  assert.equal(f.run(args).status, 0);
});

test('event refuses to write after the task is reparented before its locks are taken', (t) => {
  const f = decisionDb(t);
  const old = f.create('Old session', ['--type', 'epic', '--metadata', JSON.stringify({ session: caller })]);
  const next = f.create('New session', ['--type', 'epic', '--metadata', '{"session":"t-next"}']);
  const task = f.create('Moving task', ['--parent', old]);
  f.interposeBd(`if (args[0] === 'where') bd('update', ${JSON.stringify(task)}, '--parent', ${JSON.stringify(next)});
process.stdout.write(bd(...args));`);
  const out = f.run(['event', task, 'blocked', 'reason=needs-user', 'q=Continue?']);
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /orchestration session changed/);
  assert.deepEqual(f.history(task), []);
});

test('panel resolves a batch target to its epic and concurrent answers append once', async (t) => {
  const f = decisionDb(t);
  const epic = f.create('Session', ['--type', 'epic', '--metadata', JSON.stringify({ session: caller })]);
  const batch = f.create('Batch', ['--parent', epic]);
  const target = f.create('Target', ['--parent', batch, '--metadata', '{"gen":2}']);
  const prompt = f.run(['event', target, 'blocked', 'reason=needs-user', `request=${target}:accept:2:1`, 'q=Test, by=prompt?']);
  assert.equal(prompt.status, 0, prompt.stderr);
  const question = String(f.history(target).at(-1)?.id);
  assert.equal(f.run(['event', target, 'note', `request=${target}:accept:2:2`, 'q=Unrelated later request?']).status, 0);
  const args = ['decide', '--bead', target, '--question', question, '--answer', 'Yes, by=user\nwith evidence.', '--by', 'user', '--source', 'panel'];
  assert.match(f.run(args).stderr, /panel decisions require no HC_TERMINAL_ID/);
  const codes = await Promise.all([f.concurrent(args, { HC_TERMINAL_ID: undefined }), f.concurrent(args, { HC_TERMINAL_ID: undefined })]);
  assert.deepEqual(codes.toSorted(), [0, 1]);
  const history = f.history(target);
  assert.equal(history.length, 3);
  assert.equal(history[2]?.author, actor);
  assert.match(history[2]?.text ?? '', /source=panel gen=2 by=user question=\S+ q="Test, by=prompt\?" a="Yes, by=user\\nwith evidence\."$/);
  const repeat = f.run(args, { HC_TERMINAL_ID: undefined });
  assert.equal(repeat.status, 1, repeat.stderr);
  assert.match(repeat.stderr, /stale answer/);
  assert.equal(f.metadata(target)['blocked_reason'], undefined);
});

test('chat decision is fenced by session, generation and pending request identity', (t) => {
  const f = decisionDb(t);
  const target = f.create('Parentless review', ['--metadata', JSON.stringify({ session: caller, gen: 2 })]);
  const request = `${target}:judge-review:2:2`;
  const prompt = f.run(['event', target, 'note', `request=${request}`, '--body-file', '-'], {}, 'Accept this finding?');
  assert.equal(prompt.status, 0, prompt.stderr);
  const path = join(f.dir, 'answer');
  writeFileSync(path, 'Fix it');
  const call = (id: string, terminal = caller) => f.run(['decide', id, '--answer-file', path], { HC_TERMINAL_ID: terminal });
  assert.match(call(request, 't-worker').stderr, /only use orch report/);
  assert.match(call(request, 't-other').stderr, /owning orchestration session/);
  assert.match(call(`${target}:judge-review:1:2`).stderr, /stale answer/);
  assert.match(call(`${target}:judge-review:2:1`).stderr, /stale answer/);
  assert.equal(call(request).status, 0);
  assert.match(call(request).stderr, /stale answer/);
  assert.match(f.history(target).at(-1)?.text ?? '', /request=\S+ source=chat gen=2 by=user q=Accept this finding\? a=Fix it$/);
});

const judgmentAnswers = [
  {
    kind: 'cap-decision', panel: true,
    facts: { cap: 'local', head: sha, nRounds: 2, mode: 'watch' },
    answerSchema: { type: 'object', properties: { action: { type: 'string', enum: ['extend', 'proceed', 'hold'] } }, required: ['action'] },
    invalid: 'restart', valid: 'hold',
  },
  {
    kind: 'judge-review', panel: false,
    facts: { head: sha, round: 1, findings: [{ id: 'finding-1' }], widen: 'ask' },
    answerSchema: { type: 'object' },
    invalid: JSON.stringify({ outcome: 'fix', findings: [{ id: 'finding-2', action: 'fix' }] }),
    valid: JSON.stringify({ outcome: 'fix', findings: [{ id: 'finding-1', action: 'fix' }] }),
  },
  {
    kind: 'abandon', panel: false,
    facts: { prs: [], dependents: ['decision-dependent'] },
    answerSchema: { type: 'object' },
    invalid: JSON.stringify({ dependents: [] }),
    valid: JSON.stringify({ dependents: [{ bead: 'decision-dependent', action: 'keep' }] }),
  },
] as const;

for (const { kind, panel, facts, answerSchema, invalid, valid } of judgmentAnswers) {
  test(`${kind} rejects an answer outside the issued options without consuming the request`, (t) => {
    const f = decisionDb(t);
    const target = f.create(`Typed ${kind}`, ['--metadata', JSON.stringify({ session: caller })]);
    const request = `${target}:${kind}:1:0`;
    const issue = f.run(['event', target, ...(panel ? ['blocked', 'reason=needs-user'] : ['note']),
      `request=${request}`, `q=${kind}`, 'format=orch-judgment', '--body-file', '-'], {},
    JSON.stringify({ id: request, bead: target, kind, gen: 1, n: 0, scope: JSON.stringify(facts), facts, answerSchema }));
    assert.equal(issue.status, 0, issue.stderr);
    const question = String(f.history(target).at(-1)?.id);
    const call = (answer: string) => panel
      ? f.run(['decide', '--bead', target, '--question', question, '--answer', answer, '--by', 'user', '--source', 'panel'], { HC_TERMINAL_ID: undefined })
      : f.run(['decide', request, '--answer-file', '-'], {}, answer);
    const refused = call(invalid);
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /invalid answer.*answerSchema/);
    assert.equal(f.history(target).length, 1);
    if (panel) assert.equal(f.metadata(target)['blocked_question'], question);
    const accepted = call(valid);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(f.history(target).at(-1)?.text ?? '', /^event=decided /);
  });
}

const actorAnswers = [
  {
    kind: 'judge-review', facts: { head: sha, round: 1, widen: 'ask', findings: [{ id: 'finding-1' }] },
    answerSchema: { type: 'object' }, answer: JSON.stringify({ outcome: 'widen', findings: [{ id: 'finding-1', action: 'fix' }] }),
    event: 'note', expected: 1,
  },
  {
    kind: 'abandon', facts: { prs: [], dependents: ['decision-dependent'] },
    answerSchema: { type: 'object' }, answer: JSON.stringify({ dependents: [{ bead: 'decision-dependent', action: 'keep' }] }),
    event: 'note', expected: 1,
  },
  {
    kind: 'cap-decision', facts: { cap: 'bot', head: sha, nRounds: 2, mode: 'watch' },
    answerSchema: { type: 'object', properties: { action: { type: 'string', enum: ['hold', 'proceed'] } } }, answer: 'hold',
    event: 'note', expected: 1,
  },
  {
    kind: 'cap-decision', facts: { cap: 'bot', head: sha, nRounds: 2, mode: 'watch' },
    answerSchema: { type: 'object', properties: { action: { type: 'string', enum: ['hold', 'proceed'] } } }, answer: 'hold',
    event: 'blocked', expected: 1,
  },
  {
    kind: 'cap-decision', facts: { cap: 'bot', head: sha, nRounds: 2, mode: 'auto' },
    answerSchema: { type: 'object', properties: { action: { type: 'string', enum: ['hold'] } } }, answer: 'hold',
    event: 'note', expected: 0,
  },
] as const;

for (const { kind, facts, answerSchema, answer, event, expected } of actorAnswers) {
  test(`${'mode' in facts ? `${facts.mode} ` : ''}${kind} ${event} ${expected === 0 ? 'accepts' : 'rejects'} an orchestrator decision`, (t) => {
    const f = decisionDb(t);
    const target = f.create(`Typed ${kind}`, ['--metadata', JSON.stringify({ session: caller })]);
    const request = `${target}:${kind}:1:0`;
    const issue = f.run(['event', target, event, ...(event === 'blocked' ? ['reason=needs-user'] : []),
      `request=${request}`, `q=${kind}`, 'format=orch-judgment', '--body-file', '-'], {},
    JSON.stringify({ id: request, bead: target, kind, gen: 1, n: 0, scope: JSON.stringify(facts), facts, answerSchema }));
    assert.equal(issue.status, 0, issue.stderr);
    const result = f.run(['event', target, 'decided', `request=${request}`, 'by=orchestrator', `q=${kind}`, `a=${answer}`]);
    assert.equal(result.status, expected, result.stderr);
    if (expected === 1) assert.match(result.stderr, event === 'blocked' ? /stale answer/ : /requires by=user/);
    assert.equal(f.history(target).length, expected === 0 ? 2 : 1);
    if (event === 'blocked') assert.equal(f.metadata(target)['blocked_reason'], 'needs-user');
    if (kind === 'judge-review') {
      const user = f.run(['decide', request, '--answer-file', '-'], {}, answer);
      assert.equal(user.status, 0, user.stderr);
      assert.match(f.history(target).at(-1)?.text ?? '', /by=user/);
    }
  });
}
