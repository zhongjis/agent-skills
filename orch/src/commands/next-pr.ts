import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { CommandError, sha256, stateDir, withLocks } from '../adapters/exec.ts';
import { gh } from '../adapters/gh.ts';
import { git } from '../adapters/git.ts';
import { json, object } from './intake-data.ts';
import { ancestor, deploymentBusy, targetTip, validSha, type Target } from './next-pr-actions.ts';
import { readPrSnapshot } from './pr-snapshot.ts';
export { inspectRelease } from './next-pr-actions.ts';

export type AuthorizedTarget = Target & { readonly source: string };
export type TargetCache = Map<string, Promise<boolean>>;
export type PrContext = AuthorizedTarget & { readonly url: string; readonly bead: string; readonly epic: string; readonly cwd: string; readonly head: string; readonly session?: string };
type Inspect = { readonly signal?: AbortSignal; readonly dryRun?: boolean };
type PrRead = Inspect & { readonly branch?: string };

export class PrObservationMismatch extends CommandError {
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

export async function authorizedTarget(source: string, branch: string): Promise<AuthorizedTarget> {
  if (!isAbsolute(source) || !branch) refuse('PR requires a recorded source checkout and explicit target branch');
  // Use the source checkout's recorded identity. Transport rewrites (insteadOf) do not authorize another GitHub repository.
  const raw = await git(['config', '--local', '--null', '--get-all', 'remote.origin.url'], { cwd: source });
  const origins = raw.split('\0');
  const origin = origins[0];
  if (!origin || origins.length !== 2 || origins[1] !== '') refuse('source checkout requires one origin URL');
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(origin);
  if (!match?.[1] || !match[2] || ['.', '..'].includes(match[2])) refuse('source origin does not identify a GitHub repository');
  await git(['check-ref-format', `refs/heads/${branch}`], { cwd: source });
  return { source, repo: `${match[1]}/${match[2]}`.toLowerCase(), branch };
}

async function samplePr(url: string, options: PrRead) {
  const { repo, canonical } = identify(url);
  const fields = 'url,baseRefName,state,headRefOid,mergeCommit,mergedAt,isDraft,mergeable,reviewDecision,mergeStateStatus,autoMergeRequest';
  const [snapshot, text] = await Promise.all([readPrSnapshot(canonical, options.signal, options), gh(['pr', 'view', canonical, '--json', fields], options)]);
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
  return ancestor(pr.mergeSha, tip, options.dryRun ? { ...options, previewRepo: pr.repo } : options);
}

type Entry = { readonly bead: string; readonly pr: string; readonly head: string; readonly merge_sha: string | null;
  readonly phase: 'intent' | 'queued' | 'releasing'; readonly deadline: number | null };
const targetFile = (target: Target) => join(stateDir(), 'targets', `${sha256(JSON.stringify([target.repo.toLowerCase(), target.branch]))}.json`);
async function entries(target: Target): Promise<readonly Entry[]> {
  let text: string;
  try { text = await readFile(targetFile(target), 'utf8'); }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []; throw error; }
  const data = json(text, 'target reservation');
  if (!Array.isArray(data)) refuse('invalid target reservations');
  return data.map((row: unknown) => {
    if (!object(row) || typeof row['bead'] !== 'string' || typeof row['pr'] !== 'string' || !validSha(row['head']) ||
      !(row['phase'] === 'intent' || row['phase'] === 'queued' || row['phase'] === 'releasing') ||
      !(row['deadline'] === null || typeof row['deadline'] === 'number') || !(row['merge_sha'] === null || validSha(row['merge_sha']))) refuse('invalid target reservation');
    return { bead: row['bead'], pr: row['pr'], head: row['head'], phase: row['phase'], deadline: row['deadline'], merge_sha: row['merge_sha'] };
  });
}
async function save(target: Target, rows: readonly Entry[], signal: AbortSignal) {
  const file = targetFile(target), dir = dirname(file), tmp = `${file}.${randomUUID()}`;
  const created = await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(tmp, JSON.stringify(rows), { mode: 0o600, flush: true, signal });
  signal.throwIfAborted();
  await rename(tmp, file);
  // Persist the renamed entry (and a newly created targets directory) before sending the merge.
  for (const path of created ? [dir, dirname(dir)] : [dir]) {
    const fd = await open(path, 'r');
    try { await fd.sync(); } finally { await fd.close(); }
  }
}

function authorizedUrl(ctx: Pick<PrContext, 'url' | 'repo'>) {
  const pr = identify(ctx.url);
  if (pr.repo !== ctx.repo) throw new CommandError(`PR repository ${pr.repo} is not authorized for ${ctx.repo}`, 2);
  return pr.canonical;
}
export function assertPrTarget(ctx: PrContext, pr: PrSnapshot): void {
  if (identify(pr.url).canonical !== authorizedUrl(ctx) || pr.repo !== ctx.repo || pr.branch !== ctx.branch) throw new CommandError('PR target changed', 2);
}
export async function readAuthorizedPr(ctx: PrContext, options: Inspect = {}): Promise<PrSnapshot> {
  authorizedUrl(ctx); // Reject worker-supplied fork URLs before invoking either GitHub reader.
  return readPr(ctx.url, { ...options, branch: ctx.branch });
}
export async function reservationOn(target: Target, owner: Pick<PrContext, 'bead' | 'url'>) {
  const canonical = identify(owner.url).canonical;
  const rows = await entries(target);
  const own = rows.find(row => row.pr === canonical && row.bead === owner.bead);
  return { reserved: rows.some(row => row !== own), own: own?.phase ?? null };
}
export function inspectReservation(ctx: PrContext, pr: PrSnapshot) {
  assertPrTarget(ctx, pr);
  return reservationOn(ctx, ctx);
}
export function activeDeployment(target: Target, options: { readonly cache?: TargetCache; readonly cwd?: string; readonly signal?: AbortSignal } = {}) {
  const key = JSON.stringify([target.repo.toLowerCase(), target.branch]);
  const cached = options.cache?.get(key);
  if (cached) return cached;
  const busy = deploymentBusy(target, options);
  options.cache?.set(key, busy);
  return busy;
}
export async function inspectTarget(ctx: PrContext, pr: PrSnapshot, cache?: TargetCache) {
  const reservation = await inspectReservation(ctx, pr);
  const busy = !reservation.reserved && await activeDeployment(ctx, { cwd: ctx.cwd, ...(cache ? { cache } : {}) });
  return { ...reservation, busy };
}

async function mergePolicy(pr: PrSnapshot) {
  const [owner, name] = pr.repo.split('/');
  const query = 'query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){squashMergeAllowed mergeQueue(branch:$branch){configuration{mergeMethod}}}}';
  const result = json(await gh(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `branch=${pr.branch}`]), 'gh merge policy');
  if (!object(result) || !object(result['data']) || !object(result['data']['repository'])) refuse('cannot verify merge policy');
  const repo = result['data']['repository'], queue = repo['mergeQueue'];
  if (repo['squashMergeAllowed'] !== true) return 'refuse';
  if (queue === null) return 'direct';
  return object(queue) && object(queue['configuration']) && queue['configuration']['mergeMethod'] === 'SQUASH' ? 'queue' : 'refuse';
}

type Kind = 'open' | 'reserved' | 'queued' | 'dequeued' | 'unknown-state' | 'needs-user' | 'merged';
type Result = { readonly kind: Kind; readonly pr: PrSnapshot; readonly unexpectedHead: boolean };
type Transaction = { readonly pr: PrSnapshot; readonly reconcile: () => Promise<Result>; readonly merge: () => Promise<Result>;
  readonly target: () => ReturnType<typeof inspectTarget>; readonly release: () => Promise<void> };

export async function withPrTransaction<T>(ctx: PrContext, action: (tx: Transaction) => Promise<T>): Promise<T> {
  const canonical = authorizedUrl(ctx);
  return withLocks({ target: { repo: ctx.repo, branch: ctx.branch }, ...(ctx.session ? { session: ctx.session } : {}), group: { kind: 'epic', id: ctx.epic } }, async signal => {
    const observe = async () => {
      const current = await authorizedTarget(ctx.source, ctx.branch);
      if (current.repo !== ctx.repo) refuse('authorized source origin changed');
      return readAuthorizedPr(ctx, { signal });
    };
    const initial = await observe();
    let rows = await entries(initial);
    const mine = () => rows.find(row => row.pr === canonical && row.bead === ctx.bead);
    const replace = async (entry?: Entry) => {
      signal.throwIfAborted();
      const own = mine();
      const rest = rows.filter(row => row !== own);
      rows = entry ? [...rest, entry] : rest;
      await save(initial, rows, signal);
    };
    const reconcile = async (pr: PrSnapshot): Promise<Result> => {
      const own = mine();
      const outcome = (kind: Kind): Result => ({ kind, pr, unexpectedHead: !!own && own.head !== pr.head });
      if (rows.some(row => row.pr === canonical && row.bead !== ctx.bead)) return outcome('reserved');
      const head = own?.head ?? (validSha(ctx.head) ? ctx.head : pr.head);
      if (pr.state === 'MERGED' && pr.mergeSha && pr.mergedAt !== null) {
        if (own?.phase !== 'releasing') await replace({ bead: ctx.bead, pr: canonical, head, merge_sha: pr.mergeSha, phase: 'releasing', deadline: pr.mergedAt + 3_600_000 });
        else if (own.merge_sha !== pr.mergeSha) return outcome('unknown-state');
        return outcome(await verifyOnTarget({ cwd: ctx.cwd, signal }, pr) ? 'merged' : 'unknown-state');
      }
      if (own?.phase === 'releasing') return outcome('unknown-state');
      if (pr.queue && pr.state === 'OPEN') {
        if (own?.phase !== 'queued') await replace({ bead: ctx.bead, pr: canonical, head, merge_sha: null, phase: 'queued', deadline: null });
        return outcome('queued');
      }
      if (own?.phase === 'queued') { await replace(); return outcome('dequeued'); }
      return outcome(own ? 'unknown-state' : 'open');
    };
    return action({ pr: initial, target: () => inspectTarget(ctx, initial), reconcile: () => reconcile(initial),
      release: async () => {
        const own = mine();
        if (!own) return;
        if (own.phase !== 'releasing' || own.merge_sha !== initial.mergeSha) refuse('release does not match target reservation');
        await replace();
      },
      merge: async () => {
        const prior = await reconcile(initial);
        if (prior.kind !== 'open') return prior;
        const target = await inspectTarget(ctx, initial);
        if (target.reserved || target.busy) return { ...prior, kind: 'reserved' };
        const policy = await mergePolicy(initial);
        if (policy === 'refuse') return { ...prior, kind: 'needs-user' };
        const pr = await observe();
        if (pr.state !== 'OPEN' || pr.queue) return reconcile(pr);
        if (pr.head !== ctx.head || pr.draft || !pr.mergeable || !pr.approvals || pr.threads !== 0 || pr.checks !== 'green' ||
          !Object.values(pr.buckets).every(v => v === 'pass' || v === 'skipping') || pr.botHash !== initial.botHash) return { ...prior, pr };
        await replace({ bead: ctx.bead, pr: canonical, head: ctx.head, merge_sha: null, phase: 'intent', deadline: null });
        try { await gh(['pr', 'merge', canonical, ...(policy === 'direct' ? ['--squash'] : []), '--match-head-commit', ctx.head], { cwd: ctx.cwd }); }
        catch (error) { if (!(error instanceof CommandError)) throw error; signal.throwIfAborted(); }
        // Even a nonzero exit can follow a successful mutation. Only GitHub readback disambiguates.
        return reconcile(await observe());
      },
    });
  });
}
