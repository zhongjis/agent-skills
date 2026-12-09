import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import type { ToolFake, ToolResult } from '../../src/exec.ts';

type Pr = { url: string; state: string; baseRefName: string; headRefOid: string; mergeCommit: { oid: string } | null };
export type Github = { prs: Record<string, Pr>; tip?: string };

/** Shared gh behavior for the in-process fake and subprocess adapter. */
export function ghTool(file: string, repo: string, remote: string): ToolFake {
  const ok = (stdout: string): ToolResult => ({ code: 0, stdout: `${stdout}\n`, stderr: '' });
  const fail = (code: number, stderr = ''): ToolResult => ({ code, stdout: '', stderr: stderr && `${stderr}\n` });
  return (a, { cwd }) => {
    const db: Github = JSON.parse(readFileSync(file, 'utf8'));
    if (realpathSync(cwd) !== repo) return fail(67);
    const view = a[2] === undefined ? undefined : db.prs[a[2]];
    if (a.length === 5 && a[0] === 'pr' && a[1] === 'view' && a[3] === '--json' && a[4] === 'url,state,baseRefName,headRefOid,mergeCommit' && view) {
      return ok(JSON.stringify(view));
    }
    if (a[0] === 'api' && a[1] === 'graphql') {
      const pr = db.prs['https://github.com/fixture/target/pull/7'];
      if (!pr || !a.includes('owner=fixture') || !a.includes('name=target')) return fail(68);
      if (a.includes('number=7')) {
        const detail = { ...pr, mergeStateStatus: 'CLEAN', mergeQueueEntry: null, author: { login: 'mine' }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] } };
        return ok(JSON.stringify({ data: { viewer: { login: 'fixture' }, repository: { pullRequest: detail } } }));
      }
      if (a.includes('--paginate') && a.includes('--slurp') && a.includes(`head=${pr.headRefOid}`)) {
        const node = (name: string, slug: string) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-01-01T00:00:00Z', detailsUrl: '', checkSuite: { app: { slug } } });
        return ok(JSON.stringify([{ data: { repository: { object: { oid: pr.headRefOid, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [node('test', 'github-actions'), node('Codex', 'chatgpt-codex-connector')] } } } } } }]));
      }
      return fail(68);
    }
    if (a[0] === 'api' && a[1] === 'repos/fixture/target/rules/branches/main' && a[2] === '--jq') return ok('test');
    if (a[0] === 'api' && a[1] === 'repos/fixture/target/branches/main/protection/required_status_checks') return fail(1, 'HTTP 404');
    const prefix = 'repos/fixture/target/git/ref/heads/';
    if (a.length === 4 && a[0] === 'api' && a[1]?.startsWith(prefix) && a[2] === '--jq' && a[3] === '.object.sha') {
      const segments = a[1].slice(prefix.length).split('/').map(decodeURIComponent);
      if (segments.some((segment) => segment.includes('/'))) return fail(1, 'HTTP 404');
      return ok(db.tip ?? execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', `refs/heads/${segments.join('/')}`], { encoding: 'utf8' }).trim());
    }
    return fail(68, `unexpected gh: ${JSON.stringify(a)}`);
  };
}
