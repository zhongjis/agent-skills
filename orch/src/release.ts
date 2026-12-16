import { buildCommand, buildRouteMap } from '@stricli/core';
import timers from 'node:timers/promises';
import { addComment } from './bd.ts';
import { encode, refuse } from './activity.ts';
import { CommandError, gh, run, uncertain } from './exec.ts';
import { object } from './bd.ts';
import { emit, jsonFlag, stringFlag, usageLine } from './flags.ts';
import { describe, deploymentState, deployments, proofContract, releasedEvent, resolveContract, workflowRuns } from './release-contract.ts';
import type { Contract } from './release-contract.ts';
import { locked, verifyPr } from './settle.ts';
import type { History } from './events.ts';

type Merge = Awaited<ReturnType<typeof verifyPr>>;
type Released = { readonly pr: string; readonly merge_sha: string; readonly contract: string; readonly evidence: string | null; readonly recorded: boolean };

/** Poll cadence; the env overrides exist for tests. */
function pace() {
  const ms = (name: string, fallback: number) => {
    const value = Number(process.env[name]);
    return process.env[name] !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  return { interval: ms('ORCH_RELEASE_POLL_MS', 20_000), appear: ms('ORCH_RELEASE_APPEAR_MS', 120_000), window: ms('ORCH_RELEASE_DEADLINE_MS', 3_600_000) };
}

function fail(code: string, message: string, next?: string): never {
  throw new CommandError(`${code}: ${message}`, 1, '', { error: code, ...next ? { next } : {} });
}

type Reading = { readonly state: 'absent' | 'pending' } | { readonly state: 'success' | 'failed' | 'approval'; readonly evidence: string };

/** Probe until success; absent beyond the appearance window or pending beyond `deadline` is a timeout. */
async function settleReading(what: string, task: string, deadline: number, probe: (signal: AbortSignal) => Promise<Reading>): Promise<string> {
  const { interval, appear } = pace();
  const started = Date.now();
  // A late first lookup may recover completed evidence without restarting the polling window.
  const signal = AbortSignal.timeout(started >= deadline ? 20_000 : deadline - started);
  const timeout = () => fail('release_timeout', `${what} not finished by the deadline (one hour after merge)`);
  for (;;) {
    const reading = await probe(signal).catch(error => {
      if (signal.aborted) return timeout();
      throw error;
    });
    if (reading.state === 'success') return reading.evidence;
    if (reading.state === 'failed') fail('release_failed', `${what} did not succeed: ${reading.evidence}`);
    if (reading.state === 'approval') fail('release_pending_approval', `${what} waits for approval: ${reading.evidence}`, `approve the deployment, then rerun: orch release wait ${task}`);
    const now = Date.now();
    if (reading.state === 'absent' && now - started >= appear) fail('release_timeout', `${what} did not appear within ${appear / 1000}s of the first lookup`);
    if (now >= deadline) return timeout();
    await timers.setTimeout(Math.min(interval, deadline - now));
    if (Date.now() >= deadline) return timeout();
  }
}

async function verifyRelease(contract: Exclude<Contract, { kind: 'none' }>, merge: Merge, input: { readonly task: string; readonly repo: string; readonly cwd: string }): Promise<string> {
  const { task, repo, cwd } = input;
  const { sha, mergedAt } = merge;
  const deadline = mergedAt + pace().window;
  if (contract.kind === 'deploy_check') {
    const remaining = deadline - Date.now();
    if (remaining <= 0) fail('release_timeout', 'deploy_check deadline (one hour after merge) has passed');
    const [command = '', ...args] = contract.argv;
    try {
      await run(command, args, { cwd, env: { ...process.env, ORCH_MERGE_SHA: sha }, signal: AbortSignal.timeout(remaining) });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') fail('release_timeout', 'deploy_check did not finish by the deadline');
      if (error instanceof CommandError) fail('release_failed', `deploy_check failed: ${error.message}`);
      throw error;
    }
    return 'deploy_check exit 0';
  }
  if (contract.kind === 'workflow') {
    const { name } = contract;
    return settleReading(`workflow ${name}`, task, deadline, async (signal) => {
      const [run] = (await workflowRuns(repo, `head_sha=${sha}`, cwd, signal)).filter((entry) => entry.name === name && entry.headSha === sha).toSorted((a, b) => b.id - a.id);
      if (!run) return { state: 'absent' };
      if (run.status === 'completed') return { state: run.conclusion === 'success' ? 'success' : 'failed', evidence: `${run.url} conclusion=${run.conclusion ?? 'none'}` };
      if (run.status === 'waiting') return { state: 'approval', evidence: run.url };
      return { state: 'pending' };
    });
  }
  const { name } = contract;
  return settleReading(`environment ${name}`, task, deadline, async (signal) => {
    const [deployment] = (await deployments(repo, `sha=${sha}&environment=${encodeURIComponent(name)}`, cwd, signal)).filter((entry) => entry.environment === name).toSorted((a, b) => b.id - a.id);
    if (!deployment) return { state: 'absent' };
    const state = await deploymentState(repo, deployment.id, cwd, signal);
    const evidence = `deployment ${deployment.id} state=${state ?? 'none'}`;
    if (state === 'success') return { state: 'success', evidence };
    if (state === 'failure' || state === 'error' || state === 'inactive') return { state: 'failed', evidence };
    if (state === 'waiting') return { state: 'approval', evidence };
    if (state === undefined || ['queued', 'in_progress', 'pending'].includes(state)) return { state: 'pending' };
    return fail('release_failed', `unknown deployment status ${state} for ${evidence}`);
  });
}

/** Bounded lookup (one page of runs, up to ten environments) of what recently released this base branch. */
export async function candidates(repo: string, base: string, cwd: string): Promise<readonly string[]> {
  const found: string[] = [];
  try {
    const page: unknown = JSON.parse(await gh(['api', `repos/${repo}/actions/runs?branch=${encodeURIComponent(base)}&status=success&per_page=30`], { cwd }));
    if (!object(page) || !Array.isArray(page['workflow_runs'])) throw new Error('invalid workflow listing');
    for (const entry of page['workflow_runs']) if (object(entry) && typeof entry['name'] === 'string') found.push(`workflow=${entry['name']}`);
    const environments = new Set<string>();
    const listing = JSON.parse(await gh(['api', `repos/${repo}/deployments?per_page=30`], { cwd })) as unknown;
    if (!Array.isArray(listing)) throw new Error('invalid deployment listing');
    for (const entry of listing) if (object(entry) && entry['ref'] === base && typeof entry['environment'] === 'string' && typeof entry['id'] === 'number' && environments.size < 10 && !environments.has(entry['environment'])) {
      environments.add(entry['environment']);
      if (await deploymentState(repo, entry['id'], cwd) === 'success') found.push(`environment=${entry['environment']}`);
    }
  } catch (error) {
    return uncertain(`release candidates: ${error instanceof Error ? error.message : String(error)}`, { error: 'release_uncertain' });
  }
  return [...new Set(found)].filter((entry) => !/["\n\r]/.test(entry) && entry.length <= 150);
}

async function releaseWait(flags: { readonly pr?: string; readonly json: boolean }, id: string) {
  const found: { prepared?: { readonly repo: string; readonly contract: Contract | undefined; readonly merges: readonly [Merge, ...Merge[]]; readonly events: History } } = {};
  await locked(id, { dryRun: false, json: flags.json }, async (scope, facts) => {
    const { task, events, urls } = facts;
    if (!urls.length) refuse(`${task.id} has no active PR`, 1, { error: 'no_active_pr' });
    if (flags.pr !== undefined && !urls.includes(flags.pr)) refuse(`${flags.pr} is not an active PR of ${task.id}; active: ${urls.join(', ')}`, 1, { error: 'pr_not_active' });
    const verified: Merge[] = [];
    for (const url of flags.pr ? [flags.pr] : urls) verified.push(await verifyPr(scope, task, url));
    const [head, ...rest] = verified;
    if (!head) return refuse('no PR to verify', 1, { error: 'no_active_pr' });
    found.prepared = { repo: scope.repo, contract: await resolveContract({ task, repo: scope.repo, events }), merges: [head, ...rest], events };
  });
  const { prepared } = found;
  if (!prepared) return refuse('release wait: no result', 1, { error: 'internal' });
  const { repo, contract, merges, events } = prepared;
  if (!contract) {
    const { authorized, target } = merges[0];
    const options = await candidates(authorized, target, repo);
    const answer = options.length === 1 ? `release: ${options[0]}` : 'release: workflow=<name>|environment=<name>|none';
    fail('release_contract_missing', `no release contract for ${id}; candidates from recent successful ${target} releases: ${options.join(', ') || 'none'}. Empty history is not a no-deploy declaration`,
      `orch task note ${id} decided by=orchestrator "q=release contract" "a=${answer}"`);
  }
  const results: Released[] = [];
  for (const merge of merges) {
    const label = describe(contract);
    const prior = releasedEvent(events, merge.url, merge.sha, contract);
    if (prior || contract.kind === 'none') {
      results.push({ pr: merge.url, merge_sha: merge.sha, contract: label, evidence: prior?.fields.get('evidence') ?? null, recorded: false });
      continue;
    }
    if (!Number.isFinite(merge.mergedAt)) fail('pr_merge_unverified', `no mergedAt for ${merge.url}`);
    const evidence = await verifyRelease(contract, merge, { task: id, repo: merge.authorized, cwd: repo });
    await locked(id, { dryRun: false, json: flags.json }, async (scope, facts) => {
      if (releasedEvent(facts.events, merge.url, merge.sha, contract)) return;
      scope.writing();
      await addComment(facts.task.id, `o-${scope.owner}`, `event=released pr=${merge.url} merge_sha=${merge.sha} contract=${encode(proofContract(contract))} evidence=${encode(evidence)}`);
    });
    results.push({ pr: merge.url, merge_sha: merge.sha, contract: label, evidence, recorded: true });
  }
  emit(flags.json, { task: id, released: results },
    results.map((entry) => `released ${entry.pr} merge=${entry.merge_sha} contract=${entry.contract}${entry.evidence ? ` evidence=${entry.evidence}` : ''}`).join('\n'));
}

export const wait = buildCommand({
  func: releaseWait,
  parameters: {
    flags: { pr: stringFlag('Verify only this active PR.', 'url'), json: jsonFlag },
    positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] },
  },
  docs: { brief: 'Wait for the merged PRs of a task to be released and record the evidence.', ...usageLine('<task> [--pr <url>] [--json]') },
});

export const routes = buildRouteMap({ docs: { brief: 'Verify releases of merged work.' }, routes: { wait } });
