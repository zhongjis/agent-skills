export type Mode = 'dispatch' | 'watch' | 'auto';
export type Settlement = 'succeeded' | 'abandoned' | 'failed' | 'blocked' | 'uncertain';
export type ReapPlan = { readonly kind: 'full' | 'keep-remote' } | { readonly kind: 'ported'; readonly checkout: string };
export type Landing = { readonly kind: 'merge'; readonly target: string } | { readonly kind: 'non-merge'; readonly reap: ReapPlan };
export type Definition = {
  readonly objective: string;
  readonly acceptance: readonly string[];
  readonly design: string;
  readonly broadRun: string;
  readonly base: string;
  readonly landing: Landing;
  readonly resetToOrigin: boolean;
  readonly visual: boolean;
};
export type HeadEvidence = { readonly gen: number; readonly head: string };
export type Report = HeadEvidence & { readonly id: string; readonly actor: string; readonly body: string } & (
  | { readonly kind: 'ready-local' | 'pushed' | 'blocked' | 'done' }
  | { readonly kind: 'pr-opened'; readonly pr: string; readonly replaces?: string }
);
export type ReviewFinding = { readonly id: string; readonly evidence: string };
export type FindingDecision = { readonly id: string } & (
  | { readonly action: 'fix' | 'list-in-pr-body' }
  | { readonly action: 'drop'; readonly reason: string }
  | { readonly action: 'follow-up'; readonly title: string }
);
export type ListedReviewFinding = ReviewFinding & { readonly action: 'list-in-pr-body' };
export type ReviewDisposition = ListedReviewFinding | (ReviewFinding & { readonly action: 'follow-up'; readonly title: string });
export type AppliedReviewDispositions = {
  readonly request: RequestId<'judge-review'>;
  readonly dispositions: readonly ReviewDisposition[];
  readonly pr?: string;
};
export type ReviewFacts = HeadEvidence & { readonly round: number; readonly base?: string } & (
  | { readonly status: 'running' }
  | { readonly status: 'done'; readonly report: Report; readonly assignee: string; readonly findings: readonly ReviewFinding[] }
);
export type BotRound = { readonly head: string } & (
  | { readonly status: 'pending' | 'reviewed' | 'no-bot-reviewed' | 'fallback-reviewed' }
  | { readonly status: 'repair-required'; readonly findings: readonly string[] }
);
export type ReleaseEvidence =
  | { readonly kind: 'not-configured' }
  | { readonly kind: 'custom'; readonly result: 'passed' | 'pending'; readonly mergeSha: string }
  | { readonly kind: 'workflow'; readonly result: 'absent' | 'pending' | 'skipped' | 'passed' | 'failed'; readonly mergeSha: string };
export type MergeObservation = {
  readonly status: 'merged';
  readonly head: string;
  readonly mergeSha: string;
  readonly onTarget: boolean;
  readonly mergedAt: number;
};
export type PrObservation =
  | { readonly status: 'open'; readonly head: string; readonly draft?: boolean; readonly mergeable?: boolean; readonly queued?: boolean }
  | { readonly status: 'closed'; readonly head: string }
  | MergeObservation
  | { readonly status: 'unknown' };
export type InfraPlan = { readonly kind: 'not-required' } | { readonly kind: 'plan'; readonly head: string; readonly destructive: boolean };
export type PrPrerequisite = { readonly bead: string; readonly settled?: Settlement };
export type PrGateFacts = {
  readonly checks?: { readonly head: string; readonly results: readonly ('passed' | 'skipped' | 'pending' | 'failed' | 'unknown')[] };
  readonly approvals?: { readonly head: string; readonly satisfied: boolean; readonly threadsResolved: boolean; readonly protectedChangesRequested: boolean };
  readonly target?: { readonly reservations: readonly string[]; readonly activeDeploy: boolean };
  readonly infra?: InfraPlan;
};
export type PrFacts = {
  readonly url: string;
  readonly number: number;
  readonly target: string;
  /** Expected head from task PR metadata (not the mutable live head). */
  readonly head: string;
  /** Generation in which this tracked head was established; defaults to the current generation. */
  readonly headGen?: number;
  readonly reviewBase?: string;
  readonly review?: ReviewFacts;
  readonly replaces?: string;
  readonly observed?: PrObservation;
  readonly reviewed?: HeadEvidence;
  /** Ready event authenticated by normalization, recorded after the bot round for this head. */
  readonly ready?: HeadEvidence & { readonly after: 'bot' | 'fallback' };
  /** Kept on dequeue until readback proves an open PR outside the queue. */
  readonly queuedHead?: string;
  readonly merged?: { readonly head: string; readonly mergeSha: string; readonly mergedAt: number };
  readonly released?: { readonly mergeSha: string; readonly deployed: boolean };
  readonly release?: ReleaseEvidence;
  /** Oldest first; newer observations for a known head replace that head's bot status. */
  readonly bots?: readonly BotRound[];
  readonly fallbackReview?: ReviewFacts;
  readonly gates?: PrGateFacts;
  /** A user decision explicitly clears an unexpected-head release fence at this merge SHA. */
  readonly unexpectedMergeCleared?: string;
};
export type UnknownEffect = { readonly reason: 'ambiguous-intent' | 'unmodeled-screen' | 'guard-refusal'; readonly detail: string };
export type Hold =
  | { readonly kind: 'user'; readonly question: string }
  | { readonly kind: 'shared'; readonly reason: string; readonly target: string };
export type Repair = {
  readonly cause: 'review' | 'claims' | 'visual' | 'acceptance' | 'cap' | 'reinstruction';
  readonly from: string;
  readonly detail: readonly string[];
  readonly restartHead?: string;
};
export type TaskFacts = {
  readonly bead: string;
  readonly gen: number;
  readonly mode: Mode;
  readonly now: number;
  readonly ready?: boolean;
  readonly slot?: boolean;
  readonly claimed?: boolean;
  readonly assignee?: string;
  readonly definition?: Definition;
  readonly worktree?: string;
  readonly dispatched?: boolean;
  /** Explicit false confirms that needs-user metadata was read and is absent. */
  readonly needsUser?: boolean;
  readonly hold?: Hold;
  readonly unknown?: UnknownEffect;
  readonly userAnswer?: { readonly question: string; readonly text: string; readonly acknowledged: boolean };
  /** Most recent first, after the current dispatch/repair, pinned to their recorded generation. */
  readonly reports?: readonly Report[];
  readonly localHead?: string;
  /** Head-pinned publication instruction already sent. */
  readonly publication?: HeadEvidence;
  readonly review?: ReviewFacts;
  /** Fully applied records in application order; unique by request. */
  readonly reviewDispositions?: readonly AppliedReviewDispositions[];
  readonly lastGoodHead?: string;
  readonly localCap?: number;
  readonly botCap?: number;
  /** A repair ordered in this generation, pending its next authoritative worker report. */
  readonly repair?: HeadEvidence & { readonly plan: Repair; readonly sent: boolean };
  readonly prs?: readonly PrFacts[];
  readonly candidates?: readonly { readonly url: string; readonly number: number; readonly target: string; readonly observed: PrObservation }[];
  readonly abandonApplied?: readonly RequestId<'abandon'>[];
  readonly prerequisites?: readonly PrPrerequisite[];
  readonly dependents?: readonly string[];
  readonly dropped?: boolean;
  readonly settled?: { readonly gen: number; readonly result: Settlement };
  readonly closed?: boolean;
  readonly reaped?: { readonly gen: number; readonly kind: 'full' | 'keep-agent' };
  /** Event=note request IDs plus their semantic scopes. Within a kind/gen, n is never reused. */
  readonly issued?: readonly RequestIdentity[];
  readonly decisions?: readonly Decision[];
};

export type RequestFactsByKind = {
  readonly 'define-task': { readonly assignee: string };
  readonly context: { readonly assignee: string; readonly repair: Repair };
  readonly 'judge-review': { readonly head: string; readonly round: number; readonly findings: readonly ReviewFinding[]; readonly widen: 'auto' | 'ask' | 'none'; readonly pr?: string; readonly fallbackPr?: string };
  readonly 'claims-audit': AuditScope;
  readonly 'visual-check': { readonly head: string };
  readonly accept: { readonly delivery: Delivery };
  readonly 'cap-decision': { readonly cap: 'local' | 'bot'; readonly head: string; readonly nRounds: number; readonly mode: Mode; readonly lastGood?: string; readonly pr?: string };
  readonly abandon: { readonly prs: readonly string[]; readonly dependents: readonly string[] };
  readonly answer: { readonly question: string; readonly text: string };
  readonly 'unknown-state': UnknownEffect;
  readonly brief: { readonly waiting: string };
};
export type RequestKind = keyof RequestFactsByKind;
export type RequestId<K extends RequestKind = RequestKind> = `${string}:${K}:${number}:${number}`;
export type RequestIdentity<K extends RequestKind = RequestKind> = {
  readonly id: RequestId<K>;
  readonly bead: string;
  readonly kind: K;
  readonly gen: number;
  readonly n: number;
  /** Canonical semantic evidence key; keep with note/decision normalization. */
  readonly scope: string;
};
export type AnswerByKind = {
  readonly 'define-task': Definition;
  readonly context: { readonly action: 'keep' | 'compact' | 'handoff' | 'new'; readonly instruction: string };
  readonly 'judge-review': { readonly findings: readonly FindingDecision[]; readonly outcome: 'clean' | 'fix' | 'widen' };
  readonly 'claims-audit': { readonly outcome: 'clear' } | { readonly outcome: 'open'; readonly claims: readonly string[] };
  readonly 'visual-check': { readonly outcome: 'match' } | { readonly outcome: 'differences'; readonly differences: readonly string[] };
  readonly accept: { readonly outcome: 'accepted' } | { readonly outcome: 'rejected'; readonly reasons: readonly string[] };
  readonly 'cap-decision': { readonly action: 'restart' | 'hold' | 'extend' | 'proceed' };
  readonly abandon: { readonly dependents: readonly { readonly bead: string; readonly action: 'drop' | 'keep' | 'replan' }[] };
  readonly answer: { readonly outcome: 'acknowledged' };
};
export type Decision = { [K in keyof AnswerByKind]: RequestIdentity<K> & { readonly by: 'user' | 'orchestrator'; readonly answer: AnswerByKind[K] } }[keyof AnswerByKind];
export type AnswerSchema = {
  readonly type: 'object' | 'array' | 'string' | 'boolean';
  readonly properties?: Readonly<Record<string, AnswerSchema>>;
  readonly required?: readonly string[];
  readonly enum?: readonly string[];
  readonly items?: AnswerSchema;
  readonly oneOf?: readonly AnswerSchema[];
};
export type Request<K extends RequestKind> = RequestIdentity<K> & {
  readonly facts: RequestFactsByKind[K];
  readonly answerSchema: AnswerSchemaByKind[K];
};
export type AnswerSchemaByKind = { [K in RequestKind]: K extends keyof AnswerByKind ? AnswerSchema : null };
export type JudgmentRequest = { [K in RequestKind]: Request<K> }[RequestKind];
export type ReleasedPr = { readonly url: string; readonly mergeSha: string; readonly deployed: boolean };
export type PrDelivery = { readonly kind: 'prs'; readonly released: readonly [ReleasedPr, ...ReleasedPr[]]; readonly abandoned: readonly string[] };
export type Delivery = { readonly kind: 'non-merge'; readonly head: string; readonly report: string } | PrDelivery;
export type AuditScope =
  | { readonly stage: 'publish'; readonly head: string }
  | { readonly stage: 'merge'; readonly head: string; readonly pr: string }
  | { readonly stage: 'final'; readonly delivery: PrDelivery };

export type PrPhase = 'open' | 'bot-rounds' | 'cap-decision' | 'merging' | 'verified' | 'merged' | 'releasing' | 'released' | 'superseded' | 'abandoned';
export type PrState = {
  readonly phase: PrPhase;
  readonly facts: PrFacts;
  readonly bot?: BotRound;
  readonly rounds: number;
  readonly hold?: Hold;
};
export type Phase =
  | 'queued' | 'preparing' | 'defining' | 'provisioning' | 'starting' | 'working'
  | 'reviewing' | 'judging' | 'repairing' | 'claims-audit' | 'publishing' | 'delivering'
  | 'accepting' | 'abandoning' | 'settled' | 'closed' | 'reaped' | 'held' | 'unknown-state';
export type TaskState = {
  readonly phase: Phase;
  readonly gen: number;
  readonly facts: TaskFacts;
  readonly prs: readonly PrState[];
  readonly step: TaskStep;
};
export type PrAggregate =
  | { readonly kind: 'pending' }
  | { readonly kind: 'abandoned'; readonly prs: readonly string[] }
  | { readonly kind: 'released' | 'mixed'; readonly delivery: PrDelivery };
export type DerivedFacts = {
  readonly facts: TaskFacts;
  readonly prs: readonly PrState[];
  readonly aggregate: PrAggregate;
  readonly reports: readonly Report[];
};
export type TaskStep =
  | { readonly kind: 'wait'; readonly reason: string }
  | { readonly kind: 'effect'; readonly effect: EffectBody }
  | { readonly kind: 'request'; readonly request: JudgmentRequest };
export type EffectBody =
  | { readonly kind: 'prepare' }
  | { readonly kind: 'record-definition'; readonly definition: Definition }
  | { readonly kind: 'provision'; readonly definition: Definition }
  | { readonly kind: 'start'; readonly assignee: string; readonly worktree: string }
  | { readonly kind: 'review'; readonly head: string; readonly round: number; readonly base?: string; readonly pr?: string; readonly fallbackPr?: string }
  | ({ readonly kind: 'apply-review-dispositions'; readonly head: string } & AppliedReviewDispositions)
  | { readonly kind: 'order-repair'; readonly head: string; readonly repair: Repair; readonly nextGen: number }
  | { readonly kind: 'record-reviewed'; readonly pr: string; readonly head: string }
  | { readonly kind: 'record-fallback'; readonly pr: string; readonly head: string }
  | { readonly kind: 'send-repair'; readonly repair: Repair; readonly context: AnswerByKind['context'] }
  | { readonly kind: 'publish'; readonly head: string; readonly listInPrBody?: readonly ListedReviewFinding[] }
  | { readonly kind: 'track-pr'; readonly pr: string; readonly number: number; readonly target: string; readonly head: string; readonly replaces?: string }
  | { readonly kind: 'review-changed-head'; readonly nextGen: number; readonly changes: readonly { readonly pr: string; readonly head: string; readonly previous: string }[] }
  | { readonly kind: 'start-bot-round'; readonly pr: string; readonly head: string; readonly incremental: boolean }
  | { readonly kind: 'record-ready'; readonly pr: string; readonly head: string; readonly after: 'bot' | 'fallback' }
  | { readonly kind: 'merge'; readonly pr: string; readonly head: string }
  | { readonly kind: 'record-dequeued'; readonly pr: string; readonly head: string }
  | { readonly kind: 'record-merged'; readonly pr: string; readonly head: string; readonly mergeSha: string; readonly mergedAt: number }
  | { readonly kind: 'record-released'; readonly pr: string; readonly mergeSha: string; readonly deployed: boolean }
  | { readonly kind: 'hold-user'; readonly reason: 'unexpected-merge-head' | 'infra-plan' | 'cap'; readonly detail: string }
  | { readonly kind: 'hold-shared'; readonly reason: string; readonly target: string }
  | { readonly kind: 'apply-abandon'; readonly request: RequestId<'abandon'>; readonly disposition: AnswerByKind['abandon'] }
  | { readonly kind: 'acknowledge'; readonly question: string }
  | { readonly kind: 'settle'; readonly result: Settlement }
  | { readonly kind: 'close' }
  | { readonly kind: 'reap'; readonly plan: ReapPlan | { readonly kind: 'keep-agent' } };
export type Effect = EffectBody & { readonly bead: string; readonly gen: number };
export type Transition = {
  readonly effects: readonly Effect[];
  readonly request?: JudgmentRequest;
  readonly waiting?: string;
};
