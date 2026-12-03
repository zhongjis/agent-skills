export type Gate = 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7' | 'G8' | 'G9' | 'G10' | 'G11';
export type ReadyGateInput = {
  readonly claims: boolean;
  readonly head: boolean;
  readonly ready: boolean;
  readonly mergeable: boolean;
  readonly checks: boolean;
  readonly noHold: boolean;
  readonly approvals: boolean;
  readonly releaseWindow: boolean;
  readonly infraPlan: boolean;
  readonly prerequisites: boolean;
};

/** V2 authority is advisory; only observed safety predicates can hold readiness. */
export function evaluateReadyGates(input: ReadyGateInput): readonly Gate[] {
  const predicates: readonly (readonly [Gate, boolean])[] = [
    ['G1', input.claims], ['G3', input.head], ['G4', input.ready], ['G5', input.mergeable],
    ['G6', input.checks], ['G7', input.noHold], ['G8', input.approvals],
    ['G9', input.releaseWindow], ['G10', input.infraPlan], ['G11', input.prerequisites],
  ];
  return predicates.filter(([, passed]) => !passed).map(([gate]) => gate);
}
