import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { bead, comment, fixture, terminal } from '../fixtures/session.ts';

const tool = readFileSync(new URL('../fixtures/merge-tools.mjs', import.meta.url), 'utf8');
const epic = 'toy-epic';
const task = 'toy-task';
const prerequisite = 'toy-prerequisite';
const url = 'https://github.com/fixture/target/pull/7';
const siblingUrl = 'https://github.com/fixture/target/pull/9';
const abandonedUrl = 'https://github.com/fixture/target/pull/12';

function setup(t: TestContext) {
  const f = fixture(t);
  for (const name of ['hc', 'bd', 'gh', 'pr-wait', 'agent-browser', 'docker']) {
    writeFileSync(join(f.bin, name), `#!${process.execPath}\n${tool}`, { mode: 0o755 });
  }
  f.env['ORCH_PR_WAIT'] = join(f.bin, 'pr-wait');
  f.env['ORCH_EPIC'] = epic;
  const repo = join(f.dir, 'repo');
  const cwd = join(f.dir, 'worktree');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c',
    'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8', env: f.env }).trim();
  git('init', '-qb', 'main');
  git('remote', 'add', 'origin', 'https://github.com/fixture/target.git');
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-qb', 'worker', cwd);
  git('-C', cwd, 'commit', '--allow-empty', '-qm', 'reviewed');
  const head = git('rev-parse', 'worker');
  git('commit', '--allow-empty', '-qm', 'squash');
  const sha = git('rev-parse', 'HEAD');

  const pr = { state: 'OPEN', head, sha, at: new Date().toISOString(), draft: false, threads: 0, review: 'APPROVED', botHash: 'bot', botPending: false, botTimedOut: false, botReviewed: true, target: 'main' };
  const meta = { key: 'merge', mode: '--auto', gen: 1, worktree: cwd, branch: 'worker', base: `main@${base}`,
    merged_sha: '', prs: [{ url, head }],
    orch_definition: { objective: 'Ship the fix', acceptance: ['Pass CI'], design: 'Keep the CLI contract',
      broadRun: 'none: single service', base: `main@${base}`, landing: { kind: 'merge', target: 'main' }, resetToOrigin: false, visual: false } };
  const events = [
    comment('1', 'event=dispatched gen=1 agent=w-merge terminal=t-worker result=working'),
    comment('2', `event=note phase=reviewed pr=${url} head=${head} gen=1`),
    comment('3', `event=note pr=${url} head=${head} bot=reviewed bot-hash=bot gen=1`),
    comment('4', `event=ready pr=${url} head=${head} after=bot ready-proof=converged bot-hash=bot gen=1`),
  ];
  const db = {
    beads: [bead(epic, { issue_type: 'epic', metadata: { session: terminal, repo } }),
      { ...bead(task), parent: epic, status: 'in_progress', assignee: 'w-merge', metadata: meta,
        dependencies: [{ id: prerequisite, dependency_type: 'blocks', status: 'closed' }] },
      bead(prerequisite, { status: 'closed' })],
    comments: { [epic]: [comment('1', 'event=mode flags=--auto max=none')], [task]: events,
      [prerequisite]: [comment('1', 'event=settled gen=1 result=succeeded')] },
    prs: { [url]: pr, [siblingUrl]: { ...pr }, [abandonedUrl]: { ...pr } }, tip: base, merges: [] as readonly string[][],
  };
  const file = join(f.dir, 'db.json');
  const save = (state: typeof db = db) => writeFileSync(file, JSON.stringify(state));
  const read = (): typeof db => JSON.parse(readFileSync(file, 'utf8'));
  const run = (...args: string[]) => {
    const out = f.run(args);
    assert.equal(out.status, 0, out.stderr);
    return out.stdout;
  };
  const next = (...args: string[]) => JSON.parse(run('next', '--json', ...args));
  const decide = (id: string, outcome: 'clear' | 'accepted') => {
    const answer = join(f.dir, 'answer.json');
    writeFileSync(answer, JSON.stringify({ outcome }));
    run('decide', id, '--answer-file', answer);
  };
  const clearAudit = () => {
    const audit = next();
    assert.equal(audit.kind, 'claims-audit');
    assert.deepEqual(audit.facts, { stage: 'merge', head, pr: url });
    assert.deepEqual(read().merges, []);
    decide(audit.id, 'clear');
  };
  save();
  return { db, meta, pr, events, head, sha, cwd, dir: f.dir, env: f.env, git, save, read, clearAudit, decide, next };
}

function probeBotActivity(t: TestContext, activity: boolean) {
  const rig = setup(t);
  rig.meta.mode = '--watch';
  rig.events.splice(2, 2, comment('3', `event=note pr=${url} head=${rig.head} bot=pending gen=1`));
  rig.pr.botReviewed = false;
  const helper = join(rig.dir, 'bot-active');
  const calls = join(rig.dir, 'bot-active-argv.json');
  writeFileSync(helper, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)));\nprocess.exitCode = ${activity ? 0 : 1};\n`, { mode: 0o755 });
  rig.env['ORCH_BOT_ACTIVE'] = helper;
  rig.save();

  const result = rig.next('--dry-run');
  assert.deepEqual(JSON.parse(readFileSync(calls, 'utf8')), ['7', '--repo', 'fixture/target', '--since', '1970-01-01T00:00:01.000Z']);
  return { effects: result.effects, head: rig.head };
}

test('next starts fallback after three minutes without bot activity', t => {
  const { effects, head } = probeBotActivity(t, false);
  assert.deepEqual(effects, [{ kind: 'review', bead: task, gen: 1, head, round: 1, fallbackPr: url }]);
});

test('next keeps waiting on a bot active after three minutes', t => {
  assert.deepEqual(probeBotActivity(t, true).effects, []);
});

test('next sends one exact-head squash after audit, holds a lost response, then records verified release', t => {
  const rig = setup(t);
  const { head, sha } = rig;
  rig.clearAudit();
  const merge = rig.next();
  const retry = rig.next();
  assert.equal(merge.kind, 'unknown-state');
  assert.equal(retry.kind, 'unknown-state');
  const after = rig.read();
  const exactCall = [['pr', 'merge', url, '--squash', '--match-head-commit', head]];
  assert.deepEqual(after.merges, exactCall);
  assert.equal(after.comments[task].filter(({ text }) => /^event=merged\b/.test(text)).length, 0);

  rig.save({ ...after, tip: sha, prs: { ...after.prs, [url]: { ...after.prs[url], state: 'MERGED' } } });
  const final = rig.next();
  assert.equal(final.kind, 'claims-audit');
  assert.deepEqual(final.facts, { stage: 'final', delivery: { kind: 'prs', released: [{ url, mergeSha: sha, deployed: false }], abandoned: [] } });
  assert.deepEqual(rig.read().merges, exactCall);
});

test('next does not merge an audited head from an auto session without auto mode on its task', t => {
  const rig = setup(t);
  rig.clearAudit();
  const state = rig.read();
  const row = state.beads.find(({ id }) => id === task);
  assert.ok(row);
  Reflect.deleteProperty(row.metadata, 'mode');
  rig.save(state);

  assert.equal(rig.next().kind, 'none');
  assert.deepEqual(rig.read().merges, []);
});

test('next refuses a worker PR from a different repository before tracking it', t => {
  const rig = setup(t);
  rig.meta.prs.length = 0;
  const fork = 'https://github.com/worker/target/pull/7';
  rig.events.push({ ...comment('5', `event=report kind=pr-opened pr=${fork} head=${rig.head} gen=1`), author: 'w-merge' });
  rig.save();
  const outcome = rig.next('--dry-run');
  assert.equal(outcome.kind, 'unknown-state');
  assert.match(outcome.facts.detail, /repository worker\/target is not authorized/);
  assert.deepEqual(rig.read().merges, []);
});

test('next holds a previously audited head when new bot activity changes the ready hash', t => {
  const rig = setup(t);
  rig.clearAudit();
  const state = rig.read();
  state.prs[url].botHash = 'new-activity';
  state.prs[url].botPending = true;
  state.prs[url].botTimedOut = true;
  rig.save(state);
  assert.equal(rig.next().kind, 'none');
  const held = rig.read();
  assert.deepEqual(held.merges, []);
  assert.ok(held.comments[task].some(({ text }) => text.includes('phase=bot-revalidation') && text.includes('bot-hash=new-activity')));
  held.prs[url].botHash = 'now-converged';
  held.prs[url].botPending = false;
  held.prs[url].botTimedOut = false;
  rig.save(held);
  assert.equal(rig.next().kind, 'unknown-state'); // The fixture accepts the merge request but loses its response.
  assert.equal(rig.read().merges.length, 1);
});

test('a changed split sibling retains its own review base and does not invalidate the other ready PR', t => {
  const rig = setup(t);
  rig.meta.mode = '--watch';
  const previous = rig.git('commit-tree', rig.git('rev-parse', 'worker^{tree}'), '-p', rig.head, '-m', 'previous sibling');
  const head = rig.git('commit-tree', rig.git('rev-parse', 'worker^{tree}'), '-p', previous, '-m', 'updated sibling');
  rig.meta.prs.push({ url: siblingUrl, head: previous });
  rig.events.push(comment('5', `event=note phase=reviewed pr=${siblingUrl} head=${previous} gen=1`));
  rig.db.prs[siblingUrl].head = head;
  rig.save();
  assert.equal(rig.next().kind, 'unknown-state'); // No live worker is needed to assert the planned review.
  const result = rig.next('--dry-run');
  assert.equal(result.kind, 'none');
  assert.deepEqual(result.effects, [{ kind: 'review', bead: task, gen: 2, head, round: 1, pr: siblingUrl, base: previous }]);
  assert.deepEqual(rig.read().merges, []);
});

test('next accepts and reaps a split delivery after a cleared head mismatch and a later sibling merge', t => {
  const rig = setup(t);
  const { cwd, git, head, sha } = rig;
  git('-C', cwd, 'commit', '--allow-empty', '-qm', 'unreviewed queued head');
  const actualHead = git('rev-parse', 'worker');
  const siblingHead = git('commit-tree', git('rev-parse', 'main^{tree}'), '-p', head, '-m', 'updated sibling head');
  git('commit', '--allow-empty', '-qm', 'squash sibling');
  const siblingSha = git('rev-parse', 'main');
  const origin = join(rig.dir, 'origin.git');
  git('clone', '-q', '--bare', '--single-branch', '--branch', 'main', '.', origin);
  git('config', `url.${origin}.insteadOf`, 'https://github.com/fixture/target.git');

  rig.meta.mode = '--dispatch';
  rig.meta.merged_sha = sha;
  rig.meta.prs.push({ url: siblingUrl, head }, { url: abandonedUrl, head });
  rig.pr.state = 'MERGED';
  rig.pr.head = actualHead;
  rig.db.tip = sha;
  rig.events.push(comment('5', `event=note gen=1 phase=merging pr=${url} head=${head}`),
    comment('6', `event=merged gen=1 pr=${url} head=${actualHead} merged_sha=${sha} target=main`),
    comment('7', `event=blocked gen=1 reason=needs-user pr=${url} merge-sha=${sha}`),
    comment('8', 'event=decided gen=1 by=user question=7 q=unexpected-head a=clear'),
    comment('9', 'event=note gen=1 acknowledged=7'),
    comment('10', `event=released gen=1 pr=${url} merged_sha=${sha} deployed=false`));
  rig.db.prs[siblingUrl].head = siblingHead;
  rig.db.prs[abandonedUrl].state = 'CLOSED';
  rig.save();

  assert.equal(rig.next().kind, 'none');
  const advanced = rig.read();
  const row = advanced.beads.find(({ id }) => id === task);
  assert.ok(row && 'gen' in row.metadata);
  assert.equal(Number(row.metadata.gen), 2);
  rig.save({ ...advanced, tip: siblingSha, prs: { ...advanced.prs,
    [siblingUrl]: { ...advanced.prs[siblingUrl], state: 'MERGED', sha: siblingSha } } });
  const accept = rig.next();
  assert.equal(accept.kind, 'accept');
  assert.equal(accept.gen, 2);
  assert.deepEqual(accept.facts.delivery, { kind: 'prs', released: [
    { url, mergeSha: sha, deployed: false }, { url: siblingUrl, mergeSha: siblingSha, deployed: false },
  ], abandoned: [abandonedUrl] });
  const latestMerge = rig.read().comments[task].filter(({ text }) => /^event=merged\b/.test(text)).at(-1);
  assert.ok(latestMerge?.text.split(' ').includes(`pr=${siblingUrl}`));

  rig.decide(accept.id, 'accepted');
  assert.equal(rig.next().kind, 'none');
  const done = rig.read();
  assert.equal(done.beads.find(({ id }) => id === task)?.status, 'closed');
  const lifecycle = done.comments[task].filter(({ text }) => /^event=(settled|reaped)\b/.test(text));
  assert.equal(lifecycle.length, 2);
  assert.equal(lifecycle[0]?.text, 'event=settled gen=2 result=succeeded');
  assert.match(lifecycle[1]?.text ?? '', /^event=reaped\b/);
  assert.equal(existsSync(cwd), false);
  assert.equal(git('branch', '--list', 'worker'), '');
  assert.deepEqual(done.merges, []);
});
