import { field, object, type Bead } from './bd.ts';
import { taskPullRequests, withPullRequest, type History } from './events.ts';
import { CommandError, gh, uncertain } from './exec.ts';
import { evaluateOnce } from './gh-pr.ts';
import { assertValidRef, git, githubRepoOf, sourceOrigins } from './git-repo.ts';

type OpenPr = Extract<Awaited<ReturnType<typeof evaluateOnce>>, { phase: 'pre_merge' }>;
type Hold = { readonly code: string; readonly detail: string };
const passing = new Set(['pass', 'skipping']);

export function readinessHolds(snapshot: OpenPr): readonly Hold[] {
  const holds: Hold[] = [];
  if (snapshot.unresolved_threads !== 0) holds.push({ code: 'unresolved_threads', detail: `unresolved_threads=${String(snapshot.unresolved_threads)}` });
  if (snapshot.checks.status !== 'green') {
    const bad = Object.entries(snapshot.checks.buckets).filter(([, bucket]) => !passing.has(bucket)).map(([name, bucket]) => `${name}=${bucket}`);
    holds.push({ code: 'checks_not_green', detail: bad.length ? bad.join(', ') : 'no checks on the head' });
  }
  if (snapshot.draft) holds.push({ code: 'pr_draft', detail: 'the PR is a draft' });
  if (snapshot.mergeable !== 'MERGEABLE') holds.push({ code: 'not_mergeable', detail: `mergeable=${snapshot.mergeable}` });
  const decision = snapshot.review_decision;
  if (decision && decision !== 'APPROVED') holds.push({ code: 'review_decision', detail: `reviewDecision=${decision}` });
  const { required_approvals: required, approvals } = snapshot;
  if (approvals < required) holds.push({ code: 'approvals_missing', detail: `target rules require ${required} approving reviews, found ${approvals}` });
  return holds;
}

function missing(detail: string): never {
  throw new CommandError(detail, 1, '', { error: 'delivery_incomplete' });
}

export async function readFact<T>(name: string, read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (error instanceof CommandError && error.code > 128) throw error;
    if (error instanceof CommandError || error instanceof SyntaxError) uncertain(`${name}: ${error.message}`);
    throw error;
  }
}

export async function publicationPr(cwd: string, url: string) {
  const pr: unknown = await readFact(url, async () => JSON.parse(await gh(['pr', 'view', url, '--json', 'url,state,headRefOid,baseRefName,mergeCommit'], { cwd })));
  if (!object(pr)) uncertain(`unreadable PR facts for ${url}`);
  const identity = field(pr, 'url'), head = field(pr, 'headRefOid'), base = field(pr, 'baseRefName');
  const state = pr['state'], merge = pr['mergeCommit'];
  if (!identity || !base || !/^[a-f0-9]{40}$/.test(head) || (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED')) {
    uncertain(`unreadable PR facts for ${url}`);
  }
  const sha = object(merge) ? field(merge, 'oid') : '';
  if (state === 'MERGED' && !/^[a-f0-9]{40}$/.test(sha)) uncertain(`unreadable merge commit for ${url}`);
  return { url: identity.toLowerCase(), head, base, state, sha };
}

export async function cleanHead(task: Bead, head: string) {
  const cwd = field(task.metadata, 'worktree') || missing('missing worktree');
  const tip = (await readFact('HEAD', () => git(['rev-parse', 'HEAD'], { cwd }))).trim();
  if (!tip.startsWith(head)) missing(`worktree HEAD ${tip} differs from ${head}`);
  const dirty = await readFact('worktree status', () => git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], { cwd }));
  if (dirty.trim()) missing('worktree must be clean');
  return tip;
}

type Publication = {
  readonly line: 'pushed' | 'pr-open' | 'pr-ready' | 'merged' | 'released';
  readonly pending?: {
    readonly head: string; readonly pr?: string; readonly replaces?: string; readonly release?: string; readonly fullPass?: boolean;
  };
};

export async function verifyPublication(task: Bead, events: History, { line, pending }: Publication) {
  const cwd = field(task.metadata, 'repo') || missing('missing source checkout');
  const { workers, reported, urls } = taskPullRequests(task, events);
  const reports = events.filter(e => e.name === 'report' && workers.has(e.comment.author));
  if (line === 'pushed') {
    const branch = field(task.metadata, 'branch') || missing('missing remote branch');
    const ref = `refs/heads/${branch}`;
    assertValidRef(ref);
    const head = pending?.head ?? reports.at(-1)?.fields.get('head');
    if (!head) missing('missing reported head');
    const remote = await readFact('remote tip', () => git(['ls-remote', '--heads', 'origin', ref], { cwd }));
    const tip = remote.trim().split('\n').find(row => row.endsWith(`\t${ref}`))?.split('\t')[0];
    if (!tip?.startsWith(head)) missing(`remote tip of ${branch} is ${tip ?? 'missing'}, expected ${head}`);
    return [tip];
  }
  const active = withPullRequest(urls, pending ?? {});
  if (!active.length) missing('missing active PR');
  if (pending && active.length > 1 && !pending.pr) missing('name the PR for this head with --pr');
  const target = field(task.metadata, 'target') || missing('missing recorded PR target');
  const repo = await readFact('origin', () => sourceOrigins(cwd).then(githubRepoOf));
  const heads: string[] = [];
  for (const url of active) {
    const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
    if (!repo || !match || match[1]?.toLowerCase() !== repo) missing(`PR repository is not authorized: ${url}`);
    if (pending?.pr !== url && !reported.has(url)) missing(`no worker of this task reported ${url}`);
    const head = pending && (pending.pr === url || !pending.pr) ? pending.head : reports.findLast(e =>
      e.fields.get('pr') === url || (!e.fields.has('pr') && active.length === 1))?.fields.get('head');
    if (!head) missing(`missing reported head for ${url}`);
    const expected = line === 'merged' || line === 'released' ? 'MERGED' : 'OPEN';
    const scoped = reports.filter(e => e.fields.get('pr') === url && e.fields.get('head') === head);
    if (expected === 'MERGED' && !scoped.some(e => e.fields.get('kind') === 'pr-opened')) missing(`missing pr-opened report for ${url} at ${head}`);
    if (line === 'pr-ready') {
      const pr = await readFact(url, () => evaluateOnce({ cwd, repo, number: Number(match[2]) }, {
        prReady: true,
        ...(task.metadata['no_ci'] === 'yes' && { fullRunPassed: (sha: string) => sha === head &&
          ((!!pending?.fullPass && (!pending.pr || pending.pr === url)) || scoped.some(e => e.fields.get('full') === 'pass')) }),
      }));
      if (pr.phase === 'closed') missing(`${url} must be open or merged`);
      if (pr.base !== target || !pr.head_sha.startsWith(head)) missing(`${url} requires target ${target} and head ${head}`);
      if (pr.phase === 'pre_merge') {
        if (pr.mergeable === 'UNKNOWN') uncertain(`unknown mergeability for ${url}`);
        const holds = readinessHolds(pr);
        if (holds.length) missing(`${url}: ${holds.map(h => `${h.code}: ${h.detail}`).join('; ')}`);
      }
      heads.push(pr.head_sha);
    } else {
      const pr = await publicationPr(cwd, url);
      if (pr.url !== `https://github.com/${repo}/pull/${match[2]}`) missing(`unexpected PR identity for ${url}`);
      if (pr.state !== expected && !(line === 'pr-open' && pr.state === 'MERGED')) missing(`${url} must be ${expected}`);
      if (pr.base !== target) missing(`${url} must target ${target}`);
      if (!pr.head.startsWith(head)) missing(`${url} requires head ${head}`);
      heads.push(pr.head);
    }
  }
  if (line === 'released' && !pending?.release?.trim()) missing('name release evidence with --release');
  return heads;
}
