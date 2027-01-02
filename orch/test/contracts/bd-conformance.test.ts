import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';
import { executable } from '../../src/exec.ts';
import type { ToolResult } from '../../src/exec.ts';
import { copyBeadsTemplate } from '../fixtures/beads-template.ts';
import { FakeBd } from '../fixtures/fake-bd.ts';
import { commandTimeout } from '../fixtures/timeout.ts';

// Tier 2: the same scenarios run on the in-memory fake (test/fixtures/fake-bd.ts) and on real bd, and must
// produce the same exit codes, stderr and projected JSON. IDs, timestamps and the workspace path are normalized.
// Human stdout of mutating verbs is not compared: orch never parses it.

const hasBd = executable('bd');
const skipReason = hasBd ? '' : ' (skipped: bd not found on PATH)';

type Exec = (args: readonly string[], input?: string) => ToolResult | Promise<ToolResult>;
type Step = { readonly args: readonly string[]; readonly code: number; readonly stdout: unknown; readonly stderr: string };
type Run = { readonly bd: (args: readonly string[], input?: string) => Promise<string>; readonly dir: string };

// Fields orch decodes (src/bd.ts) plus the identity, guard and config fields the scenarios read.
const projected = new Set(['id', 'issue_id', 'depends_on_id', 'type', 'dependency_type', 'title', 'description', 'acceptance_criteria',
  'design', 'notes', 'status', 'issue_type', 'assignee', 'created_at', 'updated_at', 'closed_at', 'external_ref', 'metadata', 'labels',
  'parent', 'comment_count', 'dependencies', 'author', 'text', 'path', 'prefix', 'key', 'value', 'error']);

// Row order is compared only where orch relies on it (labels); real bd orders same-second rows arbitrarily.
function project(value: unknown): unknown {
  if (Array.isArray(value)) {
    const rows = value.map(project);
    return rows.every((row) => typeof row === 'object' && row !== null) ? rows.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : rows;
  }
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => projected.has(key))
    .map(([key, field]) => [key, key === 'metadata' ? field : project(field)]));
}

function normalizer(dir: string) {
  const ids = new Map<string, string>();
  const paths = [realpathSync(dir), dir];
  return (text: string) => paths.reduce((result, path) => result.replaceAll(path, '<dir>'), text)
    .replace(/\bdecision-[a-z0-9]+/g, (id) => ids.get(id) ?? ids.set(id, `<id${ids.size + 1}>`).get(id) ?? id)
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g, '<time>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\(\d+ms\)/g, '(<ms>)');
}

async function transcript(exec: Exec, dir: string, scenario: (run: Run) => Promise<void>): Promise<readonly Step[]> {
  const normalize = normalizer(dir);
  const steps: Step[] = [];
  await scenario({
    dir,
    async bd(args, input) {
      const { code, stdout, stderr } = await exec(args, input);
      const parsed = args.includes('--json') && stdout.trim() ? project(JSON.parse(normalize(stdout))) : undefined;
      const text = args[0] === 'create' || args[0] === '--version' || args[0] === 'ping' ? normalize(stdout) : undefined;
      // Real bd warns about beads.role outside a Git repository and prints a one-time metrics notice per HOME.
      const errors = normalize(stderr).replace(/Thanks for using bd![\s\S]*?bd metrics off[^\n]*\n?/, '').split('\n').filter((line) => line && !/beads\.role|^\s+(Fix|Or): +git config/.test(line)).join('\n');
      steps.push({ args: args.map(normalize), code, stdout: parsed ?? text, stderr: errors });
      return stdout.trim();
    },
  });
  return steps;
}

function workspace(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = join(dir, 'home');
  mkdirSync(home);
  const project = join(dir, 'project');
  mkdirSync(project);
  // Built from scratch: never the caller's BEADS_DIR or BEADS_DOLT_SHARED_SERVER.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '', HOME: home, TMPDIR: dir, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home,
    BEADS_DIR: join(project, '.beads'), BEADS_ACTOR: 'fixture', BEADS_DOLT_AUTO_COMMIT: 'off',
  };
  return { dir, project, env, [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
}

function spawnBd(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('bd', args, { cwd, env, timeout: commandTimeout });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject).once('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 125), stdout, stderr }));
    child.stdin.end(input);
  });
}

async function fake(scenario: (run: Run) => Promise<void>) {
  using space = workspace('orch-bd-fake-');
  mkdirSync(join(space.project, '.beads'));
  const store = new FakeBd('decision', join(space.project, '.beads'));
  return await transcript((args, input) => store.exec(args, { cwd: space.project, env: space.env, input }), space.project, scenario);
}

async function real(scenario: (run: Run) => Promise<void>) {
  using space = workspace('orch-bd-real-');
  copyBeadsTemplate('decision', { bd: 'bd', cwd: space.project, env: space.env });
  return await transcript((args, input) => spawnBd(args, space.project, space.env, input), space.project, scenario);
}

const file = (dir: string, name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};

const scenarios: Readonly<Record<string, (run: Run) => Promise<void>>> = {
  'create and show: epic metadata, stdin body child, file design, deferred follow-up and refusals': async ({ bd, dir }) => {
    const epic = await bd(['create', '--type', 'epic', '--metadata', '{"repo":"/r","session":"t-x","source":""}', '--actor', 'o-t', '--silent', '--', 'Epic']);
    const child = await bd(['create', '--silent', '--allow-empty-description', '--body-file', '-', '--type', 'task', '--parent', epic, '--actor', 'o-t',
      '--title', 'Child', '--labels', 'a,b', '--acceptance', 'acc', '--design-file', file(dir, 'design', 'design\ntext\n'),
      '--metadata', '{"repo":"/r","key":"k1","fixture_flag":true}', '--external-ref', 'linear:X-1'], 'body text');
    const assigned = await bd(['create', '--title', 'Assigned', '--silent', '--assignee', 'w-a', '--status', 'in_progress', '--design', 'inline design']);
    await bd(['show', assigned, '--json']);
    await bd(['create', '--silent', '--allow-empty-description', '--body-file', '-', '--type', 'task', '--actor', 'w-a', '--title', 'Follow-up',
      '--status', 'deferred', '--labels', 'follow-up', '--deps', `discovered-from:${child}`], '');
    await bd(['create', '', '--silent']);
    await bd(['create', '--silent', '--allow-empty-description', '--body-file', '-', '--parent', 'decision-missing', '--actor', 'o-t', '--title', 'Orphan'], '');
    await bd(['show', child, '--json']);
    await bd(['show', '--json', '--', epic]);
    await bd(['show', '--json', '--', 'decision-missing']);
    await bd(['list', '--parent', epic, '--brief', '--all', '--limit', '0', '--json']);
    const newParent = await bd(['create', 'New parent', '--type', 'epic', '--silent']);
    await bd(['update', child, '--parent', newParent]);
    await bd(['update', child, '--parent', 'decision-missing']);
    await bd(['show', child, '--json']);
    await bd(['list', '--all', '--limit', '0', '--json']);
    await bd(['create', 'Pending task', '--parent', epic]);
  },
  'update: claim conflicts, conditional guards, metadata values and field edits': async ({ bd, dir }) => {
    const id = await bd(['create', 'Task', '--silent']);
    await bd(['update', id, '--claim', '--actor', 'w-a']);
    await bd(['update', id, '--claim', '--actor', 'w-b']);
    await bd(['update', id, '--claim', '--actor', 'w-a']);
    await bd(['update', id, '--if-status', 'open', '--actor', 'o-t', '--status', 'blocked']);
    await bd(['update', id, '--if-assignee', 'w-b', '--actor', 'o-t', '--status', 'blocked']);
    await bd(['update', id, '--if-status', 'in_progress', '--claim', '--actor', 'w-a']);
    await bd(['update', id, '--if-status', 'in_progress', '--if-assignee', 'w-a', '--actor', 'o-t', '--set-metadata', 'blocked_reason=needs-user',
      '--set-metadata', 'model_verified=true', '--set-metadata', 'round=3', '--set-metadata', 'note=a b', '--set-metadata', 'gone=x']);
    await bd(['update', id, '--actor', 'o-t', '--unset-metadata', 'gone', '--unset-metadata', 'absent']);
    await bd(['update', id, '--actor', 'o-t', '--if-assignee', 'w-a']);
    await bd(['update', 'decision-missing', '--actor', 'o-t', '--status', 'blocked']);
    await bd(['show', id, '--json']);
    const edit = ['update', id, '--actor', 'o-t', '--status', 'deferred', '--assignee', '', '--set-labels', 'x,y', '--title', 'Renamed',
      '--description', 'desc', '--acceptance', 'acc', '--design-file', file(dir, 'design', 'file design\n'), '--external-ref', 'gh:1'];
    await bd(edit);
    await bd(['update', id, '--actor', 'w-a', '--assignee', '', '--status', 'open']);
    await bd(['update', id, '--actor', 'o-t', '--assignee', 'w-b', '--status', 'in_progress']);
    await bd(['update', id, '--actor', 'w-b', '--assignee', 'w-c']);
    await bd(edit);
    await bd(['update', id, '--actor', 'o-t', '--body-file', '-', '--allow-empty-description'], 'stdin body');
    await bd(['update', id, '--actor', 'o-t', '--design', 'inline design', '--notes', 'local edit']);
    await bd(['update', id, '--actor', 'o-t', '--notes', 'replacement\nnotes', '--force']);
    await bd(['show', id, '--json']);
    await bd(['update', id, '--actor', 'o-t', '--status', 'closed']);
    await bd(['show', id, '--json']);
  },
  'close: assignee ownership, reasons, repeats, several IDs and unknown IDs': async ({ bd }) => {
    const owned = await bd(['create', 'Owned', '--silent']);
    const free = await bd(['create', 'Free', '--silent']);
    const other = await bd(['create', 'Other', '--silent']);
    await bd(['update', owned, '--claim', '--actor', 'w-a']);
    await bd(['close', '--actor', 'w-b', '--', owned]);
    await bd(['close', '--actor', 'w-a', '--reason', 'done', '--', owned]);
    await bd(['close', '--actor', 'w-a', '--', owned]);
    await bd(['close', free, other]);
    await bd(['close', '--actor', 'o-t', '--', 'decision-missing']);
    await bd(['show', owned, '--json']);
    await bd(['list', '--json']);
  },
  'close: open children and blocking dependencies refuse closure unless forced': async ({ bd }) => {
    const epic = await bd(['create', 'Epic', '--type', 'epic', '--silent']);
    const child = await bd(['create', 'Child', '--parent', epic, '--silent']);
    const blocker = await bd(['create', 'Blocker', '--silent']);
    await bd(['dep', 'add', child, blocker, '--type', 'blocks']);
    await bd(['close', epic]);
    await bd(['show', epic, '--json']);
    await bd(['close', epic, '--force']);
    await bd(['show', epic, '--json']);
    await bd(['close', child]);
    await bd(['show', child, '--json']);
    await bd(['close', child, '--force']);
    await bd(['show', child, '--json']);
    await bd(['close', epic]);
  },
  'comments: file and positional text, both list forms and unknown IDs': async ({ bd, dir }) => {
    const id = await bd(['create', 'Commented', '--silent']);
    await bd(['comments', 'add', '--actor', 'o-t', '--file', file(dir, 'comment', 'event=note\n\nLong\nbody\n'), '--', id]);
    await bd(['comments', 'add', id, 'event=report kind=done', '--actor', 'w-x']);
    await bd(['comments', 'add', '--json', '--actor', 'o-t', '--file', join(dir, 'comment'), '--', id]);
    await bd(['comments', '--json', '--', id]);
    await bd(['comments', id, '--json']);
    await bd(['list', '--id', id, '--json']);
    await bd(['comments', '--json', '--', 'decision-missing']);
    await bd(['comments', 'add', '--actor', 'o-t', '--file', join(dir, 'comment'), '--', 'decision-missing']);
  },
  'dependencies: add types, list shapes, remove, external targets and supersede': async ({ bd }) => {
    const epic = await bd(['create', 'Epic', '--type', 'epic', '--silent']);
    const first = await bd(['create', 'First', '--silent']);
    const second = await bd(['create', 'Second', '--silent']);
    await bd(['dep', 'add', '--type', 'blocks', '--actor', 'o-t', '--', second, first]);
    await bd(['dep', 'add', second, epic]);
    await bd(['dep', 'add', '--type', 'discovered-from', '--actor', 'o-t', '--', epic, first]);
    await bd(['dep', 'add', '--type', 'parent-child', '--actor', 'o-t', '--', first, epic]);
    await bd(['dep', 'list', '--type', 'discovered-from', '--json', '--', epic]);
    await bd(['dep', 'list', '--type', 'blocks', '--json', '--', second]);
    await bd(['dep', 'list', '--type', 'blocks', '--json', '--', second, epic]);
    await bd(['show', second, '--json']);
    await bd(['list', '--parent', epic, '--all', '--limit', '0', '--json']);
    await bd(['dep', 'remove', second, epic, '--actor', 'o-t']);
    await bd(['dep', 'add', '--type', 'blocks', '--actor', 'o-t', '--', second, 'decision-external']);
    await bd(['dep', 'add', '--type', 'blocks', '--actor', 'o-t', '--', second, 'other-external']);
    await bd(['show', second, '--json']);
    await bd(['dep', 'add', '--type', 'blocks', '--actor', 'o-t', '--', 'decision-missing', second]);
    await bd(['supersede', first, '--with', second, '--actor', 'o-t']);
    await bd(['show', first, '--json']);
    await bd(['list', '--all', '--limit', '0', '--json']);
  },
  'list filters: status, type, metadata, external ref, IDs, parentless, assignee and limits': async ({ bd }) => {
    const epic = await bd(['create', '--type', 'epic', '--metadata', '{"session":"t-x"}', '--actor', 'o-t', '--silent', '--', 'Session']);
    await bd(['create', '--type', 'epic', '--metadata', '{"session":"t-y"}', '--actor', 'o-t', '--silent', '--', 'Other session']);
    const child = await bd(['create', 'Child', '--parent', epic, '--metadata', '{"worktree":"/w","fixture_flag":true}', '--external-ref', 'gh:7', '--silent']);
    const done = await bd(['create', 'Done', '--silent']);
    const held = await bd(['create', 'Held', '--silent', '--status', 'deferred']);
    await bd(['close', done]);
    await bd(['update', child, '--claim', '--actor', 'w-a']);
    await bd(['list', '--json']);
    await bd(['list', '--all', '--limit', '0', '--json']);
    await bd(['list', '--status', 'open,in_progress,blocked,deferred', '--limit', '0', '--json']);
    await bd(['list', '--type', 'epic', '--has-metadata-key', 'session', '--status', 'open,in_progress,blocked,deferred', '--brief', '--limit', '0', '--json']);
    await bd(['list', '--type', 'epic', '--metadata-field', 'session=t-x', '--status', 'open,in_progress,blocked,deferred', '--brief', '--limit', '0', '--json']);
    await bd(['list', '--all', '--limit', '0', '--brief', '--metadata-field', 'worktree=/w', '--json']);
    await bd(['list', '--all', '--limit', '0', '--metadata-field', 'fixture_flag=true', '--json']);
    await bd(['list', '--all', '--limit', '0', '--external-ref', 'gh:7', '--json']);
    await bd(['list', '--all', '--limit', '0', '--id', `${child},${held}`, '--json']);
    await bd(['list', '--all', '--limit', '0', '--no-parent', '--metadata-field', 'session=t-y', '--json']);
    await bd(['list', '--assignee', 'w-a', '--status', 'in_progress', '--sort', 'updated', '--brief', '--limit', '1', '--json']);
    await bd(['list', '--status', 'in_progress', '--assignee', 'w-b', '--limit', '0', '--json']);
    // No truncation across several matches: real bd orders same-second rows arbitrarily. orch passes --limit 0,
    // or --limit 1 for the newest in-progress assignment, which the step above covers.
  },
  'environment probes: version, ping, where and config': async ({ bd }) => {
    await bd(['--version']);
    await bd(['ping']);
    await bd(['where', '--json']);
    await bd(['config', 'get', 'jira.url', '--json']);
  },
};

for (const [name, scenario] of Object.entries(scenarios)) {
  test.skipIf(!hasBd)(`fake bd matches real bd: ${name}${skipReason}`, async () => {
    const [expected, actual] = [await real(scenario), await fake(scenario)];
    for (const [index, step] of expected.entries()) assert.deepEqual(actual[index], step, `step ${index + 1}: bd ${step.args.join(' ')}`);
    assert.equal(actual.length, expected.length);
  });
}
