import assert from 'node:assert/strict';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { actor, agentFixture, caller } from '../fixtures/agent.ts';
import { github, setupSettlement, url } from '../fixtures/settle-github.ts';

// Launch the real CLI with embedded bd and Git to cover the offline workflow and process boundaries.
test('offline v3 lifecycle dispatches a Linear bug, reviews it, waits on its PR and settles', async () => {
  const ctx = testContext();
  const f = agentFixture(ctx), host = github(f);
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
  await f.run(['epic', 'start', '--name', 'delivery', '--mode', 'auto']);
  const bead = f.bd(['create', 'Fix fixture', '--silent', '--type', 'bug', '--parent', f.epic,
    '--external-ref', 'https://linear.app/fixture/issue/DEMO-9', '--metadata', '{"key":"demo-9","mode":"auto","delivery":"pr"}']);
  f.interposeBd(`if (args[0] === 'linear' && args[1] === 'pull' && args[2] === 'DEMO-9') console.log('{"stats":{"skipped":0}}');
else process.stdout.write(bd(...args));`);
  assert.equal((await f.run(['task', 'ls', '--ready', '--epic', f.epic])).stdout.trim(), bead);
  const { address, branch, name, worktree } = JSON.parse((await f.run(['agent', 'start', 'worker', '--json', '--task', bead, '--playbook', 'bug-fix', '--base', 'main'])).stdout);
  const worker = f.state().find(term => term.address === address);
  assert.ok(worker);
  const context = await f.run(['agent', 'context'], { HC_TERMINAL_ID: address, ORCH_BEAD: bead, BEADS_ACTOR: name });
  assert.match(context.stdout, /ASSIGNED PLAYBOOK \(bug-fix\)\n# Bug fix/);
  f.save({ ...worker, labels: { ...worker.labels, resume: 'pi --session shipped' }, status: { state: 'idle', app: 'pi' } });
  writeFileSync(join(worktree, 'fix.txt'), 'fixed');
  f.git(worktree, 'add', 'fix.txt'); f.git(worktree, 'commit', '-qm', 'fix');
  const head = f.git(worktree, 'rev-parse', 'HEAD');
  const diff = join(f.bin, 'review-diff.cjs');
  writeFileSync(diff, `#!${process.execPath}\nconst { execFileSync } = require('node:child_process');
const base = execFileSync('git', ['merge-base', 'main', ${JSON.stringify(head)}], {cwd:process.argv[2],encoding:'utf8'}).trim();
console.log(JSON.stringify({from:base,size:{level:'low',files:1}}));`, { mode: 0o755 });
  const review = JSON.parse((await f.run(['agent', 'start', 'reviewer', '--json', '--task', bead, '--harness', 'codex', '--model', 'gpt-6', '--author', 'claude'], { ORCH_REVIEW_DIFF: diff })).stdout);
  await f.run(['agent', 'report', '--kind', 'done', '--head', head, '--file', f.input('No blockers.')], { HC_TERMINAL_ID: review.address, ORCH_BEAD: review.review, BEADS_ACTOR: review.name });
  assert.match((await f.run(['agent', 'result', review.name])).stdout, /No blockers/);
  await f.run(['agent', 'close', review.name]);
  f.git(worktree, 'push', '-q', 'origin', branch);
  await f.run(['agent', 'report', '--kind', 'pr-opened', '--head', head, '--pr', url, '--file', f.input('Fixture PR.')], { HC_TERMINAL_ID: address, ORCH_BEAD: bead, BEADS_ACTOR: name });
  host.db.prs[url] = { url, state: 'OPEN', baseRefName: 'main', headRefOid: head, mergeCommit: null }; host.save();
  const snapshot = JSON.parse((await f.runIn(f.repo, ['gh', 'status', 'pr', '--task', bead, '--json'])).stdout);
  assert.deepEqual([snapshot.status, snapshot.head_sha], ['ready', head]);
  f.git(f.repo, 'merge', '-q', '--squash', branch); f.git(f.repo, 'commit', '-qm', 'fix (#7)');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  host.db.prs[url] = { url, state: 'MERGED', baseRefName: 'main', headRefOid: head, mergeCommit: { oid: f.git(f.repo, 'rev-parse', 'HEAD') } }; host.save();
  // Observe the actual close, but present it at the same whole second as checkout creation.
  const birth = statSync(f.git(worktree, 'rev-parse', '--absolute-git-dir')).birthtimeMs;
  const closed = new Date(Math.floor(birth / 1000) * 1000).toISOString();
  f.interposeBd(`const output = bd(...args);
if (args[0] === 'show' && args[1] === ${JSON.stringify(bead)}) {
  const rows = JSON.parse(output);
  for (const row of rows) if (row.status === 'closed') row.closed_at = ${JSON.stringify(closed)};
  console.log(JSON.stringify(rows));
} else process.stdout.write(output);`);
  assert.match((await f.run(['task', 'settle', bead, '--file', f.input('Release verified.')])).stdout, /cleanup done/);
  assert.equal(JSON.parse(f.bd(['show', bead, '--json']))[0].status, 'closed');
  assert.ok(!existsSync(worktree));
  const conversation = await f.run(['agent', 'send', name, '--file', f.input('Explain the fix.')]);
  assert.match(conversation.stderr, /is closed/);
  assert.equal(f.state().find(t => t.name === name)?.cwd, worktree);
  assert.ok(!existsSync(join(worktree, '.git')));
  await f.run(['agent', 'close', name]);
  assert.ok(!existsSync(worktree));
  assert.equal(JSON.parse(f.bd(['show', bead, '--json']))[0].status, 'closed');
});

test('supervised local squash settles and reaps without an origin', async () => {
  const f = agentFixture(testContext());
  f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
  await f.run(['epic', 'start', '--name', 'local']);
  const { bead } = JSON.parse((await f.run(['task', 'add', '--json', '--mode', 'manual', '--file', f.input('# Local squash\n\n## Acceptance\nDeliver locally.\n')])).stdout);
  const { address, name, worktree, branch } = JSON.parse((await f.run(['agent', 'start', 'worker', '--json', '--task', bead, '--playbook', 'feature', '--base', 'main'])).stdout);
  const worker = f.state().find(t => t.address === address);
  assert.ok(worker);
  f.save({ ...worker, status: { state: 'idle', app: 'pi' } });
  writeFileSync(join(worktree, 'change'), 'reviewed');
  f.git(worktree, 'add', 'change');
  f.git(worktree, 'commit', '-qm', 'worker');
  const head = f.git(worktree, 'rev-parse', 'HEAD');
  const parent = f.git(f.repo, 'rev-parse', 'HEAD');
  await f.run(['agent', 'report', '--kind', 'ready-local', '--head', head, '--file', f.input('Checked.')], { HC_TERMINAL_ID: address, BEADS_ACTOR: name, ORCH_BEAD: bead });
  const log = ['task', 'log', bead, '--field', `head=${head}`, '--field', 'target=main'];
  const report = f.history(bead).findLast(e => e.author === name && e.text.startsWith('event=report'));
  assert.ok(report);
  await f.run([...log, '--event', 'claims', '--field', 'result=clear', '--field', 'report=' + report.id]);
  const gate = JSON.parse((await f.run(['task', 'gate', bead, '--local', '--json'])).stdout);
  assert.deepEqual([gate.verdict, gate.mode, gate.head_sha, gate.branch_tip, gate.target_tip], ['ok', 'manual', head, head, parent]);
  f.git(f.repo, 'merge', '--squash', head);
  f.git(f.repo, 'commit', '-qm', 'squash');
  const sha = f.git(f.repo, 'rev-parse', 'HEAD');
  await f.run([...log, '--event', 'landed', '--field', `parent=${parent}`, '--field', `sha=${sha}`]);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'later');
  const settle = ['task', 'settle', bead];
  assert.match((await f.run([...settle, '--dry-run'])).stdout, /would delete local branch/);
  assert.ok(existsSync(worktree));
  assert.equal(f.git(f.repo, 'rev-parse', branch), head);
  assert.match((await f.run(settle)).stdout, /cleanup done/);
  assert.equal(existsSync(worktree), false);
  assert.equal(f.git(f.repo, 'branch', '--list', branch), '');
  assert.equal(f.state().some(t => t.address === address), false);
});

test('offline v3 lifecycle covers local-only task delivery and a standalone review epic that closes with its review', async () => {
  await Promise.all([
    (async () => {
      const ctx = testContext();
      const f = agentFixture(ctx);
      f.bd(['update', f.epic, '--set-metadata', `repo=${f.repo}`]);
      await f.run(['epic', 'start', '--name', 'local']);
      const taskFile = f.input('# Local cleanup\n\n## Description\nTidy local docs.\n\n## Acceptance\n- Docs updated.\n\n## Design\nKeep local.\n');
      const { bead } = JSON.parse((await f.run(['task', 'add', '--json', '--mode', 'manual', '--file', taskFile])).stdout);
      assert.ok(bead);
      const { address, worktree } = JSON.parse((await f.run(['agent', 'start', 'worker', '--json', '--task', bead, '--playbook', 'feature', '--base', 'main'])).stdout);
      const worker = f.state().find(term => term.address === address);
      assert.ok(worker);
      assert.equal(JSON.parse(f.bd(['show', bead, '--json']))[0].metadata.mode, 'manual');
      f.save({ ...worker, status: { state: 'idle', app: 'pi' } });
      writeFileSync(join(worktree, 'local.txt'), 'done');
      f.git(worktree, 'add', 'local.txt');
      f.git(worktree, 'commit', '-qm', 'local work');
      const head = f.git(worktree, 'rev-parse', 'HEAD');
      const diff = join(f.bin, 'review-diff.cjs');
      writeFileSync(diff, `#!${process.execPath}\nconst { execFileSync } = require('node:child_process');
const base = execFileSync('git', ['merge-base', 'main', ${JSON.stringify(head)}], {cwd:process.argv[2],encoding:'utf8'}).trim();
console.log(JSON.stringify({from:base,size:{level:'low',files:1}}));`, { mode: 0o755 });
      const rev = JSON.parse((await f.run(['agent', 'start', 'reviewer', '--json', '--task', bead, '--harness', 'codex', '--model', 'gpt-6', '--author', 'claude'], { ORCH_REVIEW_DIFF: diff })).stdout);
      await f.run(['agent', 'report', '--kind', 'done', '--head', head, '--file', f.input('Clean local branch.')], { HC_TERMINAL_ID: rev.address, ORCH_BEAD: rev.review, BEADS_ACTOR: rev.name });
      assert.match((await f.run(['agent', 'result', rev.name])).stdout, /Clean local branch/);
      await f.run(['agent', 'close', rev.name]);
      assert.match((await f.run(['task', 'settle', bead, '--unlanded', '--file', f.input('Retain local work')])).stdout, /cleanup done/);
      assert.equal(JSON.parse(f.bd(['show', bead, '--json']))[0].status, 'closed');
      assert.ok(existsSync(worktree));
    })(),
    (async () => {
      const ctx = testContext();
      const f = agentFixture(ctx);
      // A standalone review without an open epic opens one with orchestrator mode off; it closes with the review.
      f.bd(['close', f.epic]);
      const mainHead = f.git(f.repo, 'rev-parse', 'main');
      const standalone = JSON.parse((await f.runIn(f.repo, ['agent', 'start', 'reviewer', '--json', '--target', mainHead, '--file', f.input('Audit main.'), '--harness', 'codex', '--model', 'gpt-6', '--author', 'claude'])).stdout);
      const [epic, ...others] = JSON.parse(f.bd(['list', '--type', 'epic', '--metadata-field', `session=${caller}`, '--status', 'open', '--json']));
      assert.deepEqual([others, f.metadata(standalone.review)['scoped_epic']], [[], epic.id]);
      await f.run(['agent', 'report', '--kind', 'done', '--head', mainHead, '--file', f.input('No findings.')], { HC_TERMINAL_ID: standalone.address, ORCH_BEAD: standalone.review, BEADS_ACTOR: standalone.name });
      assert.match((await f.run(['agent', 'result', standalone.name])).stdout, /No findings/);
      await f.run(['agent', 'close', standalone.name]);
      assert.equal(JSON.parse(f.bd(['show', epic.id, '--json']))[0].status, 'closed');
    })(),
  ]);
});

test('settle preserves a signal exit before writing merge or close receipts', async () => {
  const ctx = testContext();
  const f = await setupSettlement(agentFixture(ctx));
  f.squash();
  const out = await f.run(['task', 'settle', f.bead], { SETTLE_INTERRUPT: '1' }, 143);
  assert.match(out.stderr, /interrupted by SIGTERM/);
  assert.equal(f.status(), 'in_progress');
  assert.ok(!f.history(f.bead).some(e => /^event=(merged|settled|reaped)\b/.test(e.text)));
});

test('settle retries a batch parent after child close and serializes concurrent retries',async () =>{
  const ctx = testContext();
  const f=await setupSettlement(agentFixture(ctx),{pr:false});
  f.bd(['update', f.bead, '--set-metadata', 'delivery=local']);
  const batch=f.bd(['create','batch','--silent','--type','epic','--parent',f.epic,'--metadata','{"batch":true}']);
  f.bd(['update',f.bead,'--parent',batch]);
  f.bd(['update',batch,'--claim','--actor','w-other']);
  const args=['task','settle',f.bead,'--unlanded','--file',f.input('Local only')];
  await f.run([...args,'--unknown'],{},2);
  await f.run(args,{},3);
  assert.equal(f.status(),'closed');
  assert.notEqual(JSON.parse(f.bd(['show',batch,'--json']))[0].status,'closed');
  f.bd(['update',batch,'--assignee',actor,'--actor','w-other']);
  assert.deepEqual(await Promise.all([f.concurrent(args,{}),f.concurrent(args,{})]),[0,0]);
  assert.equal(JSON.parse(f.bd(['show',batch,'--json']))[0].status,'closed');
  assert.equal(f.history(f.bead).filter(e=>e.text.startsWith('event=settled')).length,1);
});

for (const count of [0, 1, 2]) test(`cancel rewires to ${count} replacements without releasing waiters early`, async () => {
  const f = agentFixture(testContext());
  const create = (key: string, parent = f.epic) => f.bd(['create', key, '--silent', '--parent', parent, '--metadata', JSON.stringify({ key, repo: f.repo })]);
  const old = create('old'), waiter = create('publish');
  const other = create('external', f.bd(['create','Other','--silent','--type','epic']));
  const ticket = 'https://linear.app/fixture/issue/DEMO-7';
  f.bd(['update',old,'--external-ref',ticket]);
  const next = Array.from({length: count}, (_, i) => create('new-' + i));
  for (const id of [waiter, other]) f.bd(['dep','add',id,old]);
  const show = (id: string) => JSON.parse(f.bd(['show',id,'--json']))[0];
  const links = (id: string, type = 'blocks') => show(id).dependencies.filter((d: {dependency_type: string}) => d.dependency_type === type).map((d: {id: string}) => d.id).sort();
  const ready = async () => (await f.run(['task','ls','--ready','--epic',f.epic])).stdout.split('\n').includes(waiter);
  const reason = 'User: drop this';
  const args = ['task','cancel',old,'--json', ...(count ? next.flatMap(id => ['--replaced-by',id]) : ['--file',f.input(reason)])];
  if (count === 2) {
    f.interposeBd(`if (process.env.INTERRUPT && args[0] === 'dep' && args[1] === 'remove') process.exit(1); process.stdout.write(bd(...args));`);
    await f.run(args, { INTERRUPT: '1' }, 3);
    assert.deepEqual(links(waiter), [old,...next].sort());
    assert.equal(await ready(), false);
  }
  const result = JSON.parse((await f.run(args)).stdout);
  assert.deepEqual(result, { task: old, ending: count ? 'replaced' : 'canceled', ticket,
    kept: { branch: null, worktree: null, prs: [] }, broken_dependencies: [
      ...count ? [] : [{ task: waiter, title: 'publish' }], { task: other, title: 'external' },
    ].sort((a,b) => a.task.localeCompare(b.task)) });
  assert.equal(show(old).status, 'closed');
  assert.equal(show(old).metadata.ending, result.ending);
  assert.equal(show(old).close_reason, count ? 'Replaced by ' + next.join(', ') : reason);
  assert.deepEqual(links(old,'supersedes'), [...next].sort());
  assert.deepEqual(links(other), [old]);
  assert.deepEqual(links(waiter), count ? [...next].sort() : [old]);
  assert.equal(await ready(), false);
  for (const id of next) {
    assert.equal(await ready(), false);
    f.bd(['close',id]);
  }
  if (!count) f.bd(['dep','remove',waiter,old]);
  assert.equal(await ready(), true);
});

for (const replaced of [false, true]) test(`cancel reports and holds batch waiters without changing batch edges (replaced=${replaced})`, async () => {
  const f = agentFixture(testContext());
  const create = (title: string, parent = f.epic, batch = false) => f.bd(['create', title, '--silent', '--parent', parent,
    '--metadata', JSON.stringify({ key: title, repo: f.repo, mode: 'watch', delivery: 'none', batch })]);
  const batch = create('batch', f.epic, true), child = create('child', batch), waiter = create('publish');
  const sibling = !replaced && create('sibling', batch);
  f.bd(['dep', 'add', waiter, batch]);
  const edges = () => JSON.parse(f.bd(['show', waiter, '--json']))[0].dependencies.map((d: { id: string }) => d.id);
  const before = edges();
  const next = create('replacement');
  const flags = replaced ? ['--replaced-by', next] : ['--file', f.input('Drop')];
  const result = JSON.parse((await f.run(['task', 'cancel', child, '--json', ...flags])).stdout);
  assert.deepEqual(result.broken_dependencies, replaced ? [] : [{ task: waiter, title: 'publish' }]);
  if (sibling) await f.run(['task', 'settle', sibling, '--unlanded', '--file', f.input('Keep')]);
  assert.equal(JSON.parse(f.bd(['show', batch, '--json']))[0].status, 'closed');
  assert.deepEqual(edges(), before);
  assert.ok(!(await f.run(['task', 'ls', '--ready'])).stdout.split('\n').includes(waiter));
  if (replaced) f.bd(['close', next]);
  else f.bd(['dep', 'remove', waiter, batch]);
  assert.ok((await f.run(['task', 'ls', '--ready'])).stdout.split('\n').includes(waiter));
});
