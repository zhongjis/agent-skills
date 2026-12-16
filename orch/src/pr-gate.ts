import { buildCommand } from '@stricli/core';
import { history, orchestrator } from './events.ts';
import type { History } from './events.ts';
import { refuse } from './activity.ts';
import { object, show } from './bd.ts';
import type { Bead } from './bd.ts';
import { CommandError, gh, uncertain } from './exec.ts';
import { emit, jsonFlag, stringFlag, usageLine } from './flags.ts';
import { githubRepoOf, sourceOrigins } from './git-repo.ts';
import { evaluateOnce } from './pr-wait.ts';
import { activeReleaseWindow, describe, resolveContract } from './release-contract.ts';
import { candidates } from './release.ts';
import { expectedTarget, locked } from './settle.ts';

type Hold = { readonly code: string; readonly detail: string };
type Method = 'queue' | 'squash';
const mergeStates = new Set(['CLEAN', 'HAS_HOOKS', 'UNSTABLE']);
const passing = new Set(['pass', 'skipping']);

function unread(message: string): never {
  return uncertain(message, { error: 'gate_uncertain' });
}

function text(value: unknown, field: string): string {
  return typeof value === 'string' ? value : unread(`unexpected ${field} from GitHub`);
}

/** `gh` JSON output, with any failure or malformed value an uncertain read, never a pass. */
async function read(args: readonly string[], cwd: string, what: string, absent?: unknown): Promise<unknown> {
  try {
    const result: unknown = JSON.parse(await gh(args, { cwd }));
    if (result === null) return unread(`${what}: unexpected null response`);
    return result;
  } catch (error) {
    if (absent !== undefined && error instanceof CommandError && error.message.includes('HTTP 404')) return absent;
    return unread(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function sameHead(recorded: string | undefined, head: string): boolean {
  return recorded !== undefined && recorded.length >= 7 && head.startsWith(recorded);
}

function eventsHolds(events: History, workers: ReadonlySet<string>, head: string, url: string, single: boolean): readonly Hold[] {
  const holds: Hold[] = [];
  const report = events.findLast((event) => event.name === 'report' && workers.has(event.comment.author)
    && (event.fields.has('pr') ? event.fields.get('pr') === url : single));
  const reported = report?.fields.get('head');
  if (!sameHead(reported, head)) holds.push({ code: 'report_head_mismatch', detail: `latest worker report ${reported ? `names head ${reported}` : 'is missing or has no head'}, PR head is ${head}` });
  if (!events.some((event) => orchestrator(event) && event.name === 'ready' && sameHead(event.fields.get('head'), head))) {
    holds.push({ code: 'ready_missing', detail: `no orchestrator event=ready for head ${head}` });
  }
  return holds;
}

function botHold(snapshot: Record<string, unknown>, events: History, head: string): Hold | undefined {
  const status = text(snapshot['status'], 'snapshot status');
  if (status === 'ready' || status === 'blocked' || status === 'merged' || status === 'closed') return undefined;
  const bots = object(snapshot['bots']) ? snapshot['bots'] : {};
  const checks = object(snapshot['checks']) ? snapshot['checks']['status'] : undefined;
  const fallback = events.some((event) => orchestrator(event) && event.name === 'ready' && event.fields.get('fallback') === 'local' && sameHead(event.fields.get('head'), head));
  // A bot that cannot review (timeout, usage limit) is covered only by a local fallback recorded at this head.
  const covered = status === 'bot_timeout' || (status === 'waiting' && !Object.keys(bots).length && checks === 'green');
  if (fallback && covered) return undefined;
  const detail = `snapshot status=${status} bots=${JSON.stringify(bots)}`;
  return { code: 'bot_review_missing', detail: fallback ? `${detail}; fallback=local covers only bot_timeout, or no bots with green checks` : `${detail}; needs ready, or event=ready head=${head} fallback=local` };
}

function snapshotHolds(snapshot: Record<string, unknown>): readonly Hold[] {
  const holds: Hold[] = [];
  if (snapshot['state'] !== 'OPEN') holds.push({ code: 'pr_not_open', detail: `state=${String(snapshot['state'])}` });
  if (snapshot['unresolved_threads'] !== 0) holds.push({ code: 'unresolved_threads', detail: `unresolved_threads=${String(snapshot['unresolved_threads'])}` });
  const mergeState = text(snapshot['merge_state'], 'merge_state');
  if (!mergeStates.has(mergeState)) holds.push({ code: 'merge_state', detail: `merge_state=${mergeState}` });
  const buckets = object(snapshot['checks']) && object(snapshot['checks']['buckets']) ? Object.entries(snapshot['checks']['buckets']) : [];
  const bad = buckets.filter(([, bucket]) => !passing.has(String(bucket))).map(([name, bucket]) => `${name}=${String(bucket)}`);
  if (!buckets.length || bad.length) holds.push({ code: 'checks_not_green', detail: bad.length ? bad.join(', ') : 'no checks on the head' });
  return holds;
}

/** Required approving reviews from the target's rules and branch protection; 404 protection means none. */
function requiredApprovals(rules: readonly unknown[], protection: unknown): number {
  const counts = [0];
  for (const rule of rules) {
    if (!object(rule) || typeof rule['type'] !== 'string') return unread('unexpected branch rule from GitHub');
    if (rule['type'] === 'pull_request') {
      const count = object(rule['parameters']) ? rule['parameters']['required_approving_review_count'] : undefined;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return unread('unexpected pull_request rule from GitHub');
      counts.push(count);
    }
  }
  if (protection !== null) {
    if (!object(protection)) return unread('unexpected branch protection from GitHub');
    const count = protection['required_approving_review_count'];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return unread('unexpected branch protection from GitHub');
    counts.push(count);
  }
  return Math.max(...counts);
}

async function prGate(flags: { readonly pr?: string; readonly json: boolean }, id: string): Promise<void> {
  const found: { prepared?: { readonly checkout: string; readonly authorized: string; readonly number: string; readonly single: boolean; readonly url: string; readonly expected: unknown;
    readonly task: Bead; readonly events: History; readonly workers: ReadonlySet<string>; readonly held: readonly Hold[] } } = {};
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
    if (task.metadata['blocked_reason']) held.push({ code: 'task_blocked', detail: `blocked_reason=${String(task.metadata['blocked_reason'])}` });
    for (const dep of task.deps.filter((entry) => entry.type === 'blocks')) {
      const settled = (await history(dep.id)).findLast((event) => orchestrator(event) && event.name === 'settled');
      if ((await show(dep.id)).status !== 'closed' || settled?.fields.get('result') !== 'succeeded') held.push({ code: 'prerequisite_unsettled', detail: `${dep.id} is not settled succeeded` });
    }
    found.prepared = { checkout: scope.repo, single: urls.length === 1, authorized, number: match[2] ?? '', url, expected: expectedTarget(task, scope.epic), task, events, workers, held };
  });
  const { prepared } = found;
  if (!prepared) return refuse('pr gate: no result', 1, { error: 'internal' });
  const { checkout, authorized, number, url, expected, task, events, workers } = prepared;
  const holds = [...prepared.held];

  let snapshot: Record<string, unknown>;
  try {
    const value: unknown = await evaluateOnce({ repo: authorized, number: Number(number) });
    snapshot = object(value) ? value : unread('unexpected snapshot');
  } catch (error) {
    if (error instanceof CommandError && error.code === 2) return unread(`snapshot: ${error.message}`);
    throw error;
  }
  const head = text(snapshot['head_sha'], 'head_sha');
  const view = await read(['pr', 'view', url, '--json', 'url,state,baseRefName,headRefOid,isDraft,mergeable,reviewDecision,autoMergeRequest,latestReviews'], checkout, 'gh pr view');
  if (!object(view) || typeof view['isDraft'] !== 'boolean' || !Array.isArray(view['latestReviews'])) return unread('unexpected gh pr view output');
  const base = text(view['baseRefName'], 'baseRefName');
  if (text(view['headRefOid'], 'headRefOid') !== head || text(view['url'], 'url').toLowerCase() !== url.toLowerCase() || view['state'] !== snapshot['state']) {
    return unread('the snapshot and gh pr view disagree about the PR; the head may have moved');
  }
  const branch = encodeURIComponent(base).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const rules = await read(['api', `repos/${authorized}/rules/branches/${branch}`], checkout, 'branch rules');
  if (!Array.isArray(rules)) return unread('unexpected branch rules from GitHub');
  const protection = await read(['api', `repos/${authorized}/branches/${branch}/protection/required_pull_request_reviews`], checkout, 'branch protection', null);

  holds.push(...snapshotHolds(snapshot));
  const bot = botHold(snapshot, events, head);
  if (bot) holds.push(bot);
  holds.push(...eventsHolds(events, workers, head, url, prepared.single));
  if (typeof expected === 'string' && base !== expected) holds.push({ code: 'target_mismatch', detail: `PR targets ${base}, task expects ${expected}` });
  if (view['state'] === 'OPEN' && view['isDraft']) holds.push({ code: 'pr_draft', detail: 'the PR is a draft' });
  if (view['mergeable'] !== 'MERGEABLE') holds.push({ code: 'not_mergeable', detail: `mergeable=${String(view['mergeable'])}` });
  const decision = view['reviewDecision'];
  if (decision !== null && typeof decision !== 'string') return unread('unexpected reviewDecision from GitHub');
  if (!(decision === null || decision === '' || decision === 'APPROVED')) holds.push({ code: 'review_decision', detail: `reviewDecision=${String(decision)}` });
  const required = requiredApprovals(rules, protection);
  const approvals = view['latestReviews'].filter((review) => object(review) && review['state'] === 'APPROVED').length;
  if (approvals < required) holds.push({ code: 'approvals_missing', detail: `target rules require ${required} approving reviews, found ${approvals}` });
  const queued = snapshot['merge_queue_state'];
  if (view['autoMergeRequest'] !== null || (queued !== null && queued !== undefined)) {
    holds.push({ code: 'merge_in_progress', detail: `autoMergeRequest=${view['autoMergeRequest'] === null ? 'none' : 'set'} merge_queue_state=${String(queued ?? 'none')}; monitor it, do not submit another merge` });
  }

  const contract = await resolveContract({ task, repo: checkout, events });
  if (!contract) {
    const options = await candidates(authorized, base, checkout);
    holds.push({ code: 'release_contract_missing', detail: `no release contract; candidates from recent successful ${base} releases: ${options.join(', ') || 'none'}; empty history is not a no-deploy declaration; record the choice with orch task note ${id} decided by=orchestrator "q=release contract" "a=release: <workflow=<name>|environment=<name>|none>"` });
  } else {
    holds.push(...(await activeReleaseWindow(contract, { repo: authorized, base, cwd: checkout })).holds);
  }

  const ok = !holds.length;
  const method: Method | null = ok ? (rules.some((rule) => object(rule) && rule['type'] === 'merge_queue') ? 'queue' : 'squash') : null;
  const result = { verdict: ok ? 'ok' : 'hold', holds, method, head_sha: head, pr: url, contract: contract ? describe(contract) : null };
  const lines = [`verdict=${result.verdict}${method ? ` method=${method}` : ''} pr=${url} head=${head} contract=${result.contract ?? 'none'}`, ...holds.map((hold) => `hold ${hold.code}: ${hold.detail}`)];
  emit(flags.json, result, lines.join('\n'));
  if (!ok) throw new CommandError(`merge_held: ${holds.map((hold) => hold.code).join(', ')}`, 1, '', { error: 'merge_held' });
}

export const gate = buildCommand({
  func: prGate,
  parameters: {
    flags: { pr: stringFlag('The active PR to check when the task has several.', 'url'), json: jsonFlag },
    positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] },
  },
  docs: { brief: 'Check the pre-merge facts of a task\'s PR; never merges.', ...usageLine('<task> [--pr <url>] [--json]') },
});
