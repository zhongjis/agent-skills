import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const python = process.env['ORCH_TEST_PYTHON_PR_WAIT'] || fileURLToPath(new URL('../../../skills/productivity/babysit-pr/scripts/pr-wait', import.meta.url));
const head = 'a'.repeat(40);
const prUrl = 'https://github.com/o/r/pull/1';
const until = { timeout: 20_000 };
const once = ['--once', '--json'] as const;
const watch = ['--until', 'any-change', '--interval', '5'] as const;

const fake = String.raw`#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const tool = path.basename(process.argv[1]), dir = path.dirname(process.argv[1]);
const a = process.argv.slice(2), fixture = JSON.parse(fs.readFileSync(path.join(dir, 'github.json')));
const out = value => console.log(JSON.stringify(value));
if (tool === 'bd') {
  if (a[0] === 'show') { assert.deepEqual(a, ['show', 'task-1', '--json']); out([fixture.task]); }
  else { assert.deepEqual(a, ['comments', '--json', '--', 'task-1']); out(fixture.reports); }
  process.exit(0);
}
const log = path.join(dir, 'calls'), read = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];
const earlier = read();
fs.appendFileSync(log, JSON.stringify(a) + '\n');
const prQuery = args => args[0] === 'api' && args[1] === 'graphql' && args.some(arg => arg.startsWith('number='));
const prCalls = earlier.filter(prQuery).length;
const steps = fixture.steps || [fixture];
const i = prCalls - (prQuery(a) ? 0 : 1) - (fixture.retryPr ? 1 : 0);
const f = steps[Math.max(0, Math.min(i, steps.length - 1))];
const encoded = encodeURIComponent(f.base);
const repo = fixture.repo || 'o/r';
if (a[0] === 'api' && a[1] === 'graphql') {
  const [owner, name] = repo.split('/');
  const args = prQuery(a) ? a.slice(2) : a.slice(4);
  assert.deepEqual(args.slice(2, 6), ['-f', 'owner=' + owner, '-f', 'name=' + name]);
  if (prQuery(a)) {
    assert.deepEqual(args.slice(6), ['-F', 'number=1']);
    if ((fixture.retryPr && prCalls === 0) || f.transientPr) { console.error('gh: Something went wrong (HTTP 503)'); process.exit(1); }
    if (f.badPr) { out({}); process.exit(0); }
    const watch = earlier.some(v => v[0] === 'pr' && v[1] === 'view');
    assert.equal(args[1].includes('mergeQueueEntry { state }'), !watch);
    const reviewThreads = { nodes: f.threads.map(thread => ({ ...thread, comments: { nodes: thread.comments } })),
      ...(f.missingPageInfo ? {} : { pageInfo: { hasPreviousPage: f.truncated } }) };
    out({data:{viewer:{login:'me'},repository:{pullRequest:{state:f.state,headRefOid:f.head,url:f.url,
      baseRefName:f.base,baseRef:f.baseOid ? {target:{oid:f.baseOid}} : null,
      author:{login:'mine'},mergeCommit:f.merge ? {oid:f.merge} : null,mergeQueueEntry:f.queue ? {state:f.queue} : null,
      mergeStateStatus:f.mergeState,comments:{nodes:f.comments},reviews:{nodes:f.reviews},reviewThreads}}}});
  } else {
    assert.deepEqual(a.slice(2, 4), ['--paginate', '--slurp']);
    assert.match(args[1], /object\(oid: \$head\)/);
    assert.deepEqual(args.slice(6), ['-f', 'head=' + f.head]);
    const page = (nodes, more) => ({data:{repository:{object:{oid:f.checkHead || f.head,
      statusCheckRollup:{contexts:{nodes, pageInfo:{hasNextPage:f.badCheckPage ? null : more,endCursor:'cursor'}}}}}}});
    out(f.pages.map((rows, i) => page(rows, i + 1 < f.pages.length || f.incomplete === true)));
  }
} else if (a[0] === 'pr' && a[1] === 'view') {
  assert.deepEqual(a, ['pr','view','1','-R',repo,'--json','number']); out({number:1});
} else if (a[0] === 'pr' && a[1] === 'checks') {
  assert.deepEqual(a, ['pr','checks','1','-R',repo,'--json','name,bucket,link,description']);
  out(f.legacyChecks || f.pages.flat().map(row => ({name: row.name, bucket: row.conclusion === 'SUCCESS' ? 'pass' : 'pending', link: row.detailsUrl, description: ''})));
} else if (a[0] === 'repo' && a[1] === 'view') {
  assert.deepEqual(a, ['repo','view','--json','nameWithOwner','--jq','.nameWithOwner']); console.log(repo);
} else if (a[0] === 'pr' && a[1] === 'diff') {
  assert.deepEqual(a, ['pr','diff','1','-R',repo,'--name-only']); console.log('src/main.ts');
} else if (a[0] === 'api' && a[1] === 'repos/' + repo + '/rules/branches/' + encoded) {
  assert.deepEqual(a.slice(2), ['--jq', '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context']);
  if (f.forbidden) { console.error('gh: Forbidden (HTTP 403)'); process.exit(1); }
  for (const name of f.required) console.log(name);
} else if (a[0] === 'api' && a[1] === 'repos/' + repo + '/branches/' + encoded + '/protection/required_status_checks') {
  assert.deepEqual(a.slice(2), ['--jq', '.contexts[]?, .checks[]?.context']);
  console.error('gh: Not Found (HTTP 404)'); process.exit(1);
} else if (a[0] === 'api' && a[1].startsWith('repos/' + repo + '/compare/')) {
  assert.equal(a[2], '--jq');
  if (a[3] === '.behind_by') console.log('1');
  else { assert.equal(a[3], '.files[].filename'); console.log('src/main.ts\nother.ts'); }
} else assert.fail('unexpected invocation: ' + JSON.stringify(a));
`;

type Engine = 'orch' | 'python';
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-pr-wait-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tool of ['gh', 'bd']) writeFileSync(join(dir, tool), fake, { mode: 0o755 });
  const windows = join(dir, 'timer-override', 'bot-windows');
  const state = join(dir, '.local', 'state', 'pr-wait');
  const cache = join(state, 'o__r__1.json');
  const lock = join(state, 'o__r__1.lock');
  const calls = join(dir, 'calls');
  const env = { ...process.env, HOME: dir, PR_WAIT_STATE_DIR: join(dir, 'timer-override'), PATH: `${dir}${delimiter}${process.env['PATH'] ?? ''}` };
  const put = (data: object): void => {
    rmSync(calls, { force: true });
    writeFileSync(join(dir, 'github.json'), JSON.stringify(data));
  };
  const argv = (engine: Engine, args: readonly string[]) => engine === 'orch' ? [process.execPath, cli, 'pr', 'wait', ...args] : ['python3', python, ...args];
  function run(engine: Engine, args: readonly string[]) {
    const [program = '', ...rest] = argv(engine, args);
    const result = spawnSync(program, rest, { cwd: dir, env, encoding: 'utf8', timeout: 20_000 });
    if (result.error) throw result.error;
    return result;
  }
  function start(engine: Engine, args: readonly string[]) {
    const [program = '', ...rest] = argv(engine, args);
    const child = spawn(program, rest, { cwd: dir, env });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const done = new Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    });
    const stop = async () => { child.kill(); return done; };
    t.after(stop);
    return { child, done, stop, stdout: () => stdout, stderr: () => stderr };
  }
  const timer = (sha = head) => join(windows, `o#r#1#${createHash('sha256').update(sha).digest('hex')}`);
  return { dir, put, run, start, state, cache, lock, calls, timer };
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

function output(result: ReturnType<ReturnType<typeof fixture>['run']>): unknown {
  assert.match(result.stdout, /^\{[^\n]*\}\n$/, result.stderr);
  return JSON.parse(result.stdout);
}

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

test('one-shot golden snapshots match the Python fallback including the exact non-ASCII bot hash', { timeout: 45_000 }, t => {
  const f = fixture(t);
  for (const [label, patch, code, status] of snapshots) {
    const data = { ...ready, comments: [codex('completed', head, ' résumé — ☃ 😀')], ...patch };
    const args = [prUrl, ...once];
    f.put(data);
    const node = f.run('orch', args);
    assert.equal(node.status, code, `${label}: ${node.stderr}\n${node.stdout}`);
    assert.equal(node.stderr, '', label);
    const snapshot = output(node);
    assert.ok(snapshot && typeof snapshot === 'object');
    assert.equal(Reflect.get(snapshot, 'status'), status, label);
    f.put(data);
    const original = f.run('python', args);
    assert.equal(original.status, code, label);
    assert.deepEqual(snapshot, output(original), label);
  }
});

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

test('one-shot failures keep the Python exit-2 JSON envelope for bad data and 403, not ordinary 404', { timeout: 30_000 }, t => {
  const f = fixture(t);
  for (const [patch, reason] of errors) {
    for (const engine of ['orch', 'python'] as const) {
      f.put({ ...ready, ...patch });
      const result = f.run(engine, [prUrl, ...once]);
      assert.equal(result.status, 2, `${engine}: ${result.stderr}`);
      const error = output(result);
      assert.ok(error && typeof error === 'object');
      assert.equal(Reflect.get(error, 'status'), 'error');
      assert.equal(Reflect.get(error, 'exit_code'), 2);
      assert.match(String(Reflect.get(error, 'error')), new RegExp(reason));
    }
  }
});

test('both single-shot runtimes track edits, repeat polls, aged mtime, and new and old heads', { timeout: 25_000 }, t => {
  const f = fixture(t);
  const pending = { ...ready, comments: [codex('in_progress')] };
  const args = ['1', '--repo', 'O/R', ...once];
  f.put({ ...pending, repo: 'O/R', pages: [[check('unit', null)]] });
  const before = f.run('orch', args);
  assert.equal(before.status, 4);
  assert.match(before.stdout, /"bot_window_started_at":null/);
  assert.equal(existsSync(f.timer()), false);
  f.put({ ...pending, repo: 'O/R' });
  const first = f.run('orch', args);
  assert.equal(first.status, 4);
  assert.ok(existsSync(f.timer()));
  f.put(pending);
  const repeat = f.run('python', [prUrl, ...once]);
  assert.deepEqual(output(repeat), output(first));
  f.put({ ...pending, comments: [codex('in_progress', head, 'new note')] });
  const edited = f.run('orch', [prUrl, ...once]);
  assert.equal(edited.status, 4);
  const editedSnapshot = output(edited), firstSnapshot = output(first);
  assert.ok(editedSnapshot && typeof editedSnapshot === 'object' && firstSnapshot && typeof firstSnapshot === 'object');
  assert.notEqual(Reflect.get(editedSnapshot, 'bot_state_hash'), Reflect.get(firstSnapshot, 'bot_state_hash'));
  const previous = Math.floor(Date.now() / 1000) - 901;
  utimesSync(f.timer(), previous, previous);
  for (const engine of ['orch', 'python'] as const) {
    f.put(pending);
    const elapsed = f.run(engine, [prUrl, ...once]);
    assert.equal(elapsed.status, 3, elapsed.stderr);
    assert.match(elapsed.stdout, new RegExp(`"bot_window_started_at":\\s*${previous}`));
  }
  f.put({ ...pending, head: old, comments: [codex('in_progress', old)] });
  assert.equal(f.run('orch', [prUrl, ...once]).status, 4);
  assert.ok(statSync(f.timer(old)).mtimeMs > previous * 1000);
  f.put(pending);
  assert.equal(f.run('orch', [prUrl, ...once]).status, 3);
});

test('watch retries transient gh failures and debounces identical check sets across a push', { timeout: 25_000 }, async t => {
  const f = fixture(t);
  const next = { ...ready, head: old, comments: [codex('completed', old)] };
  f.put({ steps: [ready, next, next], retryPr: true });
  const child = f.start('orch', [prUrl, '--until', 'green', '--interval', '1']);
  const done = await child.done;
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stderr, /HTTP 503\); retry in 2s/);
  assert.match(done.stdout, /^#1 green on bbbbbbb:/m);
  const invocations = readFileSync(f.calls, 'utf8');
  assert.equal(invocations.split('head=' + head).length - 1, 1);
  assert.equal(invocations.split('head=' + old).length - 1, 2);
  assert.doesNotMatch(invocations, /"pr","checks"/);
});

test('watch exit events retain links and merge state without a head check race', { timeout: 20_000 }, async t => {
  await Promise.all([
    { data: { ...ready, pages: [[check('unit', 'FAILURE')]], required: ['unit'] }, code: 1,
      line: `#1 required check failed: unit ${prUrl}/checks/unit\n` },
    { data: { ...ready, state: 'MERGED' }, code: 0, line: `#1 merged: ${prUrl}\n` },
    { data: { ...ready, state: 'CLOSED' }, code: 1, line: `#1 closed without merging: ${prUrl}\n` },
    { data: { ...ready, mergeState: 'DIRTY' }, code: 1, line: '#1 merge state is DIRTY: the branch conflicts with main, rebase it\n' },
  ].map(async ({ data, code, line }) => {
    const f = fixture(t);
    f.put(data);
    const done = await f.start('orch', [prUrl]).done;
    assert.equal(done.code, code, done.stderr);
    assert.equal(done.stdout, line);
  }));
});

test('the Python and Node watchers contend on the same lock inode and pass the event cache in both directions', { timeout: 25_000 }, async t => {
  const f = fixture(t);
  const existing = comment('existing', 'old comment');
  const edit = comment('existing', 'edit is not a new event');
  f.put({ ...ready, comments: [codex(), existing], baseOid: head });
  let current = f.start('python', [prUrl, ...watch]);
  await t.waitFor(() => assert.ok(existsSync(f.cache)), until);
  const { ino } = statSync(f.lock);
  const duplicate = f.run('orch', [prUrl, ...watch]);
  assert.equal(duplicate.status, 2, duplicate.stderr);
  assert.match(duplicate.stdout, new RegExp(`pid ${current.child.pid} already watches o/r#1`));
  f.put({ ...ready, comments: [codex(), existing], baseOid: head });
  assert.equal(f.run('orch', [prUrl, ...once]).status, 0, 'one-shot bypasses the held lock');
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
  current = f.start('orch', [prUrl, ...watch]);
  await t.waitFor(() => assert.match(current.stderr(), /required checks/), until);
  assert.equal(readFileSync(f.lock, 'utf8'), String(current.child.pid));
  const held = f.run('python', [prUrl, ...watch]);
  assert.equal(held.status, 2, held.stderr);
  assert.match(held.stdout, new RegExp(`pid ${current.child.pid} already watches o/r#1`));
  assert.equal(current.stdout(), '');
  await current.stop();
  const review = { ...comment('review', 'approve'), state: 'APPROVED', commit: { oid: head } };
  f.put({ ...next, reviews: [review] });
  const handed = f.run('python', [prUrl, ...watch]);
  assert.equal(handed.status, 0, handed.stderr);
  assert.equal(handed.stdout, `#1 review from someone (approved): approve ${review.url}\n`);
  assert.equal(statSync(f.lock).ino, ino);
  const cache: unknown = JSON.parse(readFileSync(f.cache, 'utf8'));
  assert.ok(cache && typeof cache === 'object');
  assert.deepEqual(Object.keys(cache).sort(), ['base_oid', 'merge_state', 'reported', 'summaries']);
});

test('watch restart retains the bot timer created during the first watch and consumed by once', { timeout: 20_000 }, async t => {
  const f = fixture(t);
  f.put({ ...ready, comments: [codex('in_progress')] });
  const first = f.start('orch', [prUrl, '--interval', '5']);
  await t.waitFor(() => assert.ok(existsSync(f.timer()) && existsSync(f.cache)), until);
  await first.stop();
  const past = Math.floor(Date.now() / 1000) - 901;
  utimesSync(f.timer(), past, past);
  f.put({ ...ready, comments: [codex('in_progress')] });
  assert.equal(f.run('orch', [prUrl, ...once]).status, 3);
  f.put({ ...ready, comments: [codex('in_progress')] });
  const restarted = await f.start('orch', [prUrl, '--interval', '5']).done;
  assert.equal(restarted.code, 3, restarted.stderr);
  assert.match(restarted.stdout, /#1 bots silent on aaaaaaa after 15m: .*codex pending/);
  assert.equal(statSync(f.timer()).mtimeMs, past * 1000);
});

test('watch preserves repository casing in cache and lock and replaces a stale baseline', { timeout: 20_000 }, async t => {
  const f = fixture(t), url = 'https://github.com/O/R/pull/1';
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
  assert.ok(existsSync(join(f.state, 'O__R__1.lock')) && existsSync(f.timer()));
  assert.equal(existsSync(f.lock), false);
});

test('invalid flag combinations are rejected before tools run; task waits resolve 0, 1, or multiple attributed PRs', t => {
  const f = fixture(t);
  const task = { id: 'task-1', title: 'Fixture', status: 'open', metadata: { prs: [] } };
  const url2 = 'https://github.com/o/r/pull/2';
  const report = (id: string, author: string, text: string) => ({ id, author, text, created_at: '2026-01-01T00:00:00Z' });
  f.put(ready);
  for (const args of [['--once'], ['--json'], [...once, '--until', 'ready'], [...once, '--interval', '5']]) {
    assert.equal(f.run('orch', [prUrl, ...args]).status, 2);
  }
  assert.equal(existsSync(f.calls), false);
  const forged = report('1', 'w-outsider', `event=report pr=${url2}`);
  const attributed = [report('2', 'o-t1', 'event=dispatched agent=w-ours'),
    report('3', 'w-ours', `event=report pr=${prUrl} replaces=${url2}`), forged];
  f.put({ ...ready, task, reports: [forged] });
  const none = f.run('orch', ['task-1', ...once]);
  assert.equal(none.status, 2);
  assert.match(none.stdout, /has 0 active PRs: none/);
  f.put({ ...ready, task: { ...task, metadata: { prs: [url2] } }, reports: attributed });
  assert.equal(f.run('orch', ['task-1', ...once]).status, 0);
  f.put({ ...ready, task: { ...task, metadata: { prs: [url2, prUrl] } }, reports: [] });
  const multiple = f.run('orch', ['task-1', ...once]);
  assert.equal(multiple.status, 2);
  assert.ok(multiple.stdout.includes(url2) && multiple.stdout.includes(prUrl));
});

test('default --until ready watch covers ready, unresolved threads, BEHIND, non-transient stop, and unreachable exit paths', { timeout: 30_000 }, async t => {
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
    const f = fixture(t);
    f.put(data);
    const clock = join(f.dir, 'fast-clock.mjs');
    writeFileSync(clock, "import timers from 'node:timers/promises';import {syncBuiltinESMExports} from 'node:module';timers.setTimeout=async()=>{};syncBuiltinESMExports();");
    const child = spawn(process.execPath, [cli, 'pr', 'wait', prUrl, '--interval', '5'], {
      cwd: f.dir,
      env: { ...process.env, HOME: f.dir, PR_WAIT_STATE_DIR: join(f.dir, 'timer-override'), PATH: `${f.dir}${delimiter}${process.env['PATH'] ?? ''}`, NODE_OPTIONS: `--import=${clock}` },
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const done = await new Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', exitCode => resolve({ code: exitCode, stdout, stderr }));
    });
    assert.equal(done.code, code, `${pattern}: ${done.stderr}\n${done.stdout}`);
    assert.match(done.stdout, pattern);
  }));
});
