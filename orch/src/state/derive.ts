import { evaluateGates, evaluateRelease } from './gates.ts';
import { planTask } from './transition.ts';
import type { PrAggregate, PrFacts, PrState, ReleasedPr, TaskFacts, TaskState } from './types.ts';

function derivePr(pr: PrFacts, task: TaskFacts, replaced: ReadonlySet<string>): PrState {
  const bot = pr.bots?.findLast(({ head }) => head === pr.head);
  const state = { facts: pr, rounds: new Set(pr.bots?.map(({ head }) => head)).size, ...(bot && { bot }) };
  if (pr.merged) {
    if (pr.released?.mergeSha === pr.merged.mergeSha) return { ...state, phase: 'released' };
    if (pr.merged.head !== (pr.queuedHead ?? pr.head) && pr.unexpectedMergeCleared !== pr.merged.mergeSha) {
      return { ...state, phase: 'merged', hold: { kind: 'user', question: `unexpected merge head for ${pr.url}` } };
    }
    const release = evaluateRelease(pr, task.now);
    return release.kind === 'blocked'
      ? { ...state, phase: 'releasing', hold: { kind: 'shared', reason: release.reason, target: pr.target } }
      : { ...state, phase: 'releasing' };
  }
  if (pr.observed?.status === 'merged') return { ...state, phase: 'merged' };
  if (pr.observed?.status === 'closed') return { ...state, phase: replaced.has(pr.url) ? 'superseded' : 'abandoned' };
  if (pr.queuedHead || (pr.observed?.status === 'open' && pr.observed.queued === true)) return { ...state, phase: 'merging' };
  if (pr.observed?.status !== 'open' || pr.observed.head !== pr.head || task.mode === 'dispatch') return { ...state, phase: 'open' };
  if (!bot) return { ...state, phase: state.rounds >= (task.botCap ?? 2) ? 'cap-decision' : 'open' };
  if (bot.status === 'pending' || bot.status === 'no-bot-reviewed' || bot.status === 'repair-required') {
    return { ...state, phase: 'bot-rounds' };
  }
  const watchGates = evaluateGates({ ...task, pr }).filter((gate) => gate !== 'G1' && gate !== 'G2');
  return { ...state, phase: task.mode === 'watch' && watchGates.length === 0 ? 'verified' : 'open' };
}

export function aggregatePrs(prs: readonly PrState[]): PrAggregate {
  const released: ReleasedPr[] = [];
  const abandoned: string[] = [];
  for (const { phase, facts } of prs) {
    if (phase === 'superseded') continue;
    if (phase === 'abandoned') abandoned.push(facts.url);
    else if (phase === 'released' && facts.released) released.push({ url: facts.url, ...facts.released });
    else return { kind: 'pending' };
  }
  const [first, ...rest] = released;
  if (!first) return abandoned.length ? { kind: 'abandoned', prs: abandoned } : { kind: 'pending' };
  return { kind: abandoned.length ? 'mixed' : 'released', delivery: { kind: 'prs', released: [first, ...rest], abandoned } };
}

/** Rebuild from one observation; no saved machine phase, clock or I/O. */
export function deriveTask(facts: TaskFacts): TaskState {
  // Canonical ordering keeps request scope and effect selection stable across snapshot ordering.
  const entries = [...(facts.prs ?? [])].sort((a, b) => a.number - b.number || (a.url < b.url ? -1 : Number(a.url > b.url)));
  const replaced = new Set(entries.flatMap(({ replaces, url }) => replaces && replaces !== url ? [replaces] : []));
  const prs = entries.map((pr) => derivePr(pr, facts, replaced));
  const reports = facts.assignee ? (facts.reports ?? []).filter(({ actor, gen }) => actor === facts.assignee && gen === facts.gen) : [];
  const plan = planTask({ facts, prs, aggregate: aggregatePrs(prs), reports });
  return { facts, prs, gen: facts.gen, ...plan };
}
