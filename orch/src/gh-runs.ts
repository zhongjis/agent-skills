import { object } from './bd.ts';
import { github, WaitError } from './gh-pr.ts';

type Run = { id: number; name: string; head_sha: string; status: string; conclusion: string | null; run_attempt: number; html_url: string };

export async function resolveCommit(repo: string, input: string, signal: AbortSignal): Promise<string> {
  if (!/^[0-9a-f]{7,40}$/i.test(input)) throw new WaitError('expected a commit SHA');
  if (input.length === 40) return input.toLowerCase();
  const sha = (await github(['api', `repos/${repo}/commits/${input}`, '--jq', '.sha'], signal)).trim();
  if (!/^[0-9a-f]{40}$/.test(sha) || !sha.startsWith(input.toLowerCase())) throw new WaitError('commit SHA mismatch');
  return sha;
}

export async function readRuns(repo: string, sha: string, workflow: string | undefined, signal: AbortSignal) {
  const path = workflow ? `workflows/${encodeURIComponent(workflow)}/runs` : 'runs';
  const pages: unknown = JSON.parse(await github(['api', '--paginate', '--slurp',
    `repos/${repo}/actions/${path}?head_sha=${sha}&per_page=100`], signal));
  if (!Array.isArray(pages) || !pages.length) throw new WaitError('missing Actions pages');
  const latest = new Map<number, Run>();
  let total = 0;
  for (const page of pages) {
    if (!object(page) || !Array.isArray(page['workflow_runs']) || typeof page['total_count'] !== 'number'
      || !Number.isSafeInteger(page['total_count']) || page['total_count'] < 0) throw new WaitError('invalid Actions page');
    if (page !== pages[0] && page['total_count'] !== total) throw new WaitError('Actions listing changed between pages');
    total = page['total_count'];
    for (const row of page['workflow_runs']) {
      if (!object(row)) throw new WaitError('invalid Actions run');
      const { id, name, head_sha, status, conclusion, run_attempt, html_url } = row;
      if (head_sha !== sha || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 ||
        typeof run_attempt !== 'number' || !Number.isSafeInteger(run_attempt) || run_attempt < 1 ||
        typeof name !== 'string' || typeof html_url !== 'string' || typeof status !== 'string' ||
        !(conclusion === null || typeof conclusion === 'string')) throw new WaitError(`invalid Actions run for ${sha}`);
      if ((latest.get(id)?.run_attempt ?? 0) < run_attempt) latest.set(id, { id, name, head_sha, status, conclusion, run_attempt, html_url });
    }
  }
  if (latest.size !== total) throw new WaitError(`incomplete Actions listing: read ${latest.size} of ${total} runs`);
  const runs = [...latest.values()];
  const status = !runs.length ? 'no_runs'
    : runs.some(r => r.status === 'completed' && r.conclusion !== 'success') ? 'failure'
    : runs.some(r => r.status === 'waiting') ? 'approval_required'
    : runs.some(r => r.status !== 'completed') ? 'waiting' : 'success';
  return { runs, status, exit_code: status === 'success' ? 0 : status === 'failure' ? 1 : status === 'approval_required' ? 3 : 4 };
}
