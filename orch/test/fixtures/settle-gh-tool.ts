import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { ToolFake, ToolResult } from '../../src/exec.ts';

type Review = { author: { login: string }; state: string };
type Pr = {
  url: string; state: string; baseRefName: string; headRefOid: string; mergeCommit: { oid: string } | null; mergedAt?: string | null;
  isDraft?: boolean; mergeable?: string; reviewDecision?: string | null; autoMergeRequest?: { enabledAt: string } | null; latestReviews?: Review[];
};
type Check = { name: string; slug: string; status: string; conclusion: string | null };
type Comment = { id: string; url: string; body: string; author: { login: string; __typename: string } };
export type Run = { id: number; name: string; status: string; conclusion: string | null; head_sha: string; head_branch: string; html_url: string };
export type Deployment = { id: number; sha: string; ref: string; environment: string; created_at: string };
export type Github = {
  prs: Record<string, Pr>; tip?: string;
  runs?: Run[]; deployments?: Deployment[];
  /** Newest-first status states per deployment ID. */
  statuses?: Record<string, string[]>;
  /** One snapshot of runs per head_sha query; the last stays. */
  runsScript?: Run[][];
  /** Path fragments of `gh api` calls that fail with HTTP 502. */
  broken?: string[];
  pageSize?: number;
  /** Single-shot snapshot inputs behind `gh api graphql`: merge state, queue entry, unresolved threads, check runs and PR comments. */
  mergeState?: string; queueState?: string; unresolvedThreads?: number; checks?: Check[]; comments?: Comment[];
  /** Branch rules (`rules/branches`) and `required_pull_request_reviews` protection; absent protection answers HTTP 404. */
  rules?: unknown[]; protection?: { required_approving_review_count: number };
  /** Every `gh api` path the fake served. */
  calls?: string[];
};

// Fields `gh pr view --json` knows; real gh refuses an unknown one and prints only the requested ones.
const prFields = new Set(['url', 'state', 'baseRefName', 'headRefOid', 'mergeCommit', 'mergedAt', 'isDraft', 'mergeable', 'reviewDecision', 'autoMergeRequest', 'latestReviews']);

/** Shared gh behavior for the in-process fake and subprocess adapter. */
export function ghTool(file: string, repo: string, remote: string): ToolFake {
  const ok = (stdout: string): ToolResult => ({ code: 0, stdout: `${stdout}\n`, stderr: '' });
  const fail = (code: number, stderr = ''): ToolResult => ({ code, stdout: '', stderr: stderr && `${stderr}\n` });
  return (a, { cwd }) => {
    const db: Github = JSON.parse(readFileSync(file, 'utf8'));
    // The pr-wait snapshot calls name the repository in the request and run from any directory.
    const anywhere = a[0] === 'api' && (a[1] === 'graphql' || a.includes('--jq'));
    if (!anywhere && realpathSync(cwd) !== repo) return fail(67);
    const view = a[2] === undefined ? undefined : db.prs[a[2]];
    if (a.length === 5 && a[0] === 'pr' && a[1] === 'view' && a[3] === '--json' && view) {
      const wanted = (a[4] ?? '').split(',');
      const unknown = wanted.find((name) => !prFields.has(name));
      if (unknown) return fail(1, `Unknown JSON field: "${unknown}"`);
      const merged = view.state === 'MERGED';
      const full: Record<string, unknown> = { isDraft: false, mergeable: 'MERGEABLE', reviewDecision: '', autoMergeRequest: null, latestReviews: [], ...view, mergeCommit: merged ? view.mergeCommit : null, mergedAt: merged ? view.mergedAt ?? null : null };
      return ok(JSON.stringify(Object.fromEntries(wanted.map((name) => [name, full[name] ?? null]))));
    }
    const listing = githubList(a, db, file);
    if (listing) return listing;
    if (a[0] === 'api' && a[1] === 'graphql') {
      const pr = db.prs['https://github.com/fixture/target/pull/7'];
      if (!pr || !a.includes('owner=fixture') || !a.includes('name=target')) return fail(68);
      if (a.includes('number=7')) {
        const threads = Array.from({ length: db.unresolvedThreads ?? 0 }, () => ({ isResolved: false, path: 'a.ts', line: 1, comments: { nodes: [] } }));
        const detail = { ...pr, mergeStateStatus: db.mergeState ?? 'CLEAN', mergeQueueEntry: db.queueState ? { state: db.queueState } : null, author: { login: 'mine' }, comments: { nodes: db.comments ?? [] }, reviews: { nodes: [] }, reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: threads } };
        return ok(JSON.stringify({ data: { viewer: { login: 'fixture' }, repository: { pullRequest: detail } } }));
      }
      if (a.includes('--paginate') && a.includes('--slurp') && a.includes(`head=${pr.headRefOid}`)) {
        const checks = db.checks ?? [{ name: 'test', slug: 'github-actions', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'Codex', slug: 'chatgpt-codex-connector', status: 'COMPLETED', conclusion: 'SUCCESS' }];
        const node = ({ name, slug, status, conclusion }: Check) => ({ __typename: 'CheckRun', name, status, conclusion, startedAt: '2026-01-01T00:00:00Z', detailsUrl: '', checkSuite: { app: { slug } } });
        return ok(JSON.stringify([{ data: { repository: { object: { oid: pr.headRefOid, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: checks.map(node) } } } } } }]));
      }
      return fail(68);
    }
    if (a[0] === 'api' && a[1] === 'repos/fixture/target/rules/branches/main' && a[2] === '--jq') return ok('test');
    if (a[0] === 'api' && a[1] === 'repos/fixture/target/rules/branches/main' && a.length === 2) return ok(JSON.stringify(db.rules ?? []));
    if (a[0] === 'api' && a[1] === 'repos/fixture/target/branches/main/protection/required_status_checks') return fail(1, 'HTTP 404');
    if (a[0] === 'api' && a[1] === 'repos/fixture/target/branches/main/protection/required_pull_request_reviews') return db.protection ? ok(JSON.stringify(db.protection)) : fail(1, 'gh: Branch not protected (HTTP 404)');
    const prefix = 'repos/fixture/target/git/ref/heads/';
    if (a.length === 4 && a[0] === 'api' && a[1]?.startsWith(prefix) && a[2] === '--jq' && a[3] === '.object.sha') {
      const segments = a[1].slice(prefix.length).split('/').map(decodeURIComponent);
      if (segments.some((segment) => segment.includes('/'))) return fail(1, 'HTTP 404');
      return ok(db.tip ?? execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', `refs/heads/${segments.join('/')}`], { encoding: 'utf8' }).trim());
    }
    return fail(68, `unexpected gh: ${JSON.stringify(a)}`);
  };
}

/** `gh api` list endpoints the release code reads, with GitHub's filters, paging and newest-first order. */
function githubList(a: readonly string[], db: Github, file: string): ToolResult | undefined {
  const ok = (value: unknown): ToolResult => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: '' });
  const path = a.find((arg, index) => index > 0 && a[0] === 'api' && !arg.startsWith('--'));
  if (a[0] !== 'api' || !path?.startsWith('repos/fixture/target/')) return undefined;
  const route = path.slice('repos/fixture/target/'.length);
  const [name = '', query = ''] = route.split('?');
  const params = new URLSearchParams(query);
  const runs = name === 'actions/runs', deployments = name === 'deployments', statuses = /^deployments\/\d+\/statuses$/.test(name);
  if (!runs && !deployments && !statuses) return undefined;
  db.calls = [...db.calls ?? [], path];
  const save = () => writeFileSync(file, JSON.stringify(db));
  if (db.broken?.some((fragment) => path.includes(fragment))) { save(); return { code: 1, stdout: '', stderr: 'gh: HTTP 502\n' }; }
  const paginated = a.includes('--paginate');
  if (!statuses && (paginated !== a.includes('--slurp'))) return { code: 1, stdout: '', stderr: '--slurp requires --paginate\n' };
  const size = Math.min(db.pageSize ?? 100, Number(params.get('per_page') ?? 30));
  const pageList = <T>(rows: T[], wrap: (page: T[]) => unknown) => {
    const out: unknown[] = [];
    for (let i = 0; i < Math.max(rows.length, 1); i += size) out.push(wrap(rows.slice(i, i + size)));
    return paginated ? out : out.slice(0, 1);
  };
  let result: unknown;
  if (runs) {
    let list = db.runs ?? [];
    if (params.has('head_sha') && db.runsScript?.length) {
      list = db.runsScript.length > 1 ? db.runsScript.shift() ?? [] : db.runsScript[0] ?? [];
    }
    const filtered = list.filter((run) => (!params.has('head_sha') || run.head_sha === params.get('head_sha'))
      && (!params.has('branch') || run.head_branch === params.get('branch'))
      && (!params.has('status') || run.status === params.get('status') || run.conclusion === params.get('status')))
      .toSorted((x, y) => y.id - x.id);
    result = pageList(filtered, (page) => ({ total_count: filtered.length, workflow_runs: page }));
  } else if (deployments) {
    const filtered = (db.deployments ?? []).filter((d) => (!params.has('sha') || d.sha === params.get('sha'))
      && (!params.has('environment') || d.environment === params.get('environment')) && (!params.has('ref') || d.ref === params.get('ref')))
      .toSorted((x, y) => y.id - x.id);
    result = pageList(filtered, (page) => page);
  } else {
    result = (db.statuses?.[name.split('/')[1] ?? ''] ?? []).map((state, index) => ({ id: index, state }));
  }
  save();
  const [first] = Array.isArray(result) ? result : [];
  return ok(statuses ? result : paginated ? result : first);
}
