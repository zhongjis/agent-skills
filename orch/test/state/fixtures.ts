import assert from 'node:assert/strict';
import { deriveTask } from '../../src/state/derive.ts';
import { transition } from '../../src/state/transition.ts';
import type { Decision, Definition, JudgmentRequest, PrFacts, Report, TaskFacts } from '../../src/state/types.ts';

export const head = 'a'.repeat(40);
export const previous = 'b'.repeat(40);
export const mergeSha = 'c'.repeat(40);
export const target = 'main';
export const assignee = 'w-state';
export const definition: Definition = {
  objective: 'Implement fixture', acceptance: ['Demonstrate the fixture'], design: 'Do not change the base contract.', broadRun: 'node --test',
  base: target, landing: { kind: 'merge', target }, resetToOrigin: false, visual: false,
};
export const nonMerge: Definition = { ...definition, landing: { kind: 'non-merge', reap: { kind: 'ported', checkout: '/destination' } } };
export const initial: TaskFacts = { bead: 'demo-42', gen: 1, mode: 'dispatch', now: 0 };
export const active: TaskFacts = { ...initial, claimed: true, assignee, definition, worktree: '/work', dispatched: true, slot: true, needsUser: false, prerequisites: [] };
export const ready: Report = { kind: 'ready-local', actor: assignee, gen: 1, head, id: 'worker-report', body: 'Verified locally' };
export const done: Report = { ...ready, kind: 'done' };
export const url = (number: number) => `https://example.test/team/project/pull/${number}`;

export function openPr(number = 1): PrFacts {
  return {
    number, url: url(number), target, head, observed: { status: 'open', head, draft: false, mergeable: true, queued: false },
    reviewed: { gen: 1, head }, ready: { gen: 1, head, after: 'bot' }, bots: [{ head, status: 'reviewed' }],
    gates: {
      checks: { head, results: ['passed', 'skipped'] },
      approvals: { head, satisfied: true, threadsResolved: true, protectedChangesRequested: false },
      target: { reservations: [url(number)], activeDeploy: false }, infra: { kind: 'not-required' },
    },
  };
}
export function releasedPr(number = 1): PrFacts {
  const sha = number.toString(16).padStart(40, '0');
  return { number, url: url(number), target, head, merged: { head, mergeSha: sha, mergedAt: 0 }, released: { mergeSha: sha, deployed: number % 2 === 0 } };
}
export const closedPr = (number: number): PrFacts => ({ number, url: url(number), target, head, observed: { status: 'closed', head } });

export function step(task: TaskFacts) { return transition(deriveTask(task)); }
export function ask<K extends JudgmentRequest['kind']>(task: TaskFacts, kind: K): Extract<JudgmentRequest, { kind: K }> {
  const pending = step(task).request;
  assert.ok(pending && pending.kind === kind, `expected ${kind}, got ${pending?.kind}`);
  return narrow(pending, kind);
}
function narrow<K extends JudgmentRequest['kind']>(value: JudgmentRequest, kind: K): Extract<JudgmentRequest, { kind: K }> {
  const matches = (candidate: JudgmentRequest): candidate is Extract<JudgmentRequest, { kind: K }> => candidate.kind === kind;
  assert.ok(matches(value));
  return value;
}
export function answered(task: TaskFacts, decision: Decision): TaskFacts {
  return { ...task, issued: [...(task.issued ?? []), decision], decisions: [...(task.decisions ?? []), decision] };
}
