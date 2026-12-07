import assert from 'node:assert/strict';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { agentFixture, caller } from '../fixtures/agent.ts';

function setup(t: TestContext) {
  const f = agentFixture(t);
  const chain = join(f.dir, 'reviewers'), diff = join(f.dir, 'review-diff');
  // swarm-mind's chain order and family table, minus the excluded family.
  writeFileSync(chain, `#!${process.execPath}
const not = process.argv[process.argv.indexOf('--not') + 1];
for (const line of ['claude claude', 'codex gpt', 'pi any', 'agy gemini']) if (line.split(' ')[1] !== not) console.log(line);
`, { mode: 0o755 });
  writeFileSync(diff, `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const [worktree] = process.argv.slice(2), arg = (k) => process.argv[process.argv.indexOf(k) + 1];
const from = execFileSync('git', ['-C', worktree, 'rev-parse', arg('--base')], { encoding: 'utf8' }).trim();
console.log(JSON.stringify({ from, head: arg('--head'), mode: 'full', range: from + '..' + arg('--head'), size: { level: 'low', files: 1 } }));
`, { mode: 0o755 });
  const env = { ORCH_REVIEWERS: chain, ORCH_REVIEW_DIFF: diff };
  const task = f.create('w-topic');
  f.bd(['update', task, '--set-metadata', 'base=main']);
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'worker change');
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
  assert.match(bead.design, /\$skill:axis-review/);
  assert.equal(f.git(worktree, 'rev-parse', 'HEAD'), head);
  assert.equal(f.git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.equal(f.git(f.wt, 'symbolic-ref', '--short', 'HEAD'), 'feature');
  const child = f.state().find(({ address }) => address === out.address);
  assert.deepEqual([child?.labels['orch'], child?.labels['orch-context'], child?.cwd], [caller, 'orch:worker', worktree]);
  assert.ok(child?.argv.includes(`ORCH_BEAD=${out.review}`) && child.argv.includes('--no-daemon'));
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

test('reviewer start switches an any-kind reviewer to the requested model before its review', t => {
  const f = setup(t);
  const out = JSON.parse(f.start(['--kind', 'pi', '--model', 'openai/gpt-6']).stdout);
  assert.equal(out.family, 'gpt');
  assert.equal(f.state().find(({ address }) => address === out.address)?.labels['model'], 'openai/gpt-6');
  assert.equal(f.calls('interrupt').length, 1);
  assert.match(f.calls('send').at(-1)?.at(-1) ?? '', new RegExp(out.review));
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
  assert.match(bead.design, /^Review the plan in docs\/plan\.md\./);
  assert.match(out.name, /^r-codex-t-decisions-1$/);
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
  assert.equal(f.git(first.worktree, 'rev-parse', 'HEAD'), head);
  assert.match(f.history(next.review)[0]?.text ?? '', new RegExp(`^event=re-instructed agent=${first.name} .*last-reviewed=${first.head}\\n\\nReview scope for this round .*: ${first.head}\\.\\.${head}`));
  assert.match(f.calls('send').at(-1)?.at(-1) ?? '', new RegExp(next.review));
});

test('reviewer findings require the assigned actor\'s done report at the round head', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  f.bd(['update', out.review, '--notes', '## Findings\n- the cache key ignores locale']);
  assert.equal(f.run(['reviewer', 'findings', out.review], {}, 6).stderr.trim(), `pending: ${out.name} has not reported at ${out.head} on ${out.review}`);
  f.bd(['comments', 'add', out.review, `event=report kind=done head=${out.head}`, '--actor', 'w-topic']);
  f.bd(['comments', 'add', out.review, 'event=report kind=done head=abcdef1', '--actor', out.name]);
  assert.match(f.run(['reviewer', 'findings', out.review], {}, 6).stderr, /^pending:/);
  f.bd(['comments', 'add', out.review, `event=report kind=done head=${out.head.slice(0, 12)}`, '--actor', out.name]);
  assert.equal(f.run(['reviewer', 'findings', out.review]).stdout.trim(), '- the cache key ignores locale');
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

function reported(f: ReturnType<typeof setup>, out: { review: string; name: string; head: string }, notes?: string) {
  if (notes !== undefined) f.bd(['update', out.review, '--notes', notes]);
  f.bd(['comments', 'add', out.review, `event=report kind=done head=${out.head}`, '--actor', out.name]);
}

test('reviewer findings keep nested axis headings and stop at the next same-level heading', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  reported(f, out, '## Findings\n### Correctness\n- M1 [MAJOR] stale cache\n### Tests\n- N1 [MINOR] gap\n## Summary\nignored');
  const text = f.run(['reviewer', 'findings', out.review]).stdout;
  assert.match(text, /M1 \[MAJOR\] stale cache/);
  assert.match(text, /N1 \[MINOR\] gap/);
  assert.doesNotMatch(text, /ignored/);
});

test('reviewer findings name the missing notes and keep No findings. for an empty section', t => {
  const f = setup(t);
  const out = JSON.parse(f.start().stdout);
  reported(f, out);
  const text = f.run(['reviewer', 'findings', out.review]).stdout;
  assert.match(text, new RegExp(`no notes recorded on ${out.review}`));
  assert.doesNotMatch(text, /No findings/);
  f.bd(['update', out.review, '--notes', '## Findings\n\n## Summary\nall fine']);
  assert.equal(f.run(['reviewer', 'findings', out.review]).stdout.trim(), 'No findings.');
});

function secondRound(f: ReturnType<typeof setup>, rewrite: boolean, flags: readonly string[] = [], status = 0) {
  const first = JSON.parse(f.start().stdout);
  const launched = f.state().find(({ address }) => address === first.address);
  assert.ok(launched);
  f.save(f.worker, { ...launched, status: { state: 'idle', app: 'codex' } });
  if (rewrite) f.git(f.wt, 'commit', '--amend', '--allow-empty', '-qm', 'rebased change');
  else f.git(f.wt, 'commit', '--allow-empty', '-qm', 'repair');
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  return { first, head, result: f.run(['reviewer', 'round', first.review, '--target', head, ...flags], f.env, status) };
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

test('reviewer round --repin continues the chain with the full range after a rewrite', t => {
  const f = setup(t);
  const { first, head, result } = secondRound(f, true, ['--repin']);
  const next = JSON.parse(result.stdout);
  const bead = f.show(next.review);
  const base = f.show(first.review).metadata.review_from;
  assert.equal(bead.metadata.round, 2);
  assert.equal(bead.metadata.review_head, head);
  assert.equal(bead.metadata.review_from, base);
  assert.equal(bead.design.match(/Pinned range/g)?.length, 1);
  assert.match(bead.design, new RegExp(`${base}\\.\\.${head}`));
  assert.match(bead.design, /range-diff/);
  assert.equal(f.show(first.review).status, 'closed');
});

test('reviewer round without --repin names it when the head was rewritten', t => {
  const f = setup(t);
  const { first, result } = secondRound(f, true, [], 1);
  assert.match(result.stderr, /not_ancestor.*--repin/);
  assert.equal(f.show(first.review).status, 'in_progress');
});

test('reviewer start skips agy in auto-selection and refuses explicit --kind agy when another agy process is live', t => {
  const f = setup(t);
  const visualChain = join(f.dir, 'reviewers-visual');
  writeFileSync(visualChain, `#!${process.execPath}
console.log('agy gemini');
console.log('codex gpt');
`, { mode: 0o755 });
  // Fleet agy live: auto-pick skips agy and falls through to codex; explicit --kind agy refuses before provisioning/claim.
  const agyTerm = f.terminal('agy-live', '', { address: 't-agy', status: { state: 'working', app: 'agy' }, argv: ['agy'] });
  f.save(f.worker, agyTerm);
  const refused = f.run(['reviewer', 'start', '--task', f.task, '--kind', 'agy'], { ...f.env, ORCH_REVIEWERS: visualChain }, 1);
  assert.match(refused.stderr, /shared_app_data/);
  assert.equal(f.calls('run').length, 0);
  assert.ok(!existsSync(join(f.root, 'r-agy-topic-1')));
  const fallback = JSON.parse(f.run(['reviewer', 'start', '--task', f.task, '--visual'], { ...f.env, ORCH_REVIEWERS: visualChain }).stdout);
  assert.equal(fallback.kind, 'codex');

  // Outside-Herdr host agy detected via pgrep also refuses explicit --kind agy before provisioning.
  f.save(f.worker);
  const hostRefused = f.run(['reviewer', 'start', '--task', f.task, '--kind', 'agy'], { ...f.env, ORCH_REVIEWERS: visualChain, AGENT_PGREP_AGY: '1' }, 1);
  assert.match(hostRefused.stderr, /shared_app_data/);
  assert.ok(!existsSync(join(f.root, 'r-agy-topic-1')));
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
