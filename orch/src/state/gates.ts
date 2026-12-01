import type { HeadEvidence, PrFacts, PrPrerequisite, TaskFacts } from './types.ts';

export type Gate = 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7' | 'G8' | 'G9' | 'G10' | 'G11';
export type GateInput = Pick<TaskFacts, 'gen' | 'mode' | 'needsUser' | 'hold'> & {
  readonly pr: PrFacts;
  readonly claims?: HeadEvidence;
  readonly prerequisites?: readonly PrPrerequisite[];
};

/** An unchanged sibling keeps receipts issued since its own current head was established. */
export function matchesPrHead(pr: PrFacts, gen: number, evidence: HeadEvidence | undefined): boolean {
  return evidence?.head === pr.head && evidence.gen >= (pr.headGen ?? gen) && evidence.gen <= gen;
}

/** Every positive observation is explicit. An observed empty collection is not a missing one. */
export function evaluateGates({ gen, mode, needsUser, hold, pr, claims, prerequisites }: GateInput): readonly Gate[] {
  const { head, observed, reviewed, ready, gates } = pr;
  const checks = gates?.checks;
  const approvals = gates?.approvals;
  const target = gates?.target;
  const infra = gates?.infra;
  const failures: Gate[] = [];
  if (claims?.head !== head || claims.gen !== gen) failures.push('G1');
  if (mode !== 'auto') failures.push('G2');
  if (observed?.status !== 'open' || observed.head !== head || !matchesPrHead(pr, gen, reviewed)) failures.push('G3');
  const bot = pr.bots?.findLast((round) => round.head === head);
  const readyAfter = bot?.status === 'reviewed' ? 'bot' : bot?.status === 'fallback-reviewed' ? 'fallback' : undefined;
  if (!matchesPrHead(pr, gen, ready) || ready?.after !== readyAfter) failures.push('G4');
  if (observed?.status !== 'open' || observed.draft !== false || observed.mergeable !== true) failures.push('G5');
  if (checks?.head !== head || !checks.results.every((result) => result === 'passed' || result === 'skipped')) failures.push('G6');
  if (needsUser !== false || hold !== undefined) failures.push('G7');
  if (approvals?.head !== head || approvals.satisfied !== true || approvals.threadsResolved !== true || approvals.protectedChangesRequested !== false) failures.push('G8');
  if (target?.activeDeploy !== false || target.reservations.some((url) => url !== pr.url)) failures.push('G9');
  if (infra?.kind !== 'not-required' && !(infra?.kind === 'plan' && infra.head === head && infra.destructive === false)) failures.push('G10');
  if (!prerequisites?.every((prerequisite) => prerequisite.settled === 'succeeded')) failures.push('G11');
  return failures;
}

export type ReleaseResult =
  | { readonly kind: 'pending' }
  | { readonly kind: 'blocked'; readonly reason: 'deploy-failed' | 'release-timeout' }
  | { readonly kind: 'released'; readonly deployed: boolean };

const minute = 60_000;

export function evaluateRelease(pr: PrFacts, now: number): ReleaseResult {
  const { merged, release } = pr;
  if (!merged) return { kind: 'pending' };
  if (release?.kind === 'not-configured') return { kind: 'released', deployed: false };
  const elapsed = now - merged.mergedAt;
  if (release?.mergeSha === merged.mergeSha) {
    if (release.result === 'passed') return { kind: 'released', deployed: true };
    if (release.result === 'failed') return { kind: 'blocked', reason: 'deploy-failed' };
    if (release.result === 'skipped' || (release.result === 'absent' && elapsed >= 10 * minute)) {
      return { kind: 'released', deployed: false };
    }
  }
  return elapsed >= 60 * minute ? { kind: 'blocked', reason: 'release-timeout' } : { kind: 'pending' };
}
