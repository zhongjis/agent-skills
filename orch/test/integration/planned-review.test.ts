import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { setup } from '../fixtures/reviewer.ts';
import { actor } from '../fixtures/agent.ts';
import { bead, comment, sessionFixture, terminal } from '../fixtures/session.ts';

const plan = { harness: 'codex', model: 'gpt-6', scopes: ['api'], rounds: 2, focus: 'Inspect error handling' };
function planned() {
  const f = setup(testContext());
  f.bd(['comments','add',f.epic,'event=mode flags=--watch max=1','--actor',actor]);
  f.bd(['update', f.task, '--set-metadata', 'review_plan=' + JSON.stringify(plan)]);
  const env = { ...f.env, HC_TERMINAL_ID: f.worker.address, BEADS_ACTOR: f.worker.name, ORCH_BEAD: f.task };
  return { ...f, env, head: f.git(f.wt,'rev-parse','HEAD') };
}

const request = ['agent','request-review'];
test('worker cannot supply a brief or plan; max=1 launches the pinned review only after yield', async () => {
  const f = planned();
  f.save({ ...f.worker, status: { state: 'working' } });
  for (const flag of ['--model','--file','--scope']) await f.run([...request,flag,'mine'], f.env, 2);
  assert.match((await f.run(['agent','context'],f.env)).stdout, /review plan: .*Inspect error handling/);
  const launched = Promise.withResolvers<void>();
  const hc = f.tools.get('hc')!;
  f.tools.set('hc', async (args, opts) => {
    const result = await hc(args, opts);
    if (args[0] === 'label') launched.resolve();
    return result;
  });
  const initial = f.calls('get').length;
  const wait = f.run(['inbox','wait'], f.env);
  await testContext().waitFor(() => assert.ok(f.calls('get').length > initial));
  await f.run(request, f.env);
  await f.run(request, f.env, 1);
  f.bd(['comments','add',f.task,'event=report kind=pushed head=' + f.head,'--actor',f.worker.name]);
  const reads = f.calls('get').length;
  await testContext().waitFor(() => assert.ok(f.calls('get').length >= reads + 4), {timeout:7500});
  assert.equal(f.calls('run').length, 0);
  f.save(f.worker);
  await launched.promise;
  const [review] = JSON.parse(f.bd(['list','--all','--metadata-field','review_task=' + f.task,'--json']));
  assert.equal(review.metadata.review_head, f.head);
  assert.equal(review.metadata.review_scope, 'api');
  assert.equal(review.metadata.model_id, plan.model);
  assert.match(f.show(review.id).design, /Inspect error handling/);
  assert.match(f.show(review.id).design, /--file <findings.json>/);
  assert.equal(f.calls('run').length, 1);
  const term = f.state().find(t => t.name === review.assignee)!;
  const reviewer = { HC_TERMINAL_ID: term.address, BEADS_ACTOR: term.name };
  const submitted = await f.run(['agent','report','--kind','done','--head',f.head,'--file',f.input('[]'),'--json'], reviewer);
  const { comment } = JSON.parse(submitted.stdout);
  f.save(f.worker, { ...term, status: { state: 'idle' } });
  assert.equal((await wait).stdout.trim(), 'task=' + review.id + ' agent=' + term.name + ' report=' + comment + ' kind=done');
  await f.run(['task','ack',review.id,'--report',comment],f.env);
  assert.match((await f.run(request, f.env, 1)).stderr, /all scopes already requested/);
}, 20000);

async function round(scopes = plan.scopes) {
  const f = setup(testContext());
  const { review, name, address, head } = JSON.parse((await f.start(['--scope','api'])).stdout);
  f.bd(['comments','add',f.epic,'event=mode flags=--watch max=1','--actor',actor]);
  f.bd(['update',f.task,'--set-metadata','review_plan=' + JSON.stringify({...plan,scopes})]);
  f.bd(['update',review,'--set-metadata','review_request=round1']);
  const worker = { HC_TERMINAL_ID: f.worker.address, BEADS_ACTOR: f.worker.name };
  const reviewer = { HC_TERMINAL_ID: address, BEADS_ACTOR: name };
  const submit = (input: string, status = 0) => f.run(['agent','report','--kind','done','--head',head,'--file',f.input(input),'--json'], reviewer, status);
  return { ...f, author: worker, reviewer, review, name, head, submit };
}

const findings = [{ id: 'B1', blocking: true, text: 'line one\n\n  verbatim = "x"' }];
test('only assigned worker receives, reads and acknowledges immutable findings after reviewer idle', async () => {
  const f = await round();
  await f.submit('[{"id":"a","text":"x"}]', 2);
  await f.submit('[{"id":"a","text":"x","blocking":"false"}]', 2);
  await f.submit(JSON.stringify([...findings,...findings]), 2);
  const { comment } = JSON.parse((await f.submit(JSON.stringify(findings))).stdout);
  await f.submit('[]', 1);
  assert.match((await f.run(['agent','watch',f.name,'--timeout','1s'])).stdout, /status=done/);
  f.bd(['update',f.review,'--notes','changed','--actor',f.name]);
  const foreignTask = f.create('w-other');
  f.bd(['update',foreignTask,'--set-metadata','review_plan=' + JSON.stringify(plan)]);
  const other = f.terminal('w-other', foreignTask);
  const reviewer = f.state().find(t => t.name === f.name)!;
  f.save(f.worker, other, reviewer);
  const foreign = { HC_TERMINAL_ID: other.address, BEADS_ACTOR: other.name };
  const read = ['agent','result',f.name,'--report',comment,'--json'];
  const ack = ['task','ack',f.review,'--report',comment];
  for (const args of [read,ack,['agent','status',f.name]]) await f.run(args,foreign,1);
  await f.run(ack,{},1);
  const waiting = f.run(['inbox','wait'], f.author);
  setTimeout(() => f.save(f.worker, other, { ...reviewer, status: { state: 'idle' } }), 800);
  const before = Date.now();
  const pointer = (await waiting).stdout;
  assert.ok(Date.now() - before >= 750);
  assert.equal(pointer.trim(), 'task=' + f.review + ' agent=' + f.name + ' report=' + comment + ' kind=done');
  assert.deepEqual(JSON.parse((await f.run(read,f.author)).stdout).findings, findings);
  await f.run(ack,f.author);
  assert.ok(f.history(f.review).some(c => c.author === f.worker.name && c.text === 'event=acked report=' + comment));
}, 15000);

test('a closed unreported round costs no scope or round', async () => {
  const f = await round();
  f.bd(['close',f.review,'--actor',f.name]);
  f.bd(['update',f.task,'--set-metadata','review_plan=' + JSON.stringify({...plan, rounds: 1})]);
  f.save(f.worker);
  const ctx = testContext();
  const initial = f.calls('get').length;
  const waiting = f.run(['inbox','wait'], {...f.env,...f.author});
  try {
    await ctx.waitFor(() => assert.ok(f.calls('get').length > initial));
    await f.run(request,f.author);
    assert.ok(f.history(f.task).some(c => c.text.includes('scope=api round=1')));
  } finally { f.save(); await waiting; }
},20000);

test('slot contention does not fail a recorded request', async () => {
  const f = planned();
  f.bd(['comments','add',f.task,'event=review-request head=' + f.head + ' scope=api round=1','--actor',f.worker.name]);
  f.save(f.worker,f.terminal('w-busy',f.create('w-busy'),{status:{state:'working',app:'pi'}}));
  const wait = f.run(['inbox','wait'],f.env);
  try {
    await testContext().waitFor(() => assert.ok(f.calls('ls').length));
    await Bun.sleep(250);
    assert.equal(f.history(f.task).some(c => c.text.includes('kind=failed')),false);
    f.save(f.worker);
    await testContext().waitFor(() => assert.equal(f.calls('run').length,1), {timeout:7000});
  } finally { f.save(); await wait; }
},12000);

test('a stale request without a waiter wakes the lead even after progress', async () => {
  const epic = bead('epic',{issue_type:'epic',metadata:{session:terminal}});
  const task = bead('task',{parent:epic.id,status:'in_progress',assignee:'w-task',metadata:{review_plan:plan}});
  const worker = {name:'w-task',address:'t-worker',state:'live',labels:{orch:terminal},status:{state:'idle',app:'pi'}};
  const events = ['event=review-request head=abcdef0 scope=api round=1','event=report kind=pushed head=abcdef0']
    .map((line,i) => ({...comment(String(i+1),line),author:worker.name}));
  const f = sessionFixture(testContext(),{beads:[epic,task],comments:{task:events},terminals:[worker]});
  assert.match((await f.run(['epic','status'])).stdout,/no worker inbox/);
  assert.match((await f.run(['inbox','wait'])).stdout,/kind=review_no_waiter/);
  const review = bead('review',{status:'in_progress',assignee:'r-api',metadata:{review_task:task.id,review_request:'1',session:terminal,scoped_epic:epic.id}});
  const state = f.read();
  const report = {...comment('3','event=report kind=done head=abcdef0\n\n[]'),author:'r-api'};
  f.save({...state,beads:[epic,task,review],comments:{task:events,review:[{...report,created_at:new Date().toISOString()}]}});
  assert.doesNotMatch((await f.run(['epic','status'])).stdout,/finished review not delivered/);
  f.save({...state,beads:[epic,task,review],comments:{task:events,review:[report]}});
  assert.match((await f.run(['epic','status'])).stdout,/finished review not delivered/);
});

test('a reviewer launch timeout removes its checkout and reports the failed request', async () => {
  const f = planned();
  f.tools.set(f.env.ORCH_REVIEW_DIFF, async (_, {signal}) => {
    await new Promise(resolve => signal!.addEventListener('abort',resolve,{once:true}));
    return {code:0,stdout:'',stderr:''};
  });
  f.bd(['comments','add',f.task,'event=review-request head=' + f.head + ' scope=api round=1','--actor',f.worker.name]);
  const wait = f.run(['inbox','wait'], {...f.env, ORCH_INBOX_TIMEOUT_MS:'500'});
  try {
    await testContext().waitFor(() => assert.ok(f.history(f.task).some(c => c.text.includes('kind=failed') && c.text.includes('review_launch_timeout'))),{timeout:3000});
    assert.doesNotMatch(f.git(f.repo,'worktree','list'),/r-topic-api/);
  } finally { f.save(); await wait; }
},8000);

test('legacy reviewer screens and status remain readable by workers and reviewers', async () => {
  const f = setup(testContext());
  const {name,address} = JSON.parse((await f.start()).stdout);
  for (const terminal of [address,f.worker.address]) {
    for (const verb of ['status','screen']) await f.run(['agent',verb,name],{HC_TERMINAL_ID:terminal});
  }
});

test('a second scope requested between one-shot waits launches on the next wait', async () => {
  const f = await round(['api','cross']);
  const { comment } = JSON.parse((await f.submit('[]')).stdout);
  const reviewer = f.state().find(t => t.name === f.name)!;
  const idle = { ...reviewer, status: { state: 'idle' } };
  f.save(f.worker, idle);
  const env = { ...f.env, ...f.author };
  assert.match((await f.run(['inbox','wait'], env)).stdout, new RegExp('report=' + comment));
  f.save({ ...f.worker, status: { state: 'working' } }, idle);
  await f.run(['task','ack',f.review,'--report',comment], env);
  assert.match((await f.run(request, env)).stdout, /scope=cross/);
  assert.equal(f.calls('run').length, 1);
  f.save(f.worker, idle);
  const waiting = f.run(['inbox','wait'], env);
  try {
    await testContext().waitFor(() => assert.ok(f.state().some(t => t.name === 'r-topic-cross')), {timeout:5000});
    assert.equal(f.calls('run').length, 2);
  } finally { f.save(); await waiting; }
}, 12000);

test('an empty busy-worker poll preserves the unacknowledged delivery time', async () => {
  const f = await round();
  const { comment } = JSON.parse((await f.submit('[]')).stdout);
  const reviewer = f.state().find(t => t.name === f.name)!;
  f.save(f.worker, { ...reviewer, status: { state: 'idle' } });
  await f.run(['inbox','wait'], f.author);
  const dir = join(f.dir, 'state', 'inbox');
  const path = join(dir, readdirSync(dir).find(name => name.endsWith('.json'))!);
  const delivered = () => JSON.parse(readFileSync(path,'utf8'))['report:' + f.review + ':' + comment];
  const first = delivered();
  assert.equal(typeof first, 'number');
  f.save({ ...f.worker, status: { state: 'working' } });
  const initial = f.calls('get').length;
  const waiting = f.run(['inbox','wait'], f.author);
  try {
    await testContext().waitFor(() => assert.ok(f.calls('get').length >= initial + 3), {timeout:4000});
  } finally { f.save(); await waiting; }
  assert.equal(delivered(), first);
}, 10000);


/** A planned scope whose first round was submitted, acknowledged and repaired, with the reviewer idle. */
async function repaired(labels: Record<string, string> = {}, items = findings) {
  const f = await round();
  const { comment } = JSON.parse((await f.submit(JSON.stringify(items))).stdout);
  const launched = f.state().find(t => t.name === f.name)!;
  const reviewer = { ...launched, status: { state: 'idle', app: 'codex' }, labels: { ...launched.labels, ...labels } };
  f.save(f.worker, reviewer);
  const env = { ...f.env, ...f.author };
  await f.run(['task','ack',f.review,'--report',comment], env);
  const commit = (message: string) => {
    writeFileSync(join(f.wt, 'change.txt'), message);
    f.git(f.wt,'commit','-am',message);
    return f.git(f.wt,'rev-parse','HEAD');
  };
  const reviews = () => JSON.parse(f.bd(['list','--all','--limit','0','--metadata-field','review_task=' + f.task,'--json']))
    .sort((a: any, b: any) => a.metadata.round - b.metadata.round);
  /** Requests the next round and keeps a waiter running until `settled` holds. */
  const next = async (settled: () => void, extra: Record<string, string> = {}) => {
    await f.run(request, env);
    const wait = f.run(['inbox','wait'], { ...env, ...extra });
    const terminals = () => f.state();
    try { await testContext().waitFor(settled, {timeout:8000}); }
    finally { const kept = terminals(); f.save(); await wait; f.save(...kept); }
  };
  return { ...f, env, comment, reviewer, reviewerEnv: f.reviewer, commit, reviews, next };
}
const resumable = { resume: 'codex resume review-session' };

test('a later planned round sends the delta to the same live reviewer and keeps earlier findings readable', async () => {
  const f = await repaired();
  const head = f.commit('repair');
  await f.next(() => assert.equal(f.calls('send').length, 1));
  const [first, second, ...rest] = f.reviews();
  assert.equal(rest.length, 0);
  assert.equal(f.calls('run').length, 1);
  assert.deepEqual([first.status, second.status, second.assignee], ['closed','in_progress',f.name]);
  assert.deepEqual([second.metadata.review_from, second.metadata.review_head, second.metadata.review_previous, second.metadata.worktree],
    [f.git(f.repo,'rev-parse',f.head+'^{tree}'), head, first.id, first.metadata.worktree]);
  assert.notEqual(second.metadata.review_request, first.metadata.review_request);
  assert.match(f.show(second.id).design, /Inspect error handling/);
  assert.match(f.show(second.id).design, /--file <findings.json>/);
  const earlier = await f.run(['agent','result',f.name,'--report',f.comment,'--json'], f.author);
  assert.deepEqual(JSON.parse(earlier.stdout).findings, findings);
}, 20000);

test('a later planned round resumes the saved session of a closed reviewer', async () => {
  const f = await repaired(resumable);
  await f.run(['agent','close',f.name]);
  f.commit('repair');
  await f.next(() => assert.equal(f.calls('run').length, 2));
  assert.ok(f.calls('run').at(-1)?.includes('review-session'));
  const second = f.reviews().at(-1);
  assert.deepEqual([second.assignee, second.metadata.review_from], [f.name, f.git(f.repo,'rev-parse',f.head+'^{tree}')]);
}, 20000);

test('a planned round after a rebase covers only the patches that changed since the last review', async () => {
  const f = await repaired(resumable);
  f.git(f.repo,'commit','--allow-empty','-qm','main moved');
  const main = f.git(f.repo,'rev-parse','main');
  f.git(f.wt,'rebase','-q','--keep-empty','main');
  const head = f.commit('repair');
  await f.next(() => assert.equal(f.calls('send').length, 1));
  const second = f.reviews().at(-1);
  assert.deepEqual([second.assignee, second.metadata.review_base, second.metadata.review_head], [f.name, main, head]);
  const range = `${f.git(f.repo,'rev-parse',f.head+'^{tree}')}..${head}`;
  assert.ok(f.show(second.id).design.includes(range));
  assert.ok((await f.run(['agent','context'], { ...f.reviewerEnv, ORCH_BEAD: second.id })).stdout.includes('\nrange: ' + range));
}, 20000);

test('a planned round stays on the delta when the reviewer session is lost', async () => {
  const f = await repaired({ resume: '' });
  await f.run(['agent','close',f.name]);
  f.commit('repair');
  await f.next(() => assert.equal(f.calls('run').length, 2));
  const second = f.reviews().at(-1);
  assert.deepEqual([second.assignee, second.metadata.review_from], [f.name, f.git(f.repo,'rev-parse',f.head+'^{tree}')]);
}, 20000);

for (const change of ['small fix', 'new request']) test('clean review needs no follow-up: ' + change, async () => {
  const f = await repaired({}, [{id:'N', text:'suggestion', blocking:false}]);
  f.commit(change);
  assert.match((await f.run(request, f.env, 1)).stderr, /no blocking findings/);
});

test('empty replay keeps blockers open and tells the requester', async () => {
  const f = await repaired();
  f.git(f.wt,'commit','--allow-empty','-qm','reword');
  assert.match((await f.run(request, f.env, 1)).stderr, /no unseen changes.*open blockers remain open/);
  assert.equal(f.reviews().length, 1);
});

test('a missing scope in a partially submitted second round still gets the delta', async () => {
  const f = await repaired();
  const head = f.commit('repair');
  await f.next(() => assert.equal(f.calls('send').length, 1));
  const {comment} = JSON.parse((await f.run(['agent','report','--kind','done','--head',head,'--file',f.input('[]'),'--json'], f.reviewerEnv)).stdout);
  await f.run(['task','ack',f.reviews().at(-1).id,'--report',comment], f.env);
  f.save(f.worker);
  f.bd(['update',f.task,'--set-metadata','review_plan=' + JSON.stringify({...plan, scopes:['api','storage']})]);
  await f.next(() => assert.equal(f.calls('run').length, 2));
  const storage = f.reviews().find((r: {metadata:{review_scope:string}}) => r.metadata.review_scope === 'storage');
  assert.equal(storage.metadata.review_from, f.git(f.repo,'rev-parse',f.head+'^{tree}'));
}, 20000);

test('one task limit spans PR creation and new scopes', async () => {
  const f = await repaired();
  f.bd(['update',f.task,'--set-metadata','review_plan=' + JSON.stringify({...plan, rounds:3})]);
  for (const n of [2,3]) {
    const head = f.commit('repair ' + n);
    if (n === 3) f.bd(['comments','add',f.task,'event=report kind=pr-opened head=' + head + ' pr=https://github.com/o/r/pull/1','--actor',f.worker.name]);
    await f.next(() => assert.equal(f.calls('send').length, n-1));
    const reviewer = f.state().find(t => t.name === f.name)!;
    const {comment} = JSON.parse((await f.run(['agent','report','--kind','done','--head',head,'--file',f.input(JSON.stringify(findings)),'--json'], f.reviewerEnv)).stdout);
    f.save(f.worker, { ...reviewer, status: { state: 'idle', app: 'codex' } });
    await f.run(['task','ack',f.reviews().at(-1).id,'--report',comment], f.env);
  }
  f.bd(['update',f.task,'--set-metadata','review_plan=' + JSON.stringify({...plan, rounds:3, scopes:['storage']})]);
  f.commit('final repair');
  assert.match((await f.run(request, f.env, 1)).stderr, /review round limit reached/);
}, 30000);

test('a round that failed to launch keeps the session and the last reviewed head for the retry', async () => {
  const f = await repaired(resumable);
  f.save(f.worker, { ...f.reviewer, state: 'finished' });
  f.commit('repair');
  await f.next(() => assert.ok(f.history(f.task).some(c => c.text.includes('kind=failed'))), { AGENT_FAULT: 'missing-program' });
  f.save(f.worker);
  const head = f.commit('more repair');
  await f.next(() => assert.ok(f.reviews().some((r: any) => r.metadata.review_head === head && r.status === 'in_progress')));
  assert.ok(f.calls('run').at(-1)?.includes('review-session'));
  const last = f.reviews().find((r: any) => r.metadata.review_head === head);
  assert.deepEqual([last.assignee, last.metadata.review_from], [f.name, f.git(f.repo,'rev-parse',f.head+'^{tree}')]);
}, 30000);

test('a plan amended to another model starts a new reviewer on the delta', async () => {
  const f = await repaired(resumable);
  await f.run(['agent','close',f.name]);
  f.bd(['update',f.task,'--set-metadata','review_plan=' + JSON.stringify({...plan, model: 'gpt-6-mini'})]);
  f.commit('repair');
  await f.next(() => assert.equal(f.calls('run').length, 2));
  const second = f.reviews().at(-1);
  assert.notEqual(second.assignee, f.name);
  assert.ok(f.show(second.id).design.includes(findings[0]?.text));
  assert.equal(second.metadata.review_from, f.git(f.repo,'rev-parse',f.head+'^{tree}'));
}, 20000);

test('a planned round retries the same request when the draft clears', async () => {
  const f = await repaired();
  const term = {...f.reviewer, argv:['claude'], status:{state:'idle',app:'claude'}, screen:'────\n❯ draft\n────'};
  f.save(f.worker, term);
  f.commit('repair');
  const reads = f.calls('read').length;
  await f.run(request, f.env);
  const wait = f.run(['inbox','wait'],{...f.env,AGENT_CONTEXT:'claude'});
  try {
    await testContext().waitFor(() => assert.ok(f.calls('read').length > reads), {timeout:5000});
    f.save(f.worker, {...term, screen:'────\n❯ \n────'});
    await testContext().waitFor(() => assert.equal(f.calls('keys').length,1), {timeout:6000});
    assert.equal(f.history(f.task).some(c => c.text.includes('kind=failed')), false);
  } finally { f.save(); await wait; }
}, 15000);

test('a planned round waits while its reviewer is still working', async () => {
  const f = await repaired();
  f.save(f.worker, { ...f.reviewer, status: { state: 'working', app: 'codex' } });
  f.bd(['comments','add',f.epic,'event=mode flags=--watch max=none','--actor',actor]);
  f.commit('repair');
  const reads = f.calls('ls').length;
  await f.next(() => assert.ok(f.calls('ls').length >= reads + 3));
  assert.equal(f.history(f.task).some(c => c.text.includes('kind=failed')), false);
  assert.equal(f.reviews().length, 1);
}, 20000);

test('one request launches separate main and visual reviewers at the same head', async () => {
  const f = planned();
  f.bd(['comments','add',f.epic,'event=mode flags=--watch max=2','--actor',actor]);
  const scopes = [
    { name: 'main', harness: 'codex', model: 'gpt-6', effort: 'high' },
    { name: 'visual', harness: 'grok', model: 'gemini-4-neon', focus: 'Exercise the UI' },
  ];
  f.bd(['update',f.task,'--set-metadata','review_plan=' + JSON.stringify({ scopes, rounds: 2 })]);
  await f.run(request, f.env);
  const waiting = f.run(['inbox','wait'], f.env);
  try {
    await testContext().waitFor(() => assert.equal(f.calls('run').length, 2), { timeout: 7000 });
    const reviews = JSON.parse(f.bd(['list','--all','--metadata-field','review_task=' + f.task,'--json']));
    assert.equal(reviews.length, 2);
    for (const { metadata: m } of reviews) {
      const scope = scopes.find(s => s.name === m.review_scope)!;
      assert.deepEqual([m.review_head,m.reviewer,m.model_id,m.model_effort], [f.head,scope.harness,scope.model,scope.effort]);
    }
  } finally { f.save(); await waiting; }
}, 15000);

test('the lead can explicitly confirm a same-family scope in a plan', async () => {
  const f = planned();
  const scopes = [{ name: 'main', harness: 'claude', model: 'claude-opus-5-6', confirmSameModelFamily: true }];
  f.bd(['update',f.task,'--set-metadata','review_plan=' + JSON.stringify({ scopes, rounds: 1 })]);
  await f.run(request, f.env);
  const waiting = f.run(['inbox','wait'], f.env);
  try {
    await testContext().waitFor(() => assert.ok(f.calls('label').length), { timeout: 7000 });
    const [review] = JSON.parse(f.bd(['list','--all','--metadata-field','review_task=' + f.task,'--json']));
    assert.equal(review.metadata.same_family, true);
  } finally { f.save(); await waiting; }
}, 15000);
