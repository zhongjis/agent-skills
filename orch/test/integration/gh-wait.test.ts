import { botCases } from '../fixtures/bot-cases.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { testContext, type Context } from '../fixtures/context.ts';
import { afterAll, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import type { ToolFake } from '../../src/exec.ts';
import { runInProcess } from '../fixtures/orch-driver.ts';
import { prWaitTool } from '../fixtures/pr-wait-tools.mjs';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const python = process.env['ORCH_TEST_PYTHON_PR_WAIT'] || fileURLToPath(new URL('../../../skills/productivity/babysit-pr/scripts/pr-wait', import.meta.url));
const head = 'a'.repeat(40);
const prUrl = 'https://github.com/o/r/pull/1';
const until = { timeout: 20_000 };
const once = ['--json'] as const;
const watch = ['--until', 'next-event', '--interval', '5'] as const;

const tools = new URL('../fixtures/pr-wait-tools.mjs', import.meta.url).href;
const fake = `#!${process.execPath}
import { main } from ${JSON.stringify(tools)};
main(process.argv[1], process.argv.slice(2));
`;

let sharedBinDir: string | undefined;
afterAll(() => {
  if (sharedBinDir) rmSync(sharedBinDir, { recursive: true, force: true });
  sharedBinDir = undefined;
});

function sharedBin() {
  if (!sharedBinDir) {
    sharedBinDir = mkdtempSync(join(tmpdir(), 'orch-pr-wait-bin-'));
    for (const tool of ['gh', 'bd']) writeFileSync(join(sharedBinDir, tool), fake, { mode: 0o755 });
    writeFileSync(join(sharedBinDir, 'fast-clock.mjs'), "import timers from 'node:timers/promises';timers.setTimeout=async()=>{};");
  }
  return sharedBinDir;
}

type Engine = 'orch' | 'python';
function fixture(ctx: Context) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-pr-wait-'));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = sharedBin();
  const windows = join(dir, 'timer-override', 'bot-windows');
  const state = join(dir, '.local', 'state', 'pr-wait');
  const cache = join(state, 'o__r__1.json');
  const lock = join(state, 'o__r__1.lock');
  const calls = join(dir, 'calls');
  const env = { HOME: dir, TMPDIR: dir, ORCH_PR_WAIT_DIR: dir, PR_WAIT_STATE_DIR: join(dir, 'timer-override'), PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}` };
  const put = (data: object): void => {
    rmSync(calls, { force: true });
    writeFileSync(join(dir, 'github.json'), JSON.stringify(data));
  };
  const argv = (engine: Engine, args: readonly string[], verb: 'status' | 'watch' = 'watch') => engine === 'orch'
    ? [process.execPath, cli, 'gh', verb, ...(args[0] === 'commit' ? [] : ['pr']), ...args]
    : ['python3', python, ...args.map(a => a === 'next-event' ? 'any-change' : a), ...(verb === 'status' ? ['--once'] : [])];
  function runProcess(engine: Engine, args: readonly string[], verb: 'status' | 'watch' = 'watch') {
    const [program = '', ...rest] = argv(engine, args, verb);
    const result = spawnSync(program, rest, { cwd: dir, env, encoding: 'utf8', timeout: 20_000 });
    if (result.error) throw result.error;
    return result;
  }
  function runProcessAsync(engine: Engine, args: readonly string[]) {
    const [program = '', ...rest] = argv(engine, args, 'status');
    return new Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }>((resolve, reject) => {
      const child = spawn(program, rest, { cwd: dir, env });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (status) => resolve({ status, stdout, stderr }));
    });
  }
  const fakes = new Map<string, ToolFake>([
    ['bd', (args) => prWaitTool('bd', args, dir)],
    ['gh', (args) => prWaitTool('gh', args, dir)],
  ]);
  const observe = (args: readonly string[], verb: 'status' | 'watch' = 'status') => runInProcess(['gh', verb, ...args], { cwd: dir, env, fakes });
  const orch = (args: readonly string[]) => observe(['pr', ...args]);
  const run = (engine: Engine, args: readonly string[]) => engine === 'orch' ? orch(args) : runProcessAsync(engine, args);
  const clock = join(bin, 'fast-clock.mjs');
  // Keep real processes for lock/PID assertions and Python interop; only the orch polling clock is shortened.
  function start(engine: Engine, args: readonly string[], fast = true) {
    const [program = '', ...rest] = argv(engine, args);
    const child = spawn(program, rest, { cwd: dir, env: engine === 'orch' && fast ? { ...env, BUN_OPTIONS: `--preload=${clock}` } : env });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const done = new Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    });
    const stop = async () => { child.kill(); return done; };
    ctx.after(async () => { await stop(); });
    return { child, done, stop, stdout: () => stdout, stderr: () => stderr };
  }
  const timer = (sha = head) => join(windows, `o#r#1#${createHash('sha256').update(sha).digest('hex')}`);
  return { dir, env, put, observe, run, runProcess, start, state, cache, lock, calls, timer };
}

function comment(id: string, body: string, author = { login: 'someone', __typename: 'User' }) {
  return { id, body, url: `${prUrl}#${id}`, author };
}
function codex(status = 'completed', sha = head, note = '') {
  const marker = { code_review: status === 'malformed' ? null : { commit_sha: sha, status } };
  return comment('codex', `<!-- codex-review-state:v1 ${JSON.stringify(marker)} -->${note}`, { login: 'chatgpt-codex-connector[bot]', __typename: 'Bot' });
}
const rabbit = comment('rabbit', 'rate limited', { login: 'coderabbitai[bot]', __typename: 'Bot' });
function check(name = 'unit', conclusion: string | null = 'SUCCESS', slug = 'github-actions') {
  return { __typename: 'CheckRun', name, status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion,
    startedAt: '2026-11-30T01:00:00Z', detailsUrl: `${prUrl}/checks/${name}`, checkSuite: { app: { slug } } };
}
const ready = {
  url: prUrl, state: 'OPEN', head, base: 'main', mergeState: 'CLEAN', comments: [codex()],
  reviews: [], threads: [], truncated: false, pages: [[check(), check('docs', 'SKIPPED')]], required: [],
};
const old = 'b'.repeat(40);
const currentReview = { ...codex(), commit: { oid: head }, state: 'COMMENTED' };

function output(result: Awaited<ReturnType<ReturnType<typeof fixture>['run']>>): unknown {
  assert.match(result.stdout, /^\{[^\n]*\}\n$/, result.stderr);
  return JSON.parse(result.stdout);
}

for (const {name, comments, checks, code, required, bots} of botCases) test('watch, status and Python bot decision: ' + name, async () => {
  const f = fixture(testContext());
  f.put({...ready, comments, required:required ? [required] : [], pages:[[check(), ...checks.map(c => check(c.name,c.conclusion,c.slug))]]});
  if (code === 3) {
    mkdirSync(dirname(f.timer()), {recursive:true});
    writeFileSync(f.timer(), '');
    utimesSync(f.timer(), 1, 1);
  }
  for (const engine of ['orch','python'] as const) {
    const result = await f.run(engine,[prUrl,...once]);
    assert.equal(result.status, code, result.stderr + result.stdout);
    if (bots) assert.deepEqual(JSON.parse(result.stdout).bots, bots);
  }
  const stream = spawnSync('python3', ['-c',
    'import runpy,sys; m=runpy.run_path(sys.argv[1]); target=m["parse_target"]("1","o/r"); lock=m["lock"](*target); w=m["Watcher"](*target,"ready",5,int(sys.argv[2])); w.poll(); w.poll(); sys.exit(4)',
    python, code === 3 ? '0' : '900'], {cwd:f.dir, env:f.env, encoding:'utf8'});
  assert.equal(stream.status,code,stream.stderr + stream.stdout);
  const watched = await f.start('orch',[prUrl,'--interval','5','--timeout','10s','--json']).done;
  assert.equal(watched.code, code === 4 ? 6 : code, watched.stderr + watched.stdout);
}, 30000);

const snapshots = [
  ['completed Codex and green CI', {}, 0, 'ready'],
  ['queued with pending CI', { queue: 'AWAITING_CHECKS', pages: [[check('unit', null)]] }, 4, 'waiting'],
  ['pinned older head rather than newer branch checks', { head: old, pages: [[check('unit', null)]], legacyChecks: [{ name: 'unit', bucket: 'pass' }] }, 4, 'waiting'],
  ['latest producer attempt wins across pages', { pages: [[{ ...check('unit', 'FAILURE'), startedAt: '2026-11-30T00:00:00Z' }], [check()]] }, 0, 'ready'],
  ['unstarted retry remains pending', { pages: [[check(), { ...check('unit', null), status: 'QUEUED', startedAt: null }]] }, 4, 'waiting'],
  ['unregistered required check on a slash branch', { base: 'release/1.x', required: ['not registered'] }, 4, 'waiting'],
  ['failed non-required check still blocks once', { required: ['unit'], pages: [[check(), check('external', 'FAILURE')]] }, 1, 'blocked'],
  ['lookalike login and check name do not count', { comments: [comment('fake', codex().body, { login: 'my-codex-bot[bot]', __typename: 'Bot' })], pages: [[check(), check('Codex')]] }, 4, 'waiting'],
  ['verified check app counts without summary', { comments: [], pages: [[check(), check('Codex', 'SUCCESS', 'chatgpt-codex-connector')]] }, 0, 'ready'],
  ['human lookalike bot does not count', { comments: [{ ...codex(), author: { ...codex().author, __typename: 'User' } }] }, 4, 'waiting'],
  ['malformed Codex marker', { comments: [codex('malformed')] }, 4, 'waiting'],
  ['current review wins over malformed marker', { comments: [codex('malformed')], reviews: [currentReview] }, 0, 'ready'],
  ['CodeRabbit seen but still waiting', { comments: [codex(), rabbit] }, 4, 'waiting'],
  ['CodeRabbit skip does not block or count as reviewed', { comments: [codex(), rabbit], pages: [[check(), check('CodeRabbit', 'SKIPPED', 'coderabbitai')]] }, 0, 'ready'],
  ['older Codex review', { comments: [codex('completed', old)] }, 4, 'waiting'],
  ['unresolved review thread', { threads: [{ isResolved: false, path: 'src/main.ts', line: 9, comments: [rabbit] }] }, 1, 'blocked'],
  ['merged PR', { state: 'MERGED', merge: old }, 0, 'merged'],
  ['merged PR with truncated threads', { state: 'MERGED', merge: old, truncated: true }, 0, 'merged'],
  ['closed PR', { state: 'CLOSED' }, 1, 'closed'],
  ['closed PR with truncated threads', { state: 'CLOSED', truncated: true }, 1, 'closed'],
] as const;

test('one-shot golden snapshots match the Python fallback including the exact non-ASCII bot hash', async () => {
  const ctx = testContext();
  await Promise.all(snapshots.map(async ([label, patch, code, status]) => {
    const f = fixture(ctx);
    const data = { ...ready, comments: [codex('completed', head, ' résumé — ☃ 😀')], ...patch };
    const args = [prUrl, ...once];
    f.put(data);
    const node = await f.run('orch', args);
    if (status === 'merged') {
      assert.equal(node.status, 0, node.stderr);
      assert.equal(JSON.parse(node.stdout).status, 'merged');
      assert.equal(JSON.parse(node.stdout).sha, old);
      return;
    }
    assert.equal(node.status, code, `${label}: ${node.stderr}\n${node.stdout}`);
    assert.equal(node.stderr, '', label);
    const snapshot = output(node);
    assert.ok(snapshot && typeof snapshot === 'object');
    assert.equal(Reflect.get(snapshot, 'status'), status, label);
    f.put(data);
    const original = await f.run('python', args);
    assert.equal(original.status, code, label);
    const expected = output(original) as Record<string, unknown>;
    if (status === 'closed') {
      assert.equal(Reflect.get(snapshot, 'phase'), 'closed');
      assert.equal(Reflect.get(snapshot, 'sha'), head);
    } else {
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(Reflect.get(snapshot, key), value, label + ' ' + key);
    }
  }));
}, 45_000);

const errors = [
  [{ checkHead: 'f'.repeat(40) }, 'did not match head'],
  [{ truncated: true }, 'review threads'],
  [{ forbidden: true }, 'repos/o/r/rules/branches/main'],
  [{ badPr: true }, 'pull request'],
  [{ missingPageInfo: true }, 'pageInfo'],
  [{ pages: [[{ ...check(), name: null }]] }, 'check run name'],
  [{ pages: [[{ ...check(), checkSuite: 'invalid' }]] }, 'checkSuite'],
  [{ badCheckPage: true }, 'hasNextPage'],
  [{ incomplete: true }, 'incomplete check rollup'],
] as const;

test('one-shot failures keep the Python exit-2 JSON envelope for bad data and 403, not ordinary 404', async () => {
  const ctx = testContext();
  await Promise.all(errors.map(async ([patch, reason]) => {
    const f = fixture(ctx);
    for (const engine of ['orch', 'python'] as const) {
      f.put({ ...ready, ...patch });
      const result = await f.run(engine, [prUrl, ...once]);
      assert.equal(result.status, 2, `${engine}: ${result.stderr}`);
      const error = output(result);
      assert.ok(error && typeof error === 'object');
      assert.equal(Reflect.get(error, 'status'), 'error');
      assert.equal(Reflect.get(error, 'exit_code'), 2);
      assert.match(String(Reflect.get(error, 'error')), new RegExp(reason));
    }
  }));
}, 30_000);

test('both single-shot runtimes track edits, repeat polls, aged mtime, and new and old heads', async () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const pending = { ...ready, comments: [codex('in_progress')] };
  const args = ['1', '--repo', 'O/R', ...once];
  f.put({ ...pending, repo: 'O/R', pages: [[check('unit', null)]] });
  const before = await f.run('orch', args);
  assert.equal(before.status, 4);
  assert.match(before.stdout, /"bot_window_started_at":null/);
  assert.equal(existsSync(f.timer()), false);
  f.put({ ...pending, repo: 'O/R' });
  const first = await f.run('orch', args);
  assert.equal(first.status, 4);
  assert.ok(existsSync(f.timer()));
  f.put(pending);
  const repeat = await f.run('python', [prUrl, ...once]);
  for (const [key, value] of Object.entries(JSON.parse(repeat.stdout))) assert.deepEqual(JSON.parse(first.stdout)[key], value, key);
  f.put({ ...pending, comments: [codex('in_progress', head, 'new note')] });
  const edited = await f.run('orch', [prUrl, ...once]);
  assert.equal(edited.status, 4);
  const editedSnapshot = output(edited), firstSnapshot = output(first);
  assert.ok(editedSnapshot && typeof editedSnapshot === 'object' && firstSnapshot && typeof firstSnapshot === 'object');
  assert.notEqual(Reflect.get(editedSnapshot, 'bot_state_hash'), Reflect.get(firstSnapshot, 'bot_state_hash'));
  const previous = Math.floor(Date.now() / 1000) - 901;
  utimesSync(f.timer(), previous, previous);
  for (const engine of ['orch', 'python'] as const) {
    f.put(pending);
    const elapsed = await f.run(engine, [prUrl, ...once]);
    assert.equal(elapsed.status, 3, elapsed.stderr);
    assert.match(elapsed.stdout, new RegExp(`"bot_window_started_at":\\s*${previous}`));
  }
  f.put({ ...pending, head: old, comments: [codex('in_progress', old)] });
  assert.equal((await f.run('orch', [prUrl, ...once])).status, 4);
  assert.ok(statSync(f.timer(old)).mtimeMs > previous * 1000);
  f.put(pending);
  assert.equal((await f.run('orch', [prUrl, ...once])).status, 3);
}, 25_000);

test('watch retries transient gh failures and debounces identical check sets across a push', async () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const next = { ...ready, head: old, comments: [codex('completed', old)] };
  f.put({ steps: [ready, next, next], retryPr: true });
  const child = f.start('orch', [prUrl, '--until', 'checks', '--interval', '1']);
  const done = await child.done;
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stderr, /HTTP 503\); retry in 2s/);
  assert.match(done.stdout, /^#1 checks on bbbbbbb:/m);
  const invocations = readFileSync(f.calls, 'utf8');
  assert.equal(invocations.split('head=' + head).length - 1, 1);
  assert.equal(invocations.split('head=' + old).length - 1, 2);
  assert.doesNotMatch(invocations, /"pr","checks"/);
}, 25_000);

test('watch exit events retain links and merge state without a head check race', async () => {
  const ctx = testContext();
  await Promise.all([
    { data: { ...ready, pages: [[check('unit', 'FAILURE')]], required: ['unit'] }, code: 1,
      line: `#1 required check failed: unit ${prUrl}/checks/unit\n` },
    { data: { ...ready, state: 'CLOSED' }, code: 1, line: `#1 closed without merging: ${prUrl}\n` },
    { data: { ...ready, mergeState: 'DIRTY' }, code: 1, line: '#1 merge state is DIRTY: the branch conflicts with main, rebase it\n' },
  ].map(async ({ data, code, line }) => {
    const f = fixture(ctx);
    f.put(data);
    const done = await f.start('orch', [prUrl]).done;
    assert.equal(done.code, code, done.stderr);
    assert.equal(done.stdout, line);
  }));
}, 20_000);

test('the Python and Node watchers contend on the same lock inode and pass the event cache in both directions', async () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const existing = comment('existing', 'old comment');
  const edit = comment('existing', 'edit is not a new event');
  f.put({ ...ready, comments: [codex(), existing], baseOid: head });
  let current = f.start('python', [prUrl, ...watch]);
  await ctx.waitFor(() => assert.ok(existsSync(f.cache)), until);
  const { ino } = statSync(f.lock);
  const duplicate = f.runProcess('orch', [prUrl, ...watch]);
  assert.equal(duplicate.status, 2, duplicate.stderr);
  const jsonWatch = f.runProcess('orch', [prUrl, '--json']);
  assert.equal(jsonWatch.status, 2, jsonWatch.stderr);
  assert.match(JSON.parse(jsonWatch.stdout).error, /already watches/);
  assert.match(duplicate.stdout, new RegExp(`pid ${current.child.pid} already watches o/r#1`));
  f.put({ ...ready, comments: [codex(), existing], baseOid: head });
  assert.equal(f.runProcess('orch', [prUrl, ...once], 'status').status, 0, 'one-shot bypasses the held lock');
  assert.equal(current.stdout(), '');
  await current.stop();

  const arrived = comment('new', 'new &amp; actionable');
  const rewritten = codex('completed', head, 'Verdict: fixed &euro;');
  const thread = comment('thread', 'this line'), reply = comment('reply', 'fixed here', { login: 'another', __typename: 'User' });
  const next = { ...ready, comments: [rewritten, edit, arrived], baseOid: old,
    threads: [{ isResolved: true, path: 'src/main.ts', line: 12, comments: [thread, reply] }] };
  f.put(next);
  current = f.start('orch', [prUrl, ...watch]);
  const node = await current.done;
  assert.equal(node.code, 0, `${node.stderr}\n${node.stdout}`);
  assert.equal(node.stdout, `#1 comment from someone: new & actionable ${arrived.url}\n` +
    `#1 new thread from someone on src/main.ts:12: this line ${thread.url}\n` +
    `#1 thread reply from another on src/main.ts:12: fixed here ${reply.url}\n` +
    `#1 codex summary changed on aaaaaaa: Verdict: fixed € ${rewritten.url}\n` +
    '#1 main moved to bbbbbbb and touches files in this PR: src/main.ts\n');
  assert.equal(statSync(f.lock).ino, ino);

  f.put(next);
  current = f.start('orch', [prUrl, ...watch], false);
  await ctx.waitFor(() => assert.match(current.stderr(), /required checks/), until);
  assert.equal(readFileSync(f.lock, 'utf8'), String(current.child.pid));
  const held = f.runProcess('python', [prUrl, ...watch]);
  assert.equal(held.status, 2, held.stderr);
  assert.match(held.stdout, new RegExp(`pid ${current.child.pid} already watches o/r#1`));
  assert.equal(current.stdout(), '');
  await current.stop();
  const review = { ...comment('review', 'approve'), state: 'APPROVED', commit: { oid: head } };
  f.put({ ...next, reviews: [review] });
  const handed = f.runProcess('python', [prUrl, ...watch]);
  assert.equal(handed.status, 0, handed.stderr);
  assert.equal(handed.stdout, `#1 review from someone (approved): approve ${review.url}\n`);
  assert.equal(statSync(f.lock).ino, ino);
  const cache: unknown = JSON.parse(readFileSync(f.cache, 'utf8'));
  assert.ok(cache && typeof cache === 'object');
  assert.deepEqual(Object.keys(cache).sort(), ['base_oid', 'merge_state', 'reported', 'summaries']);
}, 25_000);

test('watch restart retains the bot timer created during the first watch and consumed by once', async () => {
  const ctx = testContext();
  const f = fixture(ctx);
  f.put({ ...ready, comments: [codex('in_progress')] });
  const first = f.start('orch', [prUrl, '--interval', '5']);
  await ctx.waitFor(() => assert.ok(existsSync(f.timer()) && existsSync(f.cache)), until);
  await first.stop();
  const past = Math.floor(Date.now() / 1000) - 901;
  utimesSync(f.timer(), past, past);
  f.put({ ...ready, comments: [codex('in_progress')] });
  assert.equal((await f.run('orch', [prUrl, ...once])).status, 3);
  f.put({ ...ready, comments: [codex('in_progress')] });
  const restarted = await f.start('orch', [prUrl, '--interval', '5']).done;
  assert.equal(restarted.code, 3, restarted.stderr);
  assert.match(restarted.stdout, /#1 bots silent on aaaaaaa after 15m: .*codex pending/);
  assert.equal(statSync(f.timer()).mtimeMs, past * 1000);
}, 20_000);

test('watch preserves repository casing in cache and lock and replaces a stale baseline', async () => {
  const ctx = testContext();
  const f = fixture(ctx), url = 'https://github.com/O/R/pull/1';
  mkdirSync(f.state, { recursive: true });
  const cache = join(f.state, 'O__R__1.json');
  writeFileSync(cache, JSON.stringify({ reported: [], summaries: {}, base_oid: null, merge_state: null }));
  const past = Date.now() / 1000 - 6 * 3600 - 60;
  utimesSync(cache, past, past);
  const oldComment = comment('old', 'must not replay after expiry'), fresh = comment('fresh', 'new message');
  f.put({ repo: 'O/R', steps: [{ ...ready, comments: [oldComment] }, { ...ready, comments: [oldComment, fresh] }] });
  const done = await f.start('orch', [url, ...watch]).done;
  assert.equal(done.code, 0, done.stderr);
  assert.equal(done.stdout, `#1 comment from someone: new message ${fresh.url}\n`);
  // Compare exact entries: existsSync folds case on case-insensitive filesystems such as APFS.
  const entries = readdirSync(f.state);
  assert.ok(entries.includes('O__R__1.lock') && existsSync(f.timer()));
  assert.equal(entries.includes('o__r__1.lock'), false);
}, 20_000);

test('invalid flag combinations are rejected before tools run; task waits resolve 0, 1, or multiple attributed PRs', async () => {
  const ctx = testContext();
  const f = fixture(ctx);
  const task = { id: 'task-1', title: 'Fixture', status: 'open', metadata: { prs: [] } };
  const url2 = 'https://github.com/o/r/pull/2';
  const report = (id: string, author: string, text: string) => ({ id, author, text, created_at: '2026-01-01T00:00:00Z' });
  f.put(ready);
  for (const [args, message] of [
    [['--task', 'task-1'], 'specify exactly one of <pr> or --task'],
    [[...once, '--workflow', 'ship.yml'], 'No flag registered for --workflow'],
    [[...once, '--until', 'ready'], 'No flag registered for --until'],
    [[...once, '--interval', '5'], 'No flag registered for --interval'],
  ] as const) {
    const out = await f.run('orch', [prUrl, ...args]);
    assert.equal(out.status, 2);
    assert.equal(args.some(arg => arg === '--json') ? JSON.parse(out.stderr).error.message : out.stderr.trim(), message);
  }
  const invalid = await f.observe(['commit', head, '--until', 'merged'], 'watch');
  assert.equal(invalid.status, 2);
  assert.equal(existsSync(f.calls), false);
  const forged = report('1', 'w-outsider', `event=report pr=${url2}`);
  const attributed = [report('2', 'o-t1', 'event=dispatched agent=w-ours'),
    report('3', 'w-ours', `event=report pr=${prUrl} replaces=${url2}`), forged];
  f.put({ ...ready, task, reports: [forged] });
  const none = await f.observe(['pr', '--task', 'task-1', ...once]);
  assert.equal(none.status, 2);
  assert.match(none.stdout, /has 0 active PRs: none/);
  f.put({ ...ready, task: { ...task, metadata: {} }, reports: attributed });
  assert.equal((await f.observe(['pr', '--task', 'task-1', ...once])).status, 0);
  f.put({ ...ready, task: { ...task, metadata: { prs: [url2, prUrl] } }, reports: [] });
  const multiple = await f.observe(['pr', '--task', 'task-1', ...once]);
  assert.equal(multiple.status, 2);
  assert.ok(multiple.stdout.includes(url2) && multiple.stdout.includes(prUrl));
});

test('default --until ready watch covers ready, unresolved threads, BEHIND, non-transient stop, and unreachable exit paths', async () => {
  const ctx = testContext();
  await Promise.all([
    { data: { steps: [ready, ready] }, code: 0, pattern: /^#1 ready on aaaaaaa:/m },
    { data: { steps: [
        { ...ready, threads: [{ isResolved: false, path: 'src/main.ts', line: 9, comments: [rabbit] }] },
        { ...ready, threads: [{ isResolved: false, path: 'src/main.ts', line: 9, comments: [rabbit] }] },
      ] }, code: 1, pattern: /^#1 blocked by 1 unresolved threads on aaaaaaa:/m },
    { data: { steps: [{ ...ready, mergeState: 'BEHIND' }, { ...ready, mergeState: 'BEHIND' }] },
      code: 1, pattern: /^#1 merge state is BEHIND:/m },
    { data: { ...ready, badPr: true }, code: 1, pattern: /^#1 pr-wait stopped: .*pull request/m },
    { data: { ...ready, transientPr: true }, code: 1, pattern: /^#1 pr-wait stopped: GitHub unreachable for 10 polls:/m },
  ].map(async ({ data, code, pattern }) => {
    const f = fixture(ctx);
    f.put(data);
    const done = await f.start('orch', [prUrl, '--interval', '5']).done;
    assert.equal(done.code, code, `${pattern}: ${done.stderr}\n${done.stdout}`);
    assert.match(done.stdout, pattern);
  }));
}, 30_000);

const openThread = [{ isResolved: false, path: 'src/main.ts', line: 9, comments: [comment('thread', 'fix this')] }];
const botPending = { ...ready, comments: [codex('in_progress')] };
const optionalPending = { required: ['unit'], pages: [[check(), check('optional', null)]] };
const rabbitContext = { __typename: 'StatusContext', context: 'CodeRabbit', state: 'PENDING', createdAt: '2026-11-30T01:00:00Z', targetUrl: '' };
const blocked = { code: 1, status: 'blocked', event: `${prUrl}#thread` };
type ReadyExit = { readonly data: object; readonly expired: boolean; readonly code: number; readonly status: string; readonly event: string };
async function assertReadyExit(ctx: Context, { data, expired, code, status, event }: ReadyExit) {
  const f = fixture(ctx);
  f.put(data);
  if (expired) {
    mkdirSync(dirname(f.timer()), { recursive: true });
    const past = Math.floor(Date.now() / 1000) - 901;
    writeFileSync(f.timer(), '');
    utimesSync(f.timer(), past, past);
  }
  // The deadline turns an unbounded wait into exit 6.
  const done = await f.start('orch', [prUrl, '--interval', '5', '--timeout', '15s', '--json']).done;
  assert.equal(done.code, code, `${done.stderr}\n${done.stdout}`);
  const result = JSON.parse(done.stdout);
  assert.equal(result.status, status);
  assert.ok(result.events.some((line: string) => line.includes(event)), done.stdout);
}

test('ready blocks on unresolved threads once CI is green while a review bot is pending', async () => {
  const ctx = testContext();
  const data = { ...botPending, threads: openThread };
  await Promise.all([
    data,
    { ...data, pages: [[check(), check('CodeRabbit', null, 'coderabbitai')]] },
    { ...data, pages: [[check(), rabbitContext]] },
  ].map(data => assertReadyExit(ctx, { data, expired: false, ...blocked })));
}, 30_000);

test('ready caps the bot wait with unresolved threads or no bot, but waits for optional checks inside the window', async () => {
  const ctx = testContext();
  const waiting = fixture(ctx);
  waiting.put({ ...botPending, ...optionalPending, threads: openThread });
  const [inside] = await Promise.all([
    waiting.start('orch', [prUrl, '--interval', '5', '--timeout', '5s', '--json']).done,
    assertReadyExit(ctx, { data: { ...botPending, threads: openThread }, expired: true, ...blocked }),
    assertReadyExit(ctx, { data: { ...botPending, ...optionalPending, threads: openThread }, expired: true, ...blocked }),
    assertReadyExit(ctx, { data: { ...ready, comments: [] }, expired: true, code: 3, status: 'bot_timeout', event: 'no review bot yet' }),
  ]);
  assert.equal(inside.code, 6, `${inside.stderr}\n${inside.stdout}`);
}, 30_000);

const run = { id: 12, name: 'Production', status: 'completed', conclusion: 'success', run_attempt: 2,
  head_sha: old, html_url: 'https://github.com/o/r/actions/runs/12' };
const merged = { ...ready, state: 'MERGED', merge: old };
const page = (rows: object[], count = rows.length) => ({ total_count: count, workflow_runs: rows });

test('PR watch stops at merge even through a failing check and Actions watch follows delayed runs separately', async () => {
  const f = fixture(testContext());
  for (const format of [[], ['--json']]) {
    f.put({ steps: [{ ...ready, pages: [[check('test', 'FAILURE')]] }, ready, merged] });
    const result = await f.start('orch', [prUrl, '--until', 'merged', ...format]).done;
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(readFileSync(f.calls, 'utf8'), /actions\/runs/);
    if (format.length) {
      const value = JSON.parse(result.stdout);
      assert.deepEqual([value.phase, value.status, value.merge_commit_sha, value.sha], ['post_merge', 'merged', old, old]);
    } else assert.match(result.stdout, /merged: .*pull\/1 sha=bbbb/);
    f.put({ ...merged, workflow: 'release.yml', runPages: [[page([])],
      [page([{ ...run, status: 'queued', conclusion: null }])], [page([run])]] });
    const actions = await f.start('orch', ['commit', old, '--repo', 'o/r', '--workflow', 'release.yml', ...format]).done;
    assert.equal(actions.code, 0, actions.stderr);
    if (format.length) assert.deepEqual(JSON.parse(actions.stdout).runs, [run]);
    else assert.match(actions.stdout, /Production #12 attempt 2 success/);
  }
}, 20000);

test('ready waits for optional checks while checks only needs required CI', async () => {
  const f = fixture(testContext());
  const data = { ...ready, required: ['unit'], pages: [[check(), check('optional', 'FAILURE')]] };
  for (const format of [[], ['--json']]) {
    for (const condition of ['checks', 'ready']) {
      f.put(data);
      const out = await f.start('orch', [prUrl, '--until', condition, ...format]).done;
      assert.equal(out.code, condition === 'checks' ? 0 : 1, out.stderr);
      if (format.length) assert.equal(JSON.parse(out.stdout).status, condition === 'checks' ? 'checks' : 'blocked');
    }
  }
}, 20000);

test('gh status reads all Actions pages and distinguishes failure, approval, absence and incomplete evidence', async () => {
  const f = fixture(testContext());
  for (const [pages, status, code] of [
    [[page([run], 2), page([{ ...run, id: 13, conclusion: 'cancelled' }], 2)], 'failure', 1],
    [[page([{ ...run, status: 'waiting', conclusion: null }])], 'approval_required', 3],
    [[page([])], 'no_runs', 4],
    [[page([run], 2)], 'error', 2],
    [[page([run], 1), page([{ ...run, id: 13 }], 2)], 'error', 2],
    [[page([{ ...run, head_sha: head }])], 'error', 2],
    [[page([{ ...run, run_attempt: null }])], 'error', 2],
    [[page([{ ...run, run_attempt: 1, conclusion: 'failure' }, run], 1)], 'success', 0],
    [[page([{ ...run, status: 'in_progress', conclusion: null }])], 'waiting', 4],
  ] as const) {
    f.put({ ...merged, runPages: [pages], workflow: '42' });
    const result = await f.observe(['commit', old, '--repo', 'o/r', '--workflow', '42', ...once]);
    const value = JSON.parse(result.stdout);
    assert.equal(result.status, code, result.stderr);
    assert.equal(value.status, status);
    assert.equal(value.phase, 'commit');
    assert.equal(value.sha, old);
  }
});

test('gh watch times out while waiting for runs and refuses missing merge identity', async () => {
  const f = fixture(testContext());
  f.put(merged);
  const result = await f.observe(['commit', old, '--repo', 'o/r', '--timeout', '100ms', '--json'], 'watch');
  assert.equal(result.status, 6, result.stderr);
  assert.equal(JSON.parse(result.stderr).error.code, 'timeout');
  f.put({ ...merged, merge: null });
  assert.equal((await f.observe(['pr', prUrl, ...once])).status, 2);
});

test('open PR observations include approval and method facts without a task', async () => {
  const f = fixture(testContext());
  f.put(ready);
  const result = await f.observe(['pr', prUrl, ...once]);
  const value = JSON.parse(result.stdout);
  assert.deepEqual([value.phase, value.sha, value.method, value.draft, value.mergeable,
    value.review_decision, value.approvals, value.required_approvals, value.auto_merge],
    ['pre_merge', head, 'squash', false, 'MERGEABLE', '', 0, 0, false]);
  assert.equal(readFileSync(f.calls, 'utf8').split('rules/branches/').length - 1, 1);
});

test('next-event returns optional check completion after a checks-only watch', async () => {
  const f = fixture(testContext());
  const pr = { ...ready, required: ['unit'] };
  f.put({ ...pr, pages: [[check(), check('docs', null)]] });
  assert.equal((await f.start('orch', [prUrl, '--until', 'checks']).done).code, 0);
  f.put(pr);
  const done = await f.start('orch', [prUrl, ...watch, '--json', '--timeout', '5s']).done;
  assert.equal(done.code, 0, done.stderr);
  assert.match(JSON.parse(done.stdout).events.join(' '), /checks finished/);
}, 15000);
