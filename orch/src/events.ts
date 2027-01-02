import { taskEnding, comments, isBeadId, object, ownsReceipt, show } from './bd.ts';
import type { Bead, BeadComment, BeadId } from './bd.ts';
import { CommandError } from './exec.ts';
import type { TerminalId } from './hc.ts';

type Recorded = { readonly name: string; readonly fields: ReadonlyMap<string, string>; readonly body: string };

export function parseEvent({ text }: Pick<BeadComment, 'text'>): Recorded | undefined {
  const newline = text.indexOf('\n');
  const line = newline < 0 ? text : text.slice(0, newline);
  const name = /^event=([a-z-]+)(?: |$)/.exec(line)?.[1];
  if (!name) return;
  const fields = new Map<string, string>();
  const parts = / ([a-z][a-z0-9_-]*)=("(?:[^"\\]|\\.)*"(?= |$)|.*?(?= [a-z][a-z0-9_-]*=|$))/g;
  for (const [, key, value] of line.matchAll(parts)) {
    if (key === undefined || value === undefined || fields.has(key)) continue;
    fields.set(key, value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1).replace(/\\([\\"nrt])/g, (_, char: string) => {
      if (char === 'n') return '\n';
      if (char === 'r') return '\r';
      if (char === 't') return '\t';
      return char;
    }) : value);
  }
  return { name, fields, body: newline < 0 ? '' : text.slice(newline + 1).replace(/^\n/, '') };
}

export function eventField(text: string, key: string): string | undefined {
  const event = parseEvent({ text });
  return key === 'event' ? event?.name : event?.fields.get(key);
}

export function isActiveMode(line: unknown): line is string {
  if (typeof line !== 'string' || !/^event=mode [^\r\n]+$/.test(line)) return false;
  const flags = eventField(line, 'flags');
  return !!flags && flags !== '--off';
}

export function commentStamp(timestamp: string): string {
  // Keep nanosecond precision and treat an omitted fractional part as zero.
  return timestamp.replace(/(?:\.(\d+))?Z$/, (_, fraction: string | undefined) =>
    `.${(fraction ?? '').padEnd(9, '0').slice(0, 9)}Z`);
}

export function byCommentId(a: BeadComment['id'], b: BeadComment['id']): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  if (aNumeric) {
    const delta = BigInt(a) - BigInt(b);
    if (delta !== 0n) return delta < 0n ? -1 : 1;
  }
  return 0;
}

export function byCommentCreation(a: BeadComment, b: BeadComment): number {
  return (commentStamp(a.created_at) < commentStamp(b.created_at) ? -1 : commentStamp(a.created_at) > commentStamp(b.created_at) ? 1 : 0) || byCommentId(a.id, b.id);
}

export async function history(bead: BeadId, signal?: AbortSignal) {
  return parseHistory(await comments(bead, { signal }));
}

export function parseHistory(rows: readonly BeadComment[]) {
  return rows.toSorted(byCommentCreation).flatMap((comment) => {
    const event = parseEvent(comment);
    return event ? [{ ...event, comment }] : [];
  });
}

export function taskOutcome(task: Bead, events: readonly Recorded[]) {
  if (task.status !== 'closed') return 'unsettled';
  const last = events.findLast(event => event.name === 'settled' || event.name === 'handed-off');
  return taskEnding(task) ?? (last?.name === 'handed-off' ? 'handed_off'
    : last?.fields.get('result') === 'succeeded' ? 'succeeded' : 'closed');
}

/** Takeover requires completion evidence; a handed-off batch may leave open children. */
export function finished(epic: Bead, task: Bead, log: readonly BeadComment[]): boolean {
  const outcome = taskOutcome(task, parseHistory(log.filter(c => ownsReceipt(epic, c.author))));
  return outcome === 'succeeded' || outcome === 'canceled' || outcome === 'replaced'
    || (outcome === 'handed_off' && task.metadata['batch'] !== true);
}

export async function currentReports(bead: BeadId, name: string, root: Bead, head?: string, signal?: AbortSignal) {
  const events = await history(bead, signal);
  // An instruction from a previous owner still supersedes earlier reports after a takeover.
  const last = events.findLastIndex(e => ownsReceipt(root, e.comment.author) &&
    (e.name === 'dispatched' || e.name === 're-instructed') && e.fields.get('agent') === name);
  return events.slice(last + 1).filter(e => {
    if (e.name !== 'report' || e.comment.author !== name) return false;
    const reported = e.fields.get('head') ?? '';
    return !head || (reported.length >= 7 && head.startsWith(reported) && ['done', 'blocked', 'question', 'failed'].includes(e.fields.get('kind') ?? ''));
  });
}

export const reportKinds = ['ready-local', 'pushed', 'pr-opened', 'blocked', 'question', 'failed', 'done'] as const;

export function wakesLead(task: Bead, kind: string | undefined) {
  return !task.metadata['review_request'] && (!task.metadata['review_plan'] || ['done', 'question', 'failed', 'blocked'].includes(kind ?? ''));
}

export function unreadReports(history: readonly BeadComment[], assignee: string, owner: TerminalId | Bead | { worker: string }, after?: ReadonlySet<string>) {
  const suppressed = new Set(after);
  // Walk newest to oldest so an acknowledgement can suppress only an earlier report.
  const reports = [];
  for (const comment of history.toReversed()) {
    const event = parseEvent(comment);
    if (event?.name === 'acked' && (typeof owner !== 'string' && 'worker' in owner ? comment.author === owner.worker : ownsReceipt(owner, comment.author))) {
      const acknowledged = event.fields.get('report');
      if (acknowledged !== undefined) suppressed.add(acknowledged);
    } else if (event?.name === 'report' && comment.author === assignee && !suppressed.has(comment.id)) {
      reports.push({ comment, id: comment.id, kind: event.fields.get('kind') ?? '', head: event.fields.get('head') ?? '', pr: event.fields.get('pr') });
    }
  }
  return reports.reverse();
}

export type History = Awaited<ReturnType<typeof history>>;

export function orchestrator(event: { readonly comment: BeadComment }): boolean {
  return event.comment.author.startsWith('o-');
}

export async function taskFacts(id: string) {
  if (!isBeadId(id)) throw new CommandError('invalid task ID', 2);
  const [task, events] = await Promise.all([show(id), history(id)]);
  return { task, events, ...taskPullRequests(task, events) };
}

/** Recorded evidence only. A status read neither contacts GitHub nor certifies readiness. */
export function recordedFacts(root: Bead, events: History, { workers, urls: prs }: Pick<ReturnType<typeof taskPullRequests>, 'workers' | 'urls'>) {
  const report = events.findLast(e => e.name === 'report' && workers.has(e.comment.author) && e.fields.has('head'));
  const head = report?.fields.get('head') ?? null;
  const checks = events.filter(e => e.name === 'ready' && ownsReceipt(root, e.comment.author) && e.fields.get('head') === head && prs.includes(e.fields.get('pr') ?? ''))
    .map(e => ({ pr: e.fields.get('pr'), head, full: e.fields.get('full') ?? null }));
  const merges = events.filter(e => ownsReceipt(root, e.comment.author) && (e.name === 'merged' || e.name === 'landed')).map(e => ({ pr: e.fields.get('pr') ?? null, sha: e.fields.get('merged_sha') ?? e.fields.get('sha') }));
  return { head, prs, checks, merges };
}

export function requireUnpublished(task: Bead, events: History) {
  const { workers, urls } = taskPullRequests(task, events);
  if (task.metadata['pr_url'] || urls.length || events.some(e => e.name === 'report' && workers.has(e.comment.author)
    && (e.fields.has('pr') || e.fields.get('kind') === 'pushed' || e.fields.get('kind') === 'pr-opened'))) {
    throw new CommandError('local delivery conflicts with recorded publication', 1, '', { error: 'local_publication_conflict' });
  }
}

/** The task's `prs` metadata names its current PRs; the log proves who reported them. */
export function taskPullRequests(task: Bead, events: History) {
  const urls = new Set<string>();
  const recorded = task.metadata['prs'] ?? undefined;
  const raw: unknown = typeof recorded === 'string' ? JSON.parse(recorded) : recorded ?? [];
  if (!Array.isArray(raw)) throw new CommandError('invalid prs', 1, '', { error: 'invalid_pr_metadata' });
  for (const entry of raw) {
    const url = typeof entry === 'string' ? entry : object(entry) ? entry['url'] ?? entry['pr'] : undefined;
    if (typeof url !== 'string') throw new CommandError('invalid PR URL', 1, '', { error: 'invalid_pr_url' });
    urls.add(url);
  }
  // Reports count from every worker an orchestrator dispatched on this task, not only the current
  // assignee: settlement must not depend on who holds the claim at close time.
  const workers = new Set(events.flatMap(e => orchestrator(e) && e.name === 'dispatched' ? [e.fields.get('agent') ?? ''] : []).filter((name) => /^w-/.test(name)));
  if (/^w-/.test(task.assignee)) workers.add(task.assignee);
  const reported = new Set<string>(), replaced = new Set<string>();
  for (const event of events) {
    if (event.name !== 'report' || !workers.has(event.comment.author)) continue;
    const url = event.fields.get('pr'), prior = event.fields.get('replaces');
    if (url) reported.add(url);
    if (prior) replaced.add(prior);
  }
  // Tasks last reported before orch recorded `prs` have only the log.
  return { workers, reported, urls: recorded === undefined ? [...reported].filter(url => !replaced.has(url)) : [...urls] };
}

/** The current PRs once a report naming `pr` is recorded. */
export function withPullRequest(urls: readonly string[], { pr, replaces }: { readonly pr?: string; readonly replaces?: string }) {
  return pr ? [...new Set([...urls.filter(url => url !== replaces), pr])] : urls;
}
