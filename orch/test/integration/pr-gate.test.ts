import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'bun:test';
import { sha256 } from '../../src/exec.ts';
import { agentHarness } from '../fixtures/agent.ts';
import { testContext } from '../fixtures/context.ts';
import type { Github, Run } from '../fixtures/settle-gh-tool.ts';
import { setupSettlement, url } from '../fixtures/settle-github.ts';

type Gate = { verdict: string; holds: { code: string; detail: string }[]; method: string | null; head_sha: string; pr: string; contract: string | null };
const botComment = { id: 'c1', url: '', body: 'Codex is reviewing', author: { login: 'chatgpt-codex-connector', __typename: 'Bot' } };
const onlyCi = [{ name: 'test', slug: 'github-actions', status: 'COMPLETED', conclusion: 'SUCCESS' }];

async function ready(release: string | false = 'none', options: { readonly record?: boolean } = {}) {
  const f = await setupSettlement(agentHarness(testContext()), { release });
  const seed = (change: Partial<Github>) => { Object.assign(f.host.db, change); f.host.save(); };
  const pr = (change: Record<string, unknown>) => { Object.assign(f.prState, change); f.host.save(); };
  const note = (...fields: string[]) => f.run(['task', 'note', f.bead, 'ready', ...fields]);
  if (options.record ?? true) await note(`head=${f.tip}`);
  const gate = async (status: 0 | 1 | 3 = 0, env: NodeJS.ProcessEnv = {}, extra: readonly string[] = []) => {
    const out = await f.run(['pr', 'gate', f.bead, ...extra, '--json'], env, status);
    return { out, value: status === 3 ? undefined : JSON.parse(out.stdout) as Gate };
  };
  const codes = async (env?: NodeJS.ProcessEnv) => (await gate(1, env)).value?.holds.map((hold) => hold.code) ?? [];
  // A bot window opened long ago, so a pending bot reads as bot_timeout.
  const expireWindow = (dir: string) => {
    const path = join(dir, 'bot-windows', `fixture#target#7#${sha256(f.tip)}`);
    mkdirSync(join(dir, 'bot-windows'), { recursive: true });
    writeFileSync(path, '');
    utimesSync(path, 1, 1);
    return { PR_WAIT_STATE_DIR: dir };
  };
  return { ...f, seed, pr, note, gate, codes, expireWindow };
}

test('pr gate passes with the squash method when every fact holds', async () => {
  const f = await ready();
  const { out, value } = await f.gate();
  assert.deepEqual(value, { verdict: 'ok', holds: [], method: 'squash', head_sha: f.tip, pr: url, contract: 'none' });
  assert.equal(out.stderr, '');
  assert.match((await f.run(['pr', 'gate', f.bead])).stdout, new RegExp(`^verdict=ok method=squash pr=${url} head=${f.tip} contract=none\n$`));
});

test('pr gate picks the queue method from a merge_queue rule on the target branch', async () => {
  const f = await ready();
  f.seed({ rules: [{ type: 'merge_queue', parameters: {} }, { type: 'pull_request', parameters: { required_approving_review_count: 0 } }] });
  assert.equal((await f.gate()).value?.method, 'queue');
});

test('pr gate holds a missing release contract with candidates and the decision command', async () => {
  const f = await ready(false);
  const run: Run = { id: 1, name: 'Deploy', status: 'completed', conclusion: 'success', head_sha: f.tip, head_branch: 'main', html_url: 'https://github.com/fixture/target/actions/runs/1' };
  f.seed({ runs: [run] });
  const held = (await f.gate(1)).value;
  assert.equal(held?.contract, null);
  assert.equal(held?.method, null);
  assert.deepEqual(held?.holds.map((hold) => hold.code), ['release_contract_missing']);
  assert.match(held?.holds[0]?.detail ?? '', /candidates from recent successful main releases: workflow=Deploy;.*orch task note \S+ decided by=orchestrator/);
});

test('pr gate holds an active release window and an unverifiable one', async () => {
  const f = await ready('workflow=Deploy');
  const run = (status: string): Run => ({ id: 3, name: 'Deploy', status, conclusion: null, head_sha: f.tip, head_branch: 'main', html_url: 'https://github.com/fixture/target/actions/runs/3' });
  f.seed({ runs: [run('queued')] });
  const active = (await f.gate(1)).value;
  assert.deepEqual(active?.holds.map((hold) => hold.code), ['release_window_active']);
  assert.equal(active?.contract, 'workflow=Deploy');
  f.seed({ runs: [] });
  assert.equal((await f.gate()).value?.verdict, 'ok');
  f.seed({ broken: ['actions/runs'] });
  assert.deepEqual(await f.codes(), ['release_window_unverified']);
});

test('pr gate holds a deploy_check without a window source until the task declares one', async () => {
  const f = await ready('none');
  f.bd(['update', f.bead, '--set-metadata', `deploy_check=${JSON.stringify(['./check'])}`]);
  assert.deepEqual(await f.codes(), ['release_window_unverified']);
  f.bd(['update', f.bead, '--description', 'release: none\nrelease-window: none']);
  assert.equal((await f.gate()).value?.contract, 'deploy_check');
});

test('pr gate holds snapshot failures: open state, threads, merge state and checks', async () => {
  const f = await ready();
  f.seed({ mergeState: 'BEHIND', unresolvedThreads: 2, checks: [{ name: 'test', slug: 'github-actions', status: 'COMPLETED', conclusion: 'FAILURE' }, { name: 'lint', slug: 'github-actions', status: 'IN_PROGRESS', conclusion: null }] });
  const held = (await f.gate(1)).value;
  assert.deepEqual(held?.holds.map((hold) => hold.code), ['unresolved_threads', 'merge_state', 'checks_not_green']);
  assert.match(held?.holds[2]?.detail ?? '', /test=fail, lint=pending/);
  const closed = await ready();
  closed.pr({ state: 'CLOSED' });
  assert.ok((await closed.codes()).includes('pr_not_open'));
});

test('pr gate holds GitHub PR facts: draft, mergeable, review decision and approvals', async () => {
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

test('pr gate counts approvals against target rules and branch protection', async () => {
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

test('pr gate reports an enabled auto-merge or merge queue entry as merge in progress', async () => {
  const f = await ready();
  f.pr({ autoMergeRequest: { enabledAt: '2026-01-01T00:00:00Z' } });
  assert.deepEqual(await f.codes(), ['merge_in_progress']);
  f.pr({ autoMergeRequest: null });
  f.seed({ queueState: 'QUEUED' });
  assert.deepEqual(await f.codes(), ['merge_in_progress']);
});

test('pr gate matches the latest worker report for the selected PR', async () => {
  const f = await ready();
  const other = url.replace(/7$/, '8');
  const report = (pr: string, head: string) => f.bd(['comments', 'add', f.bead, `event=report kind=pr-opened head=${head} pr=${pr}`, '--actor', 'w-topic']);
  report(other, 'b'.repeat(40));
  assert.equal((await f.gate(0, {}, ['--pr', url])).value?.verdict, 'ok');
  report(url, 'c'.repeat(40));
  report(other, f.tip);
  assert.deepEqual((await f.gate(1, {}, ['--pr', url])).value?.holds.map(h => h.code), ['report_head_mismatch']);
});

test('pr gate holds a missing ready event and a worker report for another head', async () => {
  const f = await ready('none', { record: false });
  assert.deepEqual(await f.codes(), ['ready_missing']);
  await f.note('head=aaaaaaa');
  assert.deepEqual(await f.codes(), ['ready_missing']);
  await f.note(`head=${f.tip.slice(0, 8)}`);
  assert.equal((await f.gate()).value?.verdict, 'ok');
  f.pr({ headRefOid: 'b'.repeat(40) });
  assert.deepEqual(await f.codes(), ['report_head_mismatch', 'ready_missing']);
});

test('pr gate holds a task with an open question, an unsettled prerequisite and a wrong target', async () => {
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
  assert.deepEqual(await f.codes(), ['target_mismatch']);
});

test('pr gate treats a pending or absent review bot as a hold that only a current-head local fallback clears at timeout', async () => {
  const f = await ready();
  // The Codex quota is exhausted: it commented but never reviewed this head.
  f.seed({ checks: onlyCi, comments: [botComment] });
  const env = f.expireWindow(join(f.dir, 'pr-wait-state'));
  const held = (await f.gate(1, env)).value;
  assert.deepEqual(held?.holds.map((hold) => hold.code), ['bot_review_missing']);
  assert.match(held?.holds[0]?.detail ?? '', /status=bot_timeout.*fallback=local/);
  await f.note('head=aaaaaaa', 'fallback=local');
  assert.deepEqual(await f.codes(env), ['bot_review_missing']);
  await f.note(`head=${f.tip}`, 'fallback=local');
  assert.deepEqual((await f.gate(0, env)).value?.holds, []);
});

test('pr gate lets a local fallback clear a head with no review bot but not a bot still inside its window', async () => {
  const f = await ready();
  f.seed({ checks: onlyCi });
  assert.deepEqual(await f.codes(), ['bot_review_missing']);
  await f.note(`head=${f.tip}`, 'fallback=local');
  assert.equal((await f.gate()).value?.verdict, 'ok');
  f.seed({ comments: [botComment] });
  assert.deepEqual(await f.codes(), ['bot_review_missing']);
});

test('pr gate reads uncertain when GitHub answers are malformed or the snapshot is unreadable', async () => {
  const rules = await ready();
  rules.seed({ rules: { not: 'a list' } as unknown as unknown[] });
  assert.match((await rules.gate(3)).out.stderr, /"code":"gate_uncertain"/);
  rules.seed({ rules: [{}] });
  assert.match((await rules.gate(3)).out.stderr, /gate_uncertain/);
  rules.seed({ rules: [], protection: { required_approving_review_count: -1 } });
  assert.match((await rules.gate(3)).out.stderr, /gate_uncertain/);
  const state = await ready();
  state.pr({ state: 'WEIRD' });
  assert.match((await state.gate(3)).out.stderr, /"code":"gate_uncertain".*unexpected PR state/);
});

test('pr gate refuses a task without an active PR and a PR that is not its own', async () => {
  const f = await ready();
  assert.match((await f.run(['pr', 'gate', f.bead, '--pr', 'https://github.com/fixture/target/pull/99'], {}, 1)).stderr, /^error=pr_not_active/);
  assert.equal((await f.gate(0, {}, ['--pr', url])).value?.verdict, 'ok');
  const none = await setupSettlement(agentHarness(testContext()), { pr: false });
  assert.match((await none.run(['pr', 'gate', none.bead], {}, 1)).stderr, /^error=no_active_pr/);
});

test('pr gate prints holds as text and exits with the merge_held code', async () => {
  const f = await ready('none', { record: false });
  const out = await f.run(['pr', 'gate', f.bead], {}, 1);
  assert.match(out.stdout, new RegExp(`^verdict=hold pr=${url} head=${f.tip} contract=none\nhold ready_missing: `));
  assert.match(out.stderr, /^error=merge_held message="ready_missing"/);
});
