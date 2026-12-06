import { activeEpics, isBeadId } from '../adapters/bd.ts';
import { gh } from '../adapters/gh.ts';
import { CommandError, run } from '../adapters/exec.ts';
import { show, readBeads, object } from './intake-data.ts';
import type { IntakeBead } from './intake-data.ts';
import { history, orchestrator } from './events.ts';
import type { History } from './events.ts';
import { authorizedTarget, readPr, verifyOnTarget, inspectRelease } from './github-pr.ts';
import type { PrSnapshot } from './github-pr.ts';

export async function taskFacts(id: string) {
  if (!isBeadId(id)) throw new CommandError('invalid task ID', 2);
  const task = await show(id);
  const events = await history(id);
  const urls = new Set<string>();
  const raw: unknown = typeof task.metadata['prs'] === 'string' ? JSON.parse(task.metadata['prs']) : task.metadata['prs'] ?? [];
  if (!Array.isArray(raw)) throw new CommandError('invalid prs');
  for (const entry of raw) {
    const url = typeof entry === 'string' ? entry : object(entry) ? entry['url'] ?? entry['pr'] : undefined;
    if (typeof url !== 'string') throw new CommandError('invalid PR URL');
    urls.add(url);
  }
  // Reports count from every worker an orchestrator dispatched on this task, not only the current
  // assignee: settlement must not depend on who holds the claim at close time.
  const workers = new Set(events.flatMap(e => orchestrator(e) && e.name === 'dispatched' ? [e.fields.get('agent') ?? ''] : []).filter(Boolean));
  if (/^w-/.test(task.assignee)) workers.add(task.assignee);
  const replaced = new Set<string>();
  for (const event of events) {
    if (event.name !== 'report' || !workers.has(event.comment.author)) continue;
    const url = event.fields.get('pr'), prior = event.fields.get('replaces');
    if (url) urls.add(url);
    if (prior) replaced.add(prior);
  }
  return { task, events, workers, urls: [...urls].filter(url => !replaced.has(url)) };
}

export async function observeTaskPr(task: IntakeBead, url: string) {
  let parent = task;
  while (parent.parents[0]) parent = await show(parent.parents[0]);
  const source = task.metadata['repo'] ?? parent.metadata['repo'];
  const raw = task.metadata['orch_definition'];
  const definition: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const landing = object(definition) ? definition['landing'] : undefined;
  let branch = task.metadata['target'] ?? (object(landing) ? landing['target'] : undefined) ?? parent.metadata['target'];
  if (typeof source !== 'string') throw new CommandError('PR requires recorded repo');
  if (branch === undefined) {
    const details: unknown = JSON.parse(await gh(['pr', 'view', url, '--json', 'baseRefName']));
    branch = object(details) ? details['baseRefName'] : undefined;
  }
  if (typeof branch !== 'string') throw new CommandError('PR requires a target branch');
  const authority = await authorizedTarget(source, branch);
  if (!url.toLowerCase().startsWith(`https://github.com/${authority.repo}/pull/`)) throw new CommandError('PR repository is not authorized');
  const pr = await readPr(url, { branch });
  // Probe from the source checkout: a worker worktree is disposable and may already be reaped.
  return { pr, cwd: source, parent };
}

export async function releaseStatus(task: IntakeBead, observation: { readonly pr: PrSnapshot; readonly cwd: string }): Promise<'released' | 'pending' | 'blocked'> {
  const { pr, cwd } = observation;
  if (pr.state !== 'MERGED') return 'pending';
  if (!await verifyOnTarget({ cwd }, pr)) throw new CommandError(`refused: merge SHA ${pr.mergeSha} is not on target`);
  const check = task.metadata['deploy_check'];
  if (check !== undefined) {
    if (!Array.isArray(check) || !check.every((v): v is string => typeof v === 'string' && !v.includes('\0')) || !check[0]) throw new CommandError('deploy_check must be a nonempty argv array');
    const remaining = 3_600_000 - (Date.now() - (pr.mergedAt ?? 0));
    if (remaining <= 0) return 'blocked';
    try {
      await run(check[0], check.slice(1), { cwd, env: { ...process.env, ORCH_MERGE_SHA: pr.mergeSha ?? '' }, signal: AbortSignal.timeout(Math.ceil(remaining)) });
      return 'released';
    } catch (error) {
      if (!(error instanceof CommandError) && !(error instanceof Error && error.name === 'AbortError')) throw error;
      return 'blocked';
    }
  }
  const status = await inspectRelease({ cwd }, pr);
  return status === 'held' ? 'blocked' : status === 'pending' ? 'pending' : 'released';
}

export async function unreleasedPeers(task: IntakeBead, pr: PrSnapshot): Promise<readonly string[]> {
  const held: string[] = [];
  for (const epic of await activeEpics()) {
    const pending = [epic.id];
    while (pending.length) {
      const parent = pending.shift();
      if (!parent) break;
      for (const child of await readBeads(['list', '--parent', parent, '--all', '--limit', '0'])) {
        pending.push(child.id);
        // A closed peer settled with its release verified (or was dropped); it holds nothing.
        if (child.id === task.id || child.status === 'closed') continue;
        const facts = await taskFacts(child.id);
        for (const url of facts.urls) {
          const observation = await observeTaskPr(child, url);
          if (observation.pr.repo !== pr.repo || observation.pr.branch !== pr.branch || observation.pr.state !== 'MERGED') continue;
          const released = facts.events.some(e => orchestrator(e) && e.name === 'released' && e.fields.get('pr') === url && (e.fields.get('sha') ?? e.fields.get('merged_sha')) === observation.pr.mergeSha);
          if (!released && await releaseStatus(child, observation) !== 'released') held.push(child.id);
        }
      }
    }
  }
  return held;
}

export function latest(events: History, name: string, head: string) {
  return events.findLast(e => orchestrator(e) && e.name === name && e.fields.get('head') === head);
}
