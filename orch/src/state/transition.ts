import { evaluateGates, evaluateRelease, matchesPrHead } from './gates.ts';
import type {
  AnswerSchema, AnswerSchemaByKind, AuditScope, Decision, Definition, Delivery, DerivedFacts, EffectBody, HeadEvidence,
  JudgmentRequest, ListedReviewFinding, Phase, PrState, Repair, Request, RequestFactsByKind, RequestId, RequestIdentity,
  RequestKind, ReviewDisposition, ReviewFacts, TaskFacts, TaskState, Transition,
} from './types.ts';

const object = (properties: Readonly<Record<string, AnswerSchema>>): AnswerSchema => ({ type: 'object', properties, required: Object.keys(properties) });
const choice = (...values: readonly string[]): AnswerSchema => ({ type: 'string', enum: values });
const array = (items: AnswerSchema): AnswerSchema => ({ type: 'array', items });
const variants = (...schemas: readonly AnswerSchema[]): AnswerSchema => ({ type: 'object', oneOf: schemas });
const text = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const finding = { id: text } as const;
const schemas: AnswerSchemaByKind = {
  'define-task': object({
    objective: text, acceptance: array(text), design: text, broadRun: text, base: text, resetToOrigin: bool, visual: bool,
    landing: variants(
      object({ kind: choice('merge'), target: text }),
      object({ kind: choice('non-merge'), reap: variants(object({ kind: choice('full', 'keep-remote') }), object({ kind: choice('ported'), checkout: text })) }),
    ),
  }),
  context: object({ action: choice('keep', 'compact', 'handoff', 'new'), instruction: text }),
  'judge-review': object({
    outcome: choice('clean', 'fix', 'widen'),
    findings: array(variants(
      object({ ...finding, action: choice('fix', 'list-in-pr-body') }),
      object({ ...finding, action: choice('drop'), reason: text }),
      object({ ...finding, action: choice('follow-up'), title: text }),
    )),
  }),
  'claims-audit': variants(object({ outcome: choice('clear') }), object({ outcome: choice('open'), claims: array(text) })),
  'visual-check': variants(object({ outcome: choice('match') }), object({ outcome: choice('differences'), differences: array(text) })),
  accept: variants(object({ outcome: choice('accepted') }), object({ outcome: choice('rejected'), reasons: array(text) })),
  'cap-decision': object({ action: choice('restart', 'hold', 'extend', 'proceed') }),
  abandon: object({ dependents: array(object({ bead: text, action: choice('drop', 'keep', 'replan') })) }),
  answer: object({ outcome: choice('acknowledged') }),
  'unknown-state': null,
  brief: null,
};

export function requestId<K extends RequestKind>(identity: Pick<RequestIdentity<K>, 'bead' | 'kind' | 'gen' | 'n'>): RequestId<K> {
  return `${identity.bead}:${identity.kind}:${identity.gen}:${identity.n}`;
}

/** Normalize scope together with the note; matching an ID alone cannot establish current evidence. */
export function matchesDecision(request: JudgmentRequest, decision: Decision, recorded: readonly Decision[] = []): boolean {
  return decision.id === request.id && decision.bead === request.bead && decision.kind === request.kind
    && decision.gen === request.gen && decision.n === request.n && decision.scope === request.scope
    && !recorded.some(({ id }) => id === decision.id);
}

function request<K extends RequestKind>(task: TaskFacts, kind: K, facts: RequestFactsByKind[K]): Request<K> {
  const scope = JSON.stringify(facts);
  const issued = task.issued?.filter((entry) => entry.bead === task.bead && entry.kind === kind && entry.gen === task.gen && entry.id === requestId(entry)) ?? [];
  const current = issued.filter((entry) => entry.scope === scope).reduce((n, entry) => Math.max(n, entry.n), -1);
  const n = current >= 0 ? current : issued.reduce((max, entry) => Math.max(max, entry.n + 1), 0);
  const identity = { bead: task.bead, kind, gen: task.gen, n };
  return { ...identity, id: requestId(identity), scope, facts, answerSchema: schemas[kind] };
}

function decisionFor<K extends RequestKind>(task: TaskFacts, pending: JudgmentRequest & { readonly kind: K }): Extract<Decision, { readonly kind: K }> | undefined {
  if (!task.issued?.some(({ id, scope }) => id === pending.id && scope === pending.scope)) return;
  return task.decisions?.find((candidate): candidate is Extract<Decision, { readonly kind: K }> => matchesDecision(pending, candidate));
}

type Plan = Pick<TaskState, 'phase' | 'step'>;
const wait = (phase: Phase, reason: string): Plan => ({ phase, step: { kind: 'wait', reason } });
const effect = (phase: Phase, body: EffectBody): Plan => ({ phase, step: { kind: 'effect', effect: body } });
const ask = (phase: Phase, question: JudgmentRequest): Plan => ({ phase, step: { kind: 'request', request: question } });
const settle = (result: 'succeeded' | 'abandoned'): Plan => effect('settled', { kind: 'settle', result });

function orderRepair(task: TaskFacts, head: string, plan: Repair): Plan {
  return effect('repairing', { kind: 'order-repair', head, repair: plan, nextGen: task.gen + Number(task.closed === true) });
}

function audit(task: TaskFacts, scope: AuditScope) {
  const pending = request(task, 'claims-audit', scope);
  return { pending, answer: decisionFor(task, pending)?.answer };
}

function reviewDone(review: ReviewFacts): review is Extract<ReviewFacts, { status: 'done' }> {
  return review.status === 'done' && review.report.kind === 'done' && review.report.actor === review.assignee
    && review.report.head === review.head && review.report.gen === review.gen;
}

function capPlan(task: TaskFacts, facts: RequestFactsByKind['cap-decision'], next: { readonly extend: Plan; readonly proceed: Plan }): Plan {
  const pending = request(task, 'cap-decision', facts);
  const byAuto = task.mode === 'auto';
  const allowed = byAuto ? (facts.lastGood ? ['restart', 'hold'] : ['hold']) : ['extend', 'proceed', 'hold'];
  const answer = decisionFor(task, pending);
  if (!answer || (!byAuto && answer.by !== 'user') || !allowed.includes(answer.answer.action)) {
    return ask('held', { ...pending, answerSchema: object({ action: choice(...allowed) }) });
  }
  if (answer.answer.action === 'extend') return next.extend;
  if (answer.answer.action === 'proceed') return next.proceed;
  if (answer.answer.action === 'restart' && facts.lastGood) {
    return orderRepair(task, facts.head, { cause: 'cap', from: facts.head, detail: [], restartHead: facts.lastGood });
  }
  return effect('held', { kind: 'hold-user', reason: 'cap', detail: `${facts.cap}:${facts.head}` });
}

type ReviewTarget =
  | { readonly kind: 'local'; readonly head: string; readonly report: string; readonly definition: Definition }
  | { readonly kind: 'pr' | 'fallback'; readonly entry: PrState };

function afterReview(task: TaskFacts, target: ReviewTarget): Plan {
  if (target.kind !== 'local') {
    const { url: pr, head } = target.entry.facts;
    return target.kind === 'pr' ? effect('reviewing', { kind: 'record-reviewed', pr, head })
      : effect('delivering', { kind: 'record-fallback', pr, head });
  }
  const { head, report, definition } = target;
  if (definition.landing.kind === 'non-merge') return planAcceptance(task, { kind: 'non-merge', head, report });
  if (definition.visual) {
    const pending = request(task, 'visual-check', { head });
    const answer = decisionFor(task, pending)?.answer;
    if (!answer) return ask('publishing', pending);
    if (answer.outcome === 'differences') return orderRepair(task, head, { cause: 'visual', from: head, detail: answer.differences });
  }
  const { pending, answer } = audit(task, { stage: 'publish', head });
  if (!answer) return ask('claims-audit', pending);
  if (answer.outcome === 'open') return orderRepair(task, head, { cause: 'claims', from: head, detail: answer.claims });
  if (task.publication?.head === head && task.publication.gen === task.gen) return wait('publishing', 'publish-report');
  if (task.slot !== true) return wait('publishing', 'slot');
  const listInPrBody = (task.reviewDispositions ?? []).flatMap(({ pr, dispositions }) =>
    pr === undefined ? dispositions.filter((finding): finding is ListedReviewFinding => finding.action === 'list-in-pr-body') : []);
  return effect('publishing', { kind: 'publish', head, ...(listInPrBody.length && { listInPrBody }) });
}

function judgeReview(task: TaskFacts, review: ReviewFacts, target: ReviewTarget): Plan {
  const { head, round } = review;
  if (!reviewDone(review)) {
    return wait('reviewing', target.kind === 'fallback' ? `fallback:${target.entry.facts.url}:${head}` : `review:${head}:${round}`);
  }
  const pending = request(task, 'judge-review', {
    head, round, findings: review.findings, widen: task.mode === 'auto' ? 'auto' : task.mode === 'watch' ? 'ask' : 'none',
    ...(target.kind === 'pr' ? { pr: target.entry.facts.url } : target.kind === 'fallback' ? { fallbackPr: target.entry.facts.url } : {}),
  });
  const decision = decisionFor(task, pending);
  const findings = decision?.answer.findings;
  if (!findings || findings.length !== review.findings.length ||
    !review.findings.every(({ id }) => findings.filter((finding) => finding.id === id).length === 1)) return ask('judging', pending);
  if (decision.answer.outcome === 'widen' && task.mode !== 'auto' && decision.by !== 'user') return ask('judging', pending);
  if (!task.reviewDispositions?.some(({ request }) => request === pending.id)) {
    const evidenceById = new Map(review.findings.map(({ id, evidence }) => [id, evidence]));
    const dispositions = findings.flatMap<ReviewDisposition>((finding) => {
      const evidence = evidenceById.get(finding.id);
      if (evidence === undefined) return [];
      if (finding.action === 'follow-up') return [{ ...finding, evidence }];
      return finding.action === 'list-in-pr-body' ? [{ id: finding.id, action: finding.action, evidence }] : [];
    });
    if (dispositions.length) return effect('judging', { kind: 'apply-review-dispositions', request: pending.id, head, dispositions,
      ...(target.kind !== 'local' && { pr: target.entry.facts.url }) });
  }
  const fixes = findings.filter(({ action }) => action === 'fix').map(({ id }) => id);
  if (decision.answer.outcome !== 'clean' || fixes.length) {
    return orderRepair(task, head, { cause: 'review', from: head, detail: fixes });
  }
  return afterReview(task, target);
}

function planReview(task: TaskFacts, target: ReviewTarget): Plan {
  if (target.kind !== 'local') {
    const { facts: pr, rounds } = target.entry;
    const fallback = target.kind === 'fallback';
    const review = fallback ? pr.fallbackReview : pr.review;
    if (review && matchesPrHead(pr, task.gen, review)) return judgeReview(task, review, target);
    if (task.slot !== true) return wait(fallback ? 'delivering' : 'reviewing', 'slot');
    return fallback ? effect('delivering', { kind: 'review', head: pr.head, round: rounds || 1, fallbackPr: pr.url })
      : effect('reviewing', { kind: 'review', head: pr.head, round: 1, pr: pr.url, ...(pr.reviewBase && { base: pr.reviewBase }) });
  }
  const { head } = target;
  const review = task.review?.gen === task.gen ? task.review : undefined;
  if (review?.head === head) return judgeReview(task, review, target);
  const base = review?.head;
  const lastGood = task.lastGoodHead;
  const round = (review?.round ?? 0) + 1;
  const start = task.slot === true
    ? effect('reviewing', { kind: 'review', head, round, ...(base && { base }) }) : wait('reviewing', 'slot');
  return round > (task.localCap ?? 2)
    ? capPlan(task, { cap: 'local', head, nRounds: round - 1, mode: task.mode, ...(lastGood && { lastGood }) }, { extend: start, proceed: afterReview(task, target) })
    : start;
}

function planAcceptance(task: TaskFacts, delivery: Delivery): Plan {
  const pending = request(task, 'accept', { delivery });
  const answer = decisionFor(task, pending)?.answer;
  if (!answer) return ask('accepting', pending);
  if (answer.outcome === 'accepted') return settle('succeeded');
  const head = delivery.kind === 'non-merge' ? delivery.head : task.localHead ?? delivery.released[0].mergeSha;
  return orderRepair(task, head, { cause: 'acceptance', from: head, detail: answer.reasons });
}

function planAbandon(task: TaskFacts, prs: readonly string[]): Plan {
  if (!task.dependents) return wait('abandoning', 'dependent-snapshot');
  const prior = task.decisions?.filter((decision): decision is Extract<Decision, { readonly kind: 'abandon' }> => decision.kind === 'abandon' && decision.by === 'user' && decision.gen === task.gen &&
    task.issued?.some(({ id, scope }) => id === decision.id && scope === decision.scope) === true) ?? [];
  const applied = new Set((task.abandonApplied ?? []));
  const covered = new Set(prior.filter(({ id }) => applied.has(id)).flatMap(({ answer }) => answer.dependents.map(({ bead }) => bead)));
  const outstanding = task.dependents.filter((bead) => !covered.has(bead));
  if (outstanding.length === 0) return settle('abandoned');
  const partial = prior.find(({ id, answer }) => !applied.has(id) && answer.dependents.some(({ bead }) => outstanding.includes(bead)));
  if (partial) return effect('abandoning', { kind: 'apply-abandon', request: partial.id, disposition: partial.answer });
  return ask('abandoning', request(task, 'abandon', { prs, dependents: [...outstanding].sort() }));
}

function planTerminalPr(task: TaskFacts, entry: PrState): Plan | undefined {
  const { facts: pr, hold, phase } = entry;
  if (phase === 'merged' && !pr.merged && pr.observed?.status === 'merged' && pr.observed.onTarget === true) {
    const { head, mergeSha, mergedAt } = pr.observed;
    return effect('delivering', { kind: 'record-merged', pr: pr.url, head, mergeSha, mergedAt });
  }
  if (hold?.kind === 'user') return effect('held', { kind: 'hold-user', reason: 'unexpected-merge-head', detail: hold.question });
  if (hold?.kind === 'shared') return effect('held', { kind: 'hold-shared', reason: hold.reason, target: hold.target });
  if (phase === 'releasing' && pr.merged) {
    const release = evaluateRelease(pr, task.now);
    if (release.kind === 'released') return effect('delivering', { kind: 'record-released', pr: pr.url, mergeSha: pr.merged.mergeSha, deployed: release.deployed });
  }
}

function planPr(task: TaskFacts, entry: PrState): Plan | undefined {
  const { facts: pr, bot, rounds, phase } = entry;
  const { head, observed, reviewed } = pr;
  if (observed?.status !== 'open' || head !== observed.head) return;
  if (phase === 'merging') return observed.queued === false
    ? effect('delivering', { kind: 'record-dequeued', pr: pr.url, head })
    : undefined;
  if (task.mode === 'dispatch' || phase === 'verified' || task.definition?.landing.kind !== 'merge' || task.definition.landing.target !== pr.target) return;
  if (!matchesPrHead(pr, task.gen, reviewed)) return planReview(task, { kind: 'pr', entry });
  const startRound = effect('delivering', { kind: 'start-bot-round', pr: pr.url, head, incremental: rounds > 0 });
  if (phase === 'cap-decision') {
    const lastGood = pr.bots?.findLast((round) => round.status === 'reviewed' || round.status === 'fallback-reviewed')?.head;
    return capPlan(task, { cap: 'bot', head, nRounds: rounds, mode: task.mode, ...(lastGood && { lastGood }), pr: pr.url }, {
      extend: startRound, proceed: planReview(task, { kind: 'fallback', entry }),
    });
  }
  if (!bot) return startRound;
  switch (bot.status) {
    case 'pending': return;
    case 'no-bot-reviewed': return planReview(task, { kind: 'fallback', entry });
    case 'repair-required': return orderRepair(task, head, { cause: 'review', from: head, detail: bot.findings });
    case 'reviewed':
    case 'fallback-reviewed': break;
    default: {
      const exhaustive: never = bot;
      return exhaustive;
    }
  }
  const failures = evaluateGates({ ...task, pr });
  if (failures.includes('G4') && !failures.some((gate) => gate === 'G3' || gate === 'G5' || gate === 'G6' || gate === 'G7' || gate === 'G8')) {
    return effect('delivering', { kind: 'record-ready', pr: pr.url, head, after: bot.status === 'reviewed' ? 'bot' : 'fallback' });
  }
  if (task.mode !== 'auto' || failures.some((gate) => gate !== 'G1' && gate !== 'G10')) return;
  if (failures.includes('G10')) return effect('held', { kind: 'hold-user', reason: 'infra-plan', detail: `${pr.url}:${head}` });
  const { pending, answer } = audit(task, { stage: 'merge', head, pr: pr.url });
  if (!answer) return ask('claims-audit', pending);
  if (answer.outcome === 'open') return orderRepair(task, head, { cause: 'claims', from: head, detail: answer.claims });
  const claims: HeadEvidence = { gen: pending.gen, head: pending.facts.stage === 'merge' ? pending.facts.head : '' };
  return evaluateGates({ ...task, pr, claims }).length === 0 ? effect('delivering', { kind: 'merge', pr: pr.url, head }) : undefined;
}

function planDelivery({ facts: task, prs, aggregate }: DerivedFacts): Plan {
  if (aggregate.kind === 'abandoned') return planAbandon(task, aggregate.prs);
  if (aggregate.kind !== 'pending') {
    const { delivery } = aggregate;
    if (task.mode === 'auto') {
      const { pending, answer } = audit(task, { stage: 'final', delivery });
      if (!answer) return ask('claims-audit', pending);
      if (answer.outcome === 'open') {
        const head = task.localHead ?? delivery.released[0].mergeSha;
        return orderRepair(task, head, { cause: 'claims', from: head, detail: answer.claims });
      }
      return settle('succeeded');
    }
    return task.mode === 'watch' || aggregate.kind === 'mixed' ? planAcceptance(task, delivery) : settle('succeeded');
  }
  let judgment: Plan | undefined;
  for (const entry of prs) {
    const plan = planPr(task, entry);
    if (plan?.step.kind === 'effect') return plan;
    judgment ??= plan;
  }
  return judgment ?? wait('delivering', 'pr-observations');
}

function planSettlement(task: TaskFacts, result: NonNullable<TaskFacts['settled']>['result']): Plan {
  const terminal = result === 'succeeded' || result === 'abandoned';
  if (terminal && task.closed !== true) return effect('settled', { kind: 'close' });
  if (task.reaped?.gen === task.gen && task.reaped.kind === (terminal ? 'full' : 'keep-agent')) return wait('reaped', 'complete');
  if (!terminal) return effect('settled', { kind: 'reap', plan: { kind: 'keep-agent' } });
  const landing = task.definition?.landing;
  return effect('closed', { kind: 'reap', plan: landing?.kind === 'non-merge' ? landing.reap : { kind: 'full' } });
}

/** Internal plan for the normalized task. The executor must re-observe after each effect. */
export function planTask(input: DerivedFacts): Plan {
  const { facts: task, reports } = input;
  const localOnly = task.definition?.landing.kind === 'non-merge';
  const prs = localOnly ? [] : input.prs;
  const report = reports[0];
  if (task.unknown) return ask('unknown-state', request(task, 'unknown-state', task.unknown));
  const user = task.userAnswer;
  if (user && !user.acknowledged) {
    const pending = request(task, 'answer', { question: user.question, text: user.text });
    return decisionFor(task, pending) ? effect('held', { kind: 'acknowledge', question: user.question }) : ask('held', pending);
  }
  // Authoritative merge readback needs recording even during a hold, so the reservation survives.
  for (const entry of prs) {
    const pr = entry.facts;
    if (!pr.merged && pr.observed?.status === 'merged' && pr.observed.onTarget === true) {
      const merged = planTerminalPr(task, entry);
      if (merged) return merged;
    }
  }
  if (task.hold || task.needsUser === true) return wait('held', task.hold?.kind === 'shared' ? task.hold.reason : 'needs-user');
  for (const entry of prs) {
    if (entry.hold) return planTerminalPr(task, entry) ?? wait('held', 'release-fence');
  }
  for (const entry of prs) {
    const terminal = planTerminalPr(task, entry);
    if (terminal) return terminal;
  }
  const repair = task.repair?.gen === task.gen ? task.repair : undefined;
  if (repair && (!repair.sent || !report)) {
    if (repair.sent || task.slot !== true) return wait('repairing', repair.sent ? 'worker-report' : 'slot');
    if (!task.assignee) return wait('repairing', 'assignee');
    const pending = request(task, 'context', { assignee: task.assignee, repair: repair.plan });
    const decision = decisionFor(task, pending);
    return decision ? effect('repairing', { kind: 'send-repair', repair: repair.plan, context: decision.answer }) : ask('repairing', pending);
  }
  if (task.settled?.gen === task.gen) return planSettlement(task, task.settled.result);
  if (task.dropped) return planAbandon(task, prs.map(({ facts }) => facts.url));
  if (!task.claimed) return task.ready === true && task.slot === true ? effect('preparing', { kind: 'prepare' }) : wait('queued', 'ready-and-slot');
  if (!task.assignee) return wait('preparing', 'assignee');
  if (!task.definition) {
    const pending = request(task, 'define-task', { assignee: task.assignee });
    const decision = decisionFor(task, pending);
    return decision ? effect('defining', { kind: 'record-definition', definition: decision.answer }) : ask('defining', pending);
  }
  if (!task.worktree) return effect('provisioning', { kind: 'provision', definition: task.definition });
  if (!task.dispatched) return task.slot === true
    ? effect('starting', { kind: 'start', assignee: task.assignee, worktree: task.worktree }) : wait('starting', 'slot');

  const changes = prs.flatMap(({ facts: pr, phase }) =>
    pr.observed?.status === 'open' && pr.observed.head !== pr.head && (phase !== 'merging' || pr.observed.queued === false)
      ? [{ pr: pr.url, head: pr.observed.head, previous: pr.head }] : []);
  if (changes.length) return effect('reviewing', { kind: 'review-changed-head', nextGen: task.gen + 1, changes });

  const knownPrs = new Set(prs.map(({ facts }) => facts.url));
  let pendingPr = false;
  for (const candidateReport of localOnly ? [] : reports) {
    if (candidateReport.kind !== 'pr-opened' || knownPrs.has(candidateReport.pr)) continue;
    knownPrs.add(candidateReport.pr); // Only the latest report for a newly asserted PR.
    const replaces = candidateReport.replaces;
    if (replaces !== undefined && (replaces === candidateReport.pr || !prs.some(({ facts }) => facts.url === replaces))) continue;
    const candidate = task.candidates?.find(({ url }) => url === candidateReport.pr);
    if (candidate && candidate.observed.status !== 'unknown' && candidate.observed.head === candidateReport.head) {
      return effect('delivering', { kind: 'track-pr', pr: candidate.url, number: candidate.number, target: candidate.target,
        head: candidateReport.head, ...(replaces && { replaces }) });
    }
    pendingPr = true;
  }
  if (pendingPr) return wait('delivering', 'unverified-pr-report');
  if (report?.kind === 'done' && task.definition.landing.kind === 'non-merge' && task.localHead === report.head) {
    return planAcceptance(task, { kind: 'non-merge', head: report.head, report: report.id });
  }
  if (report?.kind === 'ready-local' && task.localHead === report.head && !prs.some(({ facts }) => facts.head === report.head)) {
    return planReview(task, { kind: 'local', head: report.head, report: report.id, definition: task.definition });
  }
  if (prs.length) return planDelivery(input);
  return task.mode === 'dispatch'
    ? ask('working', request(task, 'brief', { waiting: 'worker-report' })) : wait('working', 'worker-report');
}

export function transition({ facts, gen, step }: TaskState): Transition {
  switch (step.kind) {
    case 'effect': return { effects: [{ ...step.effect, bead: facts.bead, gen }] };
    case 'request': return { effects: [], request: step.request };
    case 'wait': return { effects: [], waiting: step.reason };
    default: {
      const exhaustive: never = step;
      return exhaustive;
    }
  }
}
