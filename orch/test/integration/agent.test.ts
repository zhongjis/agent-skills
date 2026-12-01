import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentFixture, actor, caller } from '../fixtures/agent.ts';

const noTerminal={HC_TERMINAL_ID:''};
test('start validates host/name/worktree/claim/program/resume and excludes working non-reviewers by canonical path',t=>{
  const f=agentFixture(t), b=f.create('r-rev'); const args=['start','r-rev',f.wt,b,'--check'];
  f.run(args,noTerminal,1);f.run(args,{T3_MCP_URL:'yes'},1);f.run([...args,'--kind','missing'],{},1);
  f.run([...args,'--kind','codex','--resume','s'],{},1);f.run(['start'],{},1);
  f.run(['start','Worker',f.wt,b],{},1); f.run(['start','no-prefix',f.wt,b],{},1);
  f.run(['start','r-other',f.wt,b],{},3); f.run(['start','r-rev',join(f.dir,'missing'),b],{},1);
  f.run(['start','r-rev',f.wt,'missing-bead'],{},1);
  const link=join(f.dir,'alias');symlinkSync(f.wt,link);
  const other=f.terminal('w-work',b,{cwd:link,status:{state:'working'}});
  f.save(other);f.run(args,{},3);f.save({...other,name:''});f.run(args,{},3);
  for(const change of [{state:'finished'},{status:{state:'idle'}},{name:'r-other'},{cwd:f.repo}]) { f.save({...other,...change});f.run(args); }
  f.bd(['close',b,'--actor','r-rev']);f.run(args,{},3);
  assert.equal(f.calls('run').length,0);assert.equal(f.history(b).length,0);
});
test('per-kind launch wires session flags, interactive mode, worker identity, skill triggers, trust scope and receipt',t=>{
  const f=agentFixture(t), server='fixture-server:3307';
  // Keep bd embedded while checking that the CLI forwards the nonempty server to the worker.
  f.interposeBd("delete env.BEADS_DOLT_SHARED_SERVER; process.stdout.write(bd(...args));");
  for(const [kind,flags] of [['pi',['--session','s1']],['claude',['--resume','s1']],['agy',['--conversation=s1']],['copilot',['--resume=s1']],['codex',['--no-daemon']]] as const) {
    const name=`r-${kind}`, b=f.create(name);
    f.run(['start',name,f.wt,b,'--kind',kind,...(kind==='codex'?[]:['--resume','s1'])],{BEADS_DOLT_SHARED_SERVER:server});
    const child=f.state().find(s=>s.name===name);assert.ok(child);
    for(const flag of ['env',`AGENT_BROWSER_NAMESPACE=${name}`,`BEADS_ACTOR=${name}`,`ORCH_BEAD=${b}`,`BEADS_DIR=${join(f.dir,'.beads')}`,`BEADS_DOLT_SHARED_SERVER=${server}`,...flags]) assert.ok(child.argv.includes(flag),flag);
    assert.ok(child.argv.some(s=>s.startsWith(`PATH=${f.bin}:`)));assert.equal(child.labels['orch'],caller);assert.equal(child.labels['space'],'space-a');assert.equal(child.labels['orch-context'],'orch:worker');
    assert.equal(child.parent,caller);assert.match(child.labels['orch.in']??'',/^\d+:dispatched$/);
    const launch=f.calls('run').at(-1);assert.ok(launch?.includes('--bg') && launch.includes('--no-notify') && launch.includes('--outlive-parent'));
    const prompt=child.argv.at(-1)??'';
    if(kind==='pi') assert.deepEqual(prompt.match(/\$skill:[\w-]+|\bulw$/g),['$skill:orchestrate-worker','$skill:review-a','$skill:verify','ulw']);
    if(kind==='claude') assert.ok(prompt.startsWith('/review-a /verify '));
    if(kind==='agy'||kind==='copilot') assert.equal(child.argv.at(-2),'-i');
    assert.equal(child.argv.includes('--settings'),kind==='agy');
    if(kind==='agy') assert.deepEqual(JSON.parse(child.argv[child.argv.indexOf('--settings')+1]??'null'),{trustedWorkspaces:[f.wt]});
    assert.ok(f.history(b).some(c=>c.author===actor && c.text.startsWith(`event=dispatched receipt=${child.labels['orch.receipt']} agent=${name} `)));
    f.save();
  }
});
test('receipt reconciles concurrent starts, lost launch responses, ambiguous pending starts and slot reservations',async t=>{
  const f=agentFixture(t), a=f.create('w-first'),b=f.create('w-second');
  const start=['start','w-first',f.wt,a];
  assert.deepEqual(await Promise.all([f.concurrent(start,{}),f.concurrent(start,{})]),[0,0]);assert.equal(f.calls('run').length,1);assert.equal(f.history(a).length,1);
  f.run(['slot'],{ORCH_MAX:'1'},4);f.run(['slot','w-first'],{ORCH_MAX:'1'});f.run(['slot'],{ORCH_MAX:'0'},1);f.run(['slot'],{ORCH_MAX:'2',...noTerminal},1);
  f.run(['start','w-second',f.wt,b],{ORCH_MAX:'1'},4);f.save();
  f.run(['start','w-second',f.wt,b],{AGENT_FAULT:'after-launch'},1);
  assert.ok(f.metadata(b)['orch_intent']);f.run(['start','w-second',f.wt,b]);assert.equal(f.calls('run').length,2);assert.ok(!f.metadata(b)['orch_intent']);
  const c=f.create('w-third');f.run(['start','w-third',f.wt,c],{AGENT_FAULT:'before-launch'},1);
  assert.match(f.run(['start','w-third',f.wt,c],{},2).stderr,/unknown-state/);f.save();f.run(['slot'],{ORCH_MAX:'1'},4);
  assert.equal(f.calls('run').length,3);
});
test('start reuses an explicit operation and restarts with a distinct operation after the terminal exits',t=>{
  const f=agentFixture(t), name='w-new', bead=f.create(name), args=['start',name,f.wt,bead];
  const first=JSON.parse(f.run([...args,'--op','initial']).stdout).address;
  assert.equal(JSON.parse(f.run([...args,'--op','initial']).stdout).address,first);
  f.save(); // Pi exited on /new and its terminal was cleared.
  const second=JSON.parse(f.run([...args,'--op','after-new']).stdout).address;
  assert.notEqual(second,first);
  assert.equal(f.calls('run').length,2);
  assert.equal(new Set(f.history(bead).map(c=>/^event=dispatched receipt=(\S+)/.exec(c.text)?.[1])).size,2);
});
test('start records working when the blocked receipt becomes live and working without relaunching',t=>{
  const f=agentFixture(t), name='w-recheck', bead=f.create(name), args=['start',name,f.wt,bead,'--op','dispatch'];
  f.run(args,{AGENT_FAULT:'blocked'},2);
  const blocked=f.state().find(s=>s.name===name);assert.ok(blocked);
  f.run(args,{},2);
  const working={...blocked,status:{state:'working'}};
  f.save({...working,address:'different-address'});f.run(args,{},2);
  f.save(working);
  assert.match(f.run([...args, '--kind', 'claude'], {}, 2).stderr, /different launch inputs/);
  assert.equal(f.history(bead).length, 1);
  assert.deepEqual(JSON.parse(f.run(args).stdout),{address:blocked.address,result:'working'});
  assert.match(f.state().find(s=>s.name===name)?.labels['orch.in']??'',/^\d+:dispatched$/);
  assert.deepEqual(JSON.parse(f.run(args).stdout),{address:blocked.address});
  assert.equal(f.calls('run').length,1);
  assert.deepEqual(f.history(bead).map(c=>c.text.split('\n')[0]?.match(/result=(\w+)$/)?.[1]),['blocked','working']);
});
test('startup answers assigned trust only and distinguishes blocked, finished and an idle first turn',t=>{
  const f=agentFixture(t);
  for(const [fault,kind,code] of [['trust','claude',0],['other-trust','codex',2],['hook','claude',2],['blocked','pi',2],['finished-launch','pi',2],['start-turn','pi',0]] as const) {
    const name=`w-${fault}`,b=f.create(name);f.run(['start',name,f.wt,b,'--kind',kind],{AGENT_FAULT:fault},code);
    if(code===2 && fault!=='finished-launch') assert.match(f.history(b)[0]?.text??'',/result=blocked$/);
    if(fault==='finished-launch') assert.equal(f.history(b).length,0);
  }
  assert.equal(f.calls('keys').length,1);
});
test('send stores multiline text once, delivers only a receipt pointer, and holds on ambiguous delivery',async t=>{
  const f=agentFixture(t), name='w-send',b=f.create(name),term=f.terminal(name,b);f.save(term);
  const text='Long instructions ; $(false)\nprivate second line', path=f.input(text), args=['send',name,b,'--text-file',path];
  assert.deepEqual(await Promise.all([f.concurrent(args,{}),f.concurrent(args,{})]),[0,0]);
  const receipt=/^event=re-instructed receipt=(\S+)/.exec(f.history(b)[0]?.text??'')?.[1];assert.ok(receipt);assert.ok(f.history(b)[0]?.text.endsWith(text));
  assert.ok(f.calls('send')[0]?.at(-1)?.includes(receipt));assert.ok(!f.calls('send')[0]?.at(-1)?.includes('private second line'));assert.equal(f.calls('send').length,1);
  assert.ok(!f.calls('send')[0]?.at(-1)?.includes('$skill:'));assert.ok(!f.metadata(b)['orch_intent']);
  f.input('a fresh round');f.run([...args,'--new-context']);assert.match(f.calls('send').at(-1)?.at(-1)??'',/\$skill:verify ulw$/);
  f.input('another round');f.run(args,{AGENT_FAULT:'after-send'},1);const pending=f.metadata(b)['orch_intent'];assert.ok(pending);
  assert.match(f.run(args,{},2).stderr,/unknown-state/);assert.equal(f.calls('send').length,3);assert.equal(f.history(b).length,3);
  // Operator established it was not received. Re-running after clearing the hold reuses the persisted comment.
  f.bd(['update',b,'--unset-metadata','orch_intent']);f.run(args);assert.equal(f.history(b).length,3);
});
test('send can deliver identical text as distinct explicit operations but only once per operation',t=>{
  const f=agentFixture(t), name='w-repeat', bead=f.create(name);f.save(f.terminal(name,bead));
  const args=['send',name,bead,'--text-file',f.input('same instruction')];
  f.run(args);
  f.run([...args,'--op','repeat']);f.run([...args,'--op','repeat']);
  f.run([...args,'--op','again']);
  const receipts=f.history(bead).map(c=>/^event=re-instructed receipt=(\S+)/.exec(c.text)?.[1]);
  assert.equal(receipts.length,3);assert.equal(new Set(receipts).size,3);
  assert.equal(f.calls('send').length,3);
});
test('send refuses changed text or flags for a completed explicit operation', t => {
  const f = agentFixture(t), name = 'r-send-inputs', bead = f.create(name);
  f.save(f.terminal(name, bead));
  f.git(f.wt, 'commit', '--allow-empty', '-qm', 'reviewed change');
  const args = ['send', name, bead, '--text-file', f.input('review the patch'), '--op', 'review'];
  f.run([...args, '--last-reviewed', 'HEAD']);
  for (const flags of [['--last-reviewed', 'main'], ['--last-reviewed', 'HEAD', '--new-context']]) {
    assert.match(f.run([...args, ...flags], {}, 2).stderr, /different send inputs/);
  }
  f.input('review only the tests');
  assert.match(f.run([...args, '--last-reviewed', 'HEAD'], {}, 2).stderr, /different send inputs/);
  assert.equal(f.calls('send').length, 1);
});

test('send checks persisted explicit inputs before retrying a recorded but undelivered instruction', t => {
  const f = agentFixture(t), name = 'w-send-retry', bead = f.create(name);
  f.save(f.terminal(name, bead));
  const args = ['send', name, bead, '--text-file', f.input('first instruction'), '--op', 'retry'];
  f.run(args, { AGENT_FAULT: 'send-gone' }, 2);
  const attempts = f.calls('send').length;
  // The operator confirmed delivery failed and cleared the pending effect.
  f.bd(['update', bead, '--unset-metadata', 'orch_intent']);
  f.input('edited instruction');
  assert.match(f.run(args, {}, 2).stderr, /different send inputs/);
  assert.equal(f.calls('send').length, attempts);

  f.input('first instruction');
  assert.match(f.run(args).stdout, /sent/);
  assert.equal(f.calls('send').length, attempts + 1);
  assert.equal(f.history(bead).length, 1);
});

test('send at the slot cap refuses an idle target without writing but accepts an already-working target',t=>{
  const f=agentFixture(t), idle='w-idle', working='w-working', idleBead=f.create(idle), workingBead=f.create(working);
  f.save(f.terminal(idle,idleBead),f.terminal(working,workingBead,{status:{state:'working'}}));
  const flags=['--text-file',f.input('continue')], cap={ORCH_MAX:'1'};
  assert.match(f.run(['send',idle,idleBead,...flags],cap,4).stderr,/no free slot/);
  assert.equal(f.calls('send').length,0);assert.equal(f.history(idleBead).length,0);assert.equal(f.metadata(idleBead)['orch_intent'],undefined);
  assert.match(f.run(['send',working,workingBead,...flags],cap).stdout,/sent/);
  assert.equal(f.calls('send').length,1);
});
test('send refuses slash, blocked, absent, disappearing, mismatched assignee, invalid reviewer round and nonancestor before delivery',t=>{
  const f=agentFixture(t),name='r-rev',b=f.create(name),term=f.terminal(name,b),args=['send',name,b,'--text-file',f.input('  /new')];
  f.run([...args,'--last-reviewed','bogus'],{ORCH_MAX:'bad'},2);f.save(term);f.run(args,{},2);f.input('review this');f.run(args,{},3);
  f.run([...args,'--last-reviewed','missing'],{},3);const base=f.git(f.wt,'rev-parse','HEAD');
  f.git(f.repo,'commit','--allow-empty','-qm','not ancestor');f.run([...args,'--last-reviewed','main'],{},3);
  f.save({...term,status:{state:'blocked'}});f.run([...args,'--last-reviewed',base],{},2);assert.equal(f.history(b).length,0);
  f.save(term);f.run([...args,'--last-reviewed',base]);assert.match(f.history(b)[0]?.text??'',new RegExp(`last-reviewed=${base}`));
  assert.ok(f.calls('send').at(-1)?.at(-1)?.includes(`bd show ${b}`));
  const other=f.create('w-other');f.run(['send',name,other,'--text-file',f.input('other'),'--last-reviewed',base],{},3);
  f.run([...args,'--last-reviewed',base],{AGENT_FAULT:'send-gone'},2);
  assert.equal(f.calls('send').length,2);
});
test('unconfirmed startup and send time out without retry; a vanished target returns exit 2',t=>{
  const f=agentFixture(t),name='w-wait',b=f.create(name);
  // Replace only the CLI clock; still execute every poll through the actual hc boundary.
  const clock=join(f.dir,'fast-clock.mjs');writeFileSync(clock,"import timers from 'node:timers/promises';import {syncBuiltinESMExports} from 'node:module';timers.setTimeout=async()=>{};syncBuiltinESMExports();");
  const fast={NODE_OPTIONS:`--import=${clock}`}, start=['start',name,f.wt,b];
  f.run(start,{...fast,AGENT_FAULT:'idle'},2);assert.match(f.history(b)[0]?.text??'',/result=unconfirmed$/);
  const idle=f.state().find(s=>s.name===name);assert.ok(idle);
  f.save({...idle,turn:1});f.run(start);assert.match(f.history(b).at(-1)?.text??'',/result=working$/);
  assert.equal(f.calls('run').length,1);
  f.save(f.terminal(name,b));const args=['send',name,b,'--text-file',f.input('work')];f.run(args,{...fast,AGENT_FAULT:'stuck'},2);assert.ok(f.metadata(b)['orch_intent']);f.run(args,{},2);assert.equal(f.calls('send').length,1);
  f.bd(['update',b,'--unset-metadata','orch_intent']);f.save(f.terminal(name,b));f.input('vanishing');f.run(args,{AGENT_FAULT:'vanish'},2);
});
test('live Claude reviewer runs design slash skills after /new, then receives just the new round pointer',t=>{
  const f=agentFixture(t),name='r-claude',b=f.create(name,'$skill:axis-review');f.save(f.terminal(name,b,{status:{state:'idle',app:'claude-code'}}));
  f.run(['send',name,b,'--text-file',f.input('review'),'--last-reviewed','HEAD','--new-context']);
  assert.deepEqual(f.calls('keys')[0]?.slice(3),[...'/axis-review','enter']);assert.equal(f.calls('send').length,1);assert.ok(!f.calls('send')[0]?.at(-1)?.includes('$skill:'));
});
test('send resumes supported sessions and refuses missing executable or blocked replacement without discarding old address',t=>{
  const f=agentFixture(t);
  for(const [kind,label] of [['pi','pi --session s1'],['agy','agy --conversation=s1'],['copilot','copilot --resume=s1'],['claude','claude --resume s1']] as const) {
    const name=`w-${kind}`,b=f.create(name),old=f.terminal(name,b,{state:'finished'});f.save({...old,labels:{...old.labels,resume:label}});
    const args=['send',name,b,'--text-file',f.input('resume')];f.run(args);assert.ok(!f.state().some(s=>s.address===old.address));
    const argv=f.state().at(-1)?.argv??[];assert.ok(argv.join(' ').includes(label));
  }
  const name='w-block',b=f.create(name),old=f.terminal(name,b,{state:'finished'});f.save({...old,labels:{...old.labels,resume:'pi --session s1'}});
  const args=['send',name,b,'--text-file',f.input('restart')];
  f.save({...old,labels:{...old.labels,resume:'pi --session s1'}}); const bin=join(f.bin,'pi'),away=join(f.bin,'unavailable');renameSync(bin,away);
  try { f.run(args,{PATH:`${f.bin}:${process.env['PATH']?.split(':').filter(p=>!existsSync(join(p,'pi'))).join(':')}`},1); } finally {renameSync(away,bin);}
  assert.equal(f.history(b).length,0);f.run(args,{AGENT_FAULT:'blocked'},2);f.run(args,{},2);assert.ok(f.state().some(s=>s.address===old.address));
});
test('send-triggered revival preserves the old address until successful launch, recovers labeled launch and does not double dispatch',t=>{
  const f=agentFixture(t),name='r-revive',b=f.create(name),term=f.terminal(name,b,{state:'finished'});f.save(term);
  const args=['send',name,b,'--text-file',f.input('check delta'),'--last-reviewed','HEAD'];
  f.run(args,{},2);f.save({...term,labels:{...term.labels,resume:'env K=V pi --session rev9'}});
  f.run(args,{AGENT_FAULT:'after-launch'},1);assert.equal(f.calls('rm').length,0);
  const instruction = f.history(b)[0]?.text ?? '';
  const receipt = /^event=re-instructed receipt=(\S+)/.exec(instruction)?.[1];
  assert.ok(receipt);
  assert.match(instruction, / session=rev9 kind=pi/);
  assert.equal(f.history(b).length, 1);
  assert.equal(f.run(args).stdout.trim(),`agent ${name}: working`);
  assert.equal(f.calls('run').length,1);assert.equal(f.calls('rm')[0]?.[2],term.address);
  const replacement = f.state().at(-1);
  assert.ok(replacement);
  const expected = [instruction, `event=re-instruction-completed receipt=${receipt} agent=${name} terminal=${replacement.address}`];
  assert.deepEqual(f.history(b).map(comment => comment.text), expected);
  assert.match(replacement.labels['orch.in']??'',/^\d+:re-instructed$/);
  assert.match(replacement.argv.at(-1)??'',/receipt=\S+/);
  assert.equal(f.run(args).stdout,'');assert.equal(f.calls('send').length,0);assert.equal(f.calls('label').length,1);
  assert.deepEqual(f.history(b).map(comment => comment.text), expected);
});
test('revive rebuilds a promptless resume argv with saved env, excludes dead parent/runtime labels, removes old only after live proof',t=>{
  const f=agentFixture(t),name='w-revive',b=f.create(name),old=f.terminal(name,b,{state:'finished',parent:'t-gone'});
  const env=[`PATH=/shim dir:${f.bin}`,'SPACE=a b',`ORCH_BEAD=${b}`,`BEADS_DIR=${join(f.dir,'.beads')}`,`BEADS_ACTOR=${name}`];
  f.save({...old,argv:['env',...env,'pi','bootstrap prompt should not survive'],labels:{...old.labels,resume:'env IGNORE=1 pi --session s-2',hibernated:'123','orch.in':'stale','orch.receipt':'stale','herdr.space':'old',hibernate:'ok',space:'keep'}});
  const args=['revive',old.address];f.run(args,{...noTerminal,AGENT_FAULT:'after-launch'},1);assert.ok(f.state().some(s=>s.address===old.address));
  const addr=JSON.parse(f.run(args,noTerminal).stdout).address;const replacement=f.state().find(s=>s.address===addr);assert.ok(replacement);
  assert.deepEqual(replacement.argv,['env',...env,'pi','--session','s-2']);assert.equal(replacement.parent,null);
  assert.deepEqual(replacement.labels,{orch:caller,'orch-context':'orch:worker',space:'keep',hibernate:'ok','orch.receipt':`revive:${old.address}`});
  assert.deepEqual(JSON.parse(f.run(args,noTerminal).stdout),{address:addr});assert.equal(f.calls('run').length,1);assert.equal(f.calls('rm').length,1);
});
test('revive keeps the intent if old-terminal removal fails and the replacement then disappears', (t) => {
  const f = agentFixture(t), name = 'w-revive-rm', bead = f.create(name);
  const old = f.terminal(name, bead, { state: 'finished' });
  const original = { ...old, labels: { ...old.labels, resume: 'pi --session attempt-1' } };
  f.save(original);
  const args = ['revive', old.address];
  assert.match(f.run(args, { ...noTerminal, AGENT_FAULT: 'rm-fail' }, 1).stderr, /rm failed/);
  f.save(original);
  assert.match(f.run(args, noTerminal, 2).stderr, /pending revive/);
  assert.equal(f.calls('run').length, 1);
});

test('a finished revival receipt prevents relaunch and preserves the original terminal', (t) => {
  const f = agentFixture(t), name = 'w-failed-resume', bead = f.create(name);
  const old = f.terminal(name, bead, { state: 'finished' });
  f.save({ ...old, labels: { ...old.labels, resume: 'pi --session attempt-1' } });
  const args = ['revive', old.address];
  assert.match(f.run(args, { ...noTerminal, AGENT_FAULT: 'finished-launch' }, 2).stderr, /not live/);
  assert.match(f.run(args, noTerminal, 2).stderr, /no unique live terminal for receipt/);
  assert.equal(f.calls('run').length, 1);
  assert.ok(f.state().some(({ address }) => address === old.address));
});

test('revive refuses Codex, unbound workers, leased-away reviewers and busy checkout; a live parent is retained',t=>{
 const f=agentFixture(t),name='r-pane',b=f.create(name),old=f.terminal(name,b,{state:'finished',parent:caller}); const args=['revive',old.address];
 for(const change of [{status:{state:'done',app:'codex'},labels:{...old.labels,resume:'pi --session x'}},{labels:{...old.labels,resume:'codex resume xyz'}}]) { f.save({...old,...change});f.run(args,noTerminal,2); }
 const valid={...old,labels:{...old.labels,resume:'claude --resume sess'}};f.save({...valid,argv:['claude']});f.run(args,noTerminal,1);
 f.save({...valid,argv:['env','PATH=/no-such-shim',`ORCH_BEAD=${b}`,'claude']});f.run(args,noTerminal,1);
 f.save(valid,f.terminal('w-occupied',b,{status:{state:'working'}}));f.run(args,noTerminal,3);f.save(valid);
 const other = f.create('r-other');
 f.save({...valid, argv: ['env', `ORCH_BEAD=${other}`, 'claude']});
 f.run(args,noTerminal,3);
 f.save(valid);
 assert.equal(f.calls('run').length,0);f.run(args,noTerminal);assert.equal(f.state().at(-1)?.parent,caller);
});
test('report attributes replacement to newest assigned work, rejects unrelated PRs and falls back to launch bead',t=>{
  const f=agentFixture(t), old=f.create('w-old'),actor='r-review',b=f.create(actor), pr='https://example.invalid/r/pull/1',newPr='https://example.invalid/r/pull/2';
  f.bd(['update',b,'--set-metadata',`prs=${JSON.stringify([{url:pr}])}`]);const env={BEADS_ACTOR:actor,ORCH_BEAD:old};
  const args=['report','--kind','pr-opened','--head','abcdef1','--body-file',f.input('evidence\nsecond'),'--pr',newPr,'--replaces'];
  f.run([...args,'https://else.invalid/3'],env,1);f.run([...args,pr],env);
  assert.equal(f.history(b).at(-1)?.author,actor);assert.equal(f.history(b).at(-1)?.text,`event=report replaces=${pr} kind=pr-opened head=abcdef1 pr=${newPr}\n\nevidence\nsecond`);assert.equal(f.history(old).length,0);
  f.bd(['close',b,'--actor',actor]);f.run(['report','--kind','done','--head','1234567','--body-file',f.input('done')],{...env,ORCH_BEAD:b});assert.equal(f.history(b).length,2);
});
test('type translates slash keys once, never partially types invalid text, refuses ambiguous receipt retries',t=>{
 const f=agentFixture(t),name='w-key',b=f.create(name);f.save(f.terminal(name,b));
 for(const cmd of ['new','/','/a_b']) f.run(['type',name,cmd],{},1);
 assert.equal(f.calls('keys').length,0);const args=['type',name,'/model a/B-1.2 x','--op','first'];f.run(args);f.run(args);
 assert.deepEqual(f.calls('keys').map(c=>c.slice(3)),[['/','m','o','d','e','l','space','a','/','shift+b','-','1','.','2','space','x','enter']]);
 f.run(['type',name,'/new']);f.run(['type',name,'/new']);
 const pulse=f.state().find(s=>s.name===name)?.labels['orch.in']??'';
 assert.match(pulse,/^\d+:command$/);assert.equal(f.calls('label').length,3);
 f.run(['type',name,'/new'],{AGENT_FAULT:'keys-fail'},1);f.run(['type',name,'/new'],{},2);assert.equal(f.calls('keys').length,4);
 assert.equal(f.calls('label').length,3);assert.equal(f.state().find(s=>s.name===name)?.labels['orch.in'],pulse);
});
test('model-family resolves fixed agents, labels and latest Pi session model change without inferring from prompts',t=>{
 const f=agentFixture(t),name='w-model',b=f.create(name),term=f.terminal(name,b); const args=['model-family',name];
 for(const [app,model,family] of [['claude-code','','claude'],['codex','','gpt'],['agy','','gemini'],['pi','openai/gpt-6','gpt'],['pi','google-vertex/flash','gemini'],['copilot','vendor/other','claude']]) {
   f.save({...term,status:{state:'idle',...(app ? {app}: {})},labels:{model:model??''}});assert.equal(f.run(args).stdout.trim(),family);
 }
 const home=join(f.dir,'home','.pi','agent','sessions','wt');mkdirSync(home,{recursive:true});writeFileSync(join(home,'date_s-2.jsonl'),'{"type":"model_change","provider":"anthropic","modelId":"claude"}\r\n\r\n{"type":"message"}\r\n{"type":"model_change","provider":"google","modelId":"gemini"}');
 f.save({...term,labels:{resume:'pi --session s-2'}});assert.equal(f.run(args).stdout.trim(),'gemini');
 for(const app of ['pi','copilot','unknown']) {f.save({...term,argv:['/bin/unknown','read /bin/codex'],status:{state:'idle',app}});f.run(args,{},2);}
 f.save();f.run(args,{},2);f.run(['model-family'],{},1);
});
