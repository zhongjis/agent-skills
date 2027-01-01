import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setSystemTime, test } from 'bun:test';
import { sha256 } from '../../src/exec.ts';
import { actor, agentHarness } from '../fixtures/agent.ts';
import { testContext } from '../fixtures/context.ts';
import type { Github } from '../fixtures/settle-gh-tool.ts';
import { setupSettlement, url } from '../fixtures/settle-github.ts';

type Gate = { verdict: string; holds: { code: string; detail: string }[]; method: string | null; head_sha: string; pr: string };
const botComment = { id: 'c1', url: '', body: 'Codex is reviewing', author: { login: 'chatgpt-codex-connector', __typename: 'Bot' } };
const onlyCi = [{ name: 'test', slug: 'github-actions', status: 'COMPLETED', conclusion: 'SUCCESS' }];

async function ready(options: { readonly record?: boolean } = {}) {
  const f = await setupSettlement(agentHarness(testContext()));
  const seed = (change: Partial<Github>) => { Object.assign(f.host.db, change); f.host.save(); };
  const pr = (change: Record<string, unknown>) => { Object.assign(f.prState, change); f.host.save(); };
  const record = (fields: readonly string[], status = 0, env: NodeJS.ProcessEnv = {}) => f.run(['task', 'log', f.bead, '--event', 'ready', ...fields.flatMap(field => ['--field', field]), '--json'], env, status);
  const note = (...fields: string[]) => record([`pr=${url}`, 'target=main', ...fields]);
  if (options.record ?? true) await note(`head=${f.tip}`);
  const gate = async (status: 0 | 1 | 3 = 0, env: NodeJS.ProcessEnv = {}, extra: readonly string[] = []) => {
    const out = await f.run(['task', 'gate', f.bead, ...extra, '--json'], env, status);
    return { out, value: status === 3 ? undefined : JSON.parse(out.stdout) as Gate };
  };
  const codes = async (env?: NodeJS.ProcessEnv) => (await gate(1, env)).value?.holds.map((hold) => hold.code) ?? [];
  // A bot window opened long ago, so a pending bot reads as bot_timeout.
  const botWindow = (dir: string, started = 1) => {
    const path = join(dir, 'bot-windows', `fixture#target#7#${sha256(f.tip)}`);
    mkdirSync(join(dir, 'bot-windows'), { recursive: true });
    writeFileSync(path, '');
    utimesSync(path, started, started);
    return { PR_WAIT_STATE_DIR: dir };
  };
  const worker = { HC_TERMINAL_ID: `addr-${f.name}`, BEADS_ACTOR: f.name, ORCH_BEAD: f.bead };
  const delivery = (mode: string, line: string) => f.bd(['update', f.bead, '--set-metadata', `mode=${mode}`, '--set-metadata', `delivery=${line}`]);
  return { ...f, seed, pr, record, note, gate, codes, botWindow, worker, delivery };
}

test.each([false, true])('dispatch follows publish.md without a review bot, no-CI=%s', async noCi => {
  const f = await ready({ record: false });
  f.delivery('dispatch', 'merged');
  if (noCi) f.bd(['update', f.bead, '--set-metadata', 'no_ci=yes']);
  f.seed({ checks: noCi ? [] : onlyCi });
  await f.run(['agent', 'report', '--kind', 'pr-opened', '--head', f.tip, '--pr', url, '--file', f.input('verified')], f.worker);
  await f.run(['task', 'log', f.bead, '--event', 'ready', '--field', 'pr=' + url, '--field', 'target=main', '--field', 'head=' + f.tip, ...(noCi ? ['--field', 'full=pass'] : [])], f.worker);
  const out = await f.run(['task', 'gate', f.bead, '--pr', url], { ...f.worker, ...f.botWindow(f.dir) });
  assert.match(out.stdout, /verdict=ok method=squash/);
});

test.serial.each(['CI', 'no-CI'])('dispatch waits for a review bot on %s and names the retry time', async kind => {
  const f = await ready({ record: false });
  f.delivery('dispatch', 'merged');
  const local = kind === 'no-CI';
  if (local) f.bd(['update', f.bead, '--set-metadata', 'no_ci=yes']);
  f.seed({ checks: local ? [] : onlyCi });
  await f.record(['pr=' + url, 'target=main', 'head=' + f.tip, ...(local ? ['full=pass'] : [])], 0, f.worker);
  const started = Date.parse('2026-01-01T00:00:00Z');
  const env = { ...f.worker, ...f.botWindow(f.dir, started / 1000) };
  setSystemTime(started + 1000);
  try {
    const hold = (await f.gate(1, env)).value?.holds[0];
    assert.equal(hold?.code, 'bot_review_missing');
    assert.match(hold.detail, /retry at 2026-01-01T00:15:00\.000Z/);
  } finally {
    setSystemTime();
  }
});

test('dispatch holds when a review bot posts later on the same head', async () => {
  const f = await ready();
  f.delivery('dispatch', 'merged');
  f.seed({ checks: onlyCi });
  const env = { ...f.worker, ...f.botWindow(f.dir) };
  assert.equal((await f.gate(0, env)).value?.head_sha, f.tip);
  f.seed({ comments: [botComment] });
  assert.deepEqual(await f.codes(env), ['bot_review_missing']);
});

test('dispatch worker cannot log local fallback', async () => {
  const f = await ready({ record: false });
  f.delivery('dispatch', 'merged');
  const fields = ['pr=' + url, 'target=main', 'head=' + f.tip, 'fallback=local'];
  assert.equal(JSON.parse((await f.record(fields, 1, f.worker)).stderr).error.code, 'invalid_ready_fallback');
});

test.each(['worker', 'lead'])('dispatch checks %s fallback history on bot timeout', async role => {
  const f = await ready();
  f.delivery('dispatch', 'merged');
  f.seed({ checks: onlyCi, comments: [botComment] });
  f.bd(['comments', 'add', f.bead, 'event=ready pr=' + url + ' target=main head=' + f.tip + ' fallback=local', '--actor', role === 'worker' ? f.name : actor]);
  const env = { ...f.worker, ...f.botWindow(f.dir) };
  if (role === 'worker') assert.deepEqual(await f.codes(env), ['bot_review_missing']);
  else assert.equal((await f.gate(0, env)).value?.verdict, 'ok');
});

test.each([false, true])('dispatch mixed completed and skipped reviews require lead fallback=%s', async fallback => {
  const f = await ready();
  f.delivery('dispatch', 'merged');
  f.seed({ checks: [...onlyCi,
    { name: 'Codex', slug: 'chatgpt-codex-connector', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { name: 'CodeRabbit', slug: 'coderabbitai', status: 'COMPLETED', conclusion: 'SKIPPED' }] });
  if (fallback) await f.note('head=' + f.tip, 'fallback=local');
  if (fallback) assert.equal((await f.gate(0, f.worker)).value?.verdict, 'ok');
  else assert.deepEqual(await f.codes(f.worker), ['bot_review_missing']);
});

test.each([false, true])('bot-only checks on no-CI gate with full run=%s', async full => {
  const f = await ready();
  f.bd(['update', f.bead, '--set-metadata', 'no_ci=yes']);
  f.seed({ checks: [{ name: 'CodeRabbit', slug: 'coderabbitai', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
  if (full) await f.note('head=' + f.tip, 'full=pass');
  if (full) assert.equal((await f.gate()).value?.verdict, 'ok');
  else assert.ok((await f.codes()).includes('checks_not_green'));
});

test.each(['merged', 'released'])('dispatch worker may record readiness and gate its own %s task', async line => {
  const f = await ready({ record: false });
  f.delivery('dispatch', line);
  await f.record([`pr=${url}`, 'target=main', `head=${f.tip}`], 0, f.worker);
  assert.equal((await f.gate(0, f.worker)).value?.verdict, 'ok');
});

test.each([['watch', 'merged'], ['auto', 'released'], ['dispatch', 'pr-ready']])('worker cannot record readiness or gate a %s %s task', async (mode, line) => {
  const f = await ready();
  f.delivery(mode, line);
  const before = f.history(f.bead);
  const note = await f.record([`pr=${url}`, 'target=main', `head=${f.tip}`], 1, f.worker);
  assert.equal(JSON.parse(note.stderr).error.code, 'worker_landing_denied');
  const gate = await f.run(['task', 'gate', f.bead, '--json'], f.worker, 1);
  assert.equal(JSON.parse(gate.stderr).error.code, 'worker_landing_denied');
  assert.deepEqual(f.history(f.bead), before);
});

test('worker cannot record readiness or gate another assignment even with its bead in the environment', async () => {
  const f = await ready();
  f.delivery('dispatch', 'merged');
  const other = f.create('w-other');
  const terminal = f.terminal('w-other', other);
  f.save(terminal);
  const env = { ...f.worker, HC_TERMINAL_ID: terminal.address, BEADS_ACTOR: terminal.name };
  const note = await f.record([`pr=${url}`, 'target=main', `head=${f.tip}`], 1, env);
  assert.equal(JSON.parse(note.stderr).error.code, 'not_assigned');
  const gate = await f.run(['task', 'gate', f.bead, '--json'], env, 1);
  assert.equal(JSON.parse(gate.stderr).error.code, 'not_assigned');
});

test('worker cannot gate after its assignment is no longer live', async () => {
  const f = await ready();
  f.delivery('dispatch', 'merged');
  f.bd(['update', f.bead, '--status', 'open']);
  const gate = await f.run(['task', 'gate', f.bead, '--json'], f.worker, 1);
  assert.equal(JSON.parse(gate.stderr).error.code, 'not_assigned');
});

test('a dispatch worker with landing authority still cannot record a claims audit', async () => {
  const f = await ready();
  f.delivery('dispatch', 'merged');
  const before = f.history(f.bead);
  const note = await f.run(['task', 'log', f.bead, '--event', 'claims', '--field', `head=${f.tip}`, '--field', 'result=clear'], f.worker, 1);
  assert.match(note.stderr, /role_denied/);
  assert.deepEqual(f.history(f.bead), before);
});

test('task gate does not accept readiness from an unrelated lead or worker', async () => {
  const f = await ready({ record: false });
  f.delivery('dispatch', 'merged');
  for (const author of ['o-other', 'w-other']) {
    f.bd(['comments', 'add', f.bead, `event=ready pr=${url} target=main head=${f.tip}`, '--actor', author]);
  }
  assert.deepEqual(await f.codes(f.worker), ['ready_missing']);
});

test('task gate accepts readiness a previous owner recorded before a takeover', async () => {
  const f = await ready({ record: false });
  const previous = `conv-${'a'.repeat(64)}`;
  f.delivery('dispatch', 'merged');
  f.bd(['comments', 'add', f.bead, `event=ready pr=${url} target=main head=${f.tip}`, '--actor', `o-${previous}`]);
  assert.deepEqual(await f.codes(f.worker), ['ready_missing']);
  f.bd(['update', f.epic, '--set-metadata', `previous_owners=${previous}`, '--actor', actor]);
  assert.equal((await f.gate(0, f.worker)).value?.verdict, 'ok');
});

test('task gate holds a dispatch worker on a moved PR head', async () => {
  const f = await ready();
  f.delivery('dispatch', 'merged');
  f.pr({ headRefOid: '1'.repeat(40) });
  assert.deepEqual(await f.codes(f.worker), ['report_head_mismatch', 'ready_missing']);
});

test('task gate holds a dispatch worker on required approval', async () => {
  const f = await ready();
  f.delivery('dispatch', 'merged');
  f.seed({ rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }] });
  assert.deepEqual(await f.codes(f.worker), ['approvals_missing']);
});

test.each(['current', 'older', 'short', 'missing'])("task gate checks a no-CI task's %s full run receipt", async receipt => {
  const f = await ready({ record: false });
  f.bd(['update', f.bead, '--set-metadata', 'no_ci=yes']);
  f.seed({ checks: [] });
  // Use comment history for the short receipt, which task log must reject at input.
  const head = receipt === 'older' ? '2'.repeat(40) : receipt === 'short' ? f.tip.slice(0, 8) : f.tip;
  if (receipt === 'short') {
    const invalid = await f.record([`pr=${url}`, 'target=main', `head=${head}`, 'full=pass'], 1);
    assert.equal(JSON.parse(invalid.stderr).error.code, 'invalid_event_head');
    f.bd(['comments', 'add', f.bead, `event=ready pr=${url} target=main head=${head} full=pass fallback=local`, '--actor', actor]);
  } else {
    await f.note(`head=${head}`, 'fallback=local', ...(receipt === 'missing' ? [] : ['full=pass']));
  }
  if (receipt === 'current') assert.equal((await f.gate()).value?.verdict, 'ok');
  else assert.ok((await f.codes()).includes('checks_not_green'));
});

test.each(['observed', 'required'])('task gate holds when %s checks appear on a declared no-CI task', async kind => {
  const f = await ready({ record: false });
  f.bd(['update', f.bead, '--set-metadata', 'no_ci=yes']);
  await f.note(`head=${f.tip}`, 'full=pass', 'fallback=local');
  if (kind === 'required') {
    f.seed({ checks: [], rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'branch-check' }] } }] });
  }
  assert.ok((await f.codes()).includes('no_ci_checks_present'));
});

test('task gate counts a no-CI full run toward bot review readiness, but does not waive bot review', async () => {
  const f = await ready({ record: false });
  f.bd(['update', f.bead, '--set-metadata', 'no_ci=yes']);
  const review = { ...botComment, body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: f.tip, status: 'completed' } })} -->` };
  f.seed({ checks: [], comments: [botComment] });
  await f.note(`head=${f.tip}`, 'full=pass');
  assert.deepEqual(await f.codes(), ['bot_review_missing']);
  f.seed({ comments: [review] });
  assert.equal((await f.gate()).value?.verdict, 'ok');
});

test('task gate does not substitute full run evidence without the intake no-CI declaration', async () => {
  const f = await ready({ record: false });
  f.seed({ checks: [] });
  await f.note(`head=${f.tip}`, 'full=pass', 'fallback=local');
  assert.ok((await f.codes()).includes('checks_not_green'));
});

test('task gate does not waive required approvals for a no-CI task with a passing full run', async () => {
  const f = await ready({ record: false });
  f.bd(['update', f.bead, '--set-metadata', 'no_ci=yes']);
  f.seed({ checks: [], rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }] });
  await f.note(`head=${f.tip}`, 'full=pass', 'fallback=local');
  assert.deepEqual(await f.codes(), ['approvals_missing']);
});

test('task log refuses readiness for nonactive PR spellings and replaced PRs', async () => {
  const f = await ready({ record: false });
  const replaced = url.replace(/7$/, '8');
  f.bd(['comments', 'add', f.bead, `event=report kind=pr-opened head=${f.tip} pr=${url} replaces=${replaced}`, '--actor', f.name]);
  const before = f.history(f.bead);
  for (const pr of [`${url}/`, url.replace('fixture', 'Fixture'), replaced]) {
    const out = await f.record([`pr=${pr}`, 'target=main', `head=${f.tip}`], 1);
    assert.equal(JSON.parse(out.stderr).error.code, 'ready_scope_mismatch');
  }
  assert.deepEqual(f.history(f.bead), before);
});

test('task log refuses readiness for a different recorded landing target', async () => {
  const f = await ready({ record: false });
  const before = f.history(f.bead);
  const out = await f.record([`pr=${url}`, 'target=release', `head=${f.tip}`], 1);
  assert.equal(JSON.parse(out.stderr).error.code, 'ready_scope_mismatch');
  assert.deepEqual(f.history(f.bead), before);
});

test('task log refuses readiness when the landing target is not recorded', async () => {
  const f = await ready({ record: false });
  f.bd(['update', f.bead, '--unset-metadata', 'target']);
  const before = f.history(f.bead);
  const out = await f.record([`pr=${url}`, 'target=main', `head=${f.tip}`], 1);
  assert.equal(JSON.parse(out.stderr).error.code, 'ready_scope_mismatch');
  assert.deepEqual(f.history(f.bead), before);
});

test('task gate holds without a recorded landing target even when base is recorded', async () => {
  const f = await ready();
  f.bd(['update', f.bead, '--unset-metadata', 'target']);
  const held = (await f.gate(1)).value?.holds;
  assert.deepEqual(held?.map(hold => hold.code), ['target_missing']);
  assert.ok(held?.[0]?.detail.includes(`bd update ${f.bead} --set-metadata target=<approved-branch>`));
  f.bd(['update', f.bead, '--set-metadata', 'target=main']);
  assert.equal((await f.gate()).value?.verdict, 'ok');
});

test('task gate passes with the squash method when every fact holds', async () => {
  const f = await ready();
  f.bd(['update', f.bead, '--set-metadata', 'mode=auto']);
  const { out, value } = await f.gate();
  assert.deepEqual(value, { verdict: 'ok', holds: [], method: 'squash', head_sha: f.tip, pr: url, mode: 'auto', target: 'main' });
  assert.equal(out.stderr, '');
  assert.match((await f.run(['task', 'gate', f.bead])).stdout, new RegExp(`^verdict=ok method=squash pr=${url} head=${f.tip} mode=auto target=main\n$`));
});

test('task gate accepts an open stacked PR targeting its recorded parent branch', async () => {
  const f = await ready({ record: false });
  f.bd(['update', f.bead, '--set-metadata', 'target=parent']);
  f.pr({ baseRefName: 'parent' });
  await f.record([`pr=${url}`, 'target=parent', `head=${f.tip}`]);
  assert.equal((await f.gate()).value?.verdict, 'ok');
});

test('task gate picks the queue method from a merge_queue rule on the target branch', async () => {
  const f = await ready();
  f.seed({ rules: [{ type: 'merge_queue', parameters: {} }, { type: 'pull_request', parameters: { required_approving_review_count: 0 } }] });
  assert.equal((await f.gate()).value?.method, 'queue');
});

test('task gate holds snapshot failures: open state, threads, merge state and checks', async () => {
  const f = await ready();
  f.seed({ mergeState: 'BEHIND', unresolvedThreads: 2, checks: [{ name: 'test', slug: 'github-actions', status: 'COMPLETED', conclusion: 'FAILURE' }, { name: 'lint', slug: 'github-actions', status: 'IN_PROGRESS', conclusion: null }] });
  const held = (await f.gate(1)).value;
  assert.deepEqual(new Set(held?.holds.map(hold => hold.code)), new Set(['unresolved_threads', 'merge_state', 'checks_not_green']));
  assert.match(held?.holds.find(hold => hold.code === 'checks_not_green')?.detail ?? '', /test=fail, lint=pending/);
  const closed = await ready();
  closed.pr({ state: 'CLOSED' });
  assert.ok((await closed.codes()).includes('pr_not_open'));
});

test('task gate holds GitHub PR facts: draft, mergeable, review decision and approvals', async () => {
  const f = await ready();
  f.pr({ isDraft: true, mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED' });
  assert.deepEqual(await f.codes(), ['pr_draft', 'not_mergeable', 'review_decision']);
  f.pr({ isDraft: false, mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED' });
  assert.deepEqual(await f.codes(), ['review_decision']);
  f.pr({ reviewDecision: 'APPROVED' });
  assert.equal((await f.gate()).value?.verdict, 'ok');
  f.pr({ reviewDecision: null });
  assert.equal((await f.gate()).value?.verdict, 'ok');
});

test('task gate counts approvals against target rules and branch protection', async () => {
  const f = await ready();
  const approve = (count: number) => f.pr({ latestReviews: Array.from({ length: count }, (_, index) => ({ author: { login: `r${index}` }, state: 'APPROVED' })).concat([{ author: { login: 'c' }, state: 'COMMENTED' }]) });
  f.seed({ rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 2 } }] });
  approve(1);
  const held = (await f.gate(1)).value;
  assert.deepEqual(held?.holds.map((hold) => hold.code), ['approvals_missing']);
  assert.match(held?.holds[0]?.detail ?? '', /require 2.* found 1/);
  approve(2);
  assert.equal((await f.gate()).value?.verdict, 'ok');
  f.seed({ rules: [], protection: { required_approving_review_count: 3 } });
  assert.deepEqual(await f.codes(), ['approvals_missing']);
});

test('task gate reports an enabled auto-merge or merge queue entry as merge in progress', async () => {
  const f = await ready();
  f.pr({ autoMergeRequest: { enabledAt: '2026-01-01T00:00:00Z' } });
  assert.deepEqual(await f.codes(), ['merge_in_progress']);
  f.pr({ autoMergeRequest: null });
  f.seed({ queueState: 'QUEUED' });
  assert.deepEqual(await f.codes(), ['merge_in_progress']);
});

test('task gate matches the latest worker report for the selected PR', async () => {
  const f = await ready();
  const other = url.replace(/7$/, '8');
  const report = (pr: string, head: string) => f.bd(['comments', 'add', f.bead, `event=report kind=pr-opened head=${head} pr=${pr}`, '--actor', 'w-topic']);
  report(other, 'b'.repeat(40));
  assert.equal((await f.gate(0, {}, ['--pr', url])).value?.verdict, 'ok');
  report(url, 'c'.repeat(40));
  report(other, f.tip);
  assert.deepEqual((await f.gate(1, {}, ['--pr', url])).value?.holds.map(h => h.code), ['report_head_mismatch']);
});

test('task gate does not reuse readiness or local fallback across pull requests with the same head', async () => {
  const f = await ready({ record: false });
  const other = url.replace(/7$/, '8');
  f.host.db.prs[other] = { ...f.prState, url: other };
  f.host.save();
  f.seed({ checks: onlyCi });
  await f.run(['agent', 'report', '--kind', 'pr-opened', '--head', f.tip, '--pr', other, '--file', f.input('split')], f.worker);
  await f.note(`head=${f.tip}`, 'fallback=local');
  assert.deepEqual((await f.gate(1, {}, ['--pr', other])).value?.holds.map(h => h.code), ['bot_review_missing', 'ready_missing']);
});

test('task gate does not reuse readiness after a PR and task change landing target', async () => {
  const f = await ready();
  f.pr({ baseRefName: 'release' });
  f.bd(['update', f.bead, '--set-metadata', 'target=release']);
  assert.deepEqual(await f.codes(), ['ready_missing']);
});

test('task gate holds a missing ready event and a worker report for another head', async () => {
  const f = await ready({ record: false });
  assert.deepEqual(await f.codes(), ['ready_missing']);
  await f.note('head=aaaaaaa');
  assert.deepEqual(await f.codes(), ['ready_missing']);
  await f.note(`head=${f.tip.slice(0, 8)}`);
  assert.equal((await f.gate()).value?.verdict, 'ok');
  f.pr({ headRefOid: 'b'.repeat(40) });
  assert.deepEqual(await f.codes(), ['report_head_mismatch', 'ready_missing']);
});

test('task gate holds a task with an open question, an unsettled prerequisite and a wrong target', async () => {
  const f = await ready();
  const asked = JSON.parse((await f.run(['task', 'ask', f.bead, '--file', f.input('Which one?'), '--json'])).stdout) as { question: string };
  assert.deepEqual(await f.codes(), ['task_blocked']);
  await f.run(['task', 'answer', f.bead, '--question', asked.question, '--by', 'user', '--file', f.input('this one')]);
  const prerequisite = f.create('w-prereq');
  f.bd(['dep', 'add', f.bead, prerequisite, '--type', 'blocks']);
  const held = (await f.gate(1)).value;
  assert.deepEqual(held?.holds.map((hold) => hold.code), ['prerequisite_unsettled']);
  assert.match(held?.holds[0]?.detail ?? '', new RegExp(prerequisite));
  f.bd(['dep', 'remove', f.bead, prerequisite]);
  f.bd(['update', f.bead, '--set-metadata', 'target=release']);
  assert.deepEqual(await f.codes(), ['ready_missing', 'target_mismatch']);
});

test('task gate treats a pending or absent review bot as a hold that only a current-head local fallback clears at timeout', async () => {
  const f = await ready();
  // The Codex quota is exhausted: it commented but never reviewed this head.
  f.seed({ checks: onlyCi, comments: [botComment] });
  const env = f.botWindow(join(f.dir, 'pr-wait-state'));
  const held = (await f.gate(1, env)).value;
  assert.deepEqual(held?.holds.map((hold) => hold.code), ['bot_review_missing']);
  assert.match(held?.holds[0]?.detail ?? '', /status=bot_timeout.*fallback=local/);
  await f.note('head=aaaaaaa', 'fallback=local');
  assert.deepEqual(await f.codes(env), ['bot_review_missing']);
  await f.note(`head=${f.tip}`, 'fallback=local');
  assert.deepEqual((await f.gate(0, env)).value?.holds, []);
});

test('task gate lets a local fallback clear a head with no review bot but not a bot still inside its window', async () => {
  const f = await ready();
  f.seed({ checks: onlyCi });
  assert.deepEqual(await f.codes(), ['bot_review_missing']);
  await f.note(`head=${f.tip}`, 'fallback=local');
  assert.equal((await f.gate()).value?.verdict, 'ok');
  f.seed({ comments: [botComment] });
  assert.deepEqual(await f.codes(), ['bot_review_missing']);
});

test('task gate reads uncertain when GitHub answers are malformed or the snapshot is unreadable', async () => {
  const rules = await ready();
  writeFileSync(join(rules.dir, 'github.json'), JSON.stringify({ ...rules.host.db, rules: { not: 'a list' } }));
  assert.match((await rules.gate(3)).out.stderr, /"code":"gate_uncertain"/);
  rules.seed({ rules: [{}] });
  assert.match((await rules.gate(3)).out.stderr, /gate_uncertain/);
  rules.seed({ rules: [], protection: { required_approving_review_count: -1 } });
  assert.match((await rules.gate(3)).out.stderr, /gate_uncertain/);
  const state = await ready();
  state.pr({ state: 'WEIRD' });
  assert.match((await state.gate(3)).out.stderr, /"code":"gate_uncertain".*unexpected PR state/);
});

test('task gate refuses a task without an active PR and a PR that is not its own', async () => {
  const f = await ready();
  assert.match((await f.run(['task', 'gate', f.bead, '--pr', 'https://github.com/fixture/target/pull/99'], {}, 1)).stderr, /^error=pr_not_active/);
  assert.equal((await f.gate(0, {}, ['--pr', url])).value?.verdict, 'ok');
  const none = await setupSettlement(agentHarness(testContext()), { pr: false });
  assert.match((await none.run(['task', 'gate', none.bead], {}, 1)).stderr, /^error=no_active_pr/);
});

test('task gate prints holds as text and exits with the merge_held code', async () => {
  const f = await ready({ record: false });
  const out = await f.run(['task', 'gate', f.bead], {}, 1);
  assert.match(out.stdout, new RegExp(`^verdict=hold pr=${url} head=${f.tip} mode=watch target=main\nhold ready_missing: `));
  assert.match(out.stderr, /^error=merge_held message="ready_missing"/);
});

async function plannedGate(scopes = ['api']) {
  const f = await ready();
  const plan = { harness: 'codex', model: 'gpt-6', scopes, rounds: 2 };
  f.bd(['update', f.bead, '--set-metadata', 'review_plan=' + JSON.stringify(plan)]);
  const reviewAt = ({ scope = 'api', head = f.tip, agent = 'r-api', report }: {
    readonly scope?: string; readonly head?: string; readonly agent?: string; readonly report?: string;
  } = {}) => {
    const metadata = { review_task: f.bead, scoped_epic: f.epic, review_request: agent, review_scope: scope, review_head: head, review_agent: agent };
    const review = f.bd(['create', '--silent', '--title', 'review', '--metadata', JSON.stringify(metadata)]).trim();
    f.bd(['update', review, '--claim', '--actor', agent]);
    if (report !== undefined) f.bd(['comments', 'add', review, `event=report kind=done head=${head}\n\n${report}`, '--actor', agent]);
    return review;
  };
  return { ...f, reviewAt };
}

test('planned gate ignores closed unsubmitted reviews without crediting their scope', async () => {
  const f = await plannedGate();
  const abandoned = f.reviewAt();
  f.bd(['close', abandoned, '--actor', 'r-api']);
  assert.deepEqual(await f.codes(), ['review_missing']);
  f.reviewAt({ agent: 'r-api-retry', report: '[]' });
  assert.equal((await f.gate()).value?.verdict, 'ok');
});

test('a suggestion does not hold the gate for unseen work', async () => {
  const f = await plannedGate();
  f.reviewAt({ head: f.git(f.repo,'rev-parse','HEAD'), report: '[{"id":"A","text":"note","blocking":false}]' });
  assert.match((await f.gate()).out.stdout, /unreviewed/);
});

test('planned gate holds a fixed finding at the same commit it was found on', async () => {
  const f = await plannedGate();
  const review = f.reviewAt({ report: '[{"id":"A","text":"scope issue"}]' });
  await f.run(['task', 'finding', review, '--id', 'A', '--outcome', 'fixed', '--file', f.input('fixed')], f.worker);
  const holds = (await f.gate(1)).value?.holds;
  assert.equal(holds?.[0]?.code, 'finding_fix_unverified');
  assert.ok(holds[0]?.detail.includes(`${review}:A`));
});

test('planned gate requires every scope on this commit and closes each finding under the right authority', async () => {
  const f = await plannedGate(['api', 'storage']);
  assert.ok((await f.codes()).includes('review_missing'));
  const older = f.git(f.repo, 'rev-parse', 'HEAD');
  const review = f.reviewAt({ head: older });
  assert.ok((await f.codes()).includes('review_incomplete'));
  f.bd(['comments', 'add', review, `event=report kind=done head=${older}\n\n[{"id":"A","text":"scope issue"}]`, '--actor', 'r-api']);
  assert.ok((await f.codes()).includes('review_missing'));
  const act = (outcome: string, env: NodeJS.ProcessEnv, status = 0) => f.run(['task','finding',review,'--id','A','--outcome',outcome,'--file',f.input('reason')],env,status);
  await act('skip',f.worker,1);
  await act('sent-to-lead',f.worker);
  await act('listed',f.worker,1);
  assert.ok((await f.codes()).includes('finding_open'));
  await act('skip',{});
  assert.ok(!(await f.codes()).includes('finding_open'));
  await act('fix',{});
  assert.ok((await f.codes()).includes('finding_open'));
  await act('fixed',f.worker);
  await f.run(['agent','report','--kind','done','--head',f.tip,'--pr',url,'--file',f.input('verified')],f.worker);
  assert.deepEqual(await f.codes(), ['review_missing', 'review_missing']);
  f.reviewAt({ agent: 'r-api-current', report: '[]' });
  f.reviewAt({ agent: 'r-storage-old', scope: 'storage', head: older, report: '[]' });
  assert.deepEqual((await f.gate(1)).value?.holds, [{ code: 'review_missing', detail: `storage at ${f.tip}` }]);
  f.reviewAt({ agent: 'r-storage-current', scope: 'storage', report: '[]' });
  assert.match((await f.gate()).out.stdout, /scope issue/);
});

test('planned gate accepts repairs after the last allowed round, but not before it', async () => {
  const f = await plannedGate(['api']);
  const older = f.git(f.repo, 'rev-parse', 'HEAD');
  const review = f.reviewAt({ head: older, report: '[{"id":"A","text":"bug"}]' });
  assert.ok((await f.codes()).includes('finding_open'));
  await f.run(['task','finding',review,'--id','A','--outcome','fixed','--file',f.input('repaired')], f.worker);
  await f.run(['agent','report','--kind','done','--head',f.tip,'--pr',url,'--file',f.input('verified')], f.worker);
  assert.deepEqual(await f.codes(), ['review_missing']);
  f.bd(['update', f.bead, '--set-metadata', 'review_plan=' + JSON.stringify({ harness:'codex', model:'gpt-6', scopes:['api'], rounds:1 })]);
  assert.match((await f.gate()).out.stdout, new RegExp(`"reviewed":"${older}"`));
});

test.each(['MERGED','CLOSED'])('watch pr-ready notifies after done is acknowledged: %s', async state => {
  const f = await ready();
  f.delivery('watch','pr-ready');
  f.bd(['update',f.bead,'--set-metadata','review_plan=' + JSON.stringify({ harness:'codex', model:'gpt-6', scopes:['api'], rounds:1 })]);
  const result = await f.run(['agent','report','--kind','done','--pr',url,'--head',f.tip,'--file',f.input('verified'),'--json'],f.worker);
  const { comment } = JSON.parse(result.stdout);
  assert.match((await f.run(['inbox','wait'])).stdout, /kind=done/);
  await f.run(['task','ack',f.bead,'--report',comment]);
  f.pr({state});
  assert.match((await f.run(['inbox','wait'])).stdout, new RegExp('kind=pr_' + state.toLowerCase()));
  assert.equal(f.status(), 'in_progress');
}, 10000);
