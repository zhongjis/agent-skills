import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { actor, agentFixture } from '../fixtures/agent.ts';

// Acceptance test for the task lifecycle tail through the real verbs: a real bd database and real Git
// (with a squash merge), faking only the hc and GitHub edges. The fakes elsewhere once let any
// orchestrator close a worker's claim and hand-set merge metadata, which hid that this path never worked.
const url = 'https://github.com/fixture/target/pull/7';
function setup(t: TestContext, { pr = true } = {}) {
  const f = agentFixture(t), name = 'w-topic', bead = f.create(name);
  const remote = join(f.dir, 'origin.git'); mkdirSync(remote); f.git(remote, 'init', '--bare', '-q');
  f.git(f.repo, 'remote', 'add', 'origin', 'https://github.com/fixture/target.git');
  f.git(f.repo, 'config', `url.${remote}.insteadOf`, 'https://github.com/fixture/target.git');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  writeFileSync(join(f.wt, 'feature.txt'), 'feature');
  f.git(f.wt, 'add', 'feature.txt'); f.git(f.wt, 'commit', '-qm', 'feature');
  const tip = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'push', '-q', 'origin', 'feature');
  f.bd(['comments', 'add', bead, `event=dispatched agent=${name} terminal=addr-${name} kind=pi result=working`, '--actor', actor]);
  const term = f.terminal(name, bead); f.save(term);
  const tools = readFileSync(new URL('../fixtures/merge-tools.mjs', import.meta.url), 'utf8');
  for (const tool of ['gh', 'pr-wait']) writeFileSync(join(f.bin, tool), `#!${process.execPath}\n${tools}`, { mode: 0o755 });
  const db = { beads: [], comments: {}, merges: [], queue: false, tip: f.git(f.repo, 'rev-parse', 'main'),
    prs: { [url]: { state: 'OPEN', head: tip, sha: tip, at: new Date().toISOString(), draft: false, threads: 0, review: 'APPROVED', botHash: 'bot', bots: { bot: 'done' }, target: 'main', mergeable: 'MERGEABLE', checks: { status: 'green', buckets: { build: 'pass' } } } } };
  const github = join(f.dir, 'github.json');
  const save = () => writeFileSync(github, JSON.stringify(db));
  save();
  const env = { ORCH_FIXTURE: github, ORCH_PR_WAIT: join(f.bin, 'pr-wait') };
  const report = f.input('Opened the PR; checks passed.');
  const worker = { ...env, HC_TERMINAL_ID: term.address, BEADS_ACTOR: name, ORCH_BEAD: bead };
  f.run(['worker', 'report', ...(pr ? ['--kind', 'pr-opened', '--pr', url] : ['--kind', 'done']), '--head', tip, '--file', report], worker);
  const squash = () => {
    f.git(f.repo, 'merge', '-q', '--squash', 'feature'); f.git(f.repo, 'commit', '-qm', 'feature (#7)');
    const sha = f.git(f.repo, 'rev-parse', 'HEAD'); f.git(f.repo, 'push', '-q', 'origin', 'main');
    Object.assign(db.prs[url] ?? {}, { state: 'MERGED', sha }); db.tip = sha; save();
    return sha;
  };
  const status = () => (JSON.parse(f.bd(['show', bead, '--json'])) as { status: string }[])[0]?.status;
  const upstream = (branch: string) => f.git(f.repo, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`).length > 0;
  return { ...f, name, bead, tip, env, squash, status, upstream };
}

test('settle closes the worker-claimed task after a squash merge and cleans up worktree, local and remote branch', t => {
  const f = setup(t);
  assert.match(f.run(['task', 'settle', f.bead, '--result', 'succeeded'], f.env, 1).stderr, /release not verified/);
  assert.equal(f.status(), 'in_progress');
  const merged = f.squash();
  const out = f.run(['task', 'settle', f.bead, '--result', 'succeeded'], f.env);
  assert.match(out.stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
  const events = (JSON.parse(f.bd(['comments', f.bead, '--json'])) as { text: string }[]).map(c => c.text).join('\n');
  assert.match(events, new RegExp(`event=merged sha=${merged} merged_sha=${merged} head=${f.tip} target=main pr=${url}`));
  assert.ok(!existsSync(f.wt), 'worktree removed');
  assert.equal(f.git(f.repo, 'branch', '--list', 'feature'), '');
  assert.ok(!f.upstream('feature'), 'remote branch deleted');
  const again = f.run(['task', 'settle', f.bead, '--result', 'succeeded'], f.env);
  assert.match(again.stdout, /cleanup done/);
  assert.equal(f.bd(['comments', f.bead, '--json']).match(/event=settled/g)?.length, 1);
});

test('settle cleanup tolerates a remote branch the host already deleted', t => {
  const f = setup(t);
  f.squash();
  f.git(f.repo, 'push', '-q', 'origin', ':refs/heads/feature');
  const out = f.run(['task', 'settle', f.bead, '--result', 'succeeded'], f.env);
  assert.match(out.stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
  assert.ok(!existsSync(f.wt));
});

test('a failed settle keeps the claim, worktree and branches and reports success only with the close', t => {
  const f = setup(t);
  const out = f.run(['task', 'settle', f.bead, '--result', 'failed'], f.env);
  assert.match(out.stdout, /settled .* result=failed/);
  assert.equal(f.status(), 'in_progress');
  assert.ok(existsSync(f.wt) && f.upstream('feature'));
});

test('settle refuses a task of another session', t => {
  const f = setup(t);
  const epic = f.bd(['create', 'Other session', '--silent', '--type', 'epic', '--metadata', JSON.stringify({ session: 't-elsewhere' })]).trim();
  const foreign = f.bd(['create', 'Foreign task', '--silent', '--parent', epic]).trim();
  const out = f.run(['task', 'settle', foreign, '--result', 'failed'], f.env, 1);
  assert.match(out.stderr, /not a task of this terminal's session/);
});

test('a succeeded local task without a PR closes but keeps its worktree and branch as the deliverable', t => {
  const f = setup(t, { pr: false });
  const out = f.run(['task', 'settle', f.bead, '--result', 'succeeded'], f.env);
  assert.match(out.stdout, /cleanup done/);
  assert.equal(f.status(), 'closed');
  assert.ok(existsSync(f.wt) && f.git(f.repo, 'branch', '--list', 'feature') !== '' && f.upstream('feature'));
});
