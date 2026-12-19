import { buildCommand } from '@stricli/core';
import { history, orchestrator } from './events.ts';
import type { History } from './events.ts';
import { refuse } from './activity.ts';
import { field, show } from './bd.ts';
import { CommandError, uncertain } from './exec.ts';
import { emit, isDispatchMode, jsonFlag, stringFlag, usageLine } from './flags.ts';
import type { DispatchMode } from './flags.ts';
import { githubRepoOf, sourceOrigins } from './git-repo.ts';
import { evaluateOnce } from './gh-pr.ts';
import { locked, recordTargetHint } from './settle.ts';

type Hold = { readonly code: string; readonly detail: string };
const mergeStates = new Set(['CLEAN', 'HAS_HOOKS', 'UNSTABLE']);
const passing = new Set(['pass', 'skipping']);

function unread(message: string): never {
  return uncertain(message, { error: 'gate_uncertain' });
}

type Snapshot = Awaited<ReturnType<typeof evaluateOnce>>;
type OpenPr = Extract<Snapshot, { phase: 'pre_merge' }>;

function sameHead(recorded: string | undefined, head: string): boolean {
  return recorded !== undefined && recorded.length >= 7 && head.startsWith(recorded);
}

function botHold(snapshot: OpenPr, ready: History, scope: string): Hold | undefined {
  const { status, bots, checks } = snapshot;
  if (status === 'ready' || status === 'blocked') return undefined;
  const fallback = ready.some(event => event.fields.get('fallback') === 'local');
  // A bot that cannot review (timeout, usage limit) is covered only by a local fallback recorded at this head.
  const covered = status === 'bot_timeout' || (status === 'waiting' && !Object.keys(bots).length && checks.status === 'green');
  if (fallback && covered) return undefined;
  const detail = `snapshot status=${status} bots=${JSON.stringify(bots)}`;
  return { code: 'bot_review_missing', detail: fallback ? `${detail}; fallback=local covers only bot_timeout, or no bots with green checks` : `${detail}; needs ready, or event=ready ${scope} fallback=local` };
}

function snapshotHolds(snapshot: OpenPr): readonly Hold[] {
  const holds: Hold[] = [];
  if (snapshot.unresolved_threads !== 0) holds.push({ code: 'unresolved_threads', detail: `unresolved_threads=${String(snapshot.unresolved_threads)}` });
  const mergeState = snapshot.merge_state;
  if (!mergeStates.has(mergeState)) holds.push({ code: 'merge_state', detail: `merge_state=${mergeState}` });
  const buckets = Object.entries(snapshot.checks.buckets);
  const bad = buckets.filter(([, bucket]) => !passing.has(String(bucket))).map(([name, bucket]) => `${name}=${String(bucket)}`);
  if (!buckets.length || bad.length) holds.push({ code: 'checks_not_green', detail: bad.length ? bad.join(', ') : 'no checks on the head' });
  return holds;
}

async function taskGate(flags: { readonly pr?: string; readonly json: boolean }, id: string): Promise<void> {
  const found: { prepared?: { readonly checkout: string; readonly authorized: string; readonly number: string; readonly single: boolean; readonly url: string; readonly expected: string;
    readonly mode: DispatchMode | null; readonly events: History; readonly workers: ReadonlySet<string>; readonly held: readonly Hold[] } } = {};
  await locked(id, { dryRun: true, json: flags.json }, async (scope, facts) => {
    const { task, events, urls, workers } = facts;
    if (!urls.length) refuse(`${task.id} has no active PR`, 1, { error: 'no_active_pr' });
    if (flags.pr !== undefined && !urls.includes(flags.pr)) refuse(`${flags.pr} is not an active PR of ${task.id}; active: ${urls.join(', ')}`, 1, { error: 'pr_not_active' });
    const [url, ...others] = flags.pr ? [flags.pr] : urls;
    if (!url || others.length) refuse(`${task.id} has ${urls.length} active PRs: ${urls.join(', ')}; pick one with --pr`, 1, { error: 'pr_ambiguous' });
    const authorized = githubRepoOf(await sourceOrigins(scope.repo));
    const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
    if (!authorized || !match || match[1]?.toLowerCase() !== authorized) refuse(`PR repository is not authorized: ${url}`, 1, { error: 'pr_repo_unauthorized' });
    const held: Hold[] = [];
    const expected = field(task.metadata, 'target');
    if (task.metadata['blocked_reason']) held.push({ code: 'task_blocked', detail: `blocked_reason=${String(task.metadata['blocked_reason'])}` });
    for (const dep of task.deps.filter((entry) => entry.type === 'blocks')) {
      const settled = (await history(dep.id)).findLast((event) => orchestrator(event) && event.name === 'settled');
      if ((await show(dep.id)).status !== 'closed' || settled?.fields.get('result') !== 'succeeded') held.push({ code: 'prerequisite_unsettled', detail: `${dep.id} is not settled succeeded` });
    }
    if (!expected) held.push({ code: 'target_missing', detail: recordTargetHint(task.id) });
    const mode = task.metadata['mode'];
    found.prepared = { checkout: scope.repo, single: urls.length === 1, authorized, number: match[2] ?? '', url, expected,
      mode: isDispatchMode(mode) ? mode : null, events, workers, held };
  });
  const { prepared } = found;
  if (!prepared) return refuse('task gate: no result', 1, { error: 'internal' });
  const { checkout, authorized, number, url, expected, mode, events, workers } = prepared;
  const holds = [...prepared.held];

  let snapshot: Snapshot;
  try {
    snapshot = await evaluateOnce({ repo: authorized, number: Number(number), cwd: checkout });
  } catch (error) {
    if ((error instanceof CommandError && error.code === 2) || error instanceof SyntaxError) return unread(`snapshot: ${error.message}`);
    throw error;
  }
  const { head_sha: head, base } = snapshot;
  if (snapshot.phase !== 'pre_merge') holds.push({ code: 'pr_not_open', detail: `state=${snapshot.state}` });
  else {
    holds.push(...snapshotHolds(snapshot));
    const readinessScope = `pr=${url} target=${expected} head=${head}`;
    const ready = events.filter(event => orchestrator(event) && event.name === 'ready' && event.fields.get('pr') === url
      && event.fields.get('target') === expected && sameHead(event.fields.get('head'), head));
    const bot = botHold(snapshot, ready, readinessScope);
    if (bot) holds.push(bot);
    const report = events.findLast(event => event.name === 'report' && workers.has(event.comment.author)
      && (event.fields.has('pr') ? event.fields.get('pr') === url : prepared.single));
    const reported = report?.fields.get('head');
    if (!sameHead(reported, head)) holds.push({ code: 'report_head_mismatch', detail: `latest worker report ${reported ? `names head ${reported}` : 'is missing or has no head'}, PR head is ${head}` });
    if (expected && ready.length === 0) holds.push({ code: 'ready_missing', detail: `no orchestrator event=ready for ${readinessScope}` });
    if (expected && base !== expected) holds.push({ code: 'target_mismatch', detail: `PR targets ${base}, task expects ${expected}` });
    if (snapshot.draft) holds.push({ code: 'pr_draft', detail: 'the PR is a draft' });
    if (snapshot.mergeable !== 'MERGEABLE') holds.push({ code: 'not_mergeable', detail: `mergeable=${String(snapshot.mergeable)}` });
    const decision = snapshot.review_decision;
    if (!(decision === null || decision === '' || decision === 'APPROVED')) holds.push({ code: 'review_decision', detail: `reviewDecision=${String(decision)}` });
    const { required_approvals: required, approvals } = snapshot;
    if (approvals < required) holds.push({ code: 'approvals_missing', detail: `target rules require ${required} approving reviews, found ${approvals}` });
    const queued = snapshot.merge_queue_state;
    if (snapshot.auto_merge || (queued !== null && queued !== undefined)) {
      holds.push({ code: 'merge_in_progress', detail: `autoMergeRequest=${!snapshot.auto_merge ? 'none' : 'set'} merge_queue_state=${String(queued ?? 'none')}; monitor it, do not submit another merge` });
    }
  }
  const ok = !holds.length;
  const method = ok && snapshot.phase === 'pre_merge' ? snapshot.method : null;
  const result = { verdict: ok ? 'ok' : 'hold', holds, method, head_sha: head, pr: url, mode, target: expected || null };
  const lines = [`verdict=${result.verdict}${method ? ` method=${method}` : ''} pr=${url} head=${head} mode=${mode ?? 'unknown'} target=${expected || 'unknown'}`, ...holds.map((hold) => `hold ${hold.code}: ${hold.detail}`)];
  emit(flags.json, result, lines.join('\n'));
  if (!ok) throw new CommandError(`merge_held: ${holds.map((hold) => hold.code).join(', ')}`, 1, '', { error: 'merge_held' });
}

export const gate = buildCommand({
  func: taskGate,
  parameters: {
    flags: { pr: stringFlag('The active PR to check when the task has several.', 'url'), json: jsonFlag },
    positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] },
  },
  docs: { brief: 'Check pre-merge facts, including the recorded PR landing target. Never merges.', ...usageLine('<task> [--pr <url>] [--json]') },
});
