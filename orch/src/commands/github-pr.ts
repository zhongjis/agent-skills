import { isAbsolute } from 'node:path';
import { CommandError } from '../adapters/exec.ts';
import { gh } from '../adapters/gh.ts';
import { git } from '../adapters/git.ts';
import { json, object } from './intake-data.ts';
import { ancestor, targetTip, validSha, type Target } from './github-target.ts';
import { readPrSnapshot } from './pr-snapshot.ts';
export { inspectRelease } from './github-target.ts';

type AuthorizedTarget = Target & { readonly source: string };
type Inspect = { readonly signal?: AbortSignal; };
type PrRead = Inspect & { readonly branch?: string };

class PrObservationMismatch extends CommandError {
  readonly name = 'PrObservationMismatch';

  constructor(url: string) { super(`PR changed during observation: ${url}`, 2); }
}

function refuse(message: string): never { throw new CommandError(message); }
function identify(url: string) {
  const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/i.exec(url);
  if (!match?.[1] || !match[2]) refuse(`expected a GitHub PR URL: ${url}`);
  const repo = match[1].toLowerCase();
  return { repo, canonical: `https://github.com/${repo}/pull/${match[2]}` };
}

export async function sourceOrigins(source: string): Promise<readonly string[]> {
  // Use the source checkout's recorded identity. Transport rewrites (insteadOf) do not authorize another GitHub repository.
  try {
    const raw = await git(['config', '--local', '--null', '--get-all', 'remote.origin.url'], { cwd: source });
    return raw.endsWith('\0') ? raw.slice(0, -1).split('\0') : [];
  } catch (error) {
    if (error instanceof CommandError && (error.code === 1 || error.code === 128)) return [];
    throw error;
  }
}

export function githubRepoOf(origins: readonly string[]): string | undefined {
  const [origin] = origins;
  if (origins.length !== 1 || !origin) return;
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(origin);
  if (match?.[1] && match[2] && !['.', '..'].includes(match[2])) return `${match[1]}/${match[2]}`.toLowerCase();
}

export async function authorizedTarget(source: string, branch: string): Promise<AuthorizedTarget> {
  if (!isAbsolute(source) || !branch) refuse('PR requires a recorded source checkout and explicit target branch');
  const origins = await sourceOrigins(source);
  const repo = githubRepoOf(origins);
  if (!repo) refuse(origins.length !== 1 || !origins[0] ? 'source checkout requires one origin URL' : 'source origin does not identify a GitHub repository');
  await git(['check-ref-format', `refs/heads/${branch}`], { cwd: source });
  return { source, repo, branch };
}

async function samplePr(url: string, options: PrRead) {
  const { repo, canonical } = identify(url);
  const fields = 'url,baseRefName,state,headRefOid,mergeCommit,mergedAt,isDraft,mergeable,reviewDecision,mergeStateStatus,autoMergeRequest';
  const [snapshot, text] = await Promise.all([readPrSnapshot(canonical, options.signal), gh(['pr', 'view', canonical, '--json', fields], options)]);
  const v = json(text, 'gh pr view');
  if (!object(v) || typeof v['url'] !== 'string' || identify(v['url']).canonical !== canonical || typeof v['baseRefName'] !== 'string' || !v['baseRefName'] ||
    !validSha(snapshot.head_sha) || !validSha(v['headRefOid']) || typeof v['isDraft'] !== 'boolean' || typeof v['mergeable'] !== 'string' ||
    !Object.hasOwn(v, 'reviewDecision') || !Object.hasOwn(v, 'autoMergeRequest') || typeof v['mergeStateStatus'] !== 'string' ||
    (v['state'] !== 'OPEN' && v['state'] !== 'CLOSED' && v['state'] !== 'MERGED')) refuse('invalid gh PR details');
  if (options.branch !== undefined && v['baseRefName'] !== options.branch) throw new CommandError('PR target changed', 2);
  const merge = v['mergeCommit'];
  const mergeSha = object(merge) ? merge['oid'] : merge;
  if ((mergeSha !== null && !validSha(mergeSha)) || (snapshot.merge_commit_sha !== null && !validSha(snapshot.merge_commit_sha))) refuse('invalid PR merge commit');
  const mergedAt = typeof v['mergedAt'] === 'string' ? Date.parse(v['mergedAt']) : null;
  if (v['state'] === 'MERGED' && (!mergeSha || mergedAt === null || !Number.isFinite(mergedAt))) refuse('merged PR missing commit or timestamp');
  if (mergeSha !== snapshot.merge_commit_sha || v['headRefOid'] !== snapshot.head_sha ||
    v['state'] !== snapshot.state || v['mergeStateStatus'] !== snapshot.merge_state) return;
  return {
    url, repo, branch: v['baseRefName'], state: snapshot.state, head: snapshot.head_sha, mergeSha, mergedAt,
    queue: snapshot.merge_queue_state ?? (v['autoMergeRequest'] ? 'AUTO_MERGE' : null), mergeState: snapshot.merge_state,
    draft: v['isDraft'], mergeable: v['mergeable'] === 'MERGEABLE' && ['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(snapshot.merge_state),
    approvals: v['reviewDecision'] === 'APPROVED' || v['reviewDecision'] === '' || v['reviewDecision'] === null,
    threads: snapshot.unresolved_threads, checks: snapshot.checks.status, buckets: snapshot.checks.buckets, bots: snapshot.bots,
    botHash: snapshot.bot_state_hash, windowStarted: snapshot.bot_window_started_at, status: snapshot.status,
  } as const;
}
export async function readPr(url: string, options: PrRead = {}) {
  // GitHub may advance between the two reads. Never combine different generations of evidence.
  const sample = await samplePr(url, options) ?? await samplePr(url, options);
  if (!sample) throw new PrObservationMismatch(url);
  return sample;
}
export type PrSnapshot = Awaited<ReturnType<typeof readPr>>;

export async function verifyOnTarget(options: Inspect & { readonly cwd: string }, pr: PrSnapshot): Promise<boolean> {
  if (pr.state !== 'MERGED' || !pr.mergeSha) return false;
  const tip = await targetTip(pr, options);
  return ancestor(pr.mergeSha, tip, options);
}
