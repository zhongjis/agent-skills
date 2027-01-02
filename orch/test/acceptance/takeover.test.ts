import assert from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'bun:test';
import { agentFixture, caller } from '../fixtures/agent.ts';
import { testContext } from '../fixtures/context.ts';

test('only an approved inactive epic transfers, preserving task authority and prior read access', async () => {
  const f = agentFixture(testContext());
  f.bd(['close', f.epic]);
  const a = { HC_TERMINAL_ID: caller, CODEX_THREAD_ID: 'first' };
  const b = { HC_TERMINAL_ID: 'other', ANTIGRAVITY_CONVERSATION_ID: 'second' };
  const host = f.state()[0]!;
  const save = (...terms: ReturnType<typeof f.state>) => writeFileSync(join(f.dir, 'terminals.json'), JSON.stringify(terms));
  save(host, { ...host, address: 'other', name: 'second' });
  const source = JSON.parse((await f.run(['mode', 'on', '--json'], a)).stdout).owner;
  const destination = JSON.parse((await f.run(['mode','on','--mode','auto','--max','2','--json'], b)).stdout).owner;
  const { epic } = JSON.parse((await f.runIn(f.repo, ['epic','start','--name','work','--json'], a)).stdout);
  const task = JSON.parse((await f.runIn(f.repo,['task','add','--json','--file',f.input('# Inactive work\n\n## Acceptance\nLocal only.')],a)).stdout).bead;
  const take = ['epic','takeover',epic,'--json'];
  const blocked = async (args = take) => assert.match((await f.run(args,b,1)).stderr,/takeover_blocked/);
  await blocked();
  const [old, next] = f.state();
  save({ ...old!, state:'finished' }, next!);
  const preview = async () => JSON.parse((await f.run(take,b)).stdout);
  const plan = await preview();
  assert.equal(plan.source, source);
  assert.equal(plan.destination, destination);
  assert.equal(f.metadata(epic)['session'],source);
  const approved = [...take,'--approve',plan.approval];
  save({ ...old!, state: "finished" }, next!, f.terminal("w-attached", task, { labels: { "orch-epic": epic }, status: {state:"idle"} }));
  await blocked(approved);
  save({ ...old!, state: "finished" }, next!);
  f.bd(["update",task,"--set-metadata","cleanup_pending=yes"]);
  await blocked(approved);
  f.bd(["update",task,"--unset-metadata","cleanup_pending"]);
  f.bd(['update',task,'--status','in_progress']);
  await blocked(approved);
  f.bd(['update',task,'--status','open','--title','Changed plan']);
  await blocked(approved);
  const shared = {scoped_epic: epic, session:source, review_agent:'r-shared', worktree:f.wt};
  const first = f.bd(['create','First round','--silent','--metadata',JSON.stringify({...shared,round:1})]);
  f.bd(['close',first]);
  const review = f.bd(['create','Review','--silent','--metadata',JSON.stringify({...shared,round:2,review_previous:first})]);
  await blocked();
  f.bd(['close',review]);
  f.bd(['comments','add',review,'event=reaped stopped=none','--actor','o-'+source]);
  const current = await preview();
  const results = await Promise.all([1,2].map(() => f.concurrent([...take,'--approve',current.approval],b)));
  assert.deepEqual(results.sort(),[0,1]);
  assert.equal(f.metadata(epic)['session'],destination);
  assert.equal(f.metadata(task)['mode'],'manual');
  assert.equal(JSON.parse((await f.run(['mode','status','--json'],b)).stdout).settings.max,'2');
  save(old!,next!);
  assert.match((await f.run(['epic','history','--json'],a)).stdout,new RegExp(epic));
  const note = ['task','log',task,'--event','note','--file',f.input('After transfer')];
  assert.match((await f.run(note,a,1)).stderr,/task_not_in_session/);
  await f.run(note,b);
});

test('a fresh conversation can take over inactive work on its own reused terminal', async () => {
  const f = agentFixture(testContext());
  f.bd(['close', f.epic]);
  const old = { PI_SESSION_ID: 'old' }, fresh = { PI_SESSION_ID: 'new' };
  await f.run(['mode','on'], old);
  const { epic } = JSON.parse((await f.runIn(f.repo,['epic','start','--name','old','--json'],old)).stdout);
  await f.runIn(f.repo,['task','add','--file',f.input('# Later\n\n## Acceptance\nLocal only.')],old);
  await f.run(['mode','resume'],fresh);
  const { owner } = JSON.parse((await f.run(['mode','on','--json'],fresh)).stdout);
  const take = ['epic','takeover',epic,'--json'];
  const preview = JSON.parse((await f.run(take,fresh)).stdout);
  await f.run([...take,'--approve',preview.approval],fresh);
  assert.equal(f.metadata(epic)['session'],owner);
});

test('a paused worker task moves with its epic, checkout and commits, and the new owner restarts it', async () => {
  const f = agentFixture(testContext());
  f.bd(['close', f.epic]);
  const a = { HC_TERMINAL_ID: caller, CODEX_THREAD_ID: 'first' };
  const b = { HC_TERMINAL_ID: 'other', ANTIGRAVITY_CONVERSATION_ID: 'second' };
  const save = (terms: ReturnType<typeof f.state>) => writeFileSync(join(f.dir, 'terminals.json'), JSON.stringify(terms));
  const [host] = f.state();
  save([host!, { ...host!, address: 'other', name: 'second' }]);
  const source = JSON.parse((await f.run(['mode', 'on', '--json'], a)).stdout).owner;
  const destination = JSON.parse((await f.run(['mode', 'on', '--json'], b)).stdout).owner;
  const { epic } = JSON.parse((await f.runIn(f.repo, ['epic', 'start', '--name', 'work', '--json'], a)).stdout);
  const task = JSON.parse((await f.runIn(f.repo, ['task', 'add', '--json', '--key', 'ship', '--file', f.input('# Ship it\n\n## Acceptance\nLocal only.')], a)).stdout).bead;
  const side = JSON.parse((await f.runIn(f.repo, ['task', 'add', '--json', '--key', 'side', '--file', f.input('# Side\n\n## Acceptance\nLocal only.')], a)).stdout).bead;
  const peer = f.create('peer handoff');
  const launch = ['agent', 'start', 'worker', '--json', '--task', task];
  const { name, worktree } = JSON.parse((await f.runIn(f.repo, [...launch, '--playbook', 'feature', '--base', 'main'], a)).stdout);
  f.git(worktree, 'commit', '-qm', 'half done', '--allow-empty');
  const head = f.git(worktree, 'rev-parse', 'HEAD');
  const take = ['epic', 'takeover', epic, '--json'];
  const stopSource = () => save(f.state().map(term => term.address === caller ? { ...term, state: 'finished' } : term));

  stopSource();
  assert.match((await f.run(take, b, 1)).stderr, new RegExp(`close attached agent ${name} first`));
  const worker = f.state().find(term => term.name === name)!;
  // A worker terminal that lost its labels still holds the task.
  save(f.state().map(term => term.name === name ? { ...term, labels: {} } : term));
  assert.match((await f.run(take, b, 1)).stderr, new RegExp(`close attached agent ${name} first`));
  // A renamed one still holds it through its launch binding.
  save(f.state().map(term => term.name === name ? { ...term, name: 'w-elsewhere', labels: {} } : term));
  assert.match((await f.run(take, b, 1)).stderr, /close attached agent w-elsewhere first/);
  save(f.state().map(term => term.address === worker.address ? worker : term));

  // The source asked for more work after this report, so it must not count for either owner.
  const report = ['comments', 'add', task, `event=report kind=done head=${head}`, '--actor', name];
  f.bd(report);
  f.bd(['comments', 'add', task, `event=re-instructed agent=${name}`, '--actor', `o-${source}`]);
  save(f.state().map(term => term.address === caller ? { ...term, state: 'live' } : term));
  // A background process the worker started survives its terminal and could still write.
  const leftover = Bun.spawn(['sleep', '60'], { cwd: worktree, env: { PATH: process.env['PATH'], ORCH_BEAD: task } });
  await f.run(['agent', 'close', name], a);
  // A side task handed to a peer earlier is superseded, never settled.
  f.bd(['supersede', side, '--with', peer, '--actor', `o-${source}`]);
  f.bd(['comments', 'add', side, `event=handed-off handoff=${peer} tab=tab terminal=peer`, '--actor', `o-${source}`]);
  stopSource();
  try {
    assert.match((await f.run(take, b, 1)).stderr, new RegExp(`${name} left processes running on ${task}: ${leftover.pid}`));
  } finally {
    leftover.kill();
    await leftover.exited;
  }
  renameSync(worktree, `${worktree}-moved`);
  assert.match((await f.run(take, b, 1)).stderr, /checkout .* is missing or replaced/);
  renameSync(`${worktree}-moved`, worktree);
  f.git(worktree, 'checkout', '-q', '--detach');
  assert.match((await f.run(take, b, 1)).stderr, /checkout is not on its branch/);
  f.git(worktree, 'checkout', '-q', '-');

  for (const ending of ['canceled', 'replaced']) {
    const ended = f.bd(['create', 'Ended ' + ending, '--silent', '--parent', epic, '--metadata', JSON.stringify({ ending })]);
    f.bd(['close', ended]);
  }
  const unexplained = f.bd(['create', 'Unexplained close', '--silent', '--parent', epic]);
  f.bd(['close', unexplained]);
  f.bd(['comments', 'add', unexplained, 'event=settled result=succeeded', '--actor', 'o-unrelated']);
  assert.match((await f.run(take, b, 1)).stderr, new RegExp(`${unexplained} lacks completion evidence`));
  f.bd(['comments', 'add', unexplained, 'event=settled result=succeeded', '--actor', `o-${source}`]);

  const preview = (await f.run([...take.slice(0, -1), '--text'], b)).stdout;
  assert.ok(preview.includes(`paused ${name} at ${worktree}`), preview);

  const { approval, tasks } = JSON.parse((await f.run(take, b)).stdout);
  assert.deepEqual(tasks.filter((row: { status: string }) => row.status !== 'closed').map((row: { id: string; worker: string; worktree: string }) => [row.id, row.worker, row.worktree]), [[task, name, worktree]]);
  await f.run([...take, '--approve', approval], b);
  assert.equal(f.metadata(epic)['session'], destination);
  assert.match((await f.run(['agent', 'result', name, '--json'], b, 6)).stderr, /no current report/);

  const restarted = JSON.parse((await f.runIn(f.repo, launch, b)).stdout);
  assert.deepEqual([restarted.name, restarted.worktree], [name, worktree]);
  assert.equal(f.git(worktree, 'rev-parse', 'HEAD'), head);

  f.bd(report);
  // An unrelated lead cannot supersede a report.
  f.bd(['comments', 'add', task, `event=re-instructed agent=${name}`, '--actor', 'o-unrelated']);
  assert.equal(JSON.parse((await f.run(['agent', 'result', name, '--json'], b)).stdout).kind, 'done');
  await f.runIn(f.repo, ['task', 'settle', task, '--unlanded', '--file', f.input('Keep local work')], b);
  assert.equal(JSON.parse(f.bd(['show', task, '--json']))[0].status, 'closed');
  // The handed-off side task does not keep the finished epic open.
  assert.equal(JSON.parse(f.bd(['show', epic, '--json']))[0].status, 'closed');
});
