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
export type Github = {
  prs: Record<string, Pr>; tip?: string;
  /** Single-shot snapshot inputs behind `gh api graphql`: merge state, queue entry, unresolved threads, check runs and PR comments. */
  mergeState?: string; queueState?: string; unresolvedThreads?: number; checks?: Check[]; comments?: Comment[];
  /** Branch rules (`rules/branches`) and `required_pull_request_reviews` protection; absent protection answers HTTP 404. */
  rules?: unknown[]; protection?: { required_approving_review_count: number };
};

// Fields `gh pr view --json` knows; real gh refuses an unknown one and prints only the requested ones.
const prFields = new Set(['url', 'state', 'baseRefName', 'baseRefOid', 'headRefOid', 'mergeCommit', 'mergedAt', 'isDraft', 'mergeable', 'reviewDecision', 'autoMergeRequest', 'latestReviews']);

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
    if (a[0] === 'api' && a[1] === 'graphql') {
      const number = a.find(arg => /^number=[1-9]\d*$/.test(arg))?.slice('number='.length);
      const pr = number === undefined
        ? Object.values(db.prs).find(p => a.includes(`head=${p.headRefOid}`))
        : db.prs[`https://github.com/fixture/target/pull/${number}`];
      if (!pr || !a.includes('owner=fixture') || !a.includes('name=target')) return fail(68);
      if (number !== undefined) {
        const threads = Array.from({ length: db.unresolvedThreads ?? 0 }, () => ({ isResolved: false, path: 'a.ts', line: 1, comments: { nodes: [] } }));
        const detail = { ...pr, mergeCommit: pr.state === 'MERGED' ? pr.mergeCommit : null, mergeStateStatus: db.mergeState ?? 'CLEAN', mergeQueueEntry: db.queueState ? { state: db.queueState } : null, author: { login: 'mine' }, comments: { nodes: db.comments ?? [] }, reviews: { nodes: [] }, reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: threads } };
        return ok(JSON.stringify({ data: { viewer: { login: 'fixture' }, repository: { pullRequest: detail } } }));
      }
      if (a.includes('--paginate') && a.includes('--slurp') && a.includes(`head=${pr.headRefOid}`)) {
        const checks = db.checks ?? [{ name: 'test', slug: 'github-actions', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'Codex', slug: 'chatgpt-codex-connector', status: 'COMPLETED', conclusion: 'SUCCESS' }];
        const node = ({ name, slug, status, conclusion }: Check) => ({ __typename: 'CheckRun', name, status, conclusion, startedAt: '2026-01-01T00:00:00Z', detailsUrl: '', checkSuite: { app: { slug } } });
        return ok(JSON.stringify([{ data: { repository: { object: { oid: pr.headRefOid, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: checks.map(node) } } } } } }]));
      }
      return fail(68);
    }
    if (a[0] === 'api' && Object.values(db.prs).some(pr => a[1] === `repos/fixture/target/rules/branches/${encodeURIComponent(pr.baseRefName)}`) && a.length === 2) return ok(JSON.stringify(db.rules ?? []));
    if (a[0] === 'api' && Object.values(db.prs).some(pr => a[1] === `repos/fixture/target/branches/${encodeURIComponent(pr.baseRefName)}/protection/required_status_checks`)) return fail(1, 'HTTP 404');
    if (a[0] === 'api' && Object.values(db.prs).some(pr => a[1] === `repos/fixture/target/branches/${encodeURIComponent(pr.baseRefName)}/protection/required_pull_request_reviews`)) return db.protection ? ok(JSON.stringify(db.protection)) : fail(1, 'gh: Branch not protected (HTTP 404)');
    const prefix = 'repos/fixture/target/git/ref/heads/';
    if (a.length === 4 && a[0] === 'api' && a[1]?.startsWith(prefix) && a[2] === '--jq' && a[3] === '.object.sha') {
      const segments = a[1].slice(prefix.length).split('/').map(decodeURIComponent);
      if (segments.some((segment) => segment.includes('/'))) return fail(1, 'HTTP 404');
      return ok(db.tip ?? execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', `refs/heads/${segments.join('/')}`], { encoding: 'utf8' }).trim());
    }
    return fail(68, `unexpected gh: ${JSON.stringify(a)}`);
  };
}
