import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isTerminalId } from '../../src/adapters/hc.ts';
import type { ReviewRequest, ReviewStatus } from '../../src/commands/next-review.ts';
import { agentFixture, actor, caller } from '../fixtures/agent.ts';

const review = new URL('../../src/commands/next-review.ts', import.meta.url).href;
const intake = new URL('../../src/commands/intake-data.ts', import.meta.url).href;
const exec = new URL('../../src/adapters/exec.ts', import.meta.url).href;
const diff = fileURLToPath(new URL('../../../skills/engineering/axis-review/scripts/review-diff.sh', import.meta.url));
const reviewers = fileURLToPath(new URL('../../../skills/productivity/swarm-mind/scripts/reviewers.sh', import.meta.url));

function fixture(t: TestContext) {
  const f = agentFixture(t);
  const worker = 'w-change';
  const task = f.create(worker);
  const term = f.terminal(worker, task, { argv: ['claude'], status: { state: 'idle', app: 'claude' } });
  f.save(term);
  f.bd(['comments', 'add', f.epic, '--actor', actor, 'event=mode flags=--watch max=none']);
  const base = f.git(f.wt, 'rev-parse', 'HEAD');
  f.bd(['update', task, '--set-metadata', `base=main@${base}`]);
  writeFileSync(join(f.wt, 'change.md'), 'change\n');
  f.git(f.wt, 'add', 'change.md');
  f.git(f.wt, 'commit', '-qm', 'change');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  // The Nix check copies only the orch tree. Use the actual packaged helpers when the checkout has them.
  const diffFixture = join(f.bin, 'review-diff.sh');
  writeFileSync(diffFixture, `#!${process.execPath}
const [cwd, flag, ref, headOption, head, outOption, out] = process.argv.slice(2);
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
assert.equal(headOption, '--head'); assert.equal(outOption, '--out'); assert.ok(out);
const git = (...args) => execFileSync('git', args, {cwd, encoding:'utf8'}).trim();
assert.equal(git('rev-parse', 'HEAD'), head, 'helper must see the pinned checkout HEAD');
const from = flag === '--base' ? git('merge-base', ref, head) : git('rev-parse', ref);
if (flag === '--last-reviewed') git('merge-base', '--is-ancestor', from, head);
assert.notEqual(git('diff', '--name-only', from, head), '');
console.log(JSON.stringify({ from, head, range: from+'..'+head, mode: flag === '--base' ? 'full' : 'incremental', size: {level:'low'} }));
`, { mode: 0o755 });
  const modelFixture = join(f.bin, 'reviewers.sh');
  writeFileSync(modelFixture, `#!${process.execPath}
require('node:assert/strict').deepEqual(process.argv.slice(2), ['--not', 'claude', '--refresh']);
console.log('codex gpt\\npi any');
`, { mode: 0o755 });
  const home = join(f.dir, 'home');
  const env = { HOME: home, PATH: `${f.bin}${delimiter}${process.env['PATH'] ?? ''}`, TMPDIR: f.dir,
    BEADS_DIR: join(f.dir, '.beads'), BEADS_DOLT_AUTO_COMMIT: 'off', HC_TERMINAL_ID: caller, ORCH_EPIC: f.epic,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_RUNTIME_DIR: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    ORCH_STATE_DIR: join(f.dir, 'state'), ORCH_REVIEW_DIFF: existsSync(diff) ? diff : diffFixture,
    ORCH_REVIEWERS: existsSync(reviewers) ? reviewers : modelFixture };
  assert.ok(isTerminalId(term.address));
  const request: ReviewRequest = { gen: 1, round: 1, worker: term.address, head, range: { kind: 'full', base } };
  const invoke = (expression: string, input: object, extra: NodeJS.ProcessEnv = {}) => {
    const out = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { listReviews, reconcileReview, finishReview } from ${JSON.stringify(review)};
      import { show } from ${JSON.stringify(intake)};
      import { CommandError } from ${JSON.stringify(exec)};
      const [epic, owner, bead, raw] = process.argv.slice(1);
      try {
        const ctx = { epic, owner, task: await show(bead) };
        const input = JSON.parse(raw);
        console.log(JSON.stringify(await ${expression}));
      } catch (error) { if (!(error instanceof CommandError)) throw error; console.error(error.message); process.exitCode = error.code; }
    `, f.epic, caller, task, JSON.stringify(input)], { cwd: f.dir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000 });
    assert.ifError(out.error);
    return out;
  };
  const start = (input = request, extra?: NodeJS.ProcessEnv) => invoke('reconcileReview(ctx, input)', input, extra);
  const statuses = (): readonly ReviewStatus[] => {
    const out = invoke('listReviews(ctx)', {});
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  const finish = (status: ReviewStatus, handoff: object) => invoke('finishReview(ctx, input.status, input.handoff)', { status, handoff });
  const report = (id: string, author: string, kind: string, sha = head) =>
    f.bd(['comments', 'add', id, '--actor', author, `event=report kind=${kind} head=${sha}`]);
  return { f, worker, term, request, task, base, head, start, statuses, finish, report };
}

test('reconciles an interrupted launch, verifies assigned reports, and safely reuses the reviewer for a fallback round', (t) => {
  const { f, worker, term, request, task, base, start, statuses, finish, report } = fixture(t);
  const stale = start({ ...request, head: base });
  assert.equal(stale.status, 2, stale.stderr);
  assert.match(stale.stderr, /does not match HEAD/);
  assert.deepEqual(statuses(), []);

  const failed = start(request, { AGENT_FAULT: 'after-launch' });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /lost launch response/);
  const [pending] = statuses();
  assert.equal(pending?.kind, 'preparing');
  const recovered = start();
  assert.equal(recovered.status, 0, recovered.stderr);
  const [running] = statuses();
  assert.equal(running?.kind, 'running');
  assert.equal(running.bead, pending?.bead);
  assert.equal(f.calls('run').length, 1);
  assert.equal(f.metadata(running.bead)['model'], 'gpt');
  assert.equal(Number(f.metadata(task)['review_round']), 1);
  assert.equal(start().status, 0);
  assert.equal(f.calls('run').length, 1);

  report(running.bead, worker, 'done');
  report(running.bead, running.assignee, 'done', base);
  assert.equal(statuses()[0]?.kind, 'running');
  report(running.bead, running.assignee, 'blocked');
  const [blocked] = statuses();
  assert.equal(blocked?.kind, 'blocked');
  assert.equal(finish(blocked, { kind: 'no-relay' }).status, 2);

  f.bd(['update', running.bead, '--actor', running.assignee, '--notes', '## Plan\nInspect scope\n\n## Findings\n- src.ts:3 has missing evidence.']);
  report(running.bead, running.assignee, 'done');
  const [done] = statuses();
  assert.equal(done?.kind, 'done');
  assert.equal(done.facts.findings[0]?.evidence, '- src.ts:3 has missing evidence.');
  assert.equal(finish(done, { kind: 'worker-send', op: 'relay-local' }).status, 2);
  f.run(['send', worker, task, '--op', 'relay-local', '--text-file', f.input(`Findings on ${running.bead}`)]);
  const closed = finish(done, { kind: 'worker-send', op: 'relay-local' });
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(statuses()[0]?.closed, true);

  const reviewer = f.state().find((candidate) => candidate.name === running.assignee);
  assert.ok(reviewer);
  f.save(term, { ...reviewer, status: { state: 'idle' } });
  const fallbackPr = 'https://github.com/example/repo/pull/42';
  const fallback = start({ ...request, range: { kind: 'incremental', base }, fallbackPr });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(start({ ...request, range: { kind: 'incremental', base }, fallbackPr }).status, 0);
  const [, next] = statuses();
  assert.equal(next?.kind, 'running');
  assert.equal(next.fallbackPr, fallbackPr);
  assert.equal(next.serial, 2);
  assert.equal(next.terminal, running.terminal);
  assert.equal(f.calls('run').length, 1);
  assert.equal(f.calls('send').filter(([, , address]) => address === next.terminal).length, 1);

  report(next.bead, next.assignee, 'done');
  const [, final] = statuses();
  assert.equal(final?.kind, 'done');
  const reaped = finish(final, { kind: 'no-relay', reap: true });
  assert.equal(reaped.status, 0, reaped.stderr);
  assert.equal(finish(final, { kind: 'no-relay', reap: true }).status, 0);
  assert.equal(f.calls('rm').filter(([, , address]) => address === next.terminal).length, 1);
});

test('reviews an external PR in a pinned checkout, falls back from unrelated ancestry, and preserves dirty scratch data', (t) => {
  const { f, term, request, base, head, start, statuses, finish, report } = fixture(t);
  const remote = join(f.dir, 'remote');
  f.git(f.dir, 'clone', '--quiet', f.repo, remote);
  f.git(remote, 'switch', '--detach', base);
  writeFileSync(join(remote, 'external.md'), 'external PR\n');
  f.git(remote, 'add', 'external.md');
  f.git(remote, 'commit', '-qm', 'external changes');
  const external = f.git(remote, 'rev-parse', 'HEAD');
  f.git(remote, 'update-ref', 'refs/pull/43/head', external);
  f.git(f.repo, 'remote', 'add', 'origin', remote);
  const workerFile = join(f.wt, 'change.md');
  writeFileSync(workerFile, 'worker edits\n');
  f.save(term);
  const pin = { ...request, head: external, range: { kind: 'incremental', base: head } as const,
    reviewPr: 'https://github.com/example/repo/pull/43' };

  const started = start(pin);
  assert.equal(started.status, 0, started.stderr);
  const [running] = statuses();
  assert.equal(running?.kind, 'running');
  assert.equal(running.facts.base, base);
  const terminal = f.state().find(({ address }) => address === running.terminal);
  assert.ok(terminal);
  assert.notEqual(terminal.cwd, f.wt);
  assert.equal(f.git(terminal.cwd, 'rev-parse', 'HEAD'), external);
  assert.equal(f.git(f.wt, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(workerFile, 'utf8'), 'worker edits\n');
  assert.equal(start(pin).status, 0);
  assert.equal(f.calls('run').length, 1);

  const dirty = join(terminal.cwd, 'reviewer-notes');
  writeFileSync(join(f.repo, '.git', 'info', 'exclude'), 'reviewer-notes\n');
  writeFileSync(dirty, 'keep me\n');
  assert.equal(f.git(terminal.cwd, 'status', '--porcelain'), '', 'normal worktree removal would discard this ignored file');
  report(running.bead, running.assignee, 'done', external);
  const [done] = statuses();
  assert.equal(done?.kind, 'done');
  const refused = finish(done, { kind: 'no-relay' });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /review checkout contains changes or untracked files/);
  assert.equal(readFileSync(dirty, 'utf8'), 'keep me\n');
  assert.equal(statuses()[0]?.closed, false);
  unlinkSync(dirty);
  const closed = finish(done, { kind: 'no-relay' });
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(existsSync(terminal.cwd), false);
  assert.equal(f.git(f.repo, 'worktree', 'list', '--porcelain').includes(terminal.cwd), false);
  assert.equal(f.state().some(({ address }) => address === running.terminal), false);
  assert.equal(f.git(f.wt, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(workerFile, 'utf8'), 'worker edits\n');
});
