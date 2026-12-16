import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';
import { commandTimeout } from '../fixtures/timeout.ts';

const skills = new URL('../../../skills/productivity/', import.meta.url);
const babysit = new URL('babysit-pr/SKILL.md', skills);
const supervise = new URL('orchestrate-mode/references/supervise-and-merge.md', skills);
const events = new URL('orchestrate-mode/references/events.md', skills);
const repo = 'example-widget/tools';
const prUrl = `https://github.com/${repo}/pull/17`;
const headSha = 'f'.repeat(40);
const mergeSha = 'a'.repeat(40);
const envName = 'prod eu';
const base = 'release/next';
const deploymentId = '228';
const runId = '913';

function script(doc: URL, id: string): string {
  const fence = '```';
  const block = new RegExp(`^${fence}bash ${id}\\n([\\s\\S]*?)^${fence}$`, 'm').exec(readFileSync(doc, 'utf8'));
  const body = block?.[1];
  assert.ok(body, `Missing executable example: ${doc.pathname}#${id}`);
  return body;
}

function run(body: string, env: NodeJS.ProcessEnv): readonly unknown[] {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-c', `export PATH=\n${body}`], {
    env: { PATH: process.env['PATH'], ...env }, encoding: 'utf8', timeout: commandTimeout,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim().split('\n').map((line): unknown => JSON.parse(line));
}

type GhCall = { readonly argv: readonly string[]; readonly prompt?: '1' };

function expectGh(doc: URL, id: string, calls: readonly GhCall[]): void {
  // Execute the Markdown command in bash, with no real tools on PATH. The fake
  // rejects anything outside the independent argv allowlist for the example.
  const fixture = `gh() {
  "$node" -e '
    const argv = process.argv.slice(1);
    const prompt = process.env.GH_PROMPT_DISABLED;
    const call = JSON.stringify({argv, prompt});
    if (!JSON.parse(process.env.allowed).some(expected => JSON.stringify(expected) === call)) {
      console.error("unexpected gh call:", call);
      process.exit(64);
    }
    console.log(call);
  ' -- "$@"
}`;
  const actual = run(`${fixture}\n${script(doc, id)}`, {
    node: process.execPath, allowed: JSON.stringify(calls), pr_url: prUrl,
    repo, base_path: encodeURIComponent(base), base_query: encodeURIComponent(base),
    target_path: base, head_sha: headSha, merge_sha: mergeSha, environment_query: encodeURIComponent(envName),
    deployment_id: deploymentId, run_id: runId,
  });
  assert.deepEqual(actual, calls);
}

test('babysit PR watch example selects the capable CLI and falls back on successful v2 help', () => {
  const grepPath = execFileSync('bash', ['-c', 'command -v grep'], {
    env: { PATH: process.env['PATH'] }, encoding: 'utf8', timeout: commandTimeout,
  }).trim();
  const dir = mkdtempSync(join(tmpdir(), 'orch pr policy '));
  try {
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts/pr-wait'), `#!${process.execPath}
console.log(JSON.stringify(['python', ...process.argv.slice(2)]));
`, { mode: 0o700 });
    const fixture = `grep() { "$grep_path" "$@"; }
orch() {
  if [[ "$*" == 'pr wait --help' ]]; then
    printf '%s\\n' "$help"
  else
    "$node" -p 'JSON.stringify(["orch", ...process.argv.slice(1)])' -- "$@"
  fi
}`;
    for (const { help, route } of [
      { help: 'usage: orch pr wait <pr-or-task> [--until ready|green|any-change]', route: ['orch', 'pr', 'wait'] },
      { help: 'usage: orch pr <task> ready|released', route: ['python'] },
    ]) {
      const actual = run(`${fixture}\n${script(babysit, 'pr-watch')}`, {
        node: process.execPath, grep_path: grepPath, babysit_pr_dir: dir, pr_url: prUrl, help,
      });
      assert.deepEqual(actual, [[...route, prUrl, '--until', 'ready']], help);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('orchestrator PR watch examples call orch pr wait directly', () => {
  const orch = 'orch() { "$node" -p \'JSON.stringify(["orch", ...process.argv.slice(1)])\' -- "$@"; }';
  for (const { id, args, until } of [
    { id: 'pr-watch', args: ['--until', 'ready'] },
    { id: 'pr-watch', args: ['--until', 'any-change'], until: 'any-change' },
    { id: 'pr-snapshot', args: ['--once', '--json'] },
  ]) {
    const actual = run(`${orch}\n${script(supervise, id)}`, { node: process.execPath, pr_url: prUrl, until });
    assert.deepEqual(actual, [['orch', 'pr', 'wait', prUrl, ...args]], id);
  }
});

test('merge facts use supported PR fields and query the authorized branch rules', () => {
  expectGh(supervise, 'merge-facts', [
    { argv: ['pr', 'view', prUrl, '--json', 'state,isDraft,mergeable,reviewDecision,autoMergeRequest'] },
    { argv: ['pr', 'view', prUrl, '--json', 'url,baseRefName,headRefOid'] },
    { argv: ['api', `repos/${repo}/rules/branches/${encodeURIComponent(base)}`] },
  ]);
});

test('queue and squash examples both pin the head and disable interactive prompts', () => {
  const pinned = ['pr', 'merge', prUrl, '--match-head-commit', headSha];
  expectGh(supervise, 'merge-queue', [{ argv: pinned, prompt: '1' }]);
  expectGh(supervise, 'merge-squash', [{ argv: [...pinned, '--squash'], prompt: '1' }]);
});

test('active workflow example paginates a separate server-side query for each active state', () => {
  const calls = ['in_progress', 'queued', 'waiting', 'pending', 'requested'].map((state) => {
    const query = new URLSearchParams({ branch: base, status: state, per_page: '100' });
    return { argv: ['api', '--paginate', `repos/${repo}/actions/runs?${query}`] };
  });
  expectGh(supervise, 'active-workflow', calls);
});

test('workflow release examples use the merge SHA and the repository-scoped Actions run ID', () => {
  expectGh(events, 'release-workflow', [
    { argv: ['api', '--paginate', `repos/${repo}/actions/runs?head_sha=${mergeSha}&per_page=100`] },
  ]);
  expectGh(events, 'watch-workflow', [{ argv: ['run', 'watch', runId, '--repo', repo, '--exit-status'] }]);
  expectGh(events, 'workflow-result', [{ argv: ['run', 'view', runId, '--repo', repo, '--json', 'status,conclusion'] }]);
});

test('environment examples use paginated deployment queries and the deployment status API', () => {
  const environment = encodeURIComponent(envName);
  expectGh(supervise, 'active-environment', [
    { argv: ['api', '--paginate', `repos/${repo}/deployments?environment=${environment}&per_page=100`] },
  ]);
  expectGh(events, 'release-environment', [
    { argv: ['api', '--paginate', `repos/${repo}/deployments?sha=${mergeSha}&environment=${environment}&per_page=100`] },
  ]);
  expectGh(events, 'deployment-status', [
    { argv: ['api', `repos/${repo}/deployments/${deploymentId}/statuses?per_page=100`] },
  ]);
});

test('merge readback queries supported fields and the authoritative GitHub target tip', () => {
  expectGh(events, 'merged-pr', [
    { argv: ['pr', 'view', prUrl, '--json', 'url,state,baseRefName,headRefOid,mergeCommit,mergedAt'] },
    { argv: ['api', `repos/${repo}/git/ref/heads/${base}`, '--jq', '.object.sha'] },
  ]);
});
