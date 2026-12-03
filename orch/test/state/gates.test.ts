import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateReadyGates, type ReadyGateInput, type Gate } from '../../src/state/gates.ts';

const input: ReadyGateInput = { claims: true, head: true, ready: true, mergeable: true, checks: true, noHold: true, approvals: true, releaseWindow: true, infraPlan: true, prerequisites: true };
test('all observed ready gates pass without requiring auto authority', () => {
  assert.deepEqual(evaluateReadyGates(input), []);
});
const cases: readonly (readonly [keyof ReadyGateInput, Gate])[] = [
  ['claims', 'G1'], ['head', 'G3'], ['ready', 'G4'], ['mergeable', 'G5'], ['checks', 'G6'],
  ['noHold', 'G7'], ['approvals', 'G8'], ['releaseWindow', 'G9'], ['infraPlan', 'G10'], ['prerequisites', 'G11'],
];
for (const [field, gate] of cases) test(gate + ' fails alone', () => {
  assert.deepEqual(evaluateReadyGates({ ...input, [field]: false }), [gate]);
});
