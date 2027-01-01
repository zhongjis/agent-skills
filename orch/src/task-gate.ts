import { hostTerminal } from './conversation.ts';
import { buildCommand } from '@stricli/core';
import { join } from 'node:path';
import { history, orchestrator, requireUnpublished } from './events.ts';
import type { History } from './events.ts';
import { refuse } from './activity.ts';
import { reviewAudit } from './findings.ts';
import { field, ownsReceipt, show, type Bead } from './bd.ts';
import { finishLine } from './delivery.ts';
import { CommandError, uncertain } from './exec.ts';
import { emit, isDispatchMode, outputFlags, stringFlag, usageLine } from './flags.ts';
import type { DispatchMode } from './flags.ts';
import { githubRepoOf, present, sourceOrigins } from './git-repo.ts';
import { readinessHolds } from './publication.ts';
import { BOT_WINDOW, evaluateOnce } from './gh-pr.ts';
import { callerTerminal } from './hc.ts';
import { landingWorker, mayWorkerLand, requireLandingAssignment } from './records.ts';
import { localFacts, localRef, locked, recordTargetHint } from './settle.ts';

type Hold = { readonly code: string; readonly detail: string };
const mergeStates = new Set(['CLEAN', 'HAS_HOOKS', 'UNSTABLE']);

function unread(message: string): never {
  return uncertain(message, { error: 'gate_uncertain' });
}

type Snapshot = Awaited<ReturnType<typeof evaluateOnce>>;
type OpenPr = Extract<Snapshot, { phase: 'pre_merge' }>;

function sameHead(recorded: string | undefined, head: string): boolean {
  return recorded !== undefined && recorded.length >= 7 && head.startsWith(recorded);
}

function botHold(snapshot: OpenPr): Hold | undefined {
  if (snapshot.status !== 'waiting' || snapshot.checks.status !== 'green' && !Object.values(snapshot.bots).includes('pending')) return;
  const started = snapshot.bot_window_started_at;
  const detail = started === null ? 'review bot window start unknown; retry the gate'
    : 'waiting for a review bot; retry at ' + new Date(Math.ceil((started + BOT_WINDOW) * 1000)).toISOString();
  return { code: 'bot_review_missing', detail };
}

async function collides(repo: string, additions: string) {
  for (const path of additions.split('\0').filter(Boolean)) {
    let current = repo;
    for (const part of path.split('/')) {
      current = join(current, part);
      const entry = await present(current);
      if (!entry) break;
      if (!entry.isDirectory() || current === join(repo, path)) return true;
    }
  }
  return false;
}

async function taskGate(flags: { readonly pr?: string; readonly local?: boolean; readonly json: boolean }, id: string): Promise<void> {
  const caller = await callerTerminal(hostTerminal());
  const worker = caller.isWorker ? landingWorker(caller) : undefined;
  const found: { local?: boolean; prepared?: { readonly task: Bead; readonly checkout: string; readonly authorized: string; readonly number: string; readonly single: boolean; readonly url: string; readonly expected: string;
    readonly mode: DispatchMode | null; readonly events: History; readonly workers: ReadonlySet<string>; readonly readiness: History; readonly noCi: boolean; readonly held: readonly Hold[] } } = {};
  await locked(id, { dryRun: true, json: flags.json, ...(worker ? { gateWorkerOwner: worker.owner } : {}) }, async (scope, facts) => {
    const { task, events, urls, workers } = facts;
    if (worker) await requireLandingAssignment(task, worker);
    const line = finishLine(task);
    if (flags.local && (flags.pr || task.metadata['mode'] !== 'manual')) refuse('--local requires manual mode without --pr', 1, { error: 'local_mode_required' });
    if (!flags.local && task.metadata['mode'] === 'manual') refuse('manual mode forbids PR landing', 1, { error: 'no_landing' });
    const local = flags.local || line === 'local-squash';
    if (line === 'local' || line === 'pushed' || line === 'pr-open') refuse(`no landing for --delivery ${line}`, 1, { error: 'no_landing' });
    if (local) requireUnpublished(task, events);
    if (!local && !urls.length) refuse(`${task.id} has no active PR`, 1, { error: 'no_active_pr' });
    if (flags.pr !== undefined && !urls.includes(flags.pr)) refuse(`${flags.pr} is not an active PR of ${task.id}; active: ${urls.join(', ')}`, 1, { error: 'pr_not_active' });
    const [url, ...others] = flags.pr ? [flags.pr] : urls;
    if (!local && (!url || others.length)) refuse(`${task.id} has ${urls.length} active PRs: ${urls.join(', ')}; pick one with --pr`, 1, { error: 'pr_ambiguous' });
    const held: Hold[] = [];
    const expected = field(task.metadata, 'target');
    if (local && task.status === 'blocked') held.push({ code: 'task_blocked', detail: 'task status is blocked' });
    else if (task.metadata['blocked_reason']) held.push({ code: 'task_blocked', detail: `blocked_reason=${String(task.metadata['blocked_reason'])}` });
    for (const dep of task.deps.filter((entry) => entry.type === 'blocks')) {
      const settled = (await history(dep.id)).findLast((event) => orchestrator(event) && event.name === 'settled');
      if ((await show(dep.id)).status !== 'closed' || settled?.fields.get('result') !== 'succeeded') held.push({ code: 'prerequisite_unsettled', detail: `${dep.id} is not settled succeeded` });
    }
    if (!expected) held.push({ code: 'target_missing', detail: recordTargetHint(task.id) });
    const mode = task.metadata['mode'];
    if (local) {
      const { head, claims, tip, reported, target, branch } = await localFacts(scope, facts);
      const targetTip = target ? await localRef(scope.repo, `refs/heads/${target}`) : undefined;
      const sourceBranch = await scope.proofGit('branch', '--show-current');
      const clean = !await scope.proofGit('--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none');
      if (flags.local && targetTip && tip && await scope.proofGit('rev-list', '-1', targetTip, '^' + tip, '--')) {
        held.push({ code: 'target_moved', detail: 'merge the target into the worker branch, retest and renew claims' });
      }
      if (!head || claims !== 'clear') held.push({ code: 'claims_missing', detail: 'audit the reviewed head and target' });
      if (!tip || reported !== tip || head !== tip) held.push({ code: 'report_head_mismatch', detail: 'the report, audit and worker branch must agree' });
      if (branch === target) held.push({ code: 'landing_branch_protected', detail: target });
      if (!targetTip || sourceBranch !== target) held.push({ code: 'source_target_mismatch', detail: target });
      if (!clean) held.push({ code: 'source_dirty', detail: scope.repo });
      if (!held.length && targetTip && tip) {
        // With a clean checkout only additions can shadow ignored paths. Count renames as delete/add.
        const additions = await scope.proofGit('diff', '--no-renames', '--name-only', '--diff-filter=A', '-z', targetTip, tip, '--');
        if (await collides(scope.repo, additions)) held.push({ code: 'source_collision', detail: 'an incoming path overlaps local files or directories' });
      }
      const audit = await reviewAudit(task, events, tip);
      held.push(...audit.holds);
      const verdict = held.length ? 'hold' : 'ok';
      emit(flags.json, { verdict, ...audit.evidence, holds: held, mode, head_sha: head ?? null, branch_tip: tip ?? null, target, target_tip: targetTip ?? null,
        source_branch: sourceBranch, source_clean: clean, claims: claims ?? null },
        [`verdict=${verdict} mode=${mode} head=${head} branch_tip=${tip} target=${target} target_tip=${targetTip} source_branch=${sourceBranch} source_clean=${clean} claims=${claims}`,
          ...audit.lines, ...held.map(h => `hold ${h.code}: ${h.detail}`)].join('\n'));
      if (held.length) throw new CommandError(`merge_held: ${held.map(h => h.code).join(', ')}`, 1, '', { error: 'merge_held' });
      found.local = true;
      return;
    }
    if (!url) return refuse('task gate: no PR selected', 1, { error: 'internal' });
    const authorized = githubRepoOf(await sourceOrigins(scope.repo));
    const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
    if (!authorized || !match || match[1]?.toLowerCase() !== authorized) refuse(`PR repository is not authorized: ${url}`, 1, { error: 'pr_repo_unauthorized' });
    const assigned = task.status === 'in_progress' && task.assignee.startsWith('w-') && mayWorkerLand(task) ? task.assignee : undefined;
    const readiness = events.filter(event => event.name === 'ready' && event.fields.get('pr') === url && event.fields.get('target') === expected
      && (ownsReceipt(scope.epic, event.comment.author) || event.comment.author === assigned));
    found.prepared = { task, checkout: scope.repo, single: urls.length === 1, authorized, number: match[2] ?? '', url, expected,
      mode: isDispatchMode(mode) ? mode : null, events, workers, readiness, noCi: task.metadata['no_ci'] === 'yes', held };
  });
  const { prepared } = found;
  if (found.local) return;
  if (!prepared) return refuse('task gate: no result', 1, { error: 'internal' });
  const { checkout, authorized, number, url, expected, mode, events, workers, readiness, noCi } = prepared;
  const holds = [...prepared.held];

  let snapshot: Snapshot;
  try {
    snapshot = await evaluateOnce({ repo: authorized, number: Number(number), cwd: checkout }, noCi ? {
      fullRunPassed: head => readiness.some(event => event.fields.get('full') === 'pass' && event.fields.get('head') === head),
    } : {});
  } catch (error) {
    if ((error instanceof CommandError && error.code === 2) || error instanceof SyntaxError) return unread(`snapshot: ${error.message}`);
    throw error;
  }
  const { head_sha: head, base } = snapshot;
  if (snapshot.phase !== 'pre_merge') holds.push({ code: 'pr_not_open', detail: `state=${snapshot.state}` });
  else {
    holds.push(...readinessHolds(snapshot));
    const mergeState = snapshot.merge_state;
    if (!mergeStates.has(mergeState)) holds.push({ code: 'merge_state', detail: `merge_state=${mergeState}` });
    if (snapshot.checks.ci_present) {
      holds.push({ code: 'no_ci_checks_present', detail: 'observed or required checks contradict recorded no_ci=yes' });
    }
    const ready = readiness.filter(event => sameHead(event.fields.get('head'), head));
    const bot = botHold(snapshot);
    if (bot) holds.push(bot);
    const report = events.findLast(event => event.name === 'report' && workers.has(event.comment.author)
      && (event.fields.has('pr') ? event.fields.get('pr') === url : prepared.single));
    const reported = report?.fields.get('head');
    if (!sameHead(reported, head)) holds.push({ code: 'report_head_mismatch', detail: `latest worker report ${reported ? `names head ${reported}` : 'is missing or has no head'}, PR head is ${head}` });
    if (expected && ready.length === 0) holds.push({ code: 'ready_missing', detail: `no authorized event=ready for pr=${url} target=${expected} head=${head}` });
    if (expected && base !== expected) holds.push({ code: 'target_mismatch', detail: `PR targets ${base}, task expects ${expected}` });
    const queued = snapshot.merge_queue_state;
    if (snapshot.auto_merge || (queued !== null && queued !== undefined)) {
      holds.push({ code: 'merge_in_progress', detail: `autoMergeRequest=${!snapshot.auto_merge ? 'none' : 'set'} merge_queue_state=${String(queued ?? 'none')}; monitor it, do not submit another merge` });
    }
  }
  const audit = await reviewAudit(prepared.task, events, head);
  holds.push(...audit.holds);
  const ok = !holds.length;
  const method = ok && snapshot.phase === 'pre_merge' ? snapshot.method : null;
  const result = { ...audit.evidence, verdict: ok ? 'ok' : 'hold', holds, method, head_sha: head, pr: url, mode, target: expected || null };
  const lines = [`verdict=${result.verdict}${method ? ` method=${method}` : ''} pr=${url} head=${head} mode=${mode ?? 'unknown'} target=${expected || 'unknown'}`, ...audit.lines, ...holds.map((hold) => `hold ${hold.code}: ${hold.detail}`)];
  emit(flags.json, result, lines.join('\n'));
  if (!ok) throw new CommandError(`merge_held: ${holds.map((hold) => hold.code).join(', ')}`, 1, '', { error: 'merge_held' });
}

export const gate = buildCommand({
  func: taskGate,
  parameters: {
    flags: { local: { kind: 'boolean', optional: true, withNegated: false, brief: 'Check a manual local squash.' }, pr: stringFlag('The active PR to check when the task has several.', 'url'), ...outputFlags },
    positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] },
  },
  docs: { brief: 'Check pre-merge facts, including the recorded PR or local squash target. Never merges.', ...usageLine('<task> [--local] [--pr <url>] [--json | --text]') },
});
