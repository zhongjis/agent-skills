import assert from 'node:assert/strict';
import { chmodSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'bun:test';
import { withToolFakes } from '../../src/exec.ts';
import { activeReleaseWindow } from '../../src/release-contract.ts';
import type { Contract } from '../../src/release-contract.ts';
import { agentHarness, caller } from '../fixtures/agent.ts';
import { testContext } from '../fixtures/context.ts';
import type { Deployment, Github, Run } from '../fixtures/settle-gh-tool.ts';
import { setupSettlement, url } from '../fixtures/settle-github.ts';

const fast = { ORCH_RELEASE_POLL_MS: '5', ORCH_RELEASE_APPEAR_MS: '1000', ORCH_RELEASE_DEADLINE_MS: '10000' };
const workflowRun = (id: number, sha: string, over: Partial<Run> = {}): Run =>
  ({ id, name: 'Deploy', status: 'completed', conclusion: 'success', head_sha: sha, head_branch: 'main', html_url: `https://github.com/fixture/target/actions/runs/${id}`, ...over });
const deployment = (id: number, sha: string, environment = 'prod', ref = 'main'): Deployment => ({ id, sha, ref, environment, created_at: new Date().toISOString() });

async function merged(release: string | false, options: { readonly pr?: boolean } = {}) {
  const f = await setupSettlement(agentHarness(testContext()), { release, ...options });
  const sha = f.squash();
  const github = () => JSON.parse(readFileSync(join(f.dir, 'github.json'), 'utf8')) as Github;
  const seed = (change: Partial<Github>) => { Object.assign(f.host.db, change); f.host.save(); };
  const events = () => f.history(f.bead).map((comment) => comment.text);
  const wait = (env: NodeJS.ProcessEnv = fast, status = 0, extra: readonly string[] = []) => f.run(['release', 'wait', f.bead, ...extra], env, status);
  const settle = (status = 0, extra: readonly string[] = []) => f.run(['task', 'settle', f.bead, '--result', 'succeeded', ...extra], {}, status);
  return { ...f, sha, github, seed, events, wait, settle };
}

test('release wait records a released event for the workflow run on the exact merge SHA across pages', async () => {
  const f = await merged('workflow=Deploy');
  f.seed({ pageSize: 1, runs: [
    workflowRun(1, f.sha), workflowRun(2, f.sha, { name: 'CI' }), workflowRun(3, f.tip), workflowRun(4, f.sha, { conclusion: 'failure', name: 'Other' }),
  ] });
  const out = await f.wait();
  assert.match(out.stdout, new RegExp(`^released ${url} merge=${f.sha} contract=workflow=Deploy evidence=https://github.com/fixture/target/actions/runs/1 conclusion=success`));
  const event = f.events().find((text) => text.startsWith('event=released'));
  assert.match(event ?? '', new RegExp(`^event=released pr=${url} merge_sha=${f.sha} contract=workflow=Deploy evidence=`));
  assert.ok(f.github().calls?.every((path) => path.includes(`head_sha=${f.sha}`)));
  assert.equal(f.github().calls?.length, 1);
});

test('release wait polls until the workflow run appears and completes', async () => {
  const f = await merged('workflow=Deploy');
  f.seed({ runsScript: [[], [], [workflowRun(9, f.sha, { status: 'in_progress', conclusion: null })], [workflowRun(9, f.sha)]] });
  const out = await f.wait();
  assert.match(out.stdout, /evidence=.*runs\/9 conclusion=success/);
  assert.equal(f.github().calls?.length, 4);
});

test('release wait refuses a workflow that waits for approval without polling', async () => {
  const f = await merged('workflow=Deploy');
  f.seed({ runs: [workflowRun(5, f.sha, { status: 'waiting', conclusion: null })] });
  const out = await f.wait({ ...fast, ORCH_RELEASE_POLL_MS: '600000' }, 1);
  assert.match(out.stderr, /^error=release_pending_approval message="[^"]*runs\/5[^"]*" next="[^"]*orch release wait /);
  assert.equal(f.github().calls?.length, 1);
  assert.ok(!f.events().some((text) => text.startsWith('event=released')));
});

test('release wait refuses a workflow conclusion other than success', async () => {
  const f = await merged('workflow=Deploy');
  f.seed({ runs: [workflowRun(6, f.sha, { conclusion: 'cancelled' })] });
  assert.match((await f.wait(fast, 1)).stderr, /^error=release_failed message="[^"]*conclusion=cancelled/);
});

test('release wait times out when the workflow run never appears or never finishes', async () => {
  const absent = await merged('workflow=Deploy');
  assert.match((await absent.wait({ ...fast, ORCH_RELEASE_APPEAR_MS: '30' }, 1)).stderr, /^error=release_timeout message="workflow Deploy did not appear/);
  const running = await merged('workflow=Deploy');
  running.seed({ runs: [workflowRun(7, running.sha, { status: 'in_progress', conclusion: null })] });
  assert.match((await running.wait({ ...fast, ORCH_RELEASE_DEADLINE_MS: '30' }, 1)).stderr, /^error=release_timeout message="workflow Deploy not finished by the deadline/);
});

test('late release wait reads completed evidence once without restarting polling', async () => {
  const overdue = { ...fast, ORCH_RELEASE_DEADLINE_MS: '0' };
  const workflow = await merged('workflow=Deploy');
  workflow.seed({ runs: [workflowRun(7, workflow.sha)] });
  assert.match((await workflow.wait(overdue)).stdout, /runs\/7/);
  const env = await merged('environment=prod');
  env.seed({ deployments: [deployment(1, env.sha)], statuses: { 1: ['success'] } });
  assert.match((await env.wait(overdue)).stdout, /deployment 1 state=success/);
  const pending = await merged('workflow=Deploy');
  pending.seed({ runs: [workflowRun(8, pending.sha, { status: 'queued', conclusion: null })] });
  assert.match((await pending.wait(overdue, 1)).stderr, /^error=release_timeout/);
  assert.equal(pending.github().calls?.length, 1);
});

test('release wait follows the newest deployment status of the exact SHA and environment', async () => {
  const ok = await merged('environment=prod');
  ok.seed({ pageSize: 1, deployments: [deployment(1, ok.tip), deployment(2, ok.sha, 'staging'), deployment(3, ok.sha)],
    statuses: { 2: ['failure'], 3: ['success', 'in_progress', 'queued'] } });
  assert.match((await ok.wait()).stdout, /contract=environment=prod evidence=deployment 3 state=success/);
});

test('release wait refuses a failed deployment and an approval gate', async () => {
  const failed = await merged('environment=prod');
  failed.seed({ deployments: [deployment(1, failed.sha)], statuses: { 1: ['error', 'in_progress'] } });
  assert.match((await failed.wait(fast, 1)).stderr, /^error=release_failed message="[^"]*deployment 1 state=error/);
  const gated = await merged('environment=prod');
  gated.seed({ deployments: [deployment(1, gated.sha)], statuses: { 1: ['waiting'] } });
  assert.match((await gated.wait({ ...fast, ORCH_RELEASE_POLL_MS: '600000' }, 1)).stderr, /^error=release_pending_approval/);
  const idle = await merged('environment=prod');
  idle.seed({ deployments: [deployment(1, idle.sha)], statuses: { 1: [] } });
  assert.match((await idle.wait({ ...fast, ORCH_RELEASE_DEADLINE_MS: '30' }, 1)).stderr, /^error=release_timeout/);
});

test('release wait runs deploy_check argv without a shell in the source checkout with ORCH_MERGE_SHA', async () => {
  const f = await merged(false);
  const script = join(f.dir, 'check.sh'), trace = join(f.dir, 'trace');
  writeFileSync(script, `#!/bin/sh\nprintf '%s %s' "$ORCH_MERGE_SHA" "$(pwd -P)" > ${trace}\n`);
  chmodSync(script, 0o755);
  f.bd(['update', f.bead, '--set-metadata', `deploy_check=${JSON.stringify([script])}`]);
  const out = await f.wait();
  assert.match(out.stdout, /contract=deploy_check evidence=deploy_check exit 0/);
  const [sha, cwd] = readFileSync(trace, 'utf8').split(' ');
  assert.equal(sha, f.sha);
  assert.equal(cwd, realpathSync(f.repo));
  f.bd(['update', f.bead, '--set-metadata', `deploy_check=${JSON.stringify([script, 'new'])}`]);
  assert.match((await f.settle(1, ['--dry-run'])).stderr, /^error=release_unverified/);
  assert.match(f.events().find((text) => text.startsWith('event=released')) ?? '', /contract=deploy_check/);
});

test('release wait refuses a failing or overdue deploy_check', async () => {
  const f = await merged(false);
  const script = join(f.dir, 'check.sh');
  f.bd(['update', f.bead, '--set-metadata', `deploy_check=${JSON.stringify([script])}`]);
  writeFileSync(script, '#!/bin/sh\nexit 3\n'); chmodSync(script, 0o755);
  assert.match((await f.wait(fast, 1)).stderr, /^error=release_failed message="[^"]*deploy_check failed/);
  writeFileSync(script, '#!/bin/sh\nsleep 5\n');
  assert.match((await f.wait({ ...fast, ORCH_RELEASE_DEADLINE_MS: '300' }, 1)).stderr, /^error=release_timeout/);
  f.bd(['update', f.bead, '--set-metadata', 'deploy_check=[]']);
  assert.match((await f.wait(fast, 1)).stderr, /^error=release_contract_invalid/);
});

test('release wait takes the contract from the task definition before the repo AGENTS.md and a recorded decision', async () => {
  const f = await merged('workflow=Deploy');
  writeFileSync(join(f.repo, 'AGENTS.md'), '- `release: environment=prod`\nrelease: workflow=Other\n');
  f.seed({ runs: [workflowRun(8, f.sha)] });
  assert.match((await f.wait()).stdout, /contract=workflow=Deploy/);
  const agents = await merged(false);
  writeFileSync(join(agents.repo, 'AGENTS.md'), '# Repo\n\n- release: environment=prod\n');
  agents.seed({ deployments: [deployment(1, agents.sha)], statuses: { 1: ['success'] } });
  assert.match((await agents.wait()).stdout, /contract=environment=prod evidence=deployment 1/);
});

test('release wait accepts an orchestrator decision recorded with task note or task answer', async () => {
  const noted = await merged(false);
  await noted.run(['task', 'note', noted.bead, 'decided', 'by=orchestrator', 'q=release contract', 'a=release: workflow=Deploy']);
  noted.seed({ runs: [workflowRun(11, noted.sha)] });
  assert.match((await noted.wait()).stdout, /contract=workflow=Deploy/);
  const answered = await merged(false);
  const asked = await answered.run(['task', 'ask', answered.bead, '--file', answered.input('Which release contract?'), '--json']);
  const question = (JSON.parse(asked.stdout) as { question: string }).question;
  await answered.run(['task', 'answer', answered.bead, '--question', question, '--by', 'orchestrator', '--file', answered.input('release: none')]);
  assert.match((await answered.wait()).stdout, /contract=none/);
  assert.match((await answered.settle()).stdout, /cleanup done/);
});

test('release wait with release none declares no deploy without waiting or recording', async () => {
  const f = await merged('none');
  const out = await f.wait(fast, 0, ['--json']);
  assert.deepEqual(JSON.parse(out.stdout), { task: f.bead, released: [{ pr: url, merge_sha: f.sha, contract: 'none', evidence: null, recorded: false }] });
  assert.equal(f.github().calls, undefined);
  assert.ok(!f.events().some((text) => text.startsWith('event=released')));
});

test('release wait refuses release_contract_missing with candidates and the decision command', async () => {
  const f = await merged(false);
  f.seed({ runs: [workflowRun(1, f.tip), workflowRun(2, f.tip, { name: 'CI' }), workflowRun(3, f.tip, { conclusion: 'failure', name: 'Broken' })],
    deployments: [deployment(1, f.tip, 'prod'), deployment(2, f.tip, 'beta', 'other')], statuses: { 1: ['success'], 2: ['success'] } });
  const many = await f.wait(fast, 1);
  assert.match(many.stderr, /^error=release_contract_missing message="[^"]*candidates[^"]*workflow=CI, workflow=Deploy, environment=prod\./);
  assert.match(many.stderr, /next="orch task note \S+ decided by=orchestrator \\"q=release contract\\" \\"a=release: workflow=<name>\|environment=<name>\|none\\""/);
  f.seed({ broken: ['deployments'] });
  assert.match((await f.wait(fast, 3)).stderr, /^error=release_uncertain/);
  const lone = await merged(false);
  lone.seed({ pageSize: 1, runs: [workflowRun(1, lone.tip, { name: 'Older' }), workflowRun(2, lone.tip)] });
  assert.match((await lone.wait(fast, 1)).stderr, /next="orch task note \S+ decided by=orchestrator \\"q=release contract\\" \\"a=release: workflow=Deploy\\""/);
  const none = await merged(false);
  assert.match((await none.wait(fast, 1)).stderr, /^error=release_contract_missing message="[^"]*candidates[^"]*: none\./);
  assert.ok(!none.events().some((text) => text.startsWith('event=released')));
});

test('release wait ignores prose that is not a lowercase release declaration', async () => {
  const f = await merged(false);
  writeFileSync(join(f.repo, 'AGENTS.md'), '- Release: weekly train\n- release: see docs\nrelease-window: soon\n- release: workflow=deploy\n');
  f.seed({ runs: [workflowRun(1, f.sha, { name: 'deploy' })] });
  assert.match((await f.wait()).stdout, /contract=workflow=deploy/);
  const prose = await merged(false);
  writeFileSync(join(prose.repo, 'AGENTS.md'), '- Release: weekly train\n');
  assert.match((await prose.wait(fast, 1)).stderr, /^error=release_contract_missing/);
});

test('release wait refuses conflicting release declarations and an invalid deploy_check', async () => {
  const conflict = await merged(false);
  conflict.bd(['update', conflict.bead, '--description', 'release: none\nrelease: workflow=Deploy']);
  assert.match((await conflict.wait(fast, 1)).stderr, /^error=release_ambiguous/);
});

test('release wait reports an uncertain result when GitHub fails or returns malformed pages', async () => {
  const broken = await merged('workflow=Deploy');
  broken.seed({ broken: ['actions/runs'] });
  const out = await broken.wait(fast, 3);
  assert.match(out.stderr, /^error=release_uncertain message="[^"]*502/);
  const malformed = await merged('environment=prod');
  malformed.seed({ deployments: [deployment(1, malformed.sha)], statuses: { 1: ['success'] }, broken: ['statuses'] });
  assert.match((await malformed.wait(fast, 3)).stderr, /^error=release_uncertain/);
});

test('release wait is idempotent once the released event is recorded', async () => {
  const f = await merged('workflow=Deploy');
  f.seed({ runs: [workflowRun(12, f.sha)] });
  await f.wait();
  const before = f.github().calls?.length;
  const again = JSON.parse((await f.wait(fast, 0, ['--json'])).stdout) as { released: { recorded: boolean; evidence: string }[] };
  assert.equal(again.released[0]?.recorded, false);
  assert.match(again.released[0]?.evidence ?? '', /runs\/12/);
  assert.equal(f.github().calls?.length, before);
  assert.equal(f.events().filter((text) => text.startsWith('event=released')).length, 1);
});

test('release proof must match the current contract', async () => {
  const f = await merged('workflow=Deploy');
  f.seed({ runs: [workflowRun(12, f.sha)] });
  await f.wait();
  f.bd(['update', f.bead, '--description', 'release: environment=prod']);
  assert.match((await f.settle(1, ['--dry-run'])).stderr, /^error=release_unverified/);
  f.seed({ deployments: [deployment(1, f.sha)], statuses: { 1: ['success'] } });
  assert.match((await f.wait()).stdout, /evidence=deployment 1/);
  await f.settle(0, ['--dry-run']);
});

test('release wait refuses a PR that is not an active PR of the task', async () => {
  const f = await merged('none');
  assert.match((await f.wait(fast, 1, ['--pr', 'https://github.com/fixture/target/pull/99'])).stderr, /^error=pr_not_active/);
  assert.match((await f.wait(fast, 0, ['--pr', url])).stdout, /contract=none/);
});

test('release wait refuses a task without a merged PR', async () => {
  const unmerged = await setupSettlement(agentHarness(testContext()), { release: 'none' });
  assert.match((await unmerged.run(['release', 'wait', unmerged.bead], {}, 1)).stderr, /^error=pr_merge_unverified/);
});

test('settle refuses release_unverified until a released event exists and reports it on dry-run', async () => {
  const f = await merged('workflow=Deploy');
  f.seed({ runs: [workflowRun(13, f.sha)] });
  const refused = await f.settle(1);
  assert.match(refused.stderr, /^error=release_unverified message="[^"]*" next="orch release wait \S+"/);
  assert.match((await f.settle(1, ['--dry-run'])).stderr, /^error=release_unverified/);
  assert.equal(f.status(), 'in_progress');
  await f.wait();
  assert.match((await f.settle()).stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
});

test('settle refuses release_unverified when the released event names another merge SHA', async () => {
  const f = await merged(false);
  f.bd(['comments', 'add', f.bead, `event=released pr=${url} merge_sha=${'a'.repeat(40)} contract=workflow=Deploy evidence=x`, '--actor', `o-${caller}`]);
  assert.match((await f.settle(1)).stderr, /^error=release_unverified/);
});

test('active release window holds for active workflow runs and environment deployments on the base', async () => {
  const f = await merged('workflow=Deploy');
  const window = (contract: Contract) => withToolFakes(f.tools, () => activeReleaseWindow(contract, { repo: 'fixture/target', base: 'main', cwd: f.repo }));
  const workflow: Contract = { kind: 'workflow', name: 'Deploy', source: 'task' };
  f.seed({ pageSize: 1, runs: [
    workflowRun(1, f.tip, { name: 'CI', status: 'in_progress', conclusion: null }), workflowRun(2, f.tip),
    workflowRun(3, f.tip, { status: 'queued', conclusion: null }), workflowRun(4, f.tip, { status: 'waiting', conclusion: null, head_branch: 'other' }),
  ] });
  const held = await window(workflow);
  assert.deepEqual(held.holds.map((hold) => hold.code), ['release_window_active']);
  assert.match(held.holds[0]?.detail ?? '', /runs\/3 is queued/);
  f.seed({ runs: [workflowRun(2, f.tip)] });
  assert.deepEqual((await window(workflow)).holds, []);
  const environment: Contract = { kind: 'environment', name: 'prod', source: 'task' };
  f.seed({ deployments: [deployment(1, f.tip), deployment(2, f.tip), deployment(3, f.tip, 'staging')], statuses: { 1: ['success', 'queued'], 2: ['in_progress'], 3: ['pending'] } });
  assert.match((await window(environment)).holds.map((hold) => hold.detail).join(), /^environment prod deployment 2 is in_progress$/);
  f.seed({ broken: ['deployments'] });
  assert.deepEqual((await window(environment)).holds.map((hold) => hold.code), ['release_window_unverified']);
});

test('active release window has none for release none and holds a deploy_check without a window source', async () => {
  const f = await merged('workflow=Deploy');
  const window = (contract: Contract) => withToolFakes(f.tools, () => activeReleaseWindow(contract, { repo: 'fixture/target', base: 'main', cwd: f.repo }));
  f.seed({ runs: [workflowRun(1, f.tip, { status: 'in_progress', conclusion: null })] });
  assert.deepEqual((await window({ kind: 'none', source: 'task' })).holds, []);
  const argv = ['./check'];
  assert.deepEqual((await window({ kind: 'deploy_check', source: 'deploy_check', argv, window: { kind: 'none' } })).holds, []);
  assert.deepEqual((await window({ kind: 'deploy_check', source: 'deploy_check', argv, window: undefined })).holds.map((hold) => hold.code), ['release_window_unverified']);
  assert.deepEqual((await window({ kind: 'deploy_check', source: 'deploy_check', argv, window: { kind: 'workflow', name: 'Deploy' } })).holds.map((hold) => hold.code), ['release_window_active']);
});
