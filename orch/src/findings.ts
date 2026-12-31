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

export const sha = /^[0-9a-f]{40}$/;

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
  return report && { head, report: report.comment.id, findings: parseFindings(report.body) };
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

/** Rounds a scope may still request: the plan's limit until its PR opens, then one for the final commit. */
export function roundsLeft({ task, events, completed, scope }: { readonly task: Bead; readonly events: History; readonly completed: readonly Bead[]; readonly scope: string }): number {
  const rounds = reviewPlan(task)?.rounds ?? 0;
  const done = completed.filter(r => r.metadata['review_scope'] === scope);
  const { workers } = taskPullRequests(task, events);
  const opened = events.findIndex(e => e.name === 'report' && e.fields.get('kind') === 'pr-opened' && workers.has(e.comment.author));
  if (opened < 0) return rounds - done.length;
  const requests = new Set<unknown>(events.slice(opened + 1).map(e => e.comment.id));
  return 1 - done.filter(r => requests.has(r.metadata['review_request'])).length;
}

export async function reviewAudit(task: Bead, events: History, head: string | undefined) {
  const plan = reviewPlan(task);
  const holds: { code: string; detail: string }[] = [];
  const findings = [];
  /** Scopes whose last allowed round came before this head. Their repairs land without another review. */
  const unreviewed: { scope: string; reviewed: string }[] = [];
  if (plan) {
    const epic = await workRoot(task);
    const { workers } = taskPullRequests(task, events);
    const missing = new Set(assignments(plan).map(s => s.name));
    const completed: Bead[] = [];
    for (const review of await plannedReviews(task)) {
      const result = await submitted(review);
      if (!result) {
        if (review.status !== 'closed') holds.push({ code: 'review_incomplete', detail: review.id });
        continue;
      }
      completed.push(review);
      const scope = field(review.metadata, 'review_scope');
      if (head === result.head) missing.delete(scope);
      for (const item of result.findings) {
        const state = disposition(events, epic, workers, review.id, item.id);
        const fixUnverified = state.outcome === 'fixed' && head === result.head;
        findings.push({ review: review.id, report: result.report, scope, ...item, ...state, open: state.open || fixUnverified });
        if (state.open) holds.push({ code: 'finding_open', detail: review.id + ':' + item.id + ' ' + state.outcome });
        if (fixUnverified) holds.push({ code: 'finding_fix_unverified', detail: `${review.id}:${item.id} was marked fixed at the same reviewed commit` });
      }
    }
    for (const scope of missing) {
      if (head && roundsLeft({ task, events, completed, scope }) < 1) {
        const last = completed.filter(r => r.metadata['review_scope'] === scope).sort((a, b) => Number(a.metadata['round'] ?? 1) - Number(b.metadata['round'] ?? 1)).at(-1);
        unreviewed.push({ scope, reviewed: last ? field(last.metadata, 'review_head') : '' });
      } else holds.push({ code: 'review_missing', detail: scope + ' at ' + (head ?? 'unknown') });
    }
  }
  return { holds, evidence: plan ? { findings, ...(unreviewed.length && { unreviewed }) } : {}, lines: [
    ...findings.map(f => `finding ${f.review}/${f.id} [${f.scope}] ${f.outcome}  ${f.text}`),
    ...unreviewed.map(u => `scope ${u.scope} last reviewed at ${u.reviewed}; no rounds left for later repairs`),
  ] };
}

export async function requireReviewAudit(task: Bead, events: History, heads: readonly (string | undefined)[]) {
  for (const head of new Set(heads)) {
    const { holds } = await reviewAudit(task, events, head);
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
