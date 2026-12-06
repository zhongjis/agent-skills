import { CommandError, run, type RunOptions } from '../adapters/exec.ts';
import { gh } from '../adapters/gh.ts';
import { git } from '../adapters/git.ts';
import { json, object, type JsonObject } from './intake-data.ts';

export type Release = 'pending' | 'deployed' | 'not-configured' | 'not-deployed' | 'held';
export type Target = { readonly repo: string; readonly branch: string };
type Probe = Pick<RunOptions, 'cwd' | 'signal'>;
type Merged = Target & { readonly mergeSha: string | null; readonly mergedAt: number | null };
const hour = 3_600_000;
export const validSha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

function invalid(message: string): never { throw new CommandError(`Actions: ${message}`); }

// Use GitHub's base repo as the authority, never FETCH_HEAD or a stale tracking ref.
export async function targetTip(target: Target, options: RunOptions): Promise<string> {
  const ref = json(await gh(['api', `repos/${target.repo}/git/ref/heads/${encodeURIComponent(target.branch)}`], options), 'gh ref');
  if (!object(ref) || !object(ref['object']) || !validSha(ref['object']['sha'])) invalid('invalid target ref');
  const sha = ref['object']['sha'];
  try { await git(['--no-replace-objects', 'cat-file', '-e', `${sha}^{commit}`], options); }
  catch (error) {
    if (!(error instanceof CommandError)) throw error;
    await git(['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', sha], options);
  }
  return sha;
}

export async function ancestor(old: string, tip: string, options: RunOptions): Promise<boolean> {
  try { await git(['--no-replace-objects', 'merge-base', '--is-ancestor', old, tip], options); return true; }
  catch (error) { if (error instanceof CommandError && error.code === 1) return false; throw error; }
}

async function pages(endpoint: string, key: string, options: RunOptions): Promise<readonly JsonObject[]> {
  const data = json(await gh(['api', '--paginate', '--slurp', endpoint], options), 'gh Actions');
  if (!Array.isArray(data) || !data.length) invalid(`invalid ${key} pages`);
  const rows: JsonObject[] = [];
  let count = 0;
  for (const page of data) {
    if (!object(page) || typeof page['total_count'] !== 'number') invalid(`invalid ${key} count`);
    const entries = page[key];
    if (!Array.isArray(entries) || !entries.every(object)) invalid(`invalid ${key} list`);
    rows.push(...entries);
    count = Math.max(count, page['total_count']);
  }
  if (rows.length < count) invalid(`incomplete ${key} list`);
  return rows;
}

const workflowPath = (path: unknown): path is string => typeof path === 'string' && /^\.github\/workflows\/[^/\x00]+\.ya?ml$/.test(path);
type Definition = { readonly on: unknown; readonly environments: readonly { readonly id: string; readonly name: string; readonly environment: string }[]; readonly otherJobs: readonly string[] };
async function definition(source: { readonly repo: string; readonly path: string; readonly sha: string }, options: RunOptions, depth = 0): Promise<Definition> {
  const path = source.path.split('/').map(encodeURIComponent).join('/');
  const text = await gh(['api', '-H', 'Accept: application/vnd.github.raw+json', `repos/${source.repo}/contents/${path}?ref=${source.sha}`], options);
  const workflow = json(await run('yq', ['-p', 'yaml', '-o', 'json', '.', '-'], { ...options, input: text }), 'workflow YAML');
  if (!object(workflow) || !object(workflow['jobs'])) invalid(`invalid workflow ${source.path}`);
  const otherJobs: string[] = [];
  const environments: { id: string; name: string; environment: string }[] = [];
  for (const [id, job] of Object.entries(workflow['jobs'])) {
    if (!object(job)) invalid(`invalid job ${id}`);
    if (job['name'] !== undefined && typeof job['name'] !== 'string') invalid(`invalid job name ${id}`);
    const name = job['name'] ?? id;
    // A job calling a local reusable workflow deploys when the callee does; GitHub names its jobs "<caller> / <callee>".
    const uses = typeof job['uses'] === 'string' ? job['uses'].replace(/^\.\//, '') : '';
    if (!Object.hasOwn(job, 'environment') && workflowPath(uses)) {
      if (depth >= 4) invalid(`reusable workflow nesting too deep at ${uses}`);
      const callee = await definition({ ...source, path: uses }, options, depth + 1);
      const [first] = callee.environments;
      if (first) environments.push({ id, name, environment: first.environment });
      else otherJobs.push(name);
      continue;
    }
    if (!Object.hasOwn(job, 'environment')) { otherJobs.push(name); continue; }
    const value = job['environment'];
    const environment = object(value) ? value['name'] : value;
    if (typeof environment !== 'string' || !environment) invalid(`invalid environment on ${id}`);
    environments.push({ id, name, environment });
  }
  return { on: workflow['on'], environments, otherJobs };
}

// GitHub branch filters are not shell globs: + and ? quantify the previous atom.
// Track reachable offsets so an untrusted chain of wildcards cannot backtrack exponentially.
function matchesBranch(pattern: string, branch: string): boolean {
  const atoms = pattern.match(/\\.|\[[A-Za-z0-9-]+\]|\*\*\/|\*\*|\*|./gu) ?? [];
  const chars = [...branch];
  let starts = new Set([0]);
  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i];
    const ends = new Set<number>();
    if (atom === '*' || atom === '**' || atom === '**/') {
      let reachable = false;
      for (let n = 0; n <= chars.length; n++) {
        reachable ||= starts.has(n);
        if (starts.has(n) || (reachable && (atom !== '**/' || chars[n-1] === '/'))) ends.add(n);
        if (atom === '*' && chars[n] === '/') reachable = false;
      }
    } else if (atom !== undefined) {
      const modifier = atoms[i+1];
      if (modifier === '?' || modifier === '+') i++;
      const range = atom.startsWith('[') && atom.length > 1 ? new RegExp(`^${atom}$`, 'u') : undefined;
      const literal = atom.replace(/^\\/, '');
      for (let n = 0; n <= chars.length; n++) {
        if (modifier === '?' && starts.has(n)) ends.add(n);
        if (!starts.has(n) && !(modifier === '+' && ends.has(n))) continue;
        const c = chars[n];
        if (c !== undefined && (range ? range.test(c) : c === literal)) ends.add(n+1);
      }
    }
    starts = ends;
  }
  return starts.has(chars.length);
}

function pushTo(on: unknown, branch: string): boolean {
  if (typeof on === 'string') return on === 'push';
  if (Array.isArray(on)) return on.includes('push');
  if (!object(on) || !Object.hasOwn(on, 'push')) return false;
  const rule = on['push'];
  if (rule === null) return true;
  if (!object(rule)) invalid('invalid push trigger');
  const include = rule['branches'];
  const exclude = rule['branches-ignore'];
  if (include === undefined && exclude === undefined) return !('tags' in rule || 'tags-ignore' in rule);
  const patterns = include ?? exclude;
  if (!Array.isArray(patterns) || !patterns.every((v): v is string => typeof v === 'string')) invalid('invalid branch filters');
  let matched = false;
  for (const pattern of patterns) {
    const negative = pattern.startsWith('!');
    const glob = negative ? pattern.slice(1) : pattern;
    if (matchesBranch(glob, branch)) matched = !negative;
  }
  return include === undefined ? !matched : matched;
}

export async function deploymentBusy(target: Target, options: RunOptions): Promise<boolean> {
  const endpoint = `repos/${target.repo}/actions/runs?per_page=100&branch=${encodeURIComponent(target.branch)}`;
  for (const status of ['in_progress', 'queued', 'waiting', 'pending', 'requested']) {
    for (const row of await pages(`${endpoint}&status=${status}`, 'workflow_runs', options)) {
      if (typeof row['name'] === 'string' && /deploy|release/i.test(row['name'])) return true;
      if (!workflowPath(row['path']) || !validSha(row['head_sha'])) invalid('unidentified active workflow');
      if ((await definition({ repo: target.repo, path: row['path'], sha: row['head_sha'] }, options)).environments.length) return true;
    }
  }
  return false;
}

type Workflow = Awaited<ReturnType<typeof definition>>;
function jobName(display: string, template: string): boolean {
  if (display === template || display.startsWith(`${template} (`) || display.startsWith(`${template} / `)) return true;
  const parts = template.split(/\$\{\{.*?\}\}/gs);
  if (parts.length < 2) return false;
  const first = parts.shift() ?? '', last = parts.pop() ?? '';
  if (!display.startsWith(first) || !display.endsWith(last)) return false;
  let offset = first.length;
  for (const part of parts) {
    const at = display.indexOf(part, offset);
    if (at < 0) return false;
    offset = at + part.length;
  }
  return offset + last.length <= display.length;
}

async function jobOutcome(endpoint: string, workflow: Workflow, options: RunOptions): Promise<Release> {
  const jobs = await pages(endpoint, 'jobs', options);
  let pending = false;
  let skipped = false;
  for (const deployment of workflow.environments) {
    const others = [...workflow.otherJobs, ...workflow.environments.filter(job => job !== deployment).map(job => job.name)];
    const rows = jobs.filter(job => typeof job['name'] === 'string' && jobName(job['name'], deployment.name));
    // A matrix expansion must have an identifiable job; another job's success is not proof.
    if (!rows.some(job => typeof job['name'] === 'string' && !others.some(other => jobName(String(job['name']), other)))) pending = true;
    for (const row of rows) {
      if (row['status'] !== 'completed') pending = true;
      else if (row['conclusion'] === 'skipped') skipped = true;
      else if (row['conclusion'] !== 'success') return 'held';
    }
  }
  return pending ? 'pending' : skipped ? 'not-deployed' : 'deployed';
}

async function workflowPaths(mergeSha: string, options: Probe) {
  const paths = await git(['--no-replace-objects', 'ls-tree', '-rz', '--full-tree', '--name-only', mergeSha, '--', ':(top).github/workflows'], options);
  return paths.split('\0').filter(workflowPath);
}

export async function inspectRelease(options: Probe, pr: Merged): Promise<Release> {
  const { mergeSha, mergedAt } = pr;
  if (!validSha(mergeSha) || mergedAt === null || !Number.isFinite(mergedAt)) invalid('release requires a verified merge');
  const age = Date.now() - mergedAt;
  const waiting = age >= hour ? 'held' : 'pending';
  const tip = await targetTip(pr, options);
  if (!await ancestor(mergeSha, tip, options)) invalid('merge not on target');
  const paths = await workflowPaths(mergeSha, options);
  const workflows = new Map<string, Workflow>();
  for (const path of paths) {
    const workflow = await definition({ repo: pr.repo, path, sha: mergeSha }, options);
    if (workflow.environments.length && pushTo(workflow.on, pr.branch)) workflows.set(path, workflow);
  }
  if (!workflows.size) return 'not-configured';
  const since = encodeURIComponent(`>=${new Date(mergedAt - 60_000).toISOString()}`);
  const endpoint = `repos/${pr.repo}/actions/runs?per_page=100&branch=${encodeURIComponent(pr.branch)}&event=push&created=${since}`;
  const runs = await pages(endpoint, 'workflow_runs', options);
  const outcomes: Release[] = [];
  for (const [path, expected] of workflows) {
    let exact: Release | undefined;
    let newer: Release | undefined;
    for (const row of runs) { // GitHub returns newest first; unrelated branch histories never prove a deploy.
      if (row['path'] !== path) continue;
      const sha = row['head_sha'];
      if (!validSha(sha) || !Number.isSafeInteger(row['id'])) invalid('invalid push run');
      let build = expected;
      if (sha !== mergeSha) {
        if (!await ancestor(mergeSha, sha, options) || !await ancestor(sha, tip, options)) continue;
        // An identically named CI job at a newer SHA is not proof it still deploys.
        const later = await definition({ repo: pr.repo, path, sha }, options);
        if (!pushTo(later.on, pr.branch) || !expected.environments.every(job => later.environments.some(next => next.id === job.id && next.environment === job.environment))) continue;
        build = later;
      }
      let outcome: Release = waiting;
      if (row['status'] === 'completed') {
        outcome = row['conclusion'] === 'skipped' ? 'not-deployed' : await jobOutcome(`repos/${pr.repo}/actions/runs/${row['id']}/jobs?per_page=100`, build, options);
        if ((outcome === 'pending' || outcome === 'not-deployed') && ['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required'].includes(String(row['conclusion']))) outcome = 'held';
        if (outcome === 'pending') outcome = waiting;
      }
      if (sha === mergeSha || outcome === 'deployed') { exact = outcome; break; }
      // A skipped successor never proves the actual merge's deploy was skipped.
      if (outcome !== 'not-deployed') newer ??= outcome;
    }
    // No run yet is missing evidence, not proof of no deploy: wait, then hold at the hour.
    outcomes.push(exact ?? newer ?? waiting);
  }
  return outcomes.includes('held') ? 'held' : outcomes.includes('pending') ? 'pending' : outcomes.includes('not-deployed') ? 'not-deployed' : 'deployed';
}
