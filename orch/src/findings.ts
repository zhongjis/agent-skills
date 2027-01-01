import { requireOrchestrator, withLocks } from './conversation.ts';
import { buildCommand } from '@stricli/core';
import { addComment, field, isBeadId, ownsReceipt, show, workRoot, type Bead, metadataField, readBeads } from './bd.ts';
import { history, taskPullRequests, type History } from './events.ts';
import { readInput, usage } from './exec.ts';
import { emit, outputFlags, requiredFlag, usageLine } from './flags.ts';
import { callerTerminal, type TerminalId } from './hc.ts';
import { beadId, refused } from './launch.ts';
import { landingWorker, requireReviewRecipient } from './records.ts';
import { assignments, parseFindings, reviewPlan } from './review-plan.ts';

const workerOutcomes = ['fixed', 'listed', 'sent-to-lead'];
const leadDecisions = ['fix', 'skip', 'defer'];

import { sha, unseen, type ReviewProof, type Landing } from './review-range.ts';

export async function plannedReviews(task: Bead) {
  const root = await workRoot(task);
  return (await readBeads(['list', '--all', '--limit', '0', ...metadataField('review_task', task.id)]))
    .filter(r => r.metadata['review_request'] && r.metadata['review_task'] === task.id && r.metadata['scoped_epic'] === root.id);
}

/** Follow only owned, closed rounds of the same reviewer, nearest first. */
export async function priorRounds(bead: Bead, owner: TerminalId): Promise<Bead[]> {
  const rounds: Bead[] = [];
  const name = bead.assignee;
  let link = bead.metadata['review_previous'];
  if (!isBeadId(link) || !/^r-/.test(name) || !sha.test(field(bead.metadata, 'review_head')) || bead.parents.length
    || (await workRoot(bead)).session !== owner) return rounds;
  const seen = new Set([bead.id]);
  while (isBeadId(link) && !seen.has(link)) {
    const prior = await show(link, 'optional');
    if (prior?.id !== link || prior.assignee !== name || prior.status !== 'closed' || !sha.test(field(prior.metadata, 'review_head'))
      || prior.parents.length || (await workRoot(prior)).session !== owner) break;
    rounds.push(prior);
    seen.add(link);
    link = prior.metadata['review_previous'];
  }
  return rounds;
}

export async function submitted(review: Bead) {
  const head = field(review.metadata, 'review_head');
  const events = await history(review.id);
  const report = events.find(e => e.name === 'report' && e.comment.author === review.assignee && review.assignee.startsWith('r-')
    && e.fields.get('kind') === 'done' && head.startsWith(e.fields.get('head') ?? '-') && (e.fields.get('head')?.length ?? 0) >= 7);
  return report && { head, report: report.comment.id, findings: parseFindings(report.body, 'stored') };
}

function disposition(events: History, epic: Bead, workers: ReadonlySet<string>, review: string, id: string) {
  let outcome = 'open', reason = '';
  for (const event of events) {
    if (event.fields.get('review') !== review || event.fields.get('finding') !== id || !event.body.trim()) continue;
    const next = event.fields.get('outcome') ?? '';
    if (event.name === 'finding-decision' && ownsReceipt(epic, event.comment.author) && leadDecisions.includes(next)
      || (event.name === 'finding' || event.name === 'report') && workers.has(event.comment.author) && workerOutcomes.includes(next)) {
      outcome = next;
      reason = event.body;
    }
  }
  return { outcome, reason, open: ['open', 'sent-to-lead', 'fix'].includes(outcome) };
}

export async function reviewDecision(plan: NonNullable<ReturnType<typeof reviewPlan>>, reviews: readonly Bead[], head: string | undefined, proof?: ReviewProof) {
  const completed = [], pending = [];
  for (const review of reviews) {
    const result = await submitted(review);
    if (result) completed.push({review, result});
    else if (review.status !== 'closed') pending.push(review);
  }
  completed.sort((a,b) => a.review.created_at.localeCompare(b.review.created_at) || Number(a.review.metadata['round'] ?? 1) - Number(b.review.metadata['round'] ?? 1));
  const heads = new Set(completed.map(c => c.result.head));
  const current = completed.filter(c => c.result.head === head);
  const missing = assignments(plan).filter(s => !current.some(c => c.review.metadata['review_scope'] === s.name));
  const last = completed.at(-1);
  const round = heads.size + (current.length ? 0 : 1);
  let reason = '', delta;
  if (!missing.length) reason = 'all scopes already requested at ' + head;
  if (last && head && !current.length) {
    const previous = last.review;
    delta = await unseen(field(previous.metadata, 'repo'), head, previous, proof);
    if (!delta.changed) reason = 'no unseen changes; open blockers remain open';
    else if (round > plan.rounds) reason = 'review round limit reached';
    else if (!completed.some(c => c.result.head === last.result.head && c.result.findings.some(f => f.blocking))) reason = 'last review had no blocking findings';
  }
  return { completed, pending, round, missing, reason, delta, last };
}

export async function openBlockers(task: Bead, { completed }: Awaited<ReturnType<typeof reviewDecision>>) {
  if (!completed.length) return [];
  const events = await history(task.id);
  const epic = await workRoot(task);
  const { workers } = taskPullRequests(task, events);
  return completed.flatMap(({review, result}) => result.findings
    .filter(item => item.blocking && disposition(events, epic, workers, review.id, item.id).open)
    .map(item => 'Open blocker ' + review.id + ':' + item.id + '\n' + item.text));
}

export async function reviewAudit(task: Bead, events: History, head: string | undefined, proof?: ReviewProof) {
  const plan = reviewPlan(task);
  const holds: { code: string; detail: string }[] = [];
  const findings = [];
  const unreviewed: { scope: string; reviewed: string }[] = [];
  if (plan) {
    const epic = await workRoot(task);
    const { workers } = taskPullRequests(task, events);
    const decision = await reviewDecision(plan, await plannedReviews(task), head, proof);
    for (const review of decision.pending) holds.push({code:'review_incomplete', detail:review.id});
    for (const {review, result} of decision.completed) {
      const scope = field(review.metadata, 'review_scope');
      for (const item of result.findings) {
        const state = disposition(events, epic, workers, review.id, item.id);
        const fixUnverified = item.blocking && state.outcome === 'fixed' && (head === result.head || (result.head === decision.last?.result.head && decision.delta?.changed === false));
        findings.push({ review: review.id, report: result.report, scope, ...item, ...state, open: state.open || fixUnverified });
        if (item.blocking && state.open) holds.push({ code: 'finding_open', detail: review.id + ':' + item.id + ' ' + state.outcome });
        if (fixUnverified) holds.push({ code: 'finding_fix_unverified', detail: `${review.id}:${item.id} was marked fixed at the same reviewed commit` });
      }
    }
    for (const {name:scope} of decision.missing) {
      if (decision.delta?.changed) unreviewed.push({scope, reviewed:decision.delta.covered});
      if (!decision.reason) holds.push({ code: 'review_missing', detail: scope + ' at ' + (head ?? 'unknown') });
    }
  }
  return { holds, evidence: plan ? { findings, ...(unreviewed.length && { unreviewed }) } : {}, lines: [
    ...findings.map(f => `finding ${f.review}/${f.id} [${f.scope}] ${f.outcome}  ${f.text}`),
    ...unreviewed.map(u => `scope ${u.scope} last reviewed at ${u.reviewed}; unseen changes since review`),
  ] };
}

export async function requireReviewAudit(task: Bead, events: History, heads: readonly (string | Landing)[], env: ReviewProof['env']) {
  for (const entry of heads) {
    const { holds } = typeof entry === 'string' ? await reviewAudit(task, events, entry, { env })
      : await reviewAudit(task, events, entry.head, { env, landing: entry });
    if (holds.length) refused(holds.map(hold => `${hold.code} (${hold.detail})`).join('; '), { error: 'review_held' });
  }
}

type Choice = { readonly json: boolean; readonly id: string; readonly outcome: string; readonly file: string };
export const finding = buildCommand({
  func: async ({ id, outcome, file, json }: Choice, key: string) => {
    const caller = await callerTerminal();
    const worker = caller.isWorker ? landingWorker(caller) : undefined;
    const owner = worker?.owner ?? await requireOrchestrator();
    if (!(worker ? workerOutcomes : leadDecisions).includes(outcome)) refused('finding_role_denied: outcome not permitted for this role');
    const reason = (await readInput(file)).trim();
    if (!reason) usage('provide a reason in --file');
    const review = await show(beadId(key));
    const target = review.metadata['review_task'];
    if (!isBeadId(target) || !review.metadata['review_request']) refused('planned_review_required: expected a planned review');
    await withLocks({ session: owner, group: { kind: 'bead', id: target } }, async () => {
      const task = await show(target);
      const epic = await workRoot(task);
      if (epic.session !== owner || review.metadata['scoped_epic'] !== epic.id || !reviewPlan(task) || task.status === 'closed') refused('finding_task_mismatch: not an open task of this session');
      if (worker) await requireReviewRecipient(review, worker);
      const result = await submitted(review);
      if (!result || !result.findings.some(item => item.id === id)) refused('finding_unknown: unknown finding on this review');
      const events = await history(target);
      const previous = disposition(events, epic, taskPullRequests(task, events).workers, key, id);
      if (worker && previous.outcome !== 'open' && !(previous.outcome === 'fix' && outcome === 'fixed')) refused('finding_decision_required: this outcome requires a lead decision');
      const event = !worker ? 'finding-decision' : outcome === 'sent-to-lead' ? 'report kind=question head=' + result.head : 'finding';
      const receipt = 'event=' + event + ' review=' + key + ' finding=' + id + ' outcome=' + outcome;
      const comment = await addComment(target, worker?.actor ?? 'o-' + owner, receipt + '\n\n' + reason);
      emit(json, { comment, review: key, finding: id, outcome }, 'comment=' + comment + ' ' + receipt);
    });
  },
  parameters: {
    positional: { kind: 'tuple', parameters: [{ placeholder: 'review', brief: 'Review bead ID.', parse: String }] },
    flags: { ...outputFlags, id: requiredFlag('Finding ID.', 'id'), outcome: requiredFlag('Worker: fixed, listed, sent-to-lead. Lead: fix, skip, defer.', 'choice'), file: requiredFlag('Reason.', 'path|-') },
  },
  docs: { brief: 'Record a finding outcome or lead decision.', ...usageLine('<review> --id <id> --outcome <choice> --file <path|-> [--json | --text]') },
});
