import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';
import { commandTimeout } from '../fixtures/timeout.ts';

const skills = new URL('../../../skills/productivity/', import.meta.url);
const babysit = new URL('babysit-pr/playbooks/observe.md', skills);
const supervise = new URL('orchestrate-mode/references/supervise-and-merge.md', skills);
const events = new URL('orchestrate-mode/references/events.md', skills);
const repo = 'example-widget/tools';
const prUrl = `https://github.com/${repo}/pull/17`;
const headSha = 'f'.repeat(40);
const mergeSha = 'a'.repeat(40);
const base = 'release/next';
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
    repo, target_path: base, head_sha: headSha, merge_sha: mergeSha,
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

test('orchestrator PR watch examples call orch gh watch directly', () => {
  const orch = 'orch() { "$node" -p \'JSON.stringify(["orch", ...process.argv.slice(1)])\' -- "$@"; }';
  for (const { id, args, until } of [
    { id: 'pr-watch', args: ['--until', 'ready', '--json'] },
    { id: 'pr-watch', args: ['--until', 'next-event', '--json'], until: 'next-event' },
    { id: 'pr-watch', args: ['--until', 'merged', '--json'], until: 'merged' },
    { id: 'pr-snapshot', args: ['--json'] },
  ]) {
    const actual = run(`${orch}\n${script(supervise, id)}`, { node: process.execPath, task, until });
    assert.deepEqual(actual, [['orch', 'gh', id === 'pr-watch' ? 'watch' : 'status', 'pr', '--task', task, ...args]], id);
  }
});

test('queue and squash examples both pin the head and disable interactive prompts', () => {
  const pinned = ['pr', 'merge', prUrl, '--match-head-commit', headSha];
  expectGh(supervise, 'merge-queue', [{ argv: pinned, prompt: '1' }]);
  expectGh(supervise, 'merge-squash', [{ argv: [...pinned, '--squash'], prompt: '1' }]);
});

test('merge readback queries supported fields and the authoritative GitHub target tip', () => {
  expectGh(events, 'merged-pr', [
    { argv: ['pr', 'view', prUrl, '--json', 'url,state,baseRefName,headRefOid,mergeCommit'] },
    { argv: ['api', `repos/${repo}/git/ref/heads/${base}`, '--jq', '.object.sha'] },
  ]);
});
