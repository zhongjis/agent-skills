import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'bun:test';
import { flockNonBlocking } from '../../src/lock.ts';
import { bead, comment, sessionFixture, terminal } from '../fixtures/session.ts';
import { testContext } from '../fixtures/context.ts';

const epic = bead('epic', { issue_type: 'epic', metadata: { session: terminal } });
const url = 'https://github.com/o/r/pull/42';
const head = 'a'.repeat(40);
const worker = 'w-task';
const otherWorker = 'w-other';
const task = bead('task', { parent: epic.id, status: 'in_progress', assignee: worker, metadata: {
  mode: 'watch', delivery: 'pr-ready', review_plan: { harness: 'codex', model: 'gpt-6', scopes: ['api'], rounds: 1 },
} });
const other = bead('other', { parent: epic.id, status: 'in_progress', assignee: otherWorker });
const authored = (id: string, text: string, author: string) => ({ ...comment(id, text), author });
const seed = {
  beads: [epic, task, other],
  comments: {
    epic: [comment('1', 'event=mode flags=--watch max=none')],
    task: [authored('2', `event=report kind=done head=${head} pr=${url}`, worker), comment('3', 'event=acked report=2')],
  },
};
const watch = ['epic', 'watch', '--once'];

function prFixture(state: 'OPEN' | 'CLOSED' | 'unreadable') {
  const f = sessionFixture(testContext(), seed);
  let reads = 0;
  f.fakes.set('gh', args => {
    assert.deepEqual(args.slice(0, 3), ['pr', 'view', url]);
    reads++;
    return state === 'unreadable' ? { code: 1, stdout: '', stderr: 'GitHub unavailable' }
      : { code: 0, stdout: JSON.stringify({ url, state, headRefOid: head, baseRefName: 'main' }), stderr: '' };
  });
  return { ...f, reads: () => reads };
}

test('an unreadable PR leaves the unrelated report deliverable', async () => {
  const f = prFixture('unreadable');
  f.save({ ...f.read(), comments: { ...seed.comments, other: [authored('4', 'event=report kind=question head=abcdef0', otherWorker)] } });
  const result = await f.run(watch);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^wake report other comment=4 kind=question/m);
});

test('status shows an unreadable PR on its own task', async () => {
  const f = prFixture('unreadable');
  const result = await f.run(['epic', 'status']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /task: PR.*unreadable/);
});

test('status and manual watch share the minute between PR reads', async () => {
  const f = prFixture('OPEN');
  const results = await Promise.all([f.run(['epic', 'status']), f.run(watch)]);
  assert.deepEqual(results.map(r => r.status), [0, 4]);
  assert.equal(f.reads(), 1);
});

test.serial('a closed PR wakes manual watch once per reminder period', async () => {
  const f = prFixture('CLOSED');
  const now = Date.now;
  const start = now();
  try {
    Date.now = () => start;
    assert.match((await f.run(watch)).stdout, /^wake pr_closed task/m);
    assert.equal((await f.run(watch)).status, 4);
    Date.now = () => start + 15 * 60_000;
    assert.match((await f.run(watch)).stdout, /^wake pr_closed task/m);
  } finally { Date.now = now; }
});

test('a new PR watcher waits briefly for a transient lock holder', async () => {
  const f = sessionFixture(testContext());
  const state = join(f.dir, 'home', '.local', 'state', 'pr-wait');
  mkdirSync(state, { recursive: true });
  const fd = openSync(join(state, 'o__r__42.lock'), 'a+');
  const released = join(f.dir, 'released');
  const preload = join(f.dir, 'unlock.mjs');
  writeFileSync(preload, `import timers from 'node:timers/promises';
    import { closeSync, existsSync, writeFileSync } from 'node:fs';
    const wait = timers.setTimeout;
    timers.setTimeout = (...args) => {
      if (!existsSync(${JSON.stringify(released)})) {
        writeFileSync(${JSON.stringify(released)}, '');
        closeSync(${fd});
      }
      return wait(...args);
    };`);
  f.fakes.set('gh', args => {
    assert.deepEqual(args.slice(0, 3), ['pr', 'view', '42']);
    return { code: 1, stdout: '', stderr: 'fake gh reached' };
  });
  try {
    assert.equal(flockNonBlocking(fd), 'acquired');
    const result = await f.run(['gh', 'watch', 'pr', url], { BUN_OPTIONS: `--preload=${preload}` });
    assert.match(result.stderr + result.stdout, /fake gh reached/);
  } finally {
    if (!existsSync(released)) closeSync(fd);
  }
});
