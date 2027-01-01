import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { testContext } from '../fixtures/context.ts';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { watch } from 'node:fs/promises';
import { join } from 'node:path';
import { bead, comment, fixture, sessionFixture, terminal } from '../fixtures/session.ts';

const epic = bead('epic', { issue_type: 'epic', metadata: { session: terminal } });
const task = bead('task', { parent: epic.id, status: 'in_progress', assignee: 'w-task' });
const mode = comment('1', 'event=mode flags=--watch max=none');
const report = (id: string, author = 'w-task') => ({ ...comment(id, 'event=report kind=question head=abcdef0\n\nprivate'), author });
const wait = ['inbox', 'wait'];
const agent = { name: 'w-task', address: 't-worker', state: 'live', labels: { orch: terminal }, status: { state: 'idle', app: 'pi' } };

test('inbox delivers pre-existing reports oldest first, without text or another author’s report', async () => {
  const f = sessionFixture(testContext(), { beads: [epic, task], comments: { epic: [mode], task: [report('1','w-other'), report('3'), report('2')] } });
  for (const id of ['2', '3']) assert.deepEqual(await f.run(wait), { status: 0, stdout: `task=task agent=w-task report=${id} kind=question\n`, stderr: '' });
});

test('mode off still delivers a review only to its owner', async () => {
  const review = bead('review', { status: 'in_progress', assignee: 'r-one', metadata: { session: terminal, scoped_epic: 'epic', review_head: 'a'.repeat(40) } });
  const f = sessionFixture(testContext(), { beads: [epic, review], comments: { review: [report('2', 'r-one')] } });
  assert.equal((await f.run(wait, { HC_TERMINAL_ID: 't-other' })).status, 4);
  assert.match((await f.run(wait)).stdout, /^task=review agent=r-one report=2 kind=question/);
  assert.match((await f.run(['epic','status'])).stdout, /review: report waiting/);
});

test('a mode-off conversation receives only the unacknowledged review report', async () => {
  const f = sessionFixture(testContext());
  const env = { PI_SESSION_ID: 'review' };
  const owner = JSON.parse((await f.run(['mode','on','--json'], env)).stdout).owner;
  assert.equal((await f.run(['mode','off'], env)).status, 0);
  const review = bead('review', { status: 'in_progress', assignee: 'r-one', metadata: { session: owner, scoped_epic: 'epic', review_head: 'a'.repeat(40) } });
  f.save({ ...f.read(), beads: [{ ...epic, metadata: { session: owner } }, review],
    comments: { review: [report('1','r-one'), report('2','r-one'), { ...comment('3','event=acked report=1'), author: 'o-' + owner }] } });
  assert.match((await f.run(wait, env)).stdout, /report=2/);
});

test('closing a task or final review leaves its reports pending without raising terminal problems', async () => {
  const review = bead('review', { status: 'closed', assignee: 'r-one', metadata: { session: terminal, scoped_epic: 'epic', review_head: 'a'.repeat(40) } });
  const f = sessionFixture(testContext(), { beads: [epic, { ...task, status: 'closed' }, review],
    comments: { task: [report('1')], review: [report('2','r-one')] } });
  const status = JSON.parse((await f.run(['epic','status','--json'])).stdout);
  assert.deepEqual(status.attention.map((a: { reason: string }) => a.reason), ['report_waiting','report_waiting']);
  for (const id of ['1','2']) assert.ok((await f.run(wait)).stdout.includes('report=' + id));
});

test('closing the final epic does not acknowledge its worker report', async () => {
  const f = sessionFixture(testContext(), { beads: [{ ...epic, status: 'closed' }, { ...task, status: 'closed' }], comments: { task: [report('1')] } });
  assert.match((await f.run(wait)).stdout, /task=task agent=w-task report=1/);
  assert.match((await f.run(['epic','status','epic'])).stdout, /report waiting/);
  assert.equal((await f.run(['task','ack','task','--report','1'])).status, 0);
  assert.equal((await f.run(wait)).status, 4);
});

test.serial('status shares elapsed idle time with the inbox when hc lacks status_ms', async () => {
  const term = { ...agent, status: { state: 'idle', app: 'codex' } };
  const f = sessionFixture(testContext(), { beads: [epic, task], comments: { task: history }, terminals: [term] });
  const now = Date.now;
  try {
    Date.now = () => 1800000000000;
    assert.doesNotMatch((await f.run(['epic','status'])).stdout, /may have stopped/);
    Date.now = () => 1800000900000;
    assert.match((await f.run(['epic','status'])).stdout, /may have stopped/);
    assert.match((await f.run(wait)).stdout, /agent_may_have_stopped/);
  } finally { Date.now = now; }
});

const instruction = comment('4', 'event=re-instructed agent=w-task');
const history = [comment('1','event=dispatched agent=w-task terminal=t-worker result=working'), report('2'), comment('3','event=acked report=2'), instruction];
test('status and inbox see an already stopped worker, not a report from before its instruction', async () => {
  const f = sessionFixture(testContext(), { beads: [epic, task], comments: { epic: [mode], task: history }, terminals: [agent] });
  for (const flags of [[], ['--live']]) assert.match((await f.run(['epic','status', ...flags])).stdout, /agent idle with no report/);
  assert.match((await f.run(wait)).stdout, /kind=agent_idle_no_report/);
  f.save({ ...f.read(), terminals: [] });
  assert.match((await f.run(wait)).stdout, /kind=agent_gone_no_report/);
});

test('a stopped parentless reviewer is reported with or without an open epic', async () => {
  const review = bead('review', { status: 'in_progress', assignee: 'r-one', metadata: { session: terminal, review_head: 'a'.repeat(40) } });
  const comments = { review: [comment('1', 'event=dispatched agent=r-one terminal=t-review result=working')] };
  for (const beads of [[review], [epic, review]]) {
    const f = sessionFixture(testContext(), { beads, comments, terminals: [] });
    assert.match((await f.run(wait)).stdout, /agent=r-one report=- kind=agent_gone_no_report/);
  }
});

test('malformed unrelated rows cannot stop delivery', async () => {
  const unrelated = bead('foreign', { metadata: { session: 'bad session' } });
  const f = sessionFixture(testContext(), { beads: [unrelated, epic, task], comments: { task: [report('2')] } });
  assert.match((await f.run(wait)).stdout, /report=2/);
});

test('several finished matches mean the agent stopped', async () => {
  const terminals = ['t-old','t-new'].map(address => ({ ...agent, address, state: 'finished' }));
  const f = sessionFixture(testContext(), { beads: [epic, task], terminals, comments: { task: history } });
  assert.match((await f.run(['epic','status'])).stdout, /agent unavailable with no report/);
});

test('one live replacement wins; ambiguous live agents cannot hide reports', async () => {
  const copy = { ...agent, address: 't-copy' };
  const f = sessionFixture(testContext(), { beads: [epic, task], terminals: [{ ...copy, state: 'finished' }, agent], comments: { task: history } });
  assert.match((await f.run(['epic','status'])).stdout, /agent idle with no report/);
  f.save({ ...f.read(), terminals: [agent, copy], comments: { task: [report('1')] } });
  assert.match((await f.run(wait)).stdout, /report=1/);
  assert.match((await f.run(['epic','status'])).stdout, /report waiting/);
});

test.serial('claim and instruction grace use the later fact, not an old idle start', async () => {
  const now = Date.now;
  const start = 1800000000000;
  const at = new Date(start).toISOString();
  const f = sessionFixture(testContext(), { beads: [epic, { ...task, updated_at: at }] });
  const status = async () => (await f.run(['epic','status'])).stdout;
  try {
    Date.now = () => start + 59000;
    assert.doesNotMatch(await status(), /gone|no report/);
    Date.now = () => start + 90000;
    assert.match(await status(), /no report/);
    for (const app of ['pi','codex']) {
      const term = { ...agent, turn: app === 'pi' ? 1 : 2, status: { state: 'idle', app }, status_ms: start - 1000000 };
      f.save({ ...f.read(), terminals: [term], comments: { task: [{ ...instruction, created_at: at }] } });
      Date.now = () => start + 59000;
      assert.doesNotMatch(await status(), /no report|may have stopped/);
      Date.now = () => start + (app === 'pi' ? 90000 : 900000);
      assert.match((await f.run(wait)).stdout, app === 'pi' ? /agent_idle/ : /agent_may_have_stopped/);
      f.save({ ...f.read(), terminals: [{ ...term, status_ms: Date.now() }] });
      assert.doesNotMatch(await status(), /no report|may have stopped/);
    }
  } finally { Date.now = now; }
});

test.serial('status respects Pi background work and waits 15 minutes for unknown background work', async () => {
  const f = sessionFixture(testContext(), { beads: [epic, task], comments: { task: history } });
  const now = Date.now;
  Date.now = () => 1800000000000;
  try {
    for (const [app, age, stopped] of [['pi', 901000, false], ['claude', 899000, false], ['codex', 901000, true]] as const) {
      const term = { ...agent, status: { state: 'idle', app }, status_ms: Date.now() - age, labels: { orch: terminal, bg: '1' } };
      f.save({ ...f.read(), terminals: [term] });
      const out = await f.run(['epic','status','--live']);
      assert.equal(out.status, 0, out.stderr);
      assert.equal(/may have stopped/.test(out.stdout), stopped);
      assert.doesNotMatch(out.stdout, /agent idle with no report/);
    }
  } finally { Date.now = now; }
});

const idleLead = { [terminal]: { state: 'live', status: 'idle', labels: {} } };

test('restarted epic watch shares one terminal error with the inbox until recovery', async () => {
  const error = { ...agent, status: 'error', screen: 'first' };
  const f = sessionFixture(testContext(), { beads: [epic, task], comments: { epic: [mode], task: history }, terminals: [error], terminalSnapshots: idleLead });
  const watch = ['epic','watch','--once'];
  assert.match((await f.run(watch)).stdout, /first/);
  assert.equal((await f.run(watch)).status, 4);
  f.save({ ...f.read(), terminals: [{ ...error, screen: 'second' }] });
  assert.equal((await f.run(watch)).status, 4);
  const path = cache(f.dir);
  const times = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify(Object.fromEntries(Object.keys(times).map(key => [key, Date.now() - 900001]))));
  assert.equal((await f.run(watch)).status, 4);
  f.save({ ...f.read(), terminals: [{ ...agent, status: 'working' }] });
  assert.equal((await f.run(watch)).status, 4);
  f.save({ ...f.read(), terminals: [{ ...error, screen: 'third' }] });
  assert.match((await f.run(wait)).stdout, /kind=terminal_error/);
  assert.equal((await f.run(watch)).status, 4);
  assert.match((await f.run(['epic','watch','--agent','w-task','--once'])).stdout, /third/);
  f.save({ ...f.read(), comments: { task: [...history, report('6')] } });
  assert.match((await f.run(wait)).stdout, /report=6/);
});

test('standalone watch refuses ownerless reports', async () => {
  const f = sessionFixture(testContext(), { beads: [bead('task', { assignee: 'w-task' })], comments: { task: [report('1')] } });
  const out = await f.run(['epic','watch','--task','task','--once']);
  assert.equal(out.status, 1);
  assert.equal(out.stdout, '');
});

test('a foreign terminal cannot read pointers, evidence or status items', async () => {
  const f = sessionFixture(testContext(), { beads: [epic, task], comments: { epic: [mode], task: [report('2')] } });
  const env = { HC_TERMINAL_ID: 'other' };
  for (const args of [['epic','watch','--task','task','--once'], ['task','show','task','--json'], ['task','show','task']]) {
    const out = await f.run(args, env);
    assert.equal(out.status, 1, out.stdout);
    assert.equal(out.stdout, '');
  }
  for (const target of ['epic','--all']) assert.doesNotMatch((await f.run(['epic','status',target,'--json'], env)).stdout, /question|report_waiting|private/);
});

test('a busy lead gets new reports but only an idle lead gets the 15-minute reminder', async () => {
  const f = sessionFixture(testContext(), { beads: [epic, task], comments: { task: [report('2')] } });
  assert.match((await f.run(wait)).stdout, /report=2/);
  const path = cache(f.dir);
  const times = JSON.parse(readFileSync(path, 'utf8'));
  const [key] = Object.keys(times);
  assert.ok(key);
  writeFileSync(path, JSON.stringify({ [key]: Date.now() - 900001 }));
  f.save({ ...f.read(), terminalSnapshots: { [terminal]: { state: 'live', status: { state: 'idle', app: 'pi' }, labels: { bg: '1' } } },
    comments: { task: [report('2'), report('3')] } });
  assert.match((await f.run(wait)).stdout, /report=3/);
  f.save({ ...f.read(), terminalSnapshots: { [terminal]: { state: 'live', status: 'idle', labels: {} } } });
  assert.match((await f.run(wait)).stdout, /report=2/);
  writeFileSync(path, 'null');
  assert.match((await f.run(wait)).stdout, /report=2/);
  rmSync(path);
  assert.match((await f.run(wait)).stdout, /report=2/);
});

test('one-shot waits count changed error snapshots and rearm after recovery', async () => {
  const error = { ...agent, status: 'error', screen: 'first' };
  const f = sessionFixture(testContext(), { beads: [epic, task], comments: { task: history }, terminals: [error] });
  for (const [id, screen] of [['6','first'], ['7','first'], ['8','second']] as const) {
    f.save({ ...f.read(), terminals: [{ ...error, screen }], comments: { task: [...history, report(id)] } });
    assert.match((await f.run(wait)).stdout, new RegExp('report=' + id));
  }
  f.save({ ...f.read(), terminalSnapshots: idleLead, comments: { task: history }, terminals: [{ ...error, screen: 'second' }] });
  assert.match((await f.run(wait)).stdout, /kind=terminal_error count=2\n$/);
  f.save({ ...f.read(), terminals: [{ ...agent, status: 'working' }], comments: { task: [...history, report('9')] } });
  assert.match((await f.run(wait)).stdout, /report=9/);
  f.save({ ...f.read(), terminals: [error], comments: { task: history } });
  assert.match((await f.run(wait)).stdout, /kind=terminal_error count=1\n$/);
});

test('a busy lead is not reminded of a terminal error older than 15 minutes', async () => {
  const error = { ...agent, status: 'error', screen: 'first' };
  const f = sessionFixture(testContext(), { beads: [epic, task], comments: { task: history }, terminals: [error], terminalSnapshots: idleLead });
  assert.match((await f.run(wait)).stdout, /kind=terminal_error/);
  const path = cache(f.dir);
  const key = Object.keys(JSON.parse(readFileSync(path, 'utf8'))).find(k => k.startsWith('error:'));
  assert.ok(key);
  const delivered = Date.now() - 900_001;
  writeFileSync(path, JSON.stringify({ [key]: delivered }));
  f.save({ ...f.read(), terminalSnapshots: { [terminal]: { state: 'live', status: { state: 'idle', app: 'pi' }, labels: { bg: '1' } } },
    comments: { task: [...history, report('6')] } });
  assert.match((await f.run(wait)).stdout, /report=6/);
  // Forgetting a pending error would make it look new and interrupt the busy lead.
  assert.equal(JSON.parse(readFileSync(path, 'utf8'))[key], delivered);
});

test('resume and compaction replay unread reports; a moved conversation leaves the old terminal silent', async () => {
  const f = sessionFixture(testContext());
  const env = { PI_SESSION_ID: 'original' };
  const owner = JSON.parse((await f.run(['mode','on','--json'], env)).stdout).owner;
  f.save({ ...f.read(), terminalLabels: { 'orch-owner': owner }, beads: [{ ...epic, metadata: { session: owner } }, task], comments: { task: [report('2')] } });
  assert.match((await f.run(wait, env)).stdout, /report=2/);
  assert.match((await f.run(['epic','context'], env)).stdout, /keep orch epic watch/);
  const path = cache(f.dir);
  const error = Date.now();
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path,'utf8')), 'error:example': error, 'error:old': error - 900_001 }));
  assert.equal((await f.run(['mode','resume'], env)).status, 0); // Compaction uses the same adapter signal as resume.
  assert.equal(JSON.parse(readFileSync(path, 'utf8'))['error:example'], error);
  assert.match((await f.run(wait, env)).stdout, /report=2/);
  const after = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(after['error:example'], error);
  assert.equal(after['error:old'], undefined);
  assert.match((await f.run(['epic','context'], { ...env, ORCH_INBOX_VERIFIED: '1' })).stdout, /Verified inbox adapter: no manual epic watch needed.*between waits or stopped/s);
  const next = { ...env, HC_TERMINAL_ID: 'replacement' };
  f.save({ ...f.read(), terminalStates: { [terminal]: 'finished' } });
  assert.equal((await f.run(['mode','resume'], next)).status, 0);
  assert.equal((await f.run(wait, env)).stdout, '');
  assert.match((await f.run(wait, next)).stdout, /report=2/);
});

test('after takeover the new work belongs only to the destination', async () => {
  const f = sessionFixture(testContext());
  const source = { PI_SESSION_ID: 'source' };
  const destination = { PI_SESSION_ID: 'destination', HC_TERMINAL_ID: 'other' };
  const previous = JSON.parse((await f.run(['mode','on','--json'], source)).stdout).owner;
  const owner = JSON.parse((await f.run(['mode','on','--json'], destination)).stdout).owner;
  const idle = { ...epic, revision: '123', metadata: { session: previous } };
  const review = bead('review', { status: 'closed', assignee: 'r-one', metadata: { session: previous, scoped_epic: 'epic',
    review_head: 'a'.repeat(40), worktree: '/fixture/review', repo: '/fixture' } });
  const reaped = { ...comment('6','event=reaped'), author: 'o-' + previous };
  const ack = { ...comment('4','event=acked report=3'), author: 'o-' + previous };
  f.save({ ...f.read(), beads: [idle, bead('task', { parent: 'epic', metadata: { mode: 'watch', delivery: 'pushed' } }), review], comments: { review: [report('3','r-one'), ack, report('5','r-one'), reaped] },
    terminalStates: { [terminal]: 'finished' } });
  const take = ['epic','takeover','epic','--json'];
  const preview = await f.run(take, destination);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /orch task mode task/);
  assert.equal((await f.run([...take, '--approve', JSON.parse(preview.stdout).approval], destination)).status, 0);
  const transferred = f.read().beads[0];
  assert.deepEqual(f.read().beads.find(b => b.id === 'task')?.metadata, { mode:'watch', delivery:'pushed' });
  assert.equal(JSON.parse((await f.run(['task','show','task','--json'], destination)).stdout).mode, null);
  assert.ok(transferred);
  assert.equal(transferred.metadata['session'], owner);
  assert.equal(transferred.metadata['previous_owners'], previous);
  f.save({ ...f.read(), terminalStates: {}, beads: [transferred, task, review], comments: { ...f.read().comments, task: [report('7')] } });
  assert.match((await f.run(['epic','status','epic','--text'], destination)).stdout, /review: report waiting/);
  assert.doesNotMatch((await f.run(['epic','status','epic','--json'], destination)).stdout, /"comment":"3"/);
  assert.match((await f.run(wait, destination)).stdout, /task=review agent=r-one report=5/);
  for (const [env, expected] of [[source, 1], [destination, 0]] as const) {
    const read = await f.run(['agent','result','r-one','--report','5'], env);
    assert.equal(read.status, expected, read.stderr);
    assert.equal((await f.run(['task','ack','review','--report','5'], env)).status, expected);
  }
  assert.match((await f.run(wait, destination)).stdout, /report=7/);
  assert.equal((await f.run(['task','show','task','--json'], source)).status, 1);
  assert.doesNotMatch((await f.run(['epic','status','epic','--json'], source)).stdout, /report_waiting|question/);
  assert.equal((await f.run(['epic','watch','--task','task','--once'], source)).status, 1);
});

function cache(root: string) {
  const dir = join(root, 'state/inbox');
  const file = readdirSync(dir).find(name => name.endsWith('.json'));
  assert.ok(file);
  return join(dir, file);
}

async function until(dir: string, ready: () => boolean) {
  if (ready()) return;
  for await (const _ of watch(dir, { signal: AbortSignal.timeout(20_000) })) if (ready()) return;
}

test('a reminder that wakes the lead suppresses other reminders, not new reports', async () => {
  const f = fixture(testContext(), { beads: [epic, task], comments: { task: [report('1'), report('2'), report('3')] },
    terminalSnapshots: { [terminal]: { state: 'live', status: 'idle', labels: {} } } });
  for (const id of ['1','2']) assert.ok(f.run(wait).stdout.includes('report=' + id));
  const path = cache(f.dir);
  const keys = Object.keys(JSON.parse(readFileSync(path, 'utf8')));
  writeFileSync(path, JSON.stringify(Object.fromEntries(keys.map(key => [key, 1]))));
  writeFileSync(join(f.bin, 'wake'), `#!${process.execPath}
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const db = JSON.parse(readFileSync('db.json', 'utf8'));
db.terminalSnapshots['${terminal}'].status = 'working';
writeFileSync('db.json', JSON.stringify(db));
appendFileSync('sent', process.argv[2] + '\\n');
`, { mode: 0o755 });
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../../src/cli.ts'), ...wait, '--deliver','wake'], { cwd: f.dir, env: f.env });
  try {
    const sent = join(f.dir,'sent');
    await until(f.dir, () => existsSync(sent) && readFileSync(sent,'utf8').includes('report=3'));
    assert.deepEqual(readFileSync(sent,'utf8').match(/report=./g), ['report=1','report=3']);
  } finally { child.kill(); await child.exited; }
});

test('harness exit cancels a stalled delivery, releases the lock and leaves the report pending', async () => {
  const f = fixture(testContext(), { beads: [epic, task], comments: { task: [report('1')] } });
  writeFileSync(join(f.bin, 'stall'), `#!${process.execPath}
import { writeFileSync } from 'node:fs';
writeFileSync('started', String(process.pid));
setTimeout(() => process.exit(1), 15000);
`, { mode: 0o755 });
  const waiter = Bun.spawn([process.execPath, join(import.meta.dir, '../../src/cli.ts'), ...wait, '--deliver', 'stall'],
    { cwd: f.dir, env: f.env, timeout: 10000 });
  try {
    const marker = join(f.dir, 'started');
    await until(f.dir, () => existsSync(marker));
    f.save({ ...f.read(), terminalStates: { [terminal]: 'finished' } });
    assert.equal(await waiter.exited, 0);
    assert.throws(() => process.kill(Number(readFileSync(marker, 'utf8')), 0), { code: 'ESRCH' });
    f.save({ ...f.read(), terminalStates: {} });
    assert.match(f.run(wait).stdout, /report=1/);
  } finally { if (waiter.exitCode === null) waiter.kill(); await waiter.exited; }
});

function detached(f: ReturnType<typeof fixture>, env: NodeJS.ProcessEnv = {}) {
  return Bun.spawn([process.execPath, join(import.meta.dir, '../../src/cli.ts'), ...wait, '--deliver','deliver'],
    { cwd: f.dir, env: { ...f.env, ...env }, stderr: 'pipe', timeout: 25000 });
}

test('detached waiter drops recovered errors and delivers only persistent failures when the lead becomes idle', async () => {
  const other = { ...task, id: 'other', assignee: 'w-other' };
  const blocked = { ...agent, address: 't-other', name: 'w-other', status: 'blocked' };
  const f = fixture(testContext(), { beads: [epic, task, other], comments: { task: history, other: history },
    terminals: [{ ...agent, status: 'error' }, blocked] });
  writeFileSync(join(f.bin, 'deliver'), `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync('sent', process.argv[2] + '\\n');
`, { mode: 0o755 });
  const child = detached(f);
  try {
    const sent = join(f.dir, 'sent');
    await until(f.dir, () => existsSync(join(f.dir, 'subscribed')));
    assert.ok(!existsSync(sent));
    f.save({ ...f.read(), terminalSnapshots: idleLead, terminalScreens: { 't-other': 'changed' }, terminals: [{ ...agent, status: 'working' }, blocked] });
    await until(f.dir, () => existsSync(sent) && readFileSync(sent, 'utf8').endsWith('\n'));
    assert.equal(readFileSync(sent, 'utf8'), 'task=other agent=w-other report=- kind=terminal_error count=2\n');
  } finally { child.kill(); await child.exited; }
});

test('usage and role errors are fatal even with --deliver', async () => {
  const f = sessionFixture(testContext(), { terminalLabels: { orch: 't-lead' } });
  const args = [...wait, '--deliver', 'deliver'];
  const denied = await f.run(args);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /role_denied/);
  assert.equal((await f.run(args, { ORCH_INBOX_PID: 'bad' })).status, 2);
});

test.each(['pid','move'])('a running detached waiter exits after harness %s', async reason => {
  const f = fixture(testContext());
  const env = { PI_SESSION_ID: 'move-test' };
  const on = f.run(['mode','on','--json'], env);
  assert.equal(on.status, 0, on.stderr);
  const owner = JSON.parse(on.stdout).owner;
  const host = Bun.spawn([process.execPath, '-e', 'setTimeout(()=>{},30000)'], { cwd: f.dir, env: f.env });
  const child = detached(f, { ...env, ORCH_INBOX_PID: String(host.pid) });
  try {
    await until(f.dir, () => existsSync(join(f.dir,'subscribed')));
    if (reason === 'pid') { host.kill(); await host.exited; }
    else {
      const binding = join(f.dir,'state/conversations',owner + '.json');
      writeFileSync(binding, JSON.stringify({ ...JSON.parse(readFileSync(binding,'utf8')), terminal: 't-replacement' }));
    }
    assert.equal(await child.exited, 0, await new Response(child.stderr).text());
  } finally {
    if (child.exitCode === null) child.kill();
    if (host.exitCode === null) host.kill();
    await Promise.all([host.exited,child.exited]);
  }
});

test('idle polls bound bd launches under frequent terminal events with 50 acknowledged closed tasks', async () => {
  const closed = Array.from({ length: 50 }, (_, i) => ({ ...task, id: 'closed-' + i, status: 'closed', comment_count: 2 }));
  const comments = Object.fromEntries(closed.map(t => [t.id, [report('1'), comment('2','event=acked report=1')]]));
  const f = fixture(testContext(), { beads: [epic,...closed], comments });
  const child = detached(f, { ORCH_FIXTURE_TRACE: '1' });
  try {
    await until(f.dir, () => existsSync(join(f.dir,'subscribed')));
    const calls = () => readFileSync(join(f.dir,'calls'),'utf8').trim().split('\n');
    const cold = calls().length;
    await Bun.sleep(6200);
    const warm = calls().slice(cold);
    console.log('bd launches: cold', cold, 'warm 6.2s', warm.length);
    assert.equal(child.exitCode, null);
    assert.ok(warm.length > 0 && warm.length <= 8);
    assert.ok(warm.every(line => !line.includes('comments')));
  } finally { child.kill(); await child.exited; }
});

test.each(['bd','hc'])('one-shot waiter recovers after %s outage without leaking the child exit code', async tool => {
  const f = fixture(testContext(), { beads: [epic,task], outage: tool === 'bd' });
  const marker = join(f.dir,'hc-offline');
  if (tool === 'hc') writeFileSync(marker, ''); // hc exits 4, not the waiter's no-work signal.
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../../src/cli.ts'), ...wait],
    { cwd: f.dir, env: f.env, stderr: 'pipe', stdout: 'pipe', timeout: 10000 });
  try {
    const reader = child.stderr.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /offline|outage/);
    reader.releaseLock();
    f.save({ ...f.read(), outage: false, comments: { task: [report('2')] } });
    if (tool === 'hc') rmSync(marker);
    assert.equal(await child.exited, 0);
    assert.match(await new Response(child.stdout).text(), /report=2/);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test('a hung delivery cannot starve later reports', async () => {
  const f = fixture(testContext(), { beads: [epic,task], comments: { task: [report('1'),report('2')] } });
  writeFileSync(join(f.bin,'deliver'), `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs';
if (process.argv[2].includes('report=2')) writeFileSync('sent', process.argv[2]);
else if (existsSync('sent')) writeFileSync('retried', process.argv[2]);
else setTimeout(() => {}, 15000);`, { mode: 0o755 });
  const child = detached(f, { ORCH_INBOX_TIMEOUT_MS: '1000' });
  try {
    const sent = join(f.dir,'sent');
    for await (const _ of watch(f.dir, { signal: AbortSignal.timeout(8000) })) if (existsSync(sent)) break;
    assert.match(readFileSync(sent,'utf8'), /report=2/);
    assert.match(f.run(['mode','status']).stdout, /failed/);
    await until(f.dir, () => existsSync(join(f.dir,'retried')));
    assert.match(readFileSync(join(f.dir,'retried'),'utf8'), /report=1/);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test.each(['bd','hc'])('detached waiter recovers after %s outage', async tool => {
  const f = fixture(testContext(), { beads: [epic,task], comments: { task: [report('1')] }, outage: tool === 'bd' });
  const marker = join(f.dir,'hc-offline');
  if (tool === 'hc') writeFileSync(marker, '');
  writeFileSync(join(f.bin,'deliver'), '#!' + process.execPath + '\n' + `import { renameSync, writeFileSync } from 'node:fs';
const tmp = 'sent.' + process.pid;
writeFileSync(tmp, process.argv[2]);
renameSync(tmp, 'sent');`, { mode: 0o755 });
  const child = detached(f);
  try {
    const reader = child.stderr.getReader();
    const error = new TextDecoder().decode((await reader.read()).value);
    assert.match(error, /offline|outage/);
    reader.releaseLock();
    if (tool === 'hc') rmSync(marker);
    else {
      assert.match(f.run(['mode','status']).stdout, /failed/);
      f.save({ ...f.read(), outage: false });
    }
    const sent = join(f.dir,'sent');
    await until(f.dir, () => existsSync(sent));
    assert.equal(child.exitCode, null);
    assert.match(readFileSync(sent,'utf8'), /report=1/);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test('CLI waiter survives quiet start, retries failed delivery, and releases its lock on kill before and after success', async () => {
  const f = fixture(testContext());
  const log = join(f.dir, 'delivered');
  const attempts = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  writeFileSync(join(f.bin, 'deliver'), `#!${process.execPath}
import { appendFileSync, existsSync } from 'node:fs';
const failed = !existsSync('retry');
appendFileSync('delivered', process.argv[2] + '\\n');
if (failed) {
  if (existsSync('second')) appendFileSync('retry', 'yes');
  process.exit(1);
}
`, { mode: 0o755 });
  const launch = () => Bun.spawn([process.execPath, join(import.meta.dir, '../../src/cli.ts'), ...wait, '--deliver', 'deliver'],
    { cwd: f.dir, env: f.env, stdout: 'pipe', stderr: 'pipe' });
  const dir = join(f.dir, 'state/inbox');
  const subscribed = () => existsSync(join(f.dir, 'subscribed'));
  const first = launch();
  const peer = launch();
  try {
    assert.equal(await Promise.race([first.exited, peer.exited]), 5);
    await until(f.dir, subscribed);
    assert.equal(f.run(wait).status, 5);
    assert.equal(JSON.parse(f.run(['mode','status','--json']).stdout).listening, true);
    assert.deepEqual(attempts(), []);
    f.save({ ...f.read(), beads: [epic, task], comments: { task: [report('1')] } });
    await until(f.dir, () => attempts().length === 1);
    await until(dir, () => readdirSync(dir).some(n => n.endsWith('.lock') && readFileSync(join(dir,n)).length > 0));
    assert.equal(JSON.parse(f.run(['mode','status','--json']).stdout).listening, false);
    assert.match(f.run(['mode','status']).stdout, /failed/);
  } finally {
    for (const child of [first, peer]) if (child.exitCode === null) child.kill(9);
    await Promise.all([first.exited, peer.exited]);
  }
  rmSync(join(f.dir, 'subscribed'));
  f.save({ ...f.read(), comments: { task: [report('1'), report('2')] } });
  writeFileSync(join(f.dir,'second'), '');
  const second = launch();
  try {
    await until(f.dir, () => attempts().length >= 4);
    assert.deepEqual(attempts().map(p => p.match(/report=(\d+)/)?.[1]), ['1','1','1','2']);
    assert.ok(attempts().every(p => !p.includes('private')));
    await until(dir, () => readdirSync(dir).some(n => n.endsWith('.json') && Object.keys(JSON.parse(readFileSync(join(dir,n),'utf8') || '{}')).length === 2));
    assert.equal(JSON.parse(f.run(['mode','status','--json']).stdout).listening, true);
  } finally { second.kill(9); await second.exited; }
  assert.equal(await new Response(second.stdout).text(), '');
  assert.match(f.run(['mode','status']).stdout, /nothing is listening/);
  f.save({ ...f.read(), comments: { task: [report('1'), report('2'), report('3')] } });
  assert.match(f.run(wait).stdout, /report=3/);
  rmSync(join(f.dir, 'subscribed'), { force: true });
  const last = launch();
  try {
    await until(f.dir, subscribed);
    f.save({ ...f.read(), terminalStates: { [terminal]: 'finished' } });
    assert.equal(await last.exited, 0);
    assert.equal(attempts().length, 4);
  } finally { if (last.exitCode === null) last.kill(9); await last.exited; }
});

test('planned progress does not wake or hide a stopped worker; old ready-local still wakes', async () => {
  const progress = { ...report('5'), text: 'event=report kind=pushed head=abcdef0' };
  const planned = { ...task, metadata: { review_plan: { scopes: ['api'] } } };
  const f = sessionFixture(testContext(), { beads: [epic, planned], comments: { epic: [mode], task: [...history,progress] }, terminals: [agent] });
  const status = (await f.run(['epic','status'])).stdout;
  assert.doesNotMatch(status, /report waiting/);
  assert.match(status, /agent idle with no report/);
  assert.match((await f.run(wait)).stdout, /kind=agent_idle_no_report/);
  f.save({ ...f.read(), beads: [epic,task], comments: { epic: [mode], task: [...history,{ ...progress, text: 'event=report kind=ready-local head=abcdef0' }] } });
  assert.match((await f.run(wait)).stdout, /kind=ready-local/);
});
