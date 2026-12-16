import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { object } from './bd.ts';
import type { Bead } from './bd.ts';
import { CommandError, gh, sha256, uncertain } from './exec.ts';
import { orchestrator } from './events.ts';
import type { History } from './events.ts';

/** The release contract of a task, resolved in the documented order (events.md "Release contract"). */
export type Source = 'deploy_check' | 'task' | 'agents' | 'decision';
type Named = { readonly kind: 'workflow' | 'environment'; readonly name: string };
/** Where `deploy_check` tasks read their pre-merge active-release window; `undefined` means none was declared. */
type WindowSource = Named | { readonly kind: 'none' } | undefined;
type Release = { readonly kind: 'none'; readonly source: Source } | (Named & { readonly source: Source });
export type Contract =
  | Release
  | { readonly kind: 'deploy_check'; readonly source: 'deploy_check'; readonly argv: readonly string[]; readonly window: WindowSource };

export function describe(contract: Contract): string {
  return contract.kind === 'workflow' || contract.kind === 'environment' ? `${contract.kind}=${contract.name}` : contract.kind;
}

function invalid(message: string): never {
  throw new CommandError(`release_contract_invalid: ${message}`, 1, '', { error: 'release_contract_invalid' });
}

type Declared = { readonly release?: Release; readonly windowNone: boolean };

const declaration = /^[ \t]*(?:[-*][ \t]+)?`?(release|release-window):[ \t]*(.*?)`?[ \t]*$/gm;

/** Lowercase `release: none|workflow=<name>|environment=<name>` and `release-window: none` lines of one text source; other lines with those keys are prose and ignored. */
function declared(text: string, source: Source): Declared {
  const values = new Map<string, Release>();
  let windowNone = false;
  for (const [, key, raw = ''] of text.matchAll(declaration)) {
    const value = raw.trim();
    if (key === 'release-window') {
      if (value === 'none') windowNone = true;
      continue;
    }
    const named = /^(workflow|environment)=(.+)$/.exec(value);
    if (value === 'none') values.set(value, { kind: 'none', source });
    else if (named) values.set(value, { kind: named[1] === 'workflow' ? 'workflow' : 'environment', name: (named[2] ?? '').trim(), source });
  }
  if (values.size > 1) {
    throw new CommandError(`release_ambiguous: ${source} declares several release contracts: ${[...values.keys()].join(', ')}`, 1, '', { error: 'release_ambiguous' });
  }
  const [release] = values.values();
  return { ...release ? { release } : {}, windowNone };
}

function deployCheck(task: Bead): readonly string[] | undefined {
  const raw = task.metadata['deploy_check'];
  if (raw === undefined || raw === null || raw === '') return undefined;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { invalid('deploy_check is not a JSON argv array'); }
  }
  if (!Array.isArray(value) || !value.length || !value.every((part): part is string => typeof part === 'string' && part !== '')) {
    invalid('deploy_check must be a non-empty argv array of strings');
  }
  return value;
}

/** The latest recorded `decided` event whose answer carries a `release:` line (`task note … decided` or `task answer`). */
function decision(events: History): string {
  const found = events.findLast((event) => orchestrator(event) && event.name === 'decided'
    && ['orchestrator', 'user'].includes(event.fields.get('by') ?? '') && /^[ \t]*`?release(-window)?:/m.test(event.fields.get('a') ?? ''));
  return found?.fields.get('a') ?? '';
}

async function agentsText(repo: string): Promise<string> {
  try { return await readFile(join(repo, 'AGENTS.md'), 'utf8'); } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  }
}

/**
 * `deploy_check` metadata, then `release:` in the task definition, the source checkout's `AGENTS.md`, then a recorded
 * decision. Returns `undefined` when no source declares one; empty release history is never a no-deploy declaration.
 */
export async function resolveContract(input: { readonly task: Bead; readonly repo: string; readonly events: History }): Promise<Contract | undefined> {
  const { task, repo, events } = input;
  const definition = [task.description, task.design, task.acceptance].join('\n');
  const argv = deployCheck(task);
  for (const source of ['task', 'agents', 'decision'] as const) {
    const text = source === 'task' ? definition : source === 'agents' ? await agentsText(repo) : decision(events);
    const { release, windowNone } = declared(text, source);
    if (!argv && release) return release;
    if (argv && (windowNone || release?.kind === 'workflow' || release?.kind === 'environment')) {
      return { kind: 'deploy_check', source: 'deploy_check', argv, window: release && release.kind !== 'none' ? release : { kind: 'none' } };
    }
  }
  if (!argv) return undefined;
  return { kind: 'deploy_check', source: 'deploy_check', argv, window: undefined };
}

export function proofContract(contract: Contract): string {
  return contract.kind === 'deploy_check' ? `deploy_check:${sha256(JSON.stringify(contract.argv))}` : describe(contract);
}

export function releasedEvent(events: History, pr: string, sha: string, contract: Contract) {
  return events.find((event) => orchestrator(event) && event.name === 'released'
    && event.fields.get('pr') === pr && event.fields.get('merge_sha') === sha && event.fields.get('contract') === proofContract(contract));
}

/** Settlement gate: every merged PR needs a `released` event for its merge SHA unless the contract is `release: none`. */
export async function requireReleased(input: { readonly task: Bead; readonly repo: string; readonly events: History; readonly merges: readonly { readonly url: string; readonly sha: string }[] }): Promise<void> {
  const { task, repo, events, merges } = input;
  if (!merges.length) return;
  const contract = await resolveContract({ task, repo, events });
  if (contract?.kind === 'none') return;
  const missing = merges.filter(({ url, sha }) => !contract || !releasedEvent(events, url, sha, contract));
  if (!missing.length) return;
  throw new CommandError(`release_unverified: no released event for ${missing.map(({ url, sha }) => `${url} (${sha})`).join(', ')}`, 1, '', { error: 'release_unverified', next: `orch release wait ${task.id}` });
}

/** Every page of a GitHub list endpoint; an API error or malformed pages are uncertain, never an empty list. */
export async function pages(path: string, cwd: string, signal?: AbortSignal): Promise<readonly unknown[]> {
  let slurped: unknown;
  try {
    slurped = JSON.parse(await gh(['api', '--paginate', '--slurp', path], { cwd, signal }));
  } catch (error) {
    if (error instanceof CommandError && error.code === 3) throw error;
    return uncertain(`GitHub ${path.split('?')[0]}: ${error instanceof Error ? error.message : String(error)}`, { error: 'release_uncertain' });
  }
  if (!Array.isArray(slurped)) return uncertain(`GitHub ${path.split('?')[0]}: unexpected response`, { error: 'release_uncertain' });
  return slurped;
}

export type Run = { readonly id: number; readonly name: string; readonly status: string; readonly conclusion: string | null; readonly headSha: string; readonly url: string };

/** Workflow runs across all pages of `actions/runs?<query>`; `total_count` above what was read means partial pages. */
export async function workflowRuns(repo: string, query: string, cwd: string, signal?: AbortSignal): Promise<readonly Run[]> {
  const where = `repos/${repo}/actions/runs`;
  const runs: Run[] = [];
  let total = 0;
  for (const page of await pages(`${where}?${query}&per_page=100`, cwd, signal)) {
    const list = object(page) ? page['workflow_runs'] : undefined;
    if (!object(page) || !Array.isArray(list) || typeof page['total_count'] !== 'number') uncertain(`GitHub ${where}: unexpected response`, { error: 'release_uncertain' });
    total = Math.max(total, page['total_count']);
    for (const run of list) {
      if (!object(run) || typeof run['id'] !== 'number' || typeof run['name'] !== 'string' || typeof run['status'] !== 'string'
        || typeof run['head_sha'] !== 'string' || typeof run['html_url'] !== 'string' || !(run['conclusion'] === null || typeof run['conclusion'] === 'string')) {
        uncertain(`GitHub ${where}: unexpected run`, { error: 'release_uncertain' });
      }
      runs.push({ id: run['id'], name: run['name'], status: run['status'], conclusion: run['conclusion'], headSha: run['head_sha'], url: run['html_url'] });
    }
  }
  if (total > runs.length) uncertain(`GitHub ${where}: read ${runs.length} of ${total} runs`, { error: 'release_uncertain' });
  return runs;
}

export type Deployment = { readonly id: number; readonly environment: string; readonly createdAt: number };

export async function deployments(repo: string, query: string, cwd: string, signal?: AbortSignal): Promise<readonly Deployment[]> {
  const where = `repos/${repo}/deployments`;
  return (await pages(`${where}?${query}&per_page=100`, cwd, signal)).flatMap((page) => {
    if (!Array.isArray(page)) uncertain(`GitHub ${where}: unexpected response`, { error: 'release_uncertain' });
    return page.map((row: unknown) => {
      const created = object(row) && typeof row['created_at'] === 'string' ? Date.parse(row['created_at']) : NaN;
      if (!object(row) || typeof row['id'] !== 'number' || typeof row['environment'] !== 'string' || !Number.isFinite(created)) uncertain(`GitHub ${where}: unexpected deployment`, { error: 'release_uncertain' });
      return { id: row['id'], environment: row['environment'], createdAt: created };
    });
  });
}

/** Newest status first; `undefined` when the deployment has no status yet. */
export async function deploymentState(repo: string, id: number, cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const where = `repos/${repo}/deployments/${id}/statuses`;
  let rows: unknown;
  try { rows = JSON.parse(await gh(['api', `${where}?per_page=100`], { cwd, signal })); } catch (error) {
    return uncertain(`GitHub ${where}: ${error instanceof Error ? error.message : String(error)}`, { error: 'release_uncertain' });
  }
  if (!Array.isArray(rows)) return uncertain(`GitHub ${where}: unexpected response`, { error: 'release_uncertain' });
  const [newest] = rows;
  if (newest === undefined) return undefined;
  if (!object(newest) || typeof newest['state'] !== 'string') return uncertain(`GitHub ${where}: unexpected status`, { error: 'release_uncertain' });
  return newest['state'];
}

export type WindowHold = { readonly code: 'release_window_active' | 'release_window_unverified'; readonly detail: string };
const activeRunStatuses = ['in_progress', 'queued', 'waiting', 'pending', 'requested'] as const;
const activeDeploymentStates = new Set(['queued', 'in_progress', 'pending']);
// ponytail: only deployments created in the last 24h are status-checked; a stuck older one is not seen. Upgrade: page statuses lazily.
const recentDeployment = 24 * 3600 * 1000;

/**
 * Pre-merge active-release window for a resolved contract: `holds` is empty when merging may proceed.
 * workflow: runs of that workflow active on `base`; environment: deployments of it whose newest status is
 * queued/in_progress/pending; none, or `deploy_check` with `release-window: none`: no window; `deploy_check`
 * without a window source, or any API failure or partial page: hold.
 */
export async function activeReleaseWindow(contract: Contract, input: { readonly repo: string; readonly base: string; readonly cwd: string }): Promise<{ readonly holds: readonly WindowHold[] }> {
  const { repo, base, cwd } = input;
  const source: WindowSource = contract.kind === 'deploy_check' ? contract.window : contract.kind === 'none' ? { kind: 'none' } : contract;
  if (!source) return { holds: [{ code: 'release_window_unverified', detail: 'deploy_check has no pre-merge window source; declare release: workflow=<name>, release: environment=<name> or release-window: none' }] };
  if (source.kind === 'none') return { holds: [] };
  const holds: WindowHold[] = [];
  try {
    if (source.kind === 'workflow') {
      const seen = new Set<number>();
      for (const status of activeRunStatuses) {
        for (const run of await workflowRuns(repo, `branch=${encodeURIComponent(base)}&status=${status}`, cwd)) {
          if (run.name !== source.name || seen.has(run.id)) continue;
          seen.add(run.id);
          holds.push({ code: 'release_window_active', detail: `workflow ${source.name} run ${run.url} is ${run.status}` });
        }
      }
    } else {
      for (const deployment of await deployments(repo, `environment=${encodeURIComponent(source.name)}`, cwd)) {
        if (Date.now() - deployment.createdAt > recentDeployment) continue;
        const state = await deploymentState(repo, deployment.id, cwd);
        if (state === undefined || activeDeploymentStates.has(state)) holds.push({ code: 'release_window_active', detail: `environment ${source.name} deployment ${deployment.id} is ${state ?? 'without status'}` });
      }
    }
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    return { holds: [{ code: 'release_window_unverified', detail: error.message }] };
  }
  return { holds };
}
