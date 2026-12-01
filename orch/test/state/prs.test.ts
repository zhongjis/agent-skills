import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveTask } from '../../src/state/derive.ts';
import type { PrFacts, TaskFacts } from '../../src/state/types.ts';
import { active, answered, ask, closedPr, done, head, mergeSha, openPr, previous, ready, releasedPr, step, target, url } from './fixtures.ts';

const supervised = { ...active, mode: 'watch' } as const;
const auto = { ...active, mode: 'auto' } as const;
const pr = openPr();
const liveMerge = { status: 'merged', head, mergeSha, mergedAt: 3, onTarget: true } as const;
const observedMerge = { ...pr, observed: liveMerge };
const recordedMerge = { ...pr, merged: liveMerge };

for (const mode of ['dispatch', 'watch', 'auto'] as const) {
  test(`${mode} reconciles an externally merged PR only after target ancestry readback`, () => {
    const task = { ...active, mode, prs: [observedMerge] };
    assert.equal(deriveTask(task).prs[0]?.phase, 'merged');
    assert.deepEqual(step(task).effects, [{ kind: 'record-merged', bead: active.bead, gen: 1, pr: url(1), head, mergeSha, mergedAt: 3 }]);
    assert.deepEqual(step({ ...task, prs: [{ ...observedMerge, observed: { ...liveMerge, onTarget: false } }] }).effects, []);
  });
}

test('a recorded merge without deploy configuration releases without claiming deployment', () => {
  const task = { ...active, now: 4, prs: [{ ...recordedMerge, release: { kind: 'not-configured' } }] } as const;
  assert.equal(deriveTask(task).prs[0]?.phase, 'releasing');
  assert.deepEqual(step(task).effects, [{ kind: 'record-released', bead: active.bead, gen: 1, pr: url(1), mergeSha, deployed: false }]);
});

test('workflow failure keeps the target fenced and pauses siblings', () => {
  const task = { ...auto, prs: [{ ...recordedMerge, release: { kind: 'workflow', result: 'failed', mergeSha } }, openPr(2)] } as const;
  assert.deepEqual(step(task).effects, [{ kind: 'hold-shared', bead: active.bead, gen: 1, reason: 'deploy-failed', target }]);
});

test('released evidence from another merge does not complete release', () => {
  const task = { ...active, now: 4, prs: [{ ...recordedMerge, released: { mergeSha: previous, deployed: true } }] };
  assert.equal(deriveTask(task).prs[0]?.phase, 'releasing');
  assert.deepEqual(step(task).effects, []);
});

test('queue dequeue at the same head clears the receipt without reopening', () => {
  const task = { ...auto, prs: [{ ...pr, queuedHead: head }] };
  assert.equal(deriveTask(task).prs[0]?.phase, 'merging');
  assert.deepEqual(step(task).effects, [{ kind: 'record-dequeued', bead: active.bead, gen: 1, pr: url(1), head }]);
});

test('dequeue at a new head reopens all changed entries into the next generation', () => {
  const task = { ...auto, prs: [{ ...pr, queuedHead: head, observed: { status: 'open', head: previous, queued: false } }] } as const;
  assert.deepEqual(step(task).effects, [{ kind: 'review-changed-head', bead: active.bead, gen: 1, nextGen: 2,
    changes: [{ pr: url(1), head: previous, previous: head }] }]);
});

test('one changed split PR keeps its own review base and does not invalidate the other PR', () => {
  const sibling = openPr(1);
  const old = { ...openPr(2), head: previous, observed: { status: 'open', head: mergeSha },
    reviewed: { head: previous, gen: 1 }, ready: { head: previous, gen: 1, after: 'bot' }, bots: [{ head: previous, status: 'reviewed' }] } as const;
  const before = { ...supervised, prs: [sibling, old] };
  assert.deepEqual(step(before).effects, [{ kind: 'review-changed-head', bead: active.bead, gen: 1, nextGen: 2,
    changes: [{ pr: url(2), head: mergeSha, previous }] }]);
  const retained = { ...sibling, headGen: 1 };
  const changed = { ...old, head: mergeSha, headGen: 2, reviewBase: previous };
  const task: TaskFacts = { ...before, gen: 2, prs: [retained, changed], review: { status: 'running', head, round: 2, gen: 2 } };
  assert.equal(deriveTask(task).prs[0]?.phase, 'verified');
  assert.deepEqual(step(task).effects, [{ kind: 'review', bead: active.bead, gen: 2, pr: url(2), head: mergeSha, round: 1, base: previous }]);
  const completed: PrFacts = { ...changed, review: { status: 'done', head: mergeSha, round: 1, gen: 2, findings: [], assignee: 'r-split',
    report: { ...done, head: mergeSha, gen: 2, actor: 'r-split' } } };
  const reviewed = { ...task, prs: [retained, completed] };
  const judgment = ask(reviewed, 'judge-review');
  assert.equal(judgment.facts.pr, url(2));
  const judged = answered(reviewed, { ...judgment, by: 'orchestrator', answer: { outcome: 'clean', findings: [] } });
  assert.deepEqual(step(judged).effects, [{ kind: 'record-reviewed', bead: active.bead, gen: 2, pr: url(2), head: mergeSha }]);
  const recorded = { ...judged, prs: [retained, { ...completed, reviewed: { head: mergeSha, gen: 2 } }] };
  assert.deepEqual(step(recorded).effects, [{ kind: 'start-bot-round', bead: active.bead, gen: 2, pr: url(2), head: mergeSha, incremental: true }]);
});

test('head drift in an open PR never merges the old head', () => {
  const task = { ...auto, prs: [{ ...pr, observed: { status: 'open', head: previous } }] } as const;
  assert.equal(step(task).effects[0]?.kind, 'review-changed-head');
});

test('an unexpected queued merge is recorded at the actual head and held before release', () => {
  const merge = { ...liveMerge, head: previous };
  const task = { ...auto, prs: [{ ...pr, queuedHead: head, observed: merge }] };
  const record = step(task).effects[0];
  assert.ok(record?.kind === 'record-merged');
  assert.equal(record.head, previous);
  const persisted = { ...pr, queuedHead: head, merged: merge, release: { kind: 'not-configured' } } as const;
  assert.equal(step({ ...task, prs: [persisted] }).effects[0]?.kind, 'hold-user');
  assert.equal(step({ ...task, prs: [{ ...persisted, unexpectedMergeCleared: mergeSha }] }).effects[0]?.kind, 'record-released');
});

test('multiple current assigned PR reports can register split entries independently', () => {
  const task: TaskFacts = {
    ...active, prs: [openPr(2)], reports: [{ ...ready, kind: 'pr-opened', pr: url(2) }, { ...ready, kind: 'pr-opened', pr: url(1) }],
    candidates: [{ url: url(1), number: 1, target, observed: { status: 'open', head } }],
  };
  assert.deepEqual(step(task).effects, [{ kind: 'track-pr', bead: active.bead, gen: 1, pr: url(1), number: 1, target, head }]);
});

test('replacement is registered only for a known old PR and a verified new report', () => {
  const task: TaskFacts = {
    ...active, prs: [closedPr(1)], reports: [{ ...ready, kind: 'pr-opened', pr: url(2), replaces: url(1) }],
    candidates: [{ url: url(2), number: 2, target, observed: { status: 'open', head } }],
  };
  assert.deepEqual(step(task).effects, [{ kind: 'track-pr', bead: active.bead, gen: 1, pr: url(2), number: 2, target, head, replaces: url(1) }]);
});

test('a replacement reported at a different head cannot hide the old PR', () => {
  const task: TaskFacts = {
    ...active, prs: [closedPr(1)], reports: [{ ...ready, kind: 'pr-opened', pr: url(2), replaces: url(1) }],
    candidates: [{ url: url(2), number: 2, target, observed: { status: 'open', head: previous } }],
  };
  assert.deepEqual(step(task), { effects: [], waiting: 'unverified-pr-report' });
});

test('a delivered sibling cannot settle while a trusted new PR report is unverified', () => {
  const task: TaskFacts = { ...active, prs: [releasedPr(1)], reports: [{ ...ready, kind: 'pr-opened', pr: url(2) }] };
  assert.deepEqual(step(task), { effects: [], waiting: 'unverified-pr-report' });
});

test('a delivered sibling cannot settle while another PR is open', () => {
  const task = { ...active, prs: [releasedPr(1), openPr(2)] };
  assert.deepEqual(step(task), { effects: [], waiting: 'pr-observations' });
});

const split = [releasedPr(3), releasedPr(2)] as const;
test('dispatch-only settles externally delivered split PRs', () => {
  assert.deepEqual(step({ ...active, prs: split }).effects, [{ kind: 'settle', bead: active.bead, gen: 1, result: 'succeeded' }]);
});

test('watch requests acceptance after release and never auto-merges', () => {
  assert.equal(deriveTask({ ...supervised, prs: [pr] }).prs[0]?.phase, 'verified');
  assert.deepEqual(step({ ...supervised, prs: [pr] }).effects, []);
  const pending = ask({ ...supervised, prs: split }, 'accept');
  assert.deepEqual(pending.facts.delivery, { kind: 'prs', released: [
    { url: url(2), mergeSha: '2'.padStart(40, '0'), deployed: true },
    { url: url(3), mergeSha: '3'.padStart(40, '0'), deployed: false },
  ], abandoned: [] });
});

test('auto requires a separate final audit for the ordered released set', () => {
  const task = { ...auto, prs: split };
  const final = ask(task, 'claims-audit');
  assert.equal(final.facts.stage, 'final');
  assert.equal(ask({ ...task, prs: [...split].reverse() }, 'claims-audit').scope, final.scope);
  const decided = answered(task, { ...final, by: 'orchestrator', answer: { outcome: 'clear' } });
  assert.equal(step(decided).effects[0]?.kind, 'settle');
  const changed = { ...decided, prs: [...split, releasedPr(4)] };
  assert.equal(ask(changed, 'claims-audit').id, 'demo-42:claims-audit:1:1');
});

test('claims still open after release request a repair instead of settlement', () => {
  const task = { ...auto, prs: split, localHead: head };
  const pending = ask(task, 'claims-audit');
  const decided = answered(task, { ...pending, by: 'orchestrator', answer: { outcome: 'open', claims: ['Review the released evidence'] } });
  assert.deepEqual(step(decided).effects, [{ kind: 'order-repair', bead: active.bead, gen: 1, nextGen: 1, head,
    repair: { cause: 'claims', from: head, detail: ['Review the released evidence'] } }]);
});

for (const mode of ['dispatch', 'watch', 'auto'] as const) {
  test(`${mode} does not silently settle mixed release and abandonment`, () => {
    const task = { ...active, mode, prs: [releasedPr(2), closedPr(1)] };
    assert.equal(step(task).request?.kind, mode === 'auto' ? 'claims-audit' : 'accept');
    assert.deepEqual(step(task).effects, []);
  });
}

test('superseded plus abandoned means abandonment and requires disposition of each dependent', () => {
  const replacement: PrFacts = { ...closedPr(2), replaces: url(1) };
  const task = { ...active, prs: [replacement, closedPr(1)], dependents: ['child-4', 'child-5'] };
  assert.deepEqual(deriveTask(task).prs.map(({ phase }) => phase), ['superseded', 'abandoned']);
  const pending = ask(task, 'abandon');
  assert.deepEqual(pending.facts, { prs: [url(2)], dependents: ['child-4', 'child-5'] });
  const input = { ...pending, by: 'user', answer: { dependents: [{ bead: 'child-4', action: 'keep' }, { bead: 'child-5', action: 'drop' }] } } as const;
  const decided = answered(task, input);
  assert.equal(step(decided).effects[0]?.kind, 'apply-abandon');
  const afterKeep = { ...decided, dependents: ['child-5'] };
  assert.equal(step(afterKeep).effects[0]?.kind, 'apply-abandon');
  assert.deepEqual(step({ ...afterKeep, abandonApplied: [pending.id] }).effects, [{ kind: 'settle', bead: active.bead, gen: 1, result: 'abandoned' }]);
  const updated = { ...afterKeep, dependents: ['child-5', 'child-6'], abandonApplied: [pending.id] };
  assert.deepEqual(ask(updated, 'abandon').facts.dependents, ['child-6']);
});

test('multiple observations on the same head count as one bot round', () => {
  const prWithHistory = { ...pr, bots: [{ head, status: 'pending' }, { head, status: 'reviewed' }] } as const;
  assert.equal(deriveTask({ ...supervised, prs: [prWithHistory] }).prs[0]?.rounds, 1);
  assert.equal(deriveTask({ ...supervised, prs: [prWithHistory] }).prs[0]?.phase, 'verified');
});

test('an active bot round at the cap does not start a new round', () => {
  const task = { ...supervised, botCap: 1, prs: [{ ...pr, bots: [{ head, status: 'pending' }] }] } as const;
  assert.equal(deriveTask(task).prs[0]?.phase, 'bot-rounds');
  assert.deepEqual(step(task).effects, []);
});

test('no bot reviewed: fallback is inside the same head round and independent of local cap', () => {
  const task = { ...supervised, localCap: 0, botCap: 1, prs: [{ ...pr, bots: [{ head, status: 'no-bot-reviewed' }] }] } as const;
  assert.deepEqual(step(task).effects, [{ kind: 'review', bead: active.bead, gen: 1, head, round: 1, fallbackPr: url(1) }]);
  const fallback = { ...task, prs: [{ ...pr, bots: [{ head, status: 'fallback-reviewed' }] }] } as const;
  assert.deepEqual(step(fallback).effects, [{ kind: 'record-ready', bead: active.bead, gen: 1, head, pr: url(1), after: 'fallback' }]);
});

test('first published head starts one non-incremental bot round', () => {
  const task = { ...supervised, prs: [{ ...pr, bots: [] }] };
  assert.deepEqual(step(task).effects, [{ kind: 'start-bot-round', bead: active.bead, gen: 1, head, pr: url(1), incremental: false }]);
});

test('a user proceeding past bot cap reaches fallback judgment without repeating review', () => {
  const pr = { ...openPr(), bots: [{ head: previous, status: 'reviewed' }] } as const;
  const task = { ...supervised, botCap: 1, prs: [pr] };
  const cap = ask(task, 'cap-decision');
  const decided = answered(task, { ...cap, by: 'user', answer: { action: 'proceed' } });
  assert.equal(step(decided).effects[0]?.kind, 'review');
  const fallback: PrFacts = { ...pr, fallbackReview: { status: 'done', gen: 1, head, round: 1, assignee: 'r-fallback',
    report: { ...done, actor: 'r-fallback' }, findings: [{ id: 'later', evidence: 'Track after release' }] } };
  const reviewed = { ...decided, prs: [fallback] };
  const judge = ask(reviewed, 'judge-review');
  assert.equal(judge.facts.fallbackPr, pr.url);
  const judged = answered(reviewed, { ...judge, by: 'orchestrator', answer: { outcome: 'clean', findings: [{ id: 'later', action: 'follow-up', title: 'Track this' }] } });
  const dispositions = [{ id: 'later', evidence: 'Track after release', action: 'follow-up', title: 'Track this' }] as const;
  assert.deepEqual(step(judged).effects, [{ kind: 'apply-review-dispositions', bead: active.bead, gen: 1, head, pr: pr.url, request: judge.id, dispositions }]);
  assert.deepEqual(step({ ...judged, reviewDispositions: [{ request: judge.id, pr: pr.url, dispositions }] }).effects,
    [{ kind: 'record-fallback', bead: active.bead, gen: 1, head, pr: pr.url }]);
});

test('a distinct head beyond bot cap awaits a user decision in watch', () => {
  const task = { ...supervised, botCap: 1, prs: [{ ...pr, bots: [{ head: previous, status: 'reviewed' }] }] } as const;
  assert.equal(deriveTask(task).prs[0]?.phase, 'cap-decision');
  const pending = ask(task, 'cap-decision');
  assert.equal(pending.facts.cap, 'bot');
  const response = { ...pending, answer: { action: 'extend' } } as const;
  assert.deepEqual(step(answered(task, { ...response, by: 'orchestrator' })).effects, []);
  assert.deepEqual(step(answered(task, { ...response, by: 'user' })).effects, [
    { kind: 'start-bot-round', bead: active.bead, gen: 1, pr: url(1), head, incremental: true },
  ]);
});
