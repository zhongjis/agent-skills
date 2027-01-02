import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'bun:test';
import { testContext } from '../fixtures/context.ts';
import { url } from '../fixtures/settle-github.ts';
import { setup } from '../fixtures/worker-reap.ts';

function canceledLocal(ending: 'canceled' | 'replaced') {
  const f = setup(testContext());
  f.git(f.repo, 'remote', 'remove', 'origin');
  f.set('ending', ending);
  f.set('mode', 'manual');
  f.set('delivery', 'local-squash');
  f.close();
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'local-only task commit');
  const tip = f.git(f.wt, 'rev-parse', 'HEAD');
  const dirty = join(f.wt, 'local-only.txt');
  writeFileSync(dirty, 'uncommitted work');
  return { ...f, tip, dirty };
}

function replacedWithPr({ ref = 'feature', base = 'main', recorded = true, merged = false } = {}) {
  const f = setup(testContext());
  f.set('ending', 'replaced');
  f.set('target', 'main');
  f.set('prs', JSON.stringify(recorded ? [url] : []));
  f.close();
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'landed ancestor');
  const ancestor = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'push', '-q', 'origin', 'HEAD:main');
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'published task commit');
  const published = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'push', '-q', 'origin', 'feature');
  if (merged) {
    f.git(f.repo, 'merge', '--ff-only', ancestor);
    f.git(f.repo, 'commit', '--allow-empty', '-qm', 'squash of the published task commit');
    f.git(f.repo, 'push', '-q', 'origin', 'main');
  }
  const landed = f.git(f.remote, 'rev-parse', 'main');
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'unpublished task commit');
  const tip = f.git(f.wt, 'rev-parse', 'HEAD');
  const dirty = join(f.wt, 'uncommitted.txt');
  writeFileSync(dirty, 'uncommitted work');
  let state = merged ? 'MERGED' : 'OPEN', reads = 0, receiptAtClose: string | undefined;
  const currentPr = () => ({ url, state, headRefName: ref, headRefOid: f.git(f.remote, 'rev-parse', 'feature'),
    headRepository: { nameWithOwner: 'fixture/target' }, baseRefName: base, mergeCommit: merged ? { oid: landed } : null });
  f.tools.set('gh', (args) => {
    if (args[0] === 'api') {
      assert.deepEqual(args.slice(0, 4), ['api', 'graphql', '--paginate', '--slurp']);
      reads++;
      const pr = currentPr();
      const page = (nodes: readonly ReturnType<typeof currentPr>[], hasNextPage: boolean) => ({ data: { repository: {
        nameWithOwner: 'fixture/target', pullRequests: { nodes, pageInfo: { hasNextPage } },
        ...(recorded ? { p7: pr } : {}), t0: { target: { oid: landed } },
      } } });
      const fork = { ...pr, url: new URL('8', url).href, state: 'OPEN', baseRefName: 'main', headRefName: 'feature',
        headRepository: { nameWithOwner: 'fixture/fork' } };
      const pages = [page([fork], true), page(state === 'OPEN' ? [pr] : [], false)];
      return { code: 0, stdout: JSON.stringify(pages), stderr: '' };
    }
    assert.deepEqual(args, ['pr', 'close', url]);
    receiptAtClose = f.history(f.b).at(-1)?.text;
    state = 'CLOSED';
    return { code: 0, stdout: '', stderr: '' };
  });
  return { ...f, tip, published, landed, dirty, prState: () => state, reads: () => reads, receiptAtClose: () => receiptAtClose };
}

test('reap lists the uncommitted files, unlanded commits and open PR without discarding anything', async () => {
  const f = replacedWithPr();
  appendFileSync(join(f.repo, '.git', 'info', 'exclude'), '\nignored/\n');
  mkdirSync(join(f.wt, 'ignored'));
  writeFileSync(join(f.wt, 'ignored', 'hidden.txt'), 'ignored work');
  writeFileSync(join(f.wt, 'staged.txt'), 'staged work');
  f.git(f.wt, 'add', 'staged.txt');
  const record = () => f.bd(['show', f.b, '--json']);
  const work = () => f.git(f.wt, 'status', '--porcelain', '--ignored');
  const before = record(), history = f.history(f.b), files = work();
  const { stderr } = await f.run([...f.args, '--json'], {}, 1);
  const error = JSON.parse(stderr).error;
  assert.equal(error.code, 'discard_confirmation_required');
  for (const loss of ['uncommitted.txt', 'staged.txt', 'ignored/', f.tip, f.published, url]) assert.ok(error.message.includes(loss), error.message);
  assert.ok(!error.message.includes('hidden.txt') && !error.message.includes(f.landed), error.message);
  assert.match(error.message, /^Open PRs:\n[\s\S]+\nUnlanded commits:\n[\s\S]+\nUncommitted paths:/);
  assert.equal(readFileSync(f.dirty, 'utf8'), 'uncommitted work');
  assert.equal(work(), files);
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), f.tip);
  assert.equal(f.git(f.remote, 'rev-parse', 'feature'), f.published);
  assert.equal(f.prState(), 'OPEN');
  assert.equal(record(), before);
  assert.deepEqual(f.history(f.b), history);
});

test('confirmed reap discards the worktree and both refs, closes the open PR and records the last local commit', async () => {
  const f = replacedWithPr();
  await f.run([...f.args, '--confirm-discard']);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && !f.upstream('feature'));
  assert.equal(f.prState(), 'CLOSED');
  assert.equal(f.git(f.remote, 'rev-parse', 'main'), f.landed);
  assert.ok(f.history(f.b).some(c => c.text.startsWith('event=reaped ') && c.text.includes(`head=${f.tip}`)));
});

test('reap previews canceled local work without needing any remote', async () => {
  const f = canceledLocal('canceled');
  const { stderr } = await f.run(f.args, {}, 1);
  assert.match(stderr, /^error=discard_confirmation_required /);
  assert.ok(stderr.includes(f.tip) && stderr.includes('local-only.txt'), stderr);
  assert.ok(existsSync(f.dirty) && f.local('feature'));
});

test('confirmed reap discards canceled local work without needing any remote', async () => {
  const f = canceledLocal('canceled');
  await f.run([...f.args, '--confirm-discard']);
  assert.ok(!existsSync(f.wt) && !f.local('feature'));
  assert.ok(f.history(f.b).some(c => c.text.startsWith('event=reaped ') && c.text.includes(`head=${f.tip}`)));
});

test('confirmed dry-run does not discard canceled local work or record a cleanup', async () => {
  const f = canceledLocal('canceled');
  const before = f.history(f.b);
  const { stdout } = await f.run([...f.args, '--confirm-discard', '--dry-run']);
  assert.match(stdout, /would remove worktree/);
  assert.ok(existsSync(f.dirty) && f.local('feature'));
  assert.deepEqual(f.history(f.b), before);
});

test('confirmed retry finishes discard after worktree removal and retains the pinned commit on the task', async () => {
  const f = canceledLocal('replaced');
  const hook = join(f.repo, '.git', 'hooks', 'reference-transaction');
  writeFileSync(hook, '#!/bin/sh\nif [ "$1" = prepared ]; then\n  while read -r _old _new ref; do\n    [ "$ref" != refs/heads/feature ] || exit 1\n  done\nfi\n', { mode: 0o755 });
  const args = [...f.args, '--confirm-discard'];
  await f.run(args, {}, 3);
  assert.ok(!existsSync(f.wt) && f.local('feature'));
  rmSync(hook);
  await f.run(args);
  assert.ok(!f.local('feature'));
  assert.ok(f.history(f.b).some(c => c.text.startsWith('event=reaped ') && c.text.includes(`head=${f.tip}`)));
});

test('confirmation cannot override the recorded checkout identity or branch', async () => {
  const f = canceledLocal('replaced');
  assert.match((await f.run(['task', 'reap', f.b, '--full', 'main', '--confirm-discard'], {}, 1)).stderr, /^error=full_cleanup_requires_closed_task /);
  f.set('checkout_identity', '0c5983c6-9d48-41dd-a453-876d9576fcb8');
  assert.match((await f.run([...f.args, '--confirm-discard'], {}, 1)).stderr, /^error=worktree_replaced /);
  assert.ok(existsSync(f.dirty) && f.local('feature'));
});

test('confirmed reap refuses a recorded PR from another branch without changing local or remote work', async () => {
  const f = replacedWithPr({ ref: 'other' });
  assert.match((await f.run([...f.args, '--confirm-discard'], {}, 1)).stderr, /^error=pr_head_mismatch /);
  assert.equal(f.prState(), 'OPEN');
  assert.ok(existsSync(f.dirty) && f.local('feature') && f.upstream('feature'));
});

test('reap discovers an unrecorded open PR in one query and includes it in the loss preview', async () => {
  const f = replacedWithPr({ recorded: false });
  const { stderr } = await f.run(f.args, {}, 1);
  assert.ok(stderr.includes(url), stderr);
  assert.equal(f.reads(), 1);
});

test('reap excludes an already merged PR head after proving its squash is on the landing branch', async () => {
  const f = replacedWithPr({ merged: true });
  const { stderr } = await f.run(f.args, {}, 1);
  assert.match(stderr, /^error=discard_confirmation_required /);
  assert.ok(stderr.includes(f.tip) && !stderr.includes(f.published), stderr);
  assert.equal(f.reads(), 1);
});

test('confirmed reap closes an unrecorded open head PR', async () => {
  const f = replacedWithPr({ recorded: false });
  await f.run([...f.args, '--confirm-discard']);
  assert.equal(f.prState(), 'CLOSED');
  assert.equal(f.reads(), 1);
});

test('confirmed reap refuses a branch used as an unrecorded PR base', async () => {
  const f = replacedWithPr({ ref: 'stacked', base: 'feature', recorded: false });
  const { stderr } = await f.run([...f.args, '--confirm-discard'], {}, 1);
  assert.match(stderr, /^error=landing_branch_protected /);
  assert.ok(stderr.includes(url) && f.prState() === 'OPEN');
  assert.ok(existsSync(f.dirty) && f.local('feature') && f.upstream('feature'));
});

test('confirmed reap refuses a branch another open task records as target', async () => {
  const f = replacedWithPr();
  const stacked = f.create('w-stacked');
  f.bd(['update', stacked, '--set-metadata', 'target=feature']);
  const { stderr } = await f.run([...f.args, '--confirm-discard'], {}, 1);
  assert.match(stderr, /^error=landing_branch_protected /);
  assert.ok(stderr.includes(stacked) && f.prState() === 'OPEN');
  f.bd(['update', stacked, '--set-metadata', 'repo=' + join(f.dir, 'deleted')]);
  const missing = await f.run([...f.args, '--confirm-discard'], {}, 1);
  assert.match(missing.stderr, /^error=landing_branch_protected /);
  assert.ok(missing.stderr.includes(stacked) && f.prState() === 'OPEN');
  assert.ok(existsSync(f.dirty) && f.local('feature') && f.upstream('feature'));
});

test.each(['unchanged', 'local', 'remote advance', 'remote rewrite'])('discard retry verifies both tips and records accepted changes (%s)', async moved => {
  const f = replacedWithPr();
  if (moved !== 'remote advance') {
    f.git(f.wt, 'push', '-q', 'origin', 'feature');
    f.git(f.wt, 'reset', '--hard', f.published);
  }
  const initial = f.git(f.wt, 'rev-parse', 'HEAD');
  const upstream = f.git(f.remote, 'rev-parse', 'feature');
  const hook = join(f.remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const args = [...f.args, '--confirm-discard'];
  await f.run(args, {}, 3);
  assert.equal(f.prState(), 'CLOSED');
  rmSync(hook);
  assert.match(f.receiptAtClose() ?? '', new RegExp(`^event=discarding .*head=${initial} upstream=${upstream}$`));
  if (moved === 'remote rewrite') {
    f.git(f.repo, 'commit', '--allow-empty', '-qm', 'unexpected remote rewrite');
    f.git(f.repo, 'push', '-qf', 'origin', 'main:feature');
    assert.match((await f.run(args, {}, 1)).stderr, /^error=remote_tip_changed /);
    assert.ok(f.upstream('feature') && existsSync(f.wt));
  } else {
    if (moved === 'remote advance') f.git(f.wt, 'push', '-q', 'origin', 'feature');
    if (moved === 'local') f.git(f.wt, 'commit', '--allow-empty', '-qm', 'new work after interruption');
    const current = f.git(f.wt, 'rev-parse', 'HEAD');
    assert.ok((await f.run(f.args, {}, 1)).stderr.includes(current));
    await f.run(args);
    assert.ok(f.history(f.b).some(c => c.text.startsWith('event=discarding ') && c.text.includes(`head=${current} upstream=${f.tip}`)));
    assert.ok(!f.upstream('feature') && !existsSync(f.wt));
  }
});

test('confirmation does not authorize discarding a closed task without a canceled or replaced ending', async () => {
  const f = setup(testContext());
  f.close();
  assert.match((await f.run([...f.args, '--confirm-discard'], {}, 1)).stderr, /^error=discard_ending_required /);
  assert.ok(existsSync(f.wt) && f.local('feature') && f.upstream('feature'));
});
