import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateGates, evaluateRelease } from '../../src/state/gates.ts';
import type { Gate, GateInput } from '../../src/state/gates.ts';
import { active, answered, ask, head, mergeSha, openPr, previous, step, url } from './fixtures.ts';

const pr = openPr();
const input: GateInput = { gen: 1, mode: 'auto', needsUser: false, prerequisites: [], claims: { head, gen: 1 }, pr };
const green = { ...active, mode: 'auto', prs: [pr] } as const;

test('auto requires a merge-specific claims decision and emits an exact-head merge', () => {
  assert.deepEqual(evaluateGates(input), []);
  const pending = ask(green, 'claims-audit');
  assert.deepEqual(pending.facts, { stage: 'merge', head, pr: url(1) });
  const decided = answered(green, { ...pending, by: 'orchestrator', answer: { outcome: 'clear' } });
  assert.deepEqual(step(decided).effects, [{ kind: 'merge', bead: active.bead, gen: 1, pr: url(1), head }]);
});

const cases: readonly [Gate, string, GateInput][] = [
  ['G1', 'stale generation', { ...input, claims: { head, gen: 2 } }],
  ['G1', 'wrong audited head', { ...input, claims: { head: previous, gen: 1 } }],
  ['G2', 'watch mode', { ...input, mode: 'watch' }],
  ['G3', 'wrong reviewed head', { ...input, pr: { ...pr, reviewed: { head: previous, gen: 1 } } }],
  ['G4', 'stale ready head', { ...input, pr: { ...pr, ready: { head: previous, gen: 1, after: 'bot' } } }],
  ['G4', 'stale ready generation', { ...input, pr: { ...pr, ready: { head, gen: 2, after: 'bot' } } }],
  ['G4', 'wrong source of convergence', { ...input, pr: { ...pr, ready: { head, gen: 1, after: 'fallback' } } }],
  ['G5', 'draft', { ...input, pr: { ...pr, observed: { status: 'open', head, draft: true, mergeable: true } } }],
  ['G6', 'failed optional check', { ...input, pr: { ...pr, gates: { ...pr.gates, checks: { head, results: ['passed', 'failed'] } } } }],
  ['G6', 'stale successful check', { ...input, pr: { ...pr, gates: { ...pr.gates, checks: { head: previous, results: ['passed'] } } } }],
  ['G7', 'open user hold', { ...input, needsUser: true }],
  ['G8', 'protected changes requested', { ...input, pr: { ...pr, gates: { ...pr.gates, approvals: { head, satisfied: true, threadsResolved: true, protectedChangesRequested: true } } } }],
  ['G8', 'unresolved thread', { ...input, pr: { ...pr, gates: { ...pr.gates, approvals: { head, satisfied: true, threadsResolved: false, protectedChangesRequested: false } } } }],
  ['G9', 'other reserved PR', { ...input, pr: { ...pr, gates: { ...pr.gates, target: { reservations: [url(1), url(2)], activeDeploy: false } } } }],
  ['G9', 'deploy running', { ...input, pr: { ...pr, gates: { ...pr.gates, target: { reservations: [], activeDeploy: true } } } }],
  ['G10', 'destructive plan', { ...input, pr: { ...pr, gates: { ...pr.gates, infra: { kind: 'plan', head, destructive: true } } } }],
  ['G10', 'outdated plan', { ...input, pr: { ...pr, gates: { ...pr.gates, infra: { kind: 'plan', head: previous, destructive: false } } } }],
  ['G11', 'closed but not successfully settled', { ...input, prerequisites: [{ bead: 'prereq', settled: 'abandoned' }] }],
];
for (const [gate, reason, facts] of cases) {
  test(gate + ' with ' + reason, () => assert.deepEqual(evaluateGates(facts), [gate]));
}

test('unchanged sibling receipts survive a task reopen, but claims must be current', () => {
  assert.deepEqual(evaluateGates({ ...input, gen: 2, pr: { ...pr, headGen: 1 } }), ['G1']);
});

test('evidence for a previous incarnation of the same PR head cannot be reused', () => {
  assert.deepEqual(evaluateGates({ ...input, gen: 3, claims: { head, gen: 3 }, pr: { ...pr, headGen: 3 } }), ['G3', 'G4']);
});

test('unknown evidence holds all gates even with some PR identity data', () => {
  const bare = { number: 1, url: url(1), target: 'main', head };
  assert.deepEqual(evaluateGates({ mode: 'dispatch', gen: 1, pr: bare }), [
    'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8', 'G9', 'G10', 'G11',
  ]);
});

test('observed current nondestructive plan and succeeded prerequisites pass', () => {
  assert.deepEqual(evaluateGates({ ...input, prerequisites: [{ bead: 'ready', settled: 'succeeded' }], pr: {
    ...pr, gates: { ...pr.gates, infra: { kind: 'plan', head, destructive: false } },
  } }), []);
});

test('green then check becomes pending: no merge even with a recorded clear audit', () => {
  const pending = ask(green, 'claims-audit');
  const task = answered(green, { ...pending, by: 'orchestrator', answer: { outcome: 'clear' } });
  const changed = { ...pr, gates: { ...pr.gates, checks: { head, results: ['passed', 'pending'] } } } as const;
  assert.deepEqual(step({ ...task, prs: [changed] }).effects, []);
});

const merged = { ...pr, merged: { head, mergeSha, mergedAt: 5 } };
test('custom checks must pass for this exact merge to release', () => {
  assert.deepEqual(evaluateRelease({ ...merged, release: { kind: 'custom', result: 'passed', mergeSha: previous } }, 100), { kind: 'pending' });
  assert.deepEqual(evaluateRelease({ ...merged, release: { kind: 'custom', result: 'passed', mergeSha } }, 100), { kind: 'released', deployed: true });
});
test('absent workflows wait the full trigger window, then release as not deployed', () => {
  const missing = { ...merged, release: { kind: 'workflow', result: 'absent', mergeSha } } as const;
  assert.deepEqual(evaluateRelease(missing, 600_004), { kind: 'pending' });
  assert.deepEqual(evaluateRelease(missing, 600_005), { kind: 'released', deployed: false });
});
test('custom pending does not become a skipped release at the deadline', () => {
  assert.deepEqual(evaluateRelease({ ...merged, release: { kind: 'custom', result: 'pending', mergeSha } }, 3_600_005), { kind: 'blocked', reason: 'release-timeout' });
});
