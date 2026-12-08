import assert from 'node:assert/strict';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentFixture, caller } from '../fixtures/agent.ts';

const reviewDiff = fileURLToPath(new URL('../../../skills/engineering/axis-review/scripts/review-diff.sh', import.meta.url));

function setup(t: TestContext) {
  const f = agentFixture(t);
  const diff = join(f.dir, 'review-diff');
  writeFileSync(diff, `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const [worktree] = process.argv.slice(2), arg = (k) => process.argv[process.argv.indexOf(k) + 1];
const from = execFileSync('git', ['-C', worktree, 'rev-parse', arg('--base')], { encoding: 'utf8' }).trim();
console.log(JSON.stringify({ from, head: arg('--head'), mode: 'full', range: from + '..' + arg('--head'), size: { level: 'low', files: 1 } }));
`, { mode: 0o755 });
  const env = { ORCH_REVIEW_DIFF: diff };
  const task = f.create('w-topic');
  f.bd(['update', task, '--set-metadata', `base=main@${f.git(f.repo, 'rev-parse', 'main')}`]);
  writeFileSync(join(f.wt, 'change.txt'), 'worker change\n');
  f.git(f.wt, 'add', 'change.txt');
  f.git(f.wt, 'commit', '-qm', 'worker change');
  const worker = f.terminal('w-topic', task, { status: { state: 'idle', app: 'claude-code' } });
  f.save(worker);
  const root = join(realpathSync(join(f.dir, 'home')), '.herdr', 'worktrees', 'repo');
  const show = (id: string) => JSON.parse(f.bd(['show', id, '--json']))[0];
  const start = (flags: readonly string[] = [], status = 0) => f.run(['reviewer', 'start', '--task', task, ...flags], env, status);
  return { ...f, env, task, worker, root, show, start };
}

test('reviewer start pins a detached checkout, picks another family and launches a parentless review', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const worktree = join(f.root, 'r-codex-topic-1');
  assert.deepEqual(out, { review: out.review, name: 'r-codex-topic-1', address: out.address, worktree, head, kind: 'codex', family: 'gpt' });
  const bead = f.show(out.review);
  assert.equal(bead.parent, undefined);
  assert.deepEqual([bead.status, bead.assignee, bead.metadata.session, bead.metadata.review_task, bead.metadata.review_head], ['in_progress', out.name, caller, f.task, head]);
  assert.deepEqual([bead.metadata.review_base_ref, bead.metadata.review_from], ['main', f.git(f.repo, 'rev-parse', 'main')]);
  assert.match(bead.design, /\$skill:axis-review/);
  assert.equal(f.git(worktree, 'rev-parse', 'HEAD'), head);
  assert.equal(f.git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.equal(f.git(f.wt, 'symbolic-ref', '--short', 'HEAD'), 'feature');
  const child = f.state().find(({ address }) => address === out.address);
  assert.deepEqual([child?.labels['orch'], child?.labels['orch-context'], child?.cwd], [caller, 'orch:worker', worktree]);
  assert.ok(child?.argv.includes(`ORCH_BEAD=${out.review}`) && child.argv.includes('--no-daemon'));
});

test('reviewer start --task resolves bare HEAD from the source checkout', t => {
  const f = setup(t);
  const original = f.git(f.repo, 'rev-parse', 'HEAD');
  f.bd(['update', f.task, '--set-metadata', 'base=HEAD']);

  const { review } = JSON.parse(f.run(['reviewer', 'start', '--task', f.task], { ORCH_REVIEW_DIFF: reviewDiff }).stdout);
  const bead = f.show(review);
  assert.deepEqual([bead.metadata.review_base_ref, bead.metadata.review_from], ['HEAD', original]);
});

test('reviewer start --task keeps the HEAD@sha pin after source HEAD moves', t => {
  const f = setup(t);
  const original = f.git(f.repo, 'rev-parse', 'HEAD');
  f.bd(['update', f.task, '--set-metadata', `base=HEAD@${original}`]);
  f.git(f.repo, 'checkout', '-q', '--detach', 'feature');

  const { review } = JSON.parse(f.run(['reviewer', 'start', '--task', f.task], { ORCH_REVIEW_DIFF: reviewDiff }).stdout);
  const bead = f.show(review);
  assert.deepEqual([bead.metadata.review_base_ref, bead.metadata.review_from], ['HEAD', original]);
});

test('reviewer launch exit 127 removes the dead terminal and releases the failed review claim', t => {
  const f = setup(t);
  const out = f.run(['reviewer', 'start', '--task', f.task], { ...f.env, AGENT_FAULT: 'missing-program' }, 7);
  assert.equal(out.stderr.trim(), 'not_installed: codex (r-codex-topic-1)');
  assert.deepEqual(f.state().map(({ address }) => address), [caller, f.worker.address]);
  const [failed] = JSON.parse(f.bd(['list', '--all', '--metadata-field', 'review_agent=r-codex-topic-1', '--json']));
  assert.equal(failed?.status, 'closed');
  assert.ok(!failed.assignee);
});

test('reviewer start refuses the author model family', t => {
  const f = setup(t);
  assert.match(f.start(['--kind', 'claude'], 1).stderr, /same_family/);
  assert.match(f.start(['--kind', 'pi', '--model', 'anthropic/claude-x'], 1).stderr, /same_family/);
  assert.equal(f.calls('run').length, 0);
  assert.ok(!existsSync(f.root) || !existsSync(join(f.root, 'r-claude-topic-1')));
});

test('reviewer starts Pi with native model override and delivers the brief after verification', t => {
  const f = setup(t);
  const out = JSON.parse(f.start(['--kind', 'pi', '--model', 'openai/gpt-6']).stdout);
  assert.equal(out.family, 'gpt');
  const launched = f.state().find(({ address }) => address === out.address);
  assert.deepEqual(launched?.argv.slice(-3), ['pi', '--model', 'openai/gpt-6']);
  assert.equal(f.show(out.review).metadata.model_verified, true);
  assert.equal(f.calls('interrupt').length, 0);
  assert.match(f.calls('send').at(-1)?.at(-1) ?? '', new RegExp(out.review));
});

test('reviewer keeps an eligible Pi default without passing a prompt or model flag', t => {
  const f = setup(t);
  const out = JSON.parse(f.start(['--kind', 'pi']).stdout);
  assert.equal(out.family, 'gpt');
  assert.equal(f.calls('run')[0]?.at(-1), 'pi');
  assert.equal(f.calls('send')[0]?.[2], out.address);
});

test('reviewer replaces an excluded Pi default without briefing it', t => {
  const f = setup(t);
  const out = JSON.parse(f.run(['reviewer', 'start', '--task', f.task, '--kind', 'pi'], { ...f.env, AGENT_PI_DEFAULT: 'anthropic/claude-x' }).stdout);
  assert.equal(f.calls('run').length, 2);
  assert.equal(f.calls('send').length, 1);
  assert.equal(f.calls('send')[0]?.[2], out.address);
  assert.equal(f.state().find(({ address }) => address === out.address)?.labels['model'], 'openai/gpt-6');
});

test('reviewer refuses Copilot before provisioning because its model label is unverified', t => {
  const f = setup(t);
  assert.match(f.start(['--kind', 'copilot'], 1).stderr, /model_unverified/);
  assert.equal(f.calls('run').length, 0);
  assert.equal(f.bd(['list', '--all', '--metadata-field', `session=${caller}`, '--json']).includes('review_head'), false);
});

test('reviewer start --target works standalone with no session epic', t => {
  const f = setup(t);
  f.bd(['close', f.epic, '--force']);
  const head = f.git(f.repo, 'rev-parse', 'HEAD');
  const out = JSON.parse(f.runIn(f.repo, ['reviewer', 'start', '--target', head, '--brief-file', f.input('Review the plan in docs/plan.md.'), '--not', 'claude'], { ...f.env, ORCH_EPIC: '' }).stdout);
  const bead = f.show(out.review);
  assert.equal(bead.parent, undefined);
  assert.equal(bead.metadata.session, caller);
  assert.equal(bead.metadata.review_task, undefined);
  assert.equal(bead.metadata.review_base_ref, undefined);
  assert.match(bead.design, /^Review the plan in docs\/plan\.md\./);
  assert.match(out.name, /^r-codex-t-decisions-1$/);
});

function scopedSetup(t: TestContext) {
  const f = setup(t);
  f.bd(['close', f.task, '--actor', 'w-topic']);
  f.bd(['update', f.epic, '--set-metadata', 'scoped=true']);
  const startReview = (fault?: string, exit = 0) => f.runIn(f.repo, ['reviewer', 'start', '--target', f.git(f.repo, 'rev-parse', 'main'),
    '--brief-file', f.input('Review the plan.'), '--not', 'claude'], { ...f.env, ...(fault ? { AGENT_FAULT: fault } : {}) }, exit);
  return { ...f, startReview };
}

test('the last scoped review closes its epic and clears the orchestration context', t => {
  const f = scopedSetup(t);
  const one = JSON.parse(f.startReview().stdout), two = JSON.parse(f.startReview().stdout);
  assert.equal(f.show(one.review).metadata.scoped_epic, f.epic);
  assert.equal(f.show(two.review).parent, undefined);
  f.run(['reviewer', 'close', one.review]);
  assert.equal(f.show(f.epic).status, 'open');
  f.run(['reviewer', 'close', two.review]);
  assert.equal(f.show(f.epic).status, 'closed');
  assert.equal(f.state().find(({ address }) => address === caller)?.labels['orch-context'], '');
});

test('confirmed missing reviewer program rolls back an otherwise empty scoped epic', t => {
  const f = scopedSetup(t);
  f.startReview('missing-program', 7);
  assert.equal(f.show(f.epic).status, 'closed');
});

test('uncertain reviewer launch preserves its scoped epic', t => {
  const f = scopedSetup(t);
  f.startReview('after-launch', 3);
  assert.equal(f.show(f.epic).status, 'open');
});

test('reviewer start records the declared base and range for a standalone target', t => {
  const f = setup(t);
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const out = JSON.parse(f.runIn(f.repo, ['reviewer', 'start', '--target', head, '--brief-file', f.input('Review the change.'), '--base', 'main', '--not', 'claude'], f.env).stdout);
  const bead = f.show(out.review);
  assert.deepEqual([bead.metadata.review_base_ref, bead.metadata.review_from], ['main', f.git(f.repo, 'rev-parse', 'main')]);
});

test('reviewer round refuses a target that does not descend from the reviewed head', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'unrelated');
  assert.match(f.run(['reviewer', 'round', out.review, '--target', 'main'], f.env, 1).stderr, /not_ancestor/);
  assert.equal(f.show(out.review).status, 'in_progress');
});

test('reviewer round closes the old bead, claims the next and sends the incremental scope to the same session', t => {
  const f = setup(t);
  const first = JSON.parse(f.start().stdout);
  f.bd(['update', first.review, '--set-metadata', 'model_verified=true']);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const next = JSON.parse(f.run(['reviewer', 'round', first.review, '--target', head], f.env).stdout);
  assert.deepEqual([next.address, next.from, next.head], [first.address, first.head, head]);
  assert.equal(f.show(first.review).status, 'closed');
  const bead = f.show(next.review);
  assert.deepEqual([bead.status, bead.assignee, bead.metadata.review_head, bead.metadata.review_from], ['in_progress', first.name, head, first.head]);
  assert.equal(bead.metadata.model_verified, false);
  assert.equal(f.git(first.worktree, 'rev-parse', 'HEAD'), head);
  assert.match(f.history(next.review)[0]?.text ?? '', new RegExp(`^event=re-instructed agent=${first.name} .*last-reviewed=${first.head}\\n\\nReview scope for this round .*: ${first.head}\\.\\.${head}`));
  assert.match(f.calls('send').at(-1)?.at(-1) ?? '', new RegExp(next.review));
});

test('reviewer round rejects a resumed Pi profile in the excluded family and verifies a fresh launch', t => {
  const f = setup(t);
  const first = JSON.parse(f.start(['--kind', 'pi']).stdout);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished', labels: { ...launched.labels, resume: 'pi --session review-session' } });
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  f.interposeBd(`
if (args[0] === 'update' && args.includes('model_verified=true')) {
  const [round] = JSON.parse(bd('show', args[1], '--json'));
  require('node:assert/strict').equal(round.metadata.model_verified, false);
}
process.stdout.write(bd(...args));`);

  const next = JSON.parse(f.run(['reviewer', 'round', first.review, '--target', head], { ...f.env, AGENT_PI_DEFAULT: 'anthropic/claude-x' }).stdout);
  assert.deepEqual(f.calls('run').slice(1).map(call => call.slice(-3)), [
    ['pi', '--session', 'review-session'], ['pi', '--model', launched.labels['model']],
  ]);
  const rejected = f.calls('kill').at(-1)?.[2];
  assert.ok(rejected && rejected !== next.address);
  assert.ok(!f.state().some(({ address }) => address === rejected));
  assert.deepEqual(f.calls('send').slice(1).map(call => call[2]), [next.address]);
  const bead = f.show(next.review);
  assert.deepEqual([bead.metadata.model_verified, bead.metadata.model_id], [true, launched.labels['model']]);
});

test('reviewer findings require the assigned actor\'s done report at the round head', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  const notes = '## Findings\n- the cache key ignores locale';
  f.bd(['update', out.review, '--notes', notes]);
  assert.equal(f.run(['reviewer', 'findings', out.review], {}, 6).stderr.trim(), `pending: ${out.name} has not reported at ${out.head} on ${out.review}`);
  f.bd(['comments', 'add', out.review, `event=report kind=done head=${out.head}`, '--actor', 'w-topic']);
  f.bd(['comments', 'add', out.review, 'event=report kind=done head=abcdef1', '--actor', out.name]);
  assert.match(f.run(['reviewer', 'findings', out.review], {}, 6).stderr, /^pending:/);
  f.bd(['comments', 'add', out.review, `event=report kind=done head=${out.head.slice(0, 12)}`, '--actor', out.name]);
  assert.equal(f.run(['reviewer', 'findings', out.review]).stdout, notes);
});

test('reviewer findings refuse a finished reviewer with no done report', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  const launched = f.state().find(({ address }) => address === out.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished' });
  assert.match(f.run(['reviewer', 'findings', out.review], {}, 1).stderr, /^review_incomplete:/);
});

test('reviewer close removes only its terminal and detached checkout, never the worker checkout or branch', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  f.run(['reviewer', 'close', out.review]);
  assert.equal(f.show(out.review).status, 'closed');
  assert.ok(!existsSync(out.worktree));
  assert.deepEqual(f.state().map(({ address }) => address), [caller, f.worker.address]);
  assert.ok(existsSync(f.wt));
  assert.ok(f.git(f.repo, 'rev-parse', '--verify', 'refs/heads/feature'));
  assert.match(f.history(out.review).at(-1)?.text ?? '', /^event=reaped stopped=browser,reviewer,worktree$/);
});

test('reviewer round and close refuse a review bead that points at a worker checkout', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  f.bd(['update', out.review, '--set-metadata', `worktree=${f.wt}`]);
  assert.match(f.run(['reviewer', 'close', out.review], {}, 1).stderr, /shared_checkout/);
  assert.match(f.run(['reviewer', 'round', out.review, '--target', 'HEAD'], f.env, 1).stderr, /shared_checkout/);
  assert.ok(existsSync(f.wt));
  assert.equal(f.git(f.wt, 'symbolic-ref', '--short', 'HEAD'), 'feature');
  assert.equal(f.show(out.review).status, 'in_progress');
});

function reportDone(f: ReturnType<typeof setup>, out: { readonly review: string; readonly name: string; readonly head: string }, body = '') {
  const report = `event=report kind=done head=${out.head}\n\n${body}`;
  f.bd(['comments', 'add', out.review, '--file', f.input(report), '--actor', out.name]);
}

test('reviewer findings return all seven blockers across headings verbatim', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  const notes = [
    '## Findings', '## Code Review Summary', '',
    '### Correctness', '- B1 [BLOCKER] stale cache', '- B2 [BLOCKER] duplicate writes', '- B3 [BLOCKER] missing rollback', '',
    '### Compatibility', '- B4 [BLOCKER] drops existing values', '- B5 [BLOCKER] rejects empty input', '',
    '## Coverage', '- B6 [BLOCKER] no timeout case', '- B7 [BLOCKER] no restart case', '',
  ].join('\n');
  f.bd(['update', out.review, '--notes', notes]);
  reportDone(f, out, 'The full findings are in the notes.');
  assert.equal(f.run(['reviewer', 'findings', out.review]).stdout, notes);
});

test('reviewer findings use the done report body verbatim when notes are blank', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  f.bd(['update', out.review, '--notes', ' \n ']);
  const body = '## Summary\n\n- Fix duplicate records.\n  Follow-up detail.';
  reportDone(f, out, body);
  assert.equal(f.run(['reviewer', 'findings', out.review]).stdout, body);
});

test('reviewer findings refuse when both notes and the done report body are empty', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  reportDone(f, out);
  const result = f.run(['reviewer', 'findings', out.review], {}, 1);
  assert.match(result.stderr, /^review_incomplete:/);
  assert.equal(result.stdout, '');
});

test('reviewer findings require positive verification on each any-family review bead', t => {
  const f = setup(t);
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  for (const kind of ['pi', 'copilot']) {
    const name = `r-${kind}-topic-1`;
    const metadata = { session: caller, review_head: head, repo: f.repo, worktree: join(f.root, name), reviewer: kind, review_agent: name };
    const review = f.bd(['create', 'Synthetic review', '--silent', '--metadata', JSON.stringify(metadata)]);
    f.bd(['update', review, '--claim', '--actor', name, '--notes', 'Verified review notes.']);
    reportDone(f, { review, name, head });
    const args = ['reviewer', 'findings', review];
    assert.match(f.run(args, {}, 1).stderr, /^model_unverified:/);
    f.bd(['update', review, '--set-metadata', 'model_verified=false']);
    assert.match(f.run(args, {}, 1).stderr, /^model_unverified:/);
    f.bd(['update', review, '--set-metadata', 'model_verified=true']);
    assert.equal(f.run(args).stdout, 'Verified review notes.');
  }
});

function secondRound(f: ReturnType<typeof setup>, rewrite: boolean, status = 0) {
  const first = JSON.parse(f.start().stdout);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });
  if (rewrite) f.git(f.wt, 'commit', '--amend', '--allow-empty', '-qm', 'rebased change');
  else f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  return { first, head, result: f.run(['reviewer', 'round', first.review, '--target', head], f.env, status) };
}

test('reviewer round designs carry exactly one pinned range and one report footer', t => {
  const f = setup(t);
  const { first, head, result } = secondRound(f, false);
  const next = JSON.parse(result.stdout);
  const design: string = f.show(next.review).design;
  assert.equal(design.match(/Pinned range/g)?.length, 1);
  assert.equal(design.match(/Report done at/g)?.length, 1);
  assert.match(design, new RegExp(`${first.head}\\.\\.${head}`));
  assert.match(design, new RegExp(`Report done at ${head}`));
  assert.match(f.show(first.review).design, /bd show .* --json \| jq/);
});

test('reviewer round --repin uses the moved remote base after a rebase without updating local refs', t => {
  const f = setup(t);
  const upstream = join(f.dir, 'upstream');
  f.git(f.repo, 'clone', '-q', f.repo, upstream);
  f.git(f.repo, 'remote', 'add', 'origin', upstream);
  f.git(f.repo, 'fetch', '-q', 'origin');
  const original = f.git(f.repo, 'rev-parse', 'main');
  f.bd(['update', f.task, '--set-metadata', `base=origin/main@${original}`]);
  const first = JSON.parse(f.start().stdout);
  assert.equal(f.show(first.review).metadata.review_from, original);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });

  f.git(upstream, 'commit', '--allow-empty', '-qm', 'new upstream base');
  const moved = f.git(upstream, 'rev-parse', 'HEAD');
  f.git(f.wt, 'fetch', '-q', '--no-write-fetch-head', '--refmap=', 'origin', 'main');
  f.git(f.wt, 'rebase', '--keep-empty', moved);
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const next = JSON.parse(f.run(['reviewer', 'round', first.review, '--target', head, '--repin'], f.env).stdout);
  const bead = f.show(next.review);
  assert.deepEqual([bead.metadata.round, bead.metadata.review_head, bead.metadata.review_from, bead.metadata.review_base_ref], [2, head, moved, 'origin/main']);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), original);
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/main'), original);
});

test('reviewer round --repin --base HEAD resolves the base from the source checkout', t => {
  const f = setup(t);
  const first = JSON.parse(f.start().stdout);
  const original = f.git(f.repo, 'rev-parse', 'main');
  f.bd(['update', first.review, '--unset-metadata', 'review_base_ref', '--set-metadata', `review_base=${first.head}`]);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  const args = ['reviewer', 'round', first.review, '--target', head, '--repin'];
  assert.match(f.run(args, f.env, 1).stderr, /no review base ref/);
  assert.match(f.run([...args, '--base', 'missing-base'], f.env, 1).stderr, /not a commit: missing-base/);
  assert.equal(f.show(first.review).status, 'in_progress');
  const next = JSON.parse(f.run([...args, '--base', 'HEAD'], f.env).stdout);
  assert.deepEqual([f.show(next.review).metadata.review_from, f.show(next.review).metadata.review_base_ref], [original, 'HEAD']);
  const live = f.state().find(({ address }) => address === next.address);
  assert.ok(live);
  f.save(f.worker, { ...live, status: { state: 'idle', app: 'codex' } });
  f.git(f.repo, 'checkout', '-q', '--detach', first.head);
  const moved = JSON.parse(f.run(['reviewer', 'round', next.review, '--target', head, '--repin'], f.env).stdout);
  assert.equal(f.show(moved.review).metadata.review_from, first.head);
});

test('reviewer round without --repin names it when the head was rewritten', t => {
  const f = setup(t);
  const { first, result } = secondRound(f, true, 1);
  assert.match(result.stderr, /not_ancestor.*--repin/);
  assert.equal(f.show(first.review).status, 'in_progress');
});

test('reviewer start skips agy in auto-selection and refuses explicit --kind agy when another agy process is live', t => {
  const f = setup(t);
  // Fleet agy live: auto-pick skips agy and falls through to codex; explicit --kind agy refuses before provisioning/claim.
  const agyTerm = f.terminal('agy-live', '', { address: 't-agy', status: { state: 'working', app: 'agy' }, argv: ['agy'] });
  f.save(f.worker, agyTerm);
  const refused = f.run(['reviewer', 'start', '--task', f.task, '--kind', 'agy'], f.env, 1);
  assert.match(refused.stderr, /shared_app_data/);
  assert.equal(f.calls('run').length, 0);
  assert.ok(!existsSync(join(f.root, 'r-agy-topic-1')));
  const fallback = JSON.parse(f.run(['reviewer', 'start', '--task', f.task, '--visual'], f.env).stdout);
  assert.equal(fallback.kind, 'codex');

  // Outside-Herdr host agy detected via pgrep also refuses explicit --kind agy before provisioning.
  f.save(f.worker);
  const hostRefused = f.run(['reviewer', 'start', '--task', f.task, '--kind', 'agy'], { ...f.env, AGENT_PGREP_AGY: '1' }, 1);
  assert.match(hostRefused.stderr, /shared_app_data/);
  assert.ok(!existsSync(join(f.root, 'r-agy-topic-1')));
});

test('a guarded cross-verb launch permits only one agy without claiming the loser', async t => {
  const f = setup(t);
  f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
  const task = f.bd(['create', 'Unclaimed task', '--silent', '--parent', f.epic, '--metadata', '{"key":"another"}']);
  const env = { ...f.env, AGENT_FIXTURE_DIR: f.dir, ORCH_EPIC: f.epic };
  const [worker, reviewer] = await Promise.all([
    f.concurrent(['worker', 'start', task, '--base', 'main', '--kind', 'agy'], env),
    f.concurrent(['reviewer', 'start', '--task', f.task, '--kind', 'agy'], env),
  ]);
  assert.deepEqual([worker, reviewer].toSorted(), [0, 1]);
  assert.equal(f.calls('run').length, 1);
  const reviews = JSON.parse(f.bd(['list', '--metadata-field', `review_task=${f.task}`, '--json']));
  assert.equal(reviews.length, reviewer === 0 ? 1 : 0);
  assert.equal(f.show(task).status, worker === 0 ? 'in_progress' : 'open');
});

test('agy probe failure refuses launch before provisioning', t => {
  const f = setup(t);
  assert.match(f.run(['reviewer', 'start', '--task', f.task, '--kind', 'agy'], { ...f.env, AGENT_PGREP_AGY: 'error' }, 1).stderr, /agy_probe_failed/);
  assert.equal(f.calls('run').length, 0);
});

test('reviewer start prepares matching .envrc and removes detached worktree on direnv refusal before claiming', t => {
  const f = setup(t);
  writeFileSync(join(f.repo, '.envrc'), 'use flake\n');
  f.git(f.repo, 'add', '.envrc');
  f.git(f.repo, 'commit', '-qm', 'add envrc');
  writeFileSync(join(f.wt, '.envrc'), 'use flake\n');
  f.git(f.wt, 'add', '.envrc');
  f.git(f.wt, 'commit', '-qm', 'worker matching envrc');
  const direnvLog = join(f.dir, 'direnv.log');
  writeFileSync(join(f.bin, 'direnv'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(direnvLog)}, JSON.stringify([process.cwd(), ...args]) + '\\n');
if (args[0] === 'status') {
  const allowed = process.cwd() === ${JSON.stringify(realpathSync(f.repo))} ? 0 : 1;
  console.log(JSON.stringify({ state: { foundRC: { path: join(process.cwd(), '.envrc'), allowed } } }));
}
`, { mode: 0o755 });
  const ok = JSON.parse(f.start().stdout);
  assert.match(existsSync(direnvLog) ? f.git(ok.worktree, 'rev-parse', '--abbrev-ref', 'HEAD') : '', /^HEAD$/);

  // Modified .envrc in the worker branch must refuse and remove the newly created detached worktree before creating a bead.
  writeFileSync(join(f.wt, '.envrc'), 'use flake # modified\n');
  f.git(f.wt, 'add', '.envrc');
  f.git(f.wt, 'commit', '-qm', 'modify envrc');
  const denied = f.start([], 1);
  assert.match(denied.stderr, /direnv approval required/);
  assert.ok(!existsSync(join(f.root, 'r-codex-topic-2')));
  const reviews = JSON.parse(f.bd(['list', '--all', '--metadata-field', 'review_agent=r-codex-topic-2', '--json']));
  assert.equal(reviews.length, 0);
});

test('missing Pi model label stops cleanly, rolls back scoped epic and exits 1', t => {
  const f = scopedSetup(t);
  const clock = join(f.dir, 'fast-clock.mjs');
  writeFileSync(clock, "import timers from 'node:timers/promises';import {syncBuiltinESMExports} from 'node:module';timers.setTimeout=async()=>{};syncBuiltinESMExports();");
  const out = f.runIn(
    f.repo,
    ['reviewer', 'start', '--target', f.git(f.repo, 'rev-parse', 'main'), '--brief-file', f.input('Review.'), '--kind', 'pi', '--not', 'claude'],
    { ...f.env, AGENT_FAULT: 'no-model-label', NODE_OPTIONS: `--import=${clock}` },
    1,
  );
  assert.match(out.stderr, /model_unverified/);
  assert.equal(f.show(f.epic).status, 'closed');
  assert.equal(f.state().find(({ address }) => address === caller)?.labels['orch-context'], '');
  assert.equal(f.state().some(({ name }) => name.startsWith('r-pi-')), false);
  assert.equal(existsSync(join(f.root, `r-pi-${caller}-1`)), false);
});

test('concurrent reviewer close and session off serialize cleanly on the session lock', async t => {
  const f = scopedSetup(t);
  const started = JSON.parse(f.startReview().stdout);
  const env = { ...f.env, ORCH_EPIC: f.epic };
  const [closeCode, offCode] = await Promise.all([
    f.concurrent(['reviewer', 'close', started.review], env),
    f.concurrent(['session', 'off'], env),
  ]);
  assert.deepEqual([closeCode, offCode], [0, 0]);
  assert.equal(f.show(started.review).status, 'closed');
  assert.equal(f.show(f.epic).status, 'closed');
  assert.equal(f.state().find(({ address }) => address === caller)?.labels['orch-context'], '');
});

test('failed reviewer round rolls back round bead and closes empty scoped epic', t => {
  const f = scopedSetup(t);
  const first = JSON.parse(f.startReview().stdout);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, state: 'finished', labels: { ...launched.labels, resume: '' } });
  const out = f.run(['reviewer', 'round', first.review, '--target', first.head], { ...f.env, AGENT_FAULT: 'missing-program' }, 7);
  assert.match(out.stderr, /not_installed/);
  assert.equal(f.show(f.epic).status, 'closed');
});
