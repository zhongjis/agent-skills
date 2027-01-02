import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function replacedWithPr(ref = 'feature') {
  const f = setup(testContext());
  f.set('ending', 'replaced');
  f.set('target', 'main');
  f.set('prs', JSON.stringify([url]));
  f.close();
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'landed ancestor');
  const landed = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'push', '-q', 'origin', 'HEAD:main');
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'published task commit');
  const published = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'push', '-q', 'origin', 'feature');
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'unpublished task commit');
  const tip = f.git(f.wt, 'rev-parse', 'HEAD');
  const dirty = join(f.wt, 'uncommitted.txt');
  writeFileSync(dirty, 'uncommitted work');
  let state = 'open';
  f.tools.set('gh', (args) => {
    if (args.length === 2 && args[0] === 'api' && args[1] === 'repos/fixture/target/pulls/7') {
      return { code: 0, stdout: JSON.stringify({ html_url: url, state,
        head: { ref, sha: published, repo: { full_name: 'fixture/target' } }, merged: false }), stderr: '' };
    }
    assert.deepEqual(args, ['pr', 'close', url]);
    state = 'closed';
    return { code: 0, stdout: '', stderr: '' };
  });
  return { ...f, tip, published, landed, dirty, prState: () => state };
}

test('reap lists the uncommitted files, unlanded commits and open PR without discarding anything', async () => {
  const f = replacedWithPr();
  appendFileSync(join(f.repo, '.git', 'info', 'exclude'), '\nignored.txt\n');
  writeFileSync(join(f.wt, 'ignored.txt'), 'ignored work');
  writeFileSync(join(f.wt, 'staged.txt'), 'staged work');
  f.git(f.wt, 'add', 'staged.txt');
  const record = () => f.bd(['show', f.b, '--json']);
  const work = () => f.git(f.wt, 'status', '--porcelain', '--ignored');
  const before = record(), history = f.history(f.b), files = work();
  const { stderr } = await f.run([...f.args, '--json'], {}, 1);
  const error = JSON.parse(stderr).error;
  assert.equal(error.code, 'discard_confirmation_required');
  for (const loss of ['uncommitted.txt', 'staged.txt', 'ignored.txt', f.tip, f.published, url]) assert.ok(error.message.includes(loss), error.message);
  assert.ok(!error.message.includes(f.landed), error.message);
  assert.equal(readFileSync(f.dirty, 'utf8'), 'uncommitted work');
  assert.equal(work(), files);
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), f.tip);
  assert.equal(f.git(f.remote, 'rev-parse', 'feature'), f.published);
  assert.equal(f.prState(), 'open');
  assert.equal(record(), before);
  assert.deepEqual(f.history(f.b), history);
});

test('confirmed reap discards the worktree and both refs, closes the open PR and records the last local commit', async () => {
  const f = replacedWithPr();
  await f.run([...f.args, '--confirm-discard']);
  assert.ok(!existsSync(f.wt) && !f.local('feature') && !f.upstream('feature'));
  assert.equal(f.prState(), 'closed');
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

test('confirmed reap refuses a PR from another branch without changing local or remote work', async () => {
  const f = replacedWithPr('other');
  assert.match((await f.run([...f.args, '--confirm-discard'], {}, 1)).stderr, /^error=pr_head_mismatch /);
  assert.equal(f.prState(), 'open');
  assert.ok(existsSync(f.dirty) && f.local('feature') && f.upstream('feature'));
});

test('confirmation does not authorize discarding a closed task without a canceled or replaced ending', async () => {
  const f = setup(testContext());
  f.close();
  assert.match((await f.run([...f.args, '--confirm-discard'], {}, 1)).stderr, /^error=discard_ending_required /);
  assert.ok(existsSync(f.wt) && f.local('feature') && f.upstream('feature'));
});
