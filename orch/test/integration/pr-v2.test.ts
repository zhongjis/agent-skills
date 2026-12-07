import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { bead, comment, fixture, terminal } from '../fixtures/session.ts';

const url = 'https://github.com/fixture/target/pull/7';
function setup(t: TestContext) {
  const f = fixture(t);
  const tool = readFileSync(new URL('../fixtures/merge-tools.mjs', import.meta.url), 'utf8');
  for (const name of ['hc', 'bd', 'gh', 'pr-wait']) writeFileSync(join(f.bin, name), `#!${process.execPath}\n${tool}`, { mode: 0o755 });
  f.env['ORCH_PR_WAIT'] = join(f.bin, 'pr-wait');
  const repo = join(f.dir, 'repo'); mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8', env: f.env }).trim();
  git('init', '-qb', 'main'); git('remote', 'add', 'origin', 'https://github.com/fixture/target.git'); git('commit', '--allow-empty', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  const meta: Record<string, unknown> = { repo, target: 'main', mode: '--auto', prs: [url] };
  const events = [{ ...comment('1', `event=report kind=pr-opened head=${head} pr=${url}`), author: 'w-test' }, comment('4', `event=ready head=${head}`), comment('5', `event=claims result=clear head=${head}`)];
  const pr = { state: 'OPEN', head, sha: head, at: new Date().toISOString(), draft: false, threads: 0, review: 'APPROVED', botHash: 'bot', bots: { bot: 'done' }, target: 'main', mergeable: 'MERGEABLE', checks: { status: 'green', buckets: { build: 'pass' } } };
  const task = { ...bead('task'), assignee: 'w-test', parent: 'session', metadata: meta };
  const beads: Record<string, unknown>[] = [task, { ...bead('session'), assignee: '', issue_type: 'epic', metadata: { session: terminal } }];
  const db = { beads, comments: { task: events }, prs: { [url]: pr }, tip: head, merges: [], queue: false };
  const file = join(f.dir, 'db.json');
  const save = () => writeFileSync(file, JSON.stringify(db));
  f.env['ORCH_FIXTURE'] = file;
  save();
  const ready = () => { save(); const out = f.run(['pr', 'task', 'ready']); assert.equal(out.status, 0, out.stderr); return JSON.parse(out.stdout); };
  return { f, db, meta, events, pr, head, repo, git, save, ready, read: () => JSON.parse(readFileSync(file, 'utf8')) };
}

test('G2 authority reports user without holding and ready pins exact head; queue omits squash', t => {
  const r = setup(t);
  assert.deepEqual(r.ready(), { ready: true, head: r.head, merge_authority: 'auto', merge: `GH_PROMPT_DISABLED=1 gh pr merge 7 --repo fixture/target --squash --match-head-commit ${r.head}` });
  r.meta['mode'] = '--watch'; r.db.queue = true;
  assert.deepEqual(r.ready(), { ready: true, head: r.head, merge_authority: 'user', merge: `GH_PROMPT_DISABLED=1 gh pr merge 7 --repo fixture/target --match-head-commit ${r.head}` });
});
for (const gate of ['G1', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8', 'G9', 'G10', 'G11']) test(`${gate} ready hold names guard`, t => {
  const r = setup(t);
  switch (gate) {
    case 'G1': r.events.pop(); break;
    case 'G3': r.events[0] = { ...comment('1', `event=report kind=pushed head=${'f'.repeat(40)}`), author: 'w-test' }; break;
    case 'G4': r.events.splice(1, 1); break;
    case 'G5': r.pr.draft = true; break;
    case 'G6': r.pr.checks = { status: 'pending', buckets: { build: 'pending' } }; break;
    case 'G7': r.meta['blocked_reason'] = 'needs-user'; break;
    case 'G8': r.pr.threads = 1; break;
    case 'G9': {
      r.db.beads.push({ ...bead('epic'), assignee: '', metadata: { session: terminal }, issue_type: 'epic' });
      const peer = { ...bead('peer'), assignee: 'w-peer', parent: 'epic', metadata: { ...r.meta, deploy_check: [process.execPath, '-e', 'process.exit(1)'] } };
      r.db.beads.push(peer);
      r.pr.state = 'MERGED';
      break;
    }
    case 'G10': r.meta['infra_required'] = true; break;
    case 'G11': Object.assign(r.db.beads[0] ?? {}, { dependencies: [{ id: 'dep', dependency_type: 'blocks' }] }); r.db.beads.push({ ...bead('dep'), assignee: '', metadata: {} }); break;
  }
  assert.ok(r.ready().hold.some((h: string) => h.startsWith(gate)), JSON.stringify(r.ready()));
});

test('released pending before merge; no deploy released; custom failure and timeout blocked; custom receives merge SHA', t => {
  const r = setup(t);
  const release = () => { r.save(); const out = r.f.run(['pr', 'task', 'released']); assert.equal(out.status, 0, out.stderr); return out.stdout.trim(); };
  assert.equal(release(), 'pending');
  r.pr.state = 'MERGED'; assert.equal(release(), 'released');
  r.meta['deploy_check'] = [process.execPath, '-e', `process.exit(process.env.ORCH_MERGE_SHA === '${r.head}' ? 0 : 1)`]; assert.equal(release(), 'released');
  r.meta['deploy_check'] = [process.execPath, '-e', 'process.exit(1)']; assert.equal(release(), 'blocked');
  r.pr.at = new Date(Date.now() - 3_600_001).toISOString(); assert.equal(release(), 'blocked');
});

test('settle refuses unmerged, off-target and failed release, then records all evidence and closes', t => {
  const r = setup(t);
  const settle = () => { r.save(); return r.f.run(['task', 'settle', 'task', '--result', 'succeeded']); };
  assert.equal(settle().status, 1);
  r.pr.state = 'MERGED'; r.git('commit', '--allow-empty', '-qm', 'other'); r.pr.sha = r.git('rev-parse', 'HEAD');
  assert.match(settle().stderr, /not on target/);
  r.db.tip = r.pr.sha; r.meta['deploy_check'] = [process.execPath, '-e', 'process.exit(1)'];
  assert.match(settle().stderr, /release not verified/);
  delete r.meta['deploy_check']; const out = settle(); assert.equal(out.status, 0, out.stderr);
  assert.equal(r.read().beads[0].status, 'closed');
  assert.deepEqual(r.read().comments.task.slice(-3).map((e: { text: string }) => e.text.split(' ')[0]), ['event=merged', 'event=released', 'event=settled']);
});

test('release keeps an absent deploy run pending, never released, and the hour deadline blocks', t => {
  const r = setup(t);
  writeFileSync(join(r.f.bin, 'yq'), `#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({on:'push',jobs:{deploy:{environment:'production'}}})));\n`, { mode: 0o755 });
  mkdirSync(join(r.repo, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(r.repo, '.github', 'workflows', 'deploy.yml'), 'on: push\njobs:\n  deploy:\n    environment: production\n');
  r.git('add', '.'); r.git('commit', '-qm', 'deploy');
  r.pr.sha = r.git('rev-parse', 'HEAD'); r.db.tip = r.pr.sha; r.pr.state = 'MERGED';
  const release = () => { r.save(); const out = r.f.run(['pr', 'task', 'released']); assert.equal(out.status, 0, out.stderr); return out.stdout.trim(); };
  assert.equal(release(), 'pending');
  r.pr.at = new Date(Date.now() - 600_001).toISOString(); assert.equal(release(), 'pending');
  r.pr.at = new Date(Date.now() - 3_600_001).toISOString(); assert.equal(release(), 'blocked');
});

test('settle non-merge succeeded closes; other results record but keep open', t => {
  const r = setup(t); r.meta['prs'] = []; r.events.splice(0);
  for (const result of ['failed', 'blocked', 'uncertain', 'succeeded']) {
    r.save(); const out = r.f.run(['task', 'settle', 'task', '--result', result]); assert.equal(out.status, 0, out.stderr);
    assert.equal(r.read().beads[0].status, result === 'succeeded' ? 'closed' : 'open');
    assert.equal(r.read().comments.task.at(-1).text, `event=settled result=${result}`);
  }
});

test('PR replacement excludes superseded PRs and multiple active PRs require selection', t => {
  const r = setup(t), old = 'https://github.com/fixture/target/pull/8';
  r.meta['prs'] = [old, url]; r.save();
  assert.equal(r.f.run(['pr', 'task', 'ready']).status, 2);
  r.events.push({ ...comment('6', `event=report kind=pr-opened pr=${url} replaces=${old} head=${r.head}`), author: 'w-test' });
  assert.equal(r.ready().ready, true);
});



test('G4 holds a pending review bot unless ready records local fallback', t => {
  const r = setup(t);
  r.pr.bots.bot = 'pending';
  assert.deepEqual(r.ready().hold.map((h: string) => h.split(' ')[0]), ['G4']);
  r.events[1] = comment('4', `event=ready head=${r.head} fallback=local`);
  assert.equal(r.ready().ready, true);
});
for (const kind of ['pushed', 'pr-opened']) test(`settle refuses succeeded without a recorded PR after ${kind}`, t => {
  const r = setup(t);
  r.meta['prs'] = [];
  r.events.splice(0, r.events.length, { ...comment('1', `event=report kind=${kind} head=${r.head}`), author: 'w-test' });
  r.save();
  const out = r.f.run(['task', 'settle', 'task', '--result', 'succeeded']);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /no PR is recorded/);
  assert.equal(r.read().beads[0].status, 'open');
  assert.equal(r.read().comments.task.length, 1);
});

test('PR commands discover an unrecorded target and never publish externally', t => {
  const r = setup(t);
  delete r.meta['target'];
  assert.equal(r.ready().ready, true);
  r.pr.state = 'MERGED'; r.save();
  assert.equal(r.f.run(['pr', 'task', 'released']).stdout.trim(), 'released');
  const settled = r.f.run(['task', 'settle', 'task', '--result', 'succeeded']);
  assert.equal(settled.status, 0, settled.stderr);
  assert.equal(r.read().beads[0].status, 'closed');
  assert.deepEqual(r.read().merges, []);
});
test('worker report replacement uses prior actor reports without PR metadata', t => {
  const r = setup(t), replacement = 'https://github.com/fixture/target/pull/8';
  delete r.meta['prs']; delete r.meta['target'];
  const task = r.db.beads[0]; if (!task) throw new Error('missing fixture task');
  task['status'] = 'in_progress';
  const file = join(r.f.dir, 'report'); writeFileSync(file, 'report');
  r.save();
  const out = r.f.run(['worker', 'report', '--kind', 'pr-opened', '--head', r.head, '--pr', replacement, '--replaces', url, '--file', file],
    { HC_TERMINAL_ID: 't-worker', BEADS_ACTOR: 'w-test', ORCH_BEAD: 'task' });
  assert.equal(out.status, 0, out.stderr);
  const updated = r.read();
  updated.prs[replacement] = { ...updated.prs[url], state: 'OPEN' };
  writeFileSync(join(r.f.dir, 'db.json'), JSON.stringify(updated));
  const ready = r.f.run(['pr', 'task', 'ready']);
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(JSON.parse(ready.stdout).ready, true);
  assert.match(JSON.parse(ready.stdout).merge, /gh pr merge 8 /);
  updated.prs[replacement].state = 'MERGED';
  writeFileSync(join(r.f.dir, 'db.json'), JSON.stringify(updated));
  const settled = r.f.run(['task', 'settle', 'task', '--result', 'succeeded']);
  assert.equal(settled.status, 0, settled.stderr);
  assert.equal(r.read().beads[0].status, 'closed');
});
test('orchestrator question answers clear G7', t => {
  const r = setup(t), file = join(r.f.dir, 'question');
  writeFileSync(file, 'Question');
  const ask = r.f.run(['task', 'ask', 'task', '--file', file]);
  assert.equal(ask.status, 0, ask.stderr);
  const question = ask.stdout.trim().slice('question='.length);
  assert.ok(JSON.parse(r.f.run(['pr', 'task', 'ready']).stdout).hold.some((h: string) => h.startsWith('G7')));
  const answer = r.f.run(['task', 'answer', 'task', '--question', question, '--by', 'orchestrator', '--file', file]);
  assert.equal(answer.status, 0, answer.stderr);
  assert.equal(JSON.parse(r.f.run(['pr', 'task', 'ready']).stdout).ready, true);
});

test('ready probes from the source checkout when a peer task records a deleted worktree', t => {
  const r = setup(t), peerUrl = 'https://github.com/fixture/target/pull/9';
  r.db.beads.push({ ...bead('epic'), assignee: '', metadata: { session: terminal }, issue_type: 'epic' });
  r.db.beads.push({ ...bead('peer'), assignee: 'w-peer', parent: 'epic', metadata: { ...r.meta, prs: [peerUrl], worktree: join(r.f.dir, 'reaped-worktree') } });
  Object.assign(r.db.prs, { [peerUrl]: { ...r.pr, state: 'MERGED' } });
  assert.equal(r.ready().ready, true);
});
