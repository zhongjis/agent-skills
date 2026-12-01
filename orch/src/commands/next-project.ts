import { bd } from '../adapters/bd.ts';
import { CommandError, run } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import type { AppliedReviewDispositions, BotRound, Decision, Definition, Hold, PrFacts, PrObservation, Repair, Report, RequestIdentity, ReviewDisposition, Settlement, TaskFacts } from '../state/types.ts';
import { maybeTerminal, object, str, strings } from './agent-data.ts';
import { definitionOf, parseAnswer, requestIdentity } from './next-answer.ts';
import { forGeneration, generation, orchestrator, prerequisites, reportPrs, taskMode } from './next-data.ts';
import type { History, NextSession, NextTask, TrackedPr } from './next-data.ts';
import { decisionFor } from './next-record.ts';
import { assertPrTarget, authorizedTarget, inspectRelease, inspectReservation, inspectTarget, PrObservationMismatch, readAuthorizedPr, verifyOnTarget } from './next-pr.ts';
import type { AuthorizedTarget, PrContext, PrSnapshot, TargetCache } from './next-pr.ts';
import type { ReleaseCache } from './next-pr-actions.ts';
import { listReviews } from './next-review.ts';

function decoded(value: unknown): unknown { return typeof value === 'string' && value.startsWith('{') ? JSON.parse(value) : value; }

function savedDefinition(task: NextTask): Definition | undefined {
  const { bead } = task;
  const fields = decoded(bead.metadata['orch_definition']);
  const broadLine = /^\s*(?:[-*]\s*)?Broad run:\s*(.+)$/mi;
  if (!object(fields)) return;
  return definitionOf({ objective: bead.description || bead.title, design: bead.design,
    acceptance: bead.acceptance.split('\n').filter((line) => line.trim() && !broadLine.test(line)), broadRun: broadLine.exec(bead.acceptance)?.[1]?.trim(), ...fields });
}

function report(task: NextTask, gen: number, event: History[number]): Report | undefined {
  if (event.name !== 'report' || !task.bead.assignee || event.comment.author !== task.bead.assignee) return;
  const kind = event.fields.get('kind');
  const head = event.fields.get('head');
  if (!head || !/^[a-f0-9]{7,40}$/.test(head)) return;
  const base = { gen, head, actor: task.bead.assignee, body: event.body, id: event.comment.id };
  if (kind === 'pr-opened') {
    const pr = event.fields.get('pr'), replaces = event.fields.get('replaces');
    if (pr) return { ...base, kind, pr, ...(replaces ? { replaces } : {}) };
  } else if (kind === 'ready-local' || kind === 'pushed' || kind === 'blocked' || kind === 'done') return { ...base, kind };
}

export function judgments(events: History, bead: string) {
  const issued: RequestIdentity[] = [];
  const decisions: Decision[] = [];
  for (const event of events) {
    if (!orchestrator(event) || (event.name !== 'note' && event.name !== 'blocked') || event.fields.get('format') !== 'orch-judgment') continue;
    const identity = requestIdentity(JSON.parse(event.body));
    if (!identity || identity.bead !== bead || event.fields.get('request') !== identity.id) continue;
    issued.push(identity);
    const answer = decisionFor(events, identity.id);
    const by = answer?.fields.get('by');
    if (answer && (by === 'user' || by === 'orchestrator')) decisions.push(parseAnswer(identity, answer.fields.get('a') ?? '', by));
  }
  return { issued, decisions };
}

function repairOf(events: History, gen: number): TaskFacts['repair'] {
  const event = events.findLast((item) => orchestrator(item) && item.name === 'note' && item.fields.get('phase') === 'repair');
  if (!event) return;
  const raw: unknown = JSON.parse(event.body);
  const head = event.fields.get('head');
  if (!head || !object(raw)) throw new CommandError('invalid repair event');
  const { cause, from, detail, restartHead } = raw;
  if ((cause !== 'review' && cause !== 'claims' && cause !== 'visual' && cause !== 'acceptance' && cause !== 'cap')
    || typeof from !== 'string' || !strings(detail) || (restartHead !== undefined && typeof restartHead !== 'string')) throw new CommandError('invalid repair plan');
  const plan: Repair = { cause, from, detail, ...(restartHead === undefined ? {} : { restartHead }) };
  const sent = events.some((item) => orchestrator(item) && item.name === 'note' && item.fields.get('repair-sent') === event.fields.get('repair-id'));
  return { gen, head, plan, sent };
}

export function publicationTarget(session: NextSession, task: NextTask): Promise<AuthorizedTarget> {
  const definition = savedDefinition(task);
  const source = str(task.bead.metadata['repo']) || str(session.epic.metadata['repo']);
  if (definition?.landing.kind !== 'merge' || !source) throw new CommandError(`no authorized PR target on ${task.bead.id}`, 2);
  return authorizedTarget(source, definition.landing.target);
}

export async function prContext(session: NextSession, task: NextTask, entry: TrackedPr, authority?: AuthorizedTarget): Promise<PrContext> {
  const target = authority ?? await publicationTarget(session, task);
  const cwd = str(task.bead.metadata['worktree']) || target.source;
  return { ...target, url: entry.url, bead: task.bead.id, epic: session.epic.id, session: session.owner, cwd, head: entry.head };
}

async function noBotActivity(pr: PrSnapshot, entry: TrackedPr): Promise<boolean> {
  const helper = process.env['ORCH_BOT_ACTIVE'];
  if (!helper || !pr.windowStarted) return false;
  try {
    await run(helper, [String(entry.number), '--repo', pr.repo, '--since', new Date(pr.windowStarted * 1000).toISOString()]);
    return false;
  } catch (error) {
    if (error instanceof CommandError && error.code === 1) return true;
    throw error;
  }
}

type PrInputs = { readonly task: NextTask; readonly gen: number; readonly events: History; readonly dryRun: boolean; readonly releaseCache?: ReleaseCache; readonly targetCache?: TargetCache };
export async function projectPr(input: PrInputs, entry: TrackedPr, probe: { readonly ctx: PrContext; readonly pr: PrSnapshot }) {
  const { task, gen, events, dryRun, releaseCache } = input;
  const { ctx, pr } = probe;
  assertPrTarget(ctx, pr);
  const headGen = entry.headGen ?? gen;
  const records = forGeneration(task.events, headGen).filter((event) => orchestrator(event) && event.fields.get('pr') === entry.url);
  const terminal = task.events.filter((event) => orchestrator(event) && event.fields.get('pr') === entry.url && event.fields.get('merged_sha') === pr.mergeSha);
  const savedMerge = terminal.findLast(({ name }) => name === 'merged');
  const released = terminal.findLast(({ name }) => name === 'released');
  const mergedSha = savedMerge?.fields.get('merged_sha'), mergedHead = savedMerge?.fields.get('head');
  const releasedSha = released?.fields.get('merged_sha');
  const ready = records.findLast(({ name, fields }) => name === 'ready' && fields.get('head') === entry.head && fields.get('ready-proof') === 'converged');
  const readyHash = ready?.fields.get('bot-hash');
  const after = ready?.fields.get('after');
  const convergence = records.findLast((event) => event.name === 'note' && event.fields.get('head') === entry.head &&
    event.fields.get('bot-hash') === pr.botHash &&
    (after === 'bot' ? event.fields.get('bot') === 'reviewed' : after === 'fallback' && event.fields.get('bot') === 'fallback-reviewed'));
  const readyAfterReview = ready && readyHash === pr.botHash && convergence && records.indexOf(ready) > records.indexOf(convergence);
  const reviewed = records.findLast((event) => event.name === 'note' && event.fields.get('phase') === 'reviewed' && event.fields.get('head') === entry.head);
  const mergedAt = pr.mergedAt ?? Number(savedMerge?.fields.get('merged-at') ?? 0);
  let observed: PrObservation;
  if (pr.state === 'MERGED') {
    observed = pr.mergeSha && mergedAt && await verifyOnTarget({ cwd: ctx.cwd, dryRun }, pr)
      ? { status: 'merged', head: pr.head, mergeSha: pr.mergeSha, onTarget: true, mergedAt }
      : { status: 'unknown' };
  } else if (pr.state === 'CLOSED') observed = { status: 'closed', head: pr.head };
  else observed = { status: 'open', head: pr.head, draft: pr.draft, mergeable: pr.mergeable, queued: !!pr.queue };
  const priorQueue = records.findLast(({ name, fields }) => ['merging', 'dequeued'].includes(fields.get('phase') ?? '') && name === 'note');
  const queuedHead = priorQueue?.fields.get('phase') === 'merging' ? priorQueue?.fields.get('head') : undefined;
  const bots = new Map<string, BotRound>();
  for (const event of task.events) {
    if (!orchestrator(event) || event.name !== 'note' || event.fields.get('pr') !== entry.url) continue;
    const head = event.fields.get('head'), status = event.fields.get('bot');
    if (head && (status === 'pending' || status === 'reviewed' || status === 'no-bot-reviewed' || status === 'fallback-reviewed')) bots.set(head, { head, status });
  }
  const round = bots.get(pr.head);
  const changedReady = ready !== undefined && readyHash !== pr.botHash && pr.head === entry.head;
  const pendingBot = Object.values(pr.bots).includes('pending');
  const changedAt = task.events.findLast((event) => orchestrator(event) && event.name === 'note' && event.fields.get('phase') === 'bot-revalidation' && event.fields.get('pr') === entry.url &&
    event.fields.get('head') === pr.head && event.fields.get('bot-hash') === pr.botHash);
  const revalidationDue = changedAt ? Date.parse(changedAt.comment.created_at) + 900_000 : undefined;
  const restartingWindow = changedReady && pendingBot && (revalidationDue === undefined || Date.now() < revalidationDue);
  if (restartingWindow) bots.set(pr.head, { head: pr.head, status: 'pending' });
  else if (round?.status === 'pending' || changedReady && round?.status === 'reviewed') {
    bots.set(pr.head, { head: pr.head, status: 'pending' });
    const reviewedByBot = Object.values(pr.bots).includes('done');
    if (pr.status === 'ready' || (pr.status === 'bot_timeout' && reviewedByBot)) bots.set(pr.head, { head: pr.head, status: 'reviewed' });
    else if (pr.status === 'bot_timeout' || (!reviewedByBot && pr.windowStarted && Date.now() - pr.windowStarted * 1000 >= 180_000 &&
      await noBotActivity(pr, entry))) bots.set(pr.head, { head: pr.head, status: 'no-bot-reviewed' });
    else if (pr.status === 'blocked' && (pr.checks === 'failed' || pr.mergeState === 'DIRTY' || pr.mergeState === 'BEHIND' || (pr.threads ?? 0) > 0)) {
      bots.set(pr.head, { head: pr.head, status: 'repair-required', findings: [
        ...(pr.checks === 'failed' ? ['Check failures on the exact PR head'] : []),
        ...(['DIRTY', 'BEHIND'].includes(pr.mergeState) ? [`PR merge state is ${pr.mergeState}`] : []),
        ...((pr.threads ?? 0) > 0 ? [`Resolve the ${pr.threads} open review threads after replying`] : []),
      ] });
    }
  }
  const mode = taskMode(str(task.bead.metadata['mode']));
  const viable = entry.tracked && mode !== 'dispatch' && pr.head === entry.head && !pr.draft && pr.mergeable &&
    pr.checks === 'green' && pr.approvals && pr.threads === 0 && Boolean(readyAfterReview && reviewed);
  const target = pr.state === 'OPEN' && viable ? await inspectTarget(ctx, pr, input.targetCache) : undefined;
  const reservation = target ?? (pr.state === 'OPEN' && entry.tracked ? await inspectReservation(ctx, pr) : undefined);
  const releaseStatus = !releaseCache || observed.status !== 'merged' || !savedMerge || releasedSha ? undefined
    : await inspectRelease({ cwd: ctx.cwd, dryRun, cache: releaseCache }, pr, task.bead.metadata['deploy_check']);
  const expectedRelease = mergedSha && mergedHead && mergedAt ? { head: mergedHead, mergeSha: mergedSha, mergedAt } : undefined;
  const blocker = records.findLast((event) => event.name === 'blocked' && event.fields.get('reason') === 'needs-user');
  const unexpectedMergeCleared = blocker?.fields.get('merge-sha') && events.some((event) => event.name === 'decided' && orchestrator(event)
    && event.fields.get('by') === 'user' && event.fields.get('question') === blocker.comment.id && event.fields.get('a') === 'clear');
  const infra = decoded(task.bead.metadata['infra_plan']);
  const facts: PrFacts = {
    url: entry.url, head: entry.head, number: entry.number, target: pr.branch, headGen,
    ...(entry.reviewBase ? { reviewBase: entry.reviewBase } : {}), ...(entry.replaces ? { replaces: entry.replaces } : {}), observed,
    ...(queuedHead || reservation?.own === 'queued' ? { queuedHead: queuedHead || entry.head } : {}), ...(expectedRelease ? { merged: expectedRelease } : {}),
    ...(reviewed ? { reviewed: { gen: headGen, head: entry.head } } : {}),
    ...(releasedSha ? { released: { mergeSha: releasedSha, deployed: released?.fields.get('deployed') === 'true' } } : {}),
    ...(releaseStatus === 'not-configured' ? { release: { kind: 'not-configured' } } : releaseStatus && mergedSha ? { release: {
      kind: 'workflow', mergeSha: mergedSha, result: ({ pending: 'pending', deployed: 'passed', 'not-deployed': 'skipped', held: 'failed' } as const)[releaseStatus],
    } } : {}),
    ...(readyAfterReview && (after === 'bot' || after === 'fallback') ? { ready: { gen: headGen, head: entry.head, after } } : {}),
    ...(unexpectedMergeCleared && mergedSha ? { unexpectedMergeCleared: mergedSha } : {}),
    bots: [...bots.values()],
    gates: {
      checks: { head: pr.head, results: pr.checks === 'green' ? ['passed'] : [pr.checks] },
      approvals: { head: pr.head, satisfied: pr.approvals, threadsResolved: pr.threads === 0, protectedChangesRequested: !pr.approvals },
      ...(target ? { target: { reservations: target.reserved ? ['another-pr'] : [], activeDeploy: target.busy } } : {}),
      ...(object(infra) && typeof infra['head'] === 'string' && typeof infra['destructive'] === 'boolean' ? { infra: { kind: 'plan', head: infra['head'], destructive: infra['destructive'] } }
        : task.bead.metadata['infra_required'] !== true && infra === undefined ? { infra: { kind: 'not-required' } } : {}),
    },
  };
  return { facts, entry, pr, ctx, reservation: reservation?.own, needsBotRevalidation: changedReady && pendingBot && !changedAt };
}

function appliedReviews(events: History, decisions: readonly Decision[]): readonly AppliedReviewDispositions[] {
  const result = new Map<string, AppliedReviewDispositions>();
  for (const event of events) {
    const id = event.fields.get('decision-id');
    if (!orchestrator(event) || event.name !== 'note' || event.fields.get('phase') !== 'review-dispositions' || !id) continue;
    const decision = decisions.find((item) => item.id === id && item.kind === 'judge-review');
    if (decision?.kind !== 'judge-review') continue;
    const scope = decoded(decision.scope);
    if (!object(scope) || !Array.isArray(scope['findings'])) continue;
    const evidence = new Map((scope['findings'] as readonly unknown[]).flatMap((item) => object(item) &&
      typeof item['id'] === 'string' && typeof item['evidence'] === 'string' ? [[item['id'], item['evidence']] as const] : []));
    const dispositions = decision.answer.findings.flatMap((item): readonly ReviewDisposition[] => {
      const body = evidence.get(item.id);
      if (body === undefined) return [];
      if (item.action === 'follow-up') return [{ ...item, evidence: body }];
      if (item.action === 'list-in-pr-body') return [{ id: item.id, action: item.action, evidence: body }];
      return [];
    });
    const pr = event.fields.get('pr');
    result.set(id, { request: decision.id, dispositions, ...(pr ? { pr } : {}) });
  }
  return [...result.values()];
}

function isSettlement(value: unknown): value is Settlement {
  return value === 'succeeded' || value === 'abandoned' || value === 'failed' || value === 'blocked' || value === 'uncertain';
}

export async function projectTask(input: { readonly session: NextSession; readonly task: NextTask; readonly slot: boolean; readonly dryRun: boolean; readonly releaseCache: ReleaseCache; readonly targetCache: TargetCache }) {
  const { session, task, slot, dryRun, releaseCache, targetCache } = input;
  const { bead } = task;
  const gen = generation(bead), events = forGeneration(task.events, gen), assigned = bead.assignee;
  const def = savedDefinition(task);
  const worktree = str(bead.metadata['worktree']);
  const repairSent = events.findLast((event) => orchestrator(event) && event.fields.has('repair-sent'));
  const reports = (repairSent ? events.slice(events.indexOf(repairSent) + 1) : events)
    .toReversed().flatMap((event) => { const found = report(task, gen, event); return found ? [found] : []; });
  const headToVerify = reports.find(({ kind }) => kind === 'ready-local' || kind === 'done')?.head;
  const taskLocalHead = headToVerify && worktree && bead.status !== 'closed' ? (await git(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: worktree })).trim() : undefined;
  const dispatch = task.events.findLast((event) => orchestrator(event) && event.name === 'dispatched' && event.fields.get('agent') === assigned);
  const terminal = dispatch && bead.status !== 'closed' && assigned ? await maybeTerminal(assigned) : undefined;
  const uncertain = dispatch && dispatch.fields.get('result') !== 'working' && !bead.metadata['orch_intent'];
  const unknown = uncertain ? { reason: 'guard-refusal', detail: `dispatch ${dispatch.comment.id} was not confirmed working` } as const
    : terminal?.status === 'blocked' || terminal?.status === 'error' ? { reason: 'unmodeled-screen', detail: `terminal ${terminal.name} is ${terminal.status}` } as const : undefined;
  const settled = events.findLast((event) => orchestrator(event) && event.name === 'settled')?.fields.get('result');
  const recordReaped = events.findLast((event) => orchestrator(event) && event.name === 'reaped');
  const blocked = str(bead.metadata['blocked_reason']);
  const question = events.findLast((event) => orchestrator(event) && event.name === 'blocked' && event.fields.get('reason') === 'needs-user');
  const answer = question && events.findLast((event) => orchestrator(event) && event.name === 'decided' && event.fields.get('by') === 'user' && event.fields.get('question') === question.comment.id);
  const answerText = answer?.fields.get('a');
  const shared = str(bead.metadata['orch_shared_release']);
  const hold: Hold | undefined = shared || blocked === 'shared'
    ? { kind: 'shared', reason: 'deployment release is held', target: str(bead.metadata['target']) }
    : blocked === 'needs-user' ? { kind: 'user', question: question?.comment.id ?? str(bead.metadata['blocked_question']) } : undefined;
  const dependencies = await prerequisites(bead);
  const inheritedHold = dependencies.find(({ held }) => held);
  const effectiveHold = hold ?? (inheritedHold ? { kind: 'shared', reason: `prerequisite ${inheritedHold.id} is held`, target: '' } as const : undefined);
  const entries = (bead.status === 'closed' && recordReaped) || def?.landing.kind !== 'merge' ? [] : reportPrs(bead, events);
  const authority = entries.length ? await publicationTarget(session, task) : undefined;
  const observations = await Promise.all(entries.map(async (entry) => {
    const ctx = await prContext(session, task, entry, authority);
    try {
      const pr = await readAuthorizedPr(ctx, { dryRun });
      const projection = await projectPr({ task, gen, events, dryRun, targetCache, ...(!effectiveHold ? { releaseCache } : {}) }, entry, { ctx, pr });
      return { kind: 'observed', projection } as const;
    } catch (error) {
      if (!(error instanceof PrObservationMismatch)) throw error;
      const facts: PrFacts = { url: entry.url, head: entry.head, number: entry.number, target: ctx.branch, observed: { status: 'unknown' },
        ...(entry.replaces ? { replaces: entry.replaces } : {}) };
      return { kind: 'pending', entry, facts } as const;
    }
  }));
  const prs = observations.flatMap((result) => result.kind === 'observed' ? [result.projection] : []);
  const prFacts = observations.map((result) => result.kind === 'observed' ? result.projection : result);
  const repair = repairOf(events, gen);
  const { issued, decisions } = judgments(events, bead.id);
  const historical = gen === 1 ? decisions : judgments(task.events, bead.id).decisions;
  const publication = events.findLast((event) => orchestrator(event) && event.name === 'note' && event.fields.get('phase') === 'publication-requested')?.fields.get('head');
  const reviewDispositions = appliedReviews(task.events, historical);
  const appliedIds = new Set(events.filter(orchestrator).map((event) => event.fields.get('abandon-applied')));
  const applied = decisions.flatMap((decision) => decision.kind === 'abandon' && appliedIds.has(decision.id) ? [decision.id] : []);
  const hasAbandoned = bead.metadata['orch_dropped'] === true || bead.metadata['orch_dropped'] === 'true' || prs.some(({ pr }) => pr.state === 'CLOSED');
  const dependenciesUp: unknown = hasAbandoned ? JSON.parse(await bd(['dep', 'list', bead.id, '--direction', 'up', '--type', 'blocks', '--json'])) : [];
  if (!Array.isArray(dependenciesUp)) throw new CommandError(`invalid dependents on ${bead.id}`);
  const dependents = dependenciesUp.flatMap((row: unknown) => object(row) && typeof row['id'] === 'string' ? [row['id']] : []);
  const reviews = dispatch && (headToVerify || prs.length) ? await listReviews({ epic: session.epic.id, owner: session.owner, task: bead }) : [];
  const activeReviews = reviews.filter(({ kind, facts }) => kind !== 'preparing' && facts.gen === gen);
  const localReview = activeReviews.filter(({ fallbackPr, reviewPr }) => !fallbackPr && !reviewPr).toSorted((a, b) => a.serial - b.serial).at(-1);
  const lastGoodHead = reviews.findLast(({ kind, fallbackPr, reviewPr, facts }) => kind === 'done' && !fallbackPr && !reviewPr && historical.some((decision) => {
    if (decision.kind !== 'judge-review' || decision.gen !== facts.gen || decision.answer.outcome !== 'clean' || decision.answer.findings.some(({ action }) => action === 'fix')) return false;
    const scope = decoded(decision.scope);
    return object(scope) && scope['head'] === facts.head && scope['round'] === facts.round && !scope['pr'] && !scope['fallbackPr'];
  }))?.facts.head;
  const reviewBlocked = activeReviews.find(({ kind, closed }) => kind === 'blocked' && !closed);
  const facts: TaskFacts = {
    bead: bead.id, gen, mode: taskMode(str(bead.metadata['mode'])), now: Date.now(),
    ready: bead.status === 'open' && dependencies.every(({ closed }) => closed), slot, claimed: bead.status === 'in_progress' && !!assigned,
    ...(assigned ? { assignee: assigned } : {}), ...(def ? { definition: def } : {}), ...(worktree ? { worktree } : {}),
    dispatched: dispatch?.fields.get('result') === 'working', needsUser: blocked === 'needs-user',
    ...(effectiveHold ? { hold: effectiveHold } : {}), ...(unknown ? { unknown } : reviewBlocked ? { unknown: { reason: 'guard-refusal', detail: `review ${reviewBlocked.bead} is blocked` } } : {}), reports,
    ...(localReview ? { review: localReview.facts } : {}), ...(lastGoodHead ? { lastGoodHead } : {}),
    ...(publication ? { publication: { head: publication, gen } } : {}), reviewDispositions,
    ...(taskLocalHead ? { localHead: taskLocalHead } : {}), ...(repair ? { repair } : {}),
    prs: prFacts.filter(({ entry }) => entry.tracked).map(({ facts }) => {
      const fallback = activeReviews.findLast(({ fallbackPr, facts: review }) => fallbackPr === facts.url && review.head === facts.head);
      const change = activeReviews.findLast(({ reviewPr }) => reviewPr === facts.url);
      return { ...facts, ...(fallback ? { fallbackReview: fallback.facts } : {}), ...(change ? { review: change.facts } : {}) };
    }),
    candidates: prFacts.flatMap(({ entry, facts }) => !entry.tracked && facts.observed ? [{ url: entry.url, number: entry.number, target: facts.target, observed: facts.observed }] : []),
    prerequisites: dependencies.map(({ id, succeeded }) => succeeded ? { bead: id, settled: 'succeeded' } : { bead: id }),
    dependents,
    abandonApplied: applied,
    dropped: bead.metadata['orch_dropped'] === true || bead.metadata['orch_dropped'] === 'true',
    ...(isSettlement(settled) ? { settled: { gen, result: settled } } : {}), closed: bead.status === 'closed',
    ...(recordReaped ? { reaped: { gen, kind: bead.status === 'closed' ? 'full' : 'keep-agent' } } : {}),
    ...(question && answerText && question.fields.get('format') !== 'orch-judgment' ? { userAnswer: { question: question.comment.id, text: answerText, acknowledged: events.some((event) => event.fields.get('acknowledged') === question.comment.id && orchestrator(event)) } } : {}),
    issued, decisions,
  };
  return { facts, prs, inheritedHold };
}
export type Projection = Awaited<ReturnType<typeof projectTask>>;
