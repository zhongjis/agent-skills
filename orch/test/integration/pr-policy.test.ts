import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';
import { commandTimeout } from '../fixtures/timeout.ts';

const skills = new URL('../../../skills/productivity/', import.meta.url);
const babysit = new URL('babysit-pr/SKILL.md', skills);
const pullRequest = new URL('orchestrate-mode/references/pull-request.md', skills);
const merge = new URL('orchestrate-mode/references/merge.md', skills);
const settle = new URL('orchestrate-mode/references/settle.md', skills);
const repo = 'example-widget/tools';
const prUrl = `https://github.com/${repo}/pull/17`;
const headSha = 'f'.repeat(40);
const mergeSha = 'a'.repeat(40);
const task = 'widget-17';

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
    head_sha: headSha,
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
  if [[ "$*" == 'gh watch pr --help' ]]; then
    printf '%s\\n' "$help"
  else
    "$node" -p 'JSON.stringify(["orch", ...process.argv.slice(1)])' -- "$@"
  fi
}`;
    for (const { help, route } of [
      { help: 'usage: orch gh watch pr (<pr> | --task <task>) [--until checks|ready|merged|next-event]', route: ['orch', 'gh', 'watch', 'pr'] },
      { help: 'usage: orch pr <task> ready|released', route: ['python'] },
    ]) {
      for (const [until, legacy] of [['ready', 'ready'], ['checks', 'green'], ['next-event', 'any-change']] as const) {
        const actual = run(`${fixture}\n${script(babysit, 'pr-watch')}`, {
          node: process.execPath, grep_path: grepPath, babysit_pr_dir: dir, pr_url: prUrl, help, until,
        });
        assert.deepEqual(actual, [[...route, prUrl, '--until', route[0] === 'python' ? legacy : until]], help);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const orch = 'orch() { "$node" -p \'JSON.stringify(["orch", ...process.argv.slice(1)])\' -- "$@"; }';

test('orchestrator PR watch examples call orch gh watch directly', () => {
  for (const { id, args, until } of [
    { id: 'pr-watch', args: ['--until', 'ready', '--timeout', '30m', '--json'] },
    { id: 'pr-watch', args: ['--until', 'next-event', '--timeout', '30m', '--json'], until: 'next-event' },
    { id: 'pr-watch', args: ['--until', 'merged', '--timeout', '30m', '--json'], until: 'merged' },
    { id: 'pr-snapshot', args: ['--json'] },
  ]) {
    const actual = run(`${orch}\n${script(pullRequest, id)}`, { node: process.execPath, task, until });
    assert.deepEqual(actual, [['orch', 'gh', id === 'pr-watch' ? 'watch' : 'status', 'pr', '--task', task, ...args]], id);
  }
});

test('queue and squash examples both pin the head and disable interactive prompts', () => {
  const pinned = ['pr', 'merge', prUrl, '--match-head-commit', headSha];
  expectGh(merge, 'merge-queue', [{ argv: pinned, prompt: '1' }]);
  expectGh(merge, 'merge-squash', [{ argv: [...pinned, '--squash'], prompt: '1' }]);
});

test('settlement observes delivery on the exact merge SHA', () => {
  const actual = run(`${orch}\n${script(settle, 'post-merge-actions')}`, { node: process.execPath, repo, merge_sha: mergeSha, timeout: '30m' });
  assert.deepEqual(actual, [['orch', 'gh', 'watch', 'commit', mergeSha, '--repo', repo, '--timeout', '30m', '--json']]);
});
