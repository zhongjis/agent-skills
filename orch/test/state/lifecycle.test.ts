import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveTask } from '../../src/state/derive.ts';
import { matchesDecision } from '../../src/state/transition.ts';
import type { Decision, ReviewFacts, TaskFacts } from '../../src/state/types.ts';
import { active, answered, ask, assignee, definition, done, head, initial, mergeSha, nonMerge, openPr, previous, ready, step } from './fixtures.ts';

const states = [
  [{}, 'queued', undefined],
  [{ ready: true, slot: false }, 'queued', undefined],
  [{ ready: false, slot: true }, 'queued', undefined],
  [{ ready: true, slot: true }, 'preparing', 'prepare'],
  [{ claimed: true, assignee }, 'defining', undefined],
  [{ claimed: true, assignee, definition }, 'provisioning', 'provision'],
  [{ claimed: true, assignee, definition, worktree: '/work', slot: false }, 'starting', undefined],
  [{ claimed: true, assignee, definition, worktree: '/work', slot: true }, 'starting', 'start'],
  [active, 'working', undefined],
] as const;
for (const [facts, phase, action] of states) {
  const snapshot: TaskFacts = { ...initial, ...facts };
  test(`dispatch: ${phase}/${action ?? 'wait'}/${JSON.stringify(snapshot.slot ?? null)}`, () => {
    assert.equal(deriveTask(snapshot).phase, phase);
    assert.equal(step(snapshot).effects[0]?.kind, action);
  });
}

test('define-task records only the current issued answer', () => {
  const facts = { ...initial, claimed: true, assignee };
  const pending = ask(facts, 'define-task');
  const decision = { ...pending, answer: definition, by: 'orchestrator' } as const;
  assert.equal(pending.id, 'demo-42:define-task:1:0');
  assert.deepEqual(step({ ...facts, decisions: [decision] }).effects, []);
  assert.equal(step(answered(facts, decision)).effects[0]?.kind, 'record-definition');
});

test('working dispatch-only yields a brief; no terminal lifecycle signal is a result', () => {
  const pending = ask(active, 'brief');
  assert.equal(pending.answerSchema, null);
  assert.equal(step({ ...active, mode: 'watch' }).waiting, 'worker-report');
});

const working = { ...active, mode: 'watch', reports: [ready], localHead: head } as const;
const review: ReviewFacts = {
  status: 'done', round: 1, gen: 1, head,
  assignee: 'r-example', report: { ...done, actor: 'r-example' }, findings: [{ id: 'review-1', evidence: 'fixture finding' }],
};
const judging = { ...working, review };
const clean = (task: TaskFacts) => answered(task, {
  ...ask(task, 'judge-review'), by: 'orchestrator', answer: { outcome: 'clean', findings: [{ id: 'review-1', action: 'drop', reason: 'Not reproducible' }] },
});

test('an assigned current-generation ready-local report at the checkout head starts round one', () => {
  assert.deepEqual(step(working).effects, [{ kind: 'review', bead: active.bead, gen: 1, head, round: 1 }]);
});
for (const [name, facts] of [
  ['wrong actor', { ...working, reports: [{ ...ready, actor: 'different-worker' }] }],
  ['stale generation', { ...working, gen: 2 }],
  ['unexpected checkout head', { ...working, localHead: previous }],
  ['pushed is not ready-local', { ...working, reports: [{ ...ready, kind: 'pushed' }] }],
] as const) {
  test(`a report with ${name} cannot trigger a local review`, () => assert.equal(deriveTask(facts).phase, 'working'));
}

test('a blocked or unpinned reviewer report cannot trigger judge-review', () => {
  assert.equal(step({ ...working, review: { ...review, report: { ...done, actor: 'not-reviewer' } } }).request, undefined);
  assert.equal(step({ ...working, review: { ...review, report: { ...review.report, head: previous } } }).request, undefined);
  assert.equal(deriveTask({ ...working, review: { ...review, report: { ...review.report, kind: 'blocked' } } }).phase, 'reviewing');
});

test('fix findings schedule repair, not publication', () => {
  const pending = ask(judging, 'judge-review');
  assert.equal(pending.facts.widen, 'ask');
  const task = answered(judging, { ...pending, by: 'orchestrator', answer: { outcome: 'fix', findings: [{ id: 'review-1', action: 'fix' }] } });
  assert.deepEqual(step(task).effects[0], { kind: 'order-repair', head, nextGen: 1, bead: active.bead, gen: 1,
    repair: { cause: 'review', from: head, detail: ['review-1'] } });
});

test('repair waits for capacity then sends only the currently issued context', () => {
  const task: TaskFacts = { ...active, repair: { head, gen: 1, sent: false, plan: { cause: 'review', from: head, detail: ['fix-this'] } } };
  assert.equal(step({ ...task, slot: false }).waiting, 'slot');
  const pending = ask(task, 'context');
  const repaired = answered(task, { ...pending, by: 'orchestrator', answer: { action: 'compact', instruction: 'Read review-1' } });
  assert.equal(step(repaired).effects[0]?.kind, 'send-repair');
  const next = { ...task, repair: { head, gen: 1, sent: false, plan: { cause: 'review', from: head, detail: ['another finding'] } } } as const;
  const current = ask({ ...next, ...(repaired.issued && { issued: repaired.issued }) }, 'context');
  assert.equal(current.id, 'demo-42:context:1:1');
});

test('a renewed worker report after repair starts incremental review at the new head', () => {
  const task: TaskFacts = {
    ...working, localHead: previous, reports: [{ ...ready, head: previous }], review,
    repair: { gen: 1, head, sent: true, plan: { cause: 'review', from: head, detail: ['review-1'] } },
  };
  assert.deepEqual(step(task).effects, [{ kind: 'review', bead: active.bead, gen: 1, head: previous, round: 2, base: head }]);
});

test('auto local cap offers restart from last good head or hold', () => {
  const task = { ...working, mode: 'auto', localHead: previous, reports: [{ ...ready, head: previous }], review: { ...review, round: 2 }, lastGoodHead: mergeSha } as const;
  const pending = ask(task, 'cap-decision');
  assert.equal(pending.facts.lastGood, mergeSha);
  assert.deepEqual(pending.answerSchema.properties?.['action']?.enum, ['restart', 'hold']);
  const decided = answered(task, { ...pending, by: 'orchestrator', answer: { action: 'restart' } });
  const repair = step(decided).effects[0];
  assert.ok(repair?.kind === 'order-repair');
  assert.equal(repair.repair.restartHead, mergeSha);
});

test('visual mismatch repairs rather than advancing to publish audit', () => {
  const task = clean({ ...judging, definition: { ...definition, visual: true } });
  const pending = ask(task, 'visual-check');
  const decided = answered(task, { ...pending, by: 'orchestrator', answer: { outcome: 'differences', differences: ['wrong layout'] } });
  const result = step(decided).effects[0];
  assert.ok(result?.kind === 'order-repair');
  assert.equal(result.repair.cause, 'visual');
});

test('a clean review and a clear pre-publish audit give a head-pinned publish effect', () => {
  const task = clean(judging);
  const pending = ask(task, 'claims-audit');
  assert.deepEqual(pending.facts, { stage: 'publish', head });
  const decided = answered(task, { ...pending, by: 'orchestrator', answer: { outcome: 'clear' } });
  assert.deepEqual(step(decided).effects, [{ kind: 'publish', bead: active.bead, gen: 1, head }]);
  assert.equal(step({ ...decided, slot: false }).waiting, 'slot');
  assert.deepEqual(step({ ...decided, publication: { gen: 1, head } }), { effects: [], waiting: 'publish-report' });
});

test('a clean local-only delivery goes to acceptance even with an existing clear publication audit', () => {
  const clearedReview = clean(judging);
  const publishAudit = ask(clearedReview, 'claims-audit');
  const withAudit = answered(clearedReview, { ...publishAudit, by: 'orchestrator', answer: { outcome: 'clear' } });
  const local = { ...withAudit, definition: nonMerge };
  const accept = ask(local, 'accept');
  assert.deepEqual(accept.facts, { delivery: { kind: 'non-merge', head, report: ready.id } });
});

test('a non-merge task does not accept a PR report as its delivery', () => {
  const pr = openPr();
  const task: TaskFacts = { ...active, mode: 'watch', definition: nonMerge, reports: [{ ...ready, kind: 'pr-opened', pr: pr.url }],
    candidates: [{ url: pr.url, number: pr.number, target: pr.target, observed: { status: 'open', head } }] };
  assert.deepEqual(step(task), { effects: [], waiting: 'worker-report' });
});

test('ordered deferred dispositions must persist before repair and are not reapplied', () => {
  const task = { ...judging, review: { ...review, findings: [
    { id: 'now', evidence: 'Repair this' }, { id: 'note', evidence: 'List this' }, { id: 'later', evidence: 'Defer this' },
  ] } };
  const pending = ask(task, 'judge-review');
  const decided = answered(task, { ...pending, by: 'orchestrator', answer: { outcome: 'fix', findings: [
    { id: 'later', action: 'follow-up', title: 'Handle later' }, { id: 'now', action: 'fix' }, { id: 'note', action: 'list-in-pr-body' },
  ] } });
  const applied = [{ request: pending.id, dispositions: [
    { id: 'later', evidence: 'Defer this', action: 'follow-up', title: 'Handle later' },
    { id: 'note', evidence: 'List this', action: 'list-in-pr-body' },
  ] }] as const;
  assert.deepEqual(step(decided).effects, [{ ...applied[0], kind: 'apply-review-dispositions', bead: active.bead, gen: 1, head }]);
  assert.equal(step({ ...decided, reviewDispositions: applied }).effects[0]?.kind, 'order-repair');
});

test('publication carries prior local PR-body dispositions, not follow-ups or other PRs’ findings', () => {
  const localReview = clean(judging);
  const audit = ask(localReview, 'claims-audit');
  const cleared = answered(localReview, { ...audit, by: 'orchestrator', answer: { outcome: 'clear' } });
  const note = { id: 'deferred', evidence: 'Use this exact finding', action: 'list-in-pr-body' } as const;
  const task: TaskFacts = { ...cleared, reviewDispositions: [
    { request: 'demo-42:judge-review:1:5', dispositions: [note, { id: 'ticket', evidence: 'Do not list this', action: 'follow-up', title: 'Ticket' }] },
    { request: 'demo-42:judge-review:1:6', pr: openPr().url, dispositions: [{ ...note, evidence: 'Belongs to another PR' }] },
  ] };
  assert.deepEqual(step(task).effects, [{ kind: 'publish', bead: active.bead, gen: 1, head, listInPrBody: [note] }]);
});

test('stale, duplicate, and wrong-scope decisions cannot unlock new requests', () => {
  const publish = clean(judging);
  const first = ask(publish, 'claims-audit');
  const oldDecision: Decision = { ...first, by: 'orchestrator', answer: { outcome: 'clear' } };
  const auto = { ...answered(publish, oldDecision), mode: 'auto', reports: [], prs: [openPr()] } as const;
  const next = ask(auto, 'claims-audit');
  assert.equal(first.id, 'demo-42:claims-audit:1:0');
  assert.equal(next.id, 'demo-42:claims-audit:1:1');
  assert.equal(matchesDecision(next, oldDecision), false);
  const candidate: Decision = { ...next, by: 'orchestrator', answer: { outcome: 'clear' } };
  assert.equal(matchesDecision(next, candidate), true);
  assert.equal(matchesDecision(next, candidate, [candidate]), false);
  assert.equal(matchesDecision(next, { ...candidate, gen: 2 }), false);
  assert.equal(matchesDecision(next, { ...candidate, scope: first.scope }), false);
});

const nonMergeDone = { ...active, definition: nonMerge, reports: [done], localHead: head };
test('verified non-merge done awaits acceptance; rejection after close increments generation', () => {
  const task = { ...nonMergeDone, closed: true };
  const pending = ask(task, 'accept');
  const decided = answered(task, { ...pending, by: 'orchestrator', answer: { outcome: 'rejected', reasons: ['needs more evidence'] } });
  const result = step(decided).effects[0];
  assert.ok(result?.kind === 'order-repair');
  assert.equal(result.nextGen, 2);
});

test('non-merge acceptance settles before close and full reap', () => {
  const pending = ask(nonMergeDone, 'accept');
  const accepted = answered(nonMergeDone, { ...pending, by: 'orchestrator', answer: { outcome: 'accepted' } });
  assert.equal(step(accepted).effects[0]?.kind, 'settle');
  const settled = { ...accepted, settled: { gen: 1, result: 'succeeded' } } as const;
  assert.equal(step(settled).effects[0]?.kind, 'close');
  const closed = { ...settled, closed: true } as const;
  const reap = step(closed).effects[0];
  assert.ok(reap?.kind === 'reap');
  assert.deepEqual(reap.plan, { kind: 'ported', checkout: '/destination' });
  assert.equal(deriveTask({ ...closed, reaped: { gen: 1, kind: 'full' } }).phase, 'reaped');
});

test('a settled repaired task closes even when the completed repair remains in history', () => {
  const task: TaskFacts = { ...nonMergeDone, settled: { gen: 1, result: 'succeeded' },
    repair: { gen: 1, head, sent: true, plan: { cause: 'review', from: previous, detail: ['repair'] } } };
  assert.equal(step(task).effects[0]?.kind, 'close');
});

for (const result of ['failed', 'blocked', 'uncertain'] as const) {
  test(`${result} settlement leaves the task open and only reaps in keep-agent mode`, () => {
    const task = { ...active, settled: { gen: 1, result }, closed: false };
    assert.deepEqual(step(task).effects, [{ kind: 'reap', bead: active.bead, gen: 1, plan: { kind: 'keep-agent' } }]);
  });
}

test('a shared hold pauses the otherwise due repair or dispatch action', () => {
  const task = { ...initial, ready: true, slot: true, hold: { kind: 'shared', reason: 'deploy-failed', target: 'main' } } as const;
  assert.deepEqual(step(task), { effects: [], waiting: 'deploy-failed' });
});

test('user decision acknowledgement precedes returning to the previous step', () => {
  const task = { ...initial, ready: true, slot: true, userAnswer: { question: 'q4', text: 'yes', acknowledged: false } };
  const pending = ask(task, 'answer');
  assert.deepEqual(pending.facts, { question: 'q4', text: 'yes' });
  const decided = answered(task, { ...pending, by: 'orchestrator', answer: { outcome: 'acknowledged' } });
  assert.equal(step(decided).effects[0]?.kind, 'acknowledge');
  assert.equal(step({ ...decided, userAnswer: { ...task.userAnswer, acknowledged: true } }).effects[0]?.kind, 'prepare');
});

test('ambiguous terminal intent yields unknown-state, not a duplicate start', () => {
  const task = { ...active, dispatched: false, unknown: { reason: 'ambiguous-intent', detail: 'start receipt has no proof' } } as const;
  assert.deepEqual(step(task).effects, []);
  assert.equal(ask(task, 'unknown-state').answerSchema, null);
});
