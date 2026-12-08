import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
const dir=process.env.AGENT_FIXTURE_DIR??process.cwd(), file=join(dir,'terminals.json');
const program=basename(process.argv[1]);
const args=process.argv.slice(2), [cmd,target,...rest]=args;
const val=(arg)=>args[args.indexOf(arg)+1];
const log=(value)=>appendFileSync(join(dir,'agent.log'),JSON.stringify(value)+'\n');
log([program,...args]);
if(program==='herdr-app') { console.log('{"spaces":[]}'); process.exit(0); }
if(program==='agent-browser') { log(['namespace',process.env.AGENT_BROWSER_NAMESPACE]); process.exit(0); }
if(program==='docker') {
 const root=process.env.AGENT_COMPOSE;
 if(root && cmd==='ps' && target==='-a') console.log(`mine\t${root}/app\nforeign\t${root}-other`);
 else if(root && args.includes('--filter')) console.log(`${cmd}-${args.at(-1).split('=').at(-1)}`);
 process.exit(0);
}
if(program==='ss'||program==='lsof') {
 const listeners=process.env.AGENT_LISTENER??'';
 if(program==='ss') console.log(listeners);
 else if(args.includes('-iTCP')) console.log([...listeners.matchAll(/pid=(\d+)/g)].map(x=>x[1]).join('\n'));
 process.exit(0);
}
if(program==='pgrep') {
 if(process.env.AGENT_PGREP_AGY==='error') { console.error('cannot inspect processes'); process.exit(2); }
 const hit=process.env.AGENT_PGREP_AGY==='1' && args.includes('agy');
 if(hit) console.log('4242');
 process.exit(hit?0:1);
}
if(program==='pi' && cmd==='--list-models') {
 console.log('provider model context\nopenai gpt-6 16K\nanthropic claude-x 16K');
 process.exit(0);
}
if(program!=='hc') process.exit(0);
const state=JSON.parse(readFileSync(file,'utf8'));
const save=()=>{writeFileSync(file+'.tmp',JSON.stringify(state));renameSync(file+'.tmp',file);};
const term=state.find(t=>t.address===target)??state.find(t=>t.name===target && t.state==='live')??state.find(t=>t.name===target);
const fail=(msg,code=1)=>{console.error(msg);process.exit(code);};
const print=(v)=>console.log(JSON.stringify(v));
const fault=process.env.AGENT_FAULT;
if(cmd==='ls') {
 const pair=args.includes('--label')?val('--label'):undefined;
 // Real hc 0.1.23 ls: filters on labels but omits labels, argv, the status object and exit_code; hc get has them.
 print({terminals:state.filter(t=>!pair||Object.entries(t.labels).some(([k,v])=>`${k}=${v}`===pair)).map(({address,name,cwd,parent,state,status,turn})=>({address,name,cwd,parent,state,status:status.state,turn}))});
} else if(cmd==='get') {
 if(!term) fail('no such terminal',3);
 if(fault==='vanish' && term.delivered) fail('vanished',3);
 if(fault==='start-turn' && term.address.startsWith('new-') && !term.turn) { term.gets=(term.gets??0)+1; if(term.gets>=2) term.turn=1; save(); }
 print(term);
} else if(cmd==='run') {
 if(fault==='before-launch') fail('launch failed before effect');
 if(state.some(t=>t.state==='live' && t.name===val('--name'))) fail('name_taken');
 const labels=Object.fromEntries(args.flatMap((v,i)=>v==='--label'?[args[i+1].split(/=(.*)/s).slice(0,2)]:[]));
 const address=`new-${randomUUID()}`;
 const t={address,name:val('--name'),cwd:val('--cwd'),parent:args.includes('--parent')?val('--parent'):null,labels,state:['finished-launch','missing-program'].includes(fault)?'finished':'live',
 ...(fault==='missing-program'?{exit_code:127}:fault==='finished-launch'?{exit_code:1}:{}),
 argv:args.slice(args.indexOf('--')+1),turn:['start-turn','idle','trust','other-trust','hook','blocked'].includes(fault)?0:1,status:{state:['trust','other-trust','hook','blocked'].includes(fault)?'blocked':['idle','start-turn'].includes(fault)?'idle':'working'},screen:''};
 if (t.name.startsWith('r-pi-') && t.argv.includes('pi') && !t.argv.some(arg => arg.includes('Load the orchestrate-worker'))) {
  t.status.state = 'idle'; t.turn = 0;
  if (fault !== 'no-model-label') t.labels.model = t.argv.includes('--model') ? val('--model') : process.env.AGENT_PI_DEFAULT ?? 'openai/gpt-6';
 }
 state.push(t);save(); if(fault==='after-launch') fail('lost launch response');print({address});
} else if(cmd==='send') {
 if(!term||fault==='send-gone') fail('gone',3);
 term.delivered=true;if(fault!=='stuck'){term.turn++;term.status.state='working';}save();if(fault==='after-send') fail('lost send response');
} else if(cmd==='keys') {
 if(!term || fault==='keys-fail') fail('invalid_params');
 const context=process.env.AGENT_CONTEXT;
 const typed=rest.slice(0,-1).map(key=>key==='space'?' ':key.startsWith('shift+')?key.slice(6).toUpperCase():key).join('');
 if(context && typed.startsWith('/compact')) term.screen=context==='compact-stuck'?'Compacting context...':'Compacted 8 messages\nctx: 30%';
 else if(context && typed==='/new') {
  if(context==='pi-exit') term.state='finished';
  else if(context==='claude') term.screen='Conversation cleared';
  else term.screen='New session started\nctx: 2%';
 } else if(typed.startsWith('/mode-model ')||typed.startsWith('/model ')) {
  if(fault!=='model-ignored') term.labels.model=typed.split(' ')[1];
 } else if(context && typed.startsWith('/handoff ')) {
  if(context==='claude') term.screen='Handoff document written to `/tmp/fixture-handoff.md`';
  else term.screen=`Handoff ready. Press Enter to start.\n${typed.slice('/handoff '.length)}`;
 } else { term.status.state='working';term.turn++; }
 save();
 if(context==='lost-enter' && rest.length===1) fail('lost context submit response');
} else if(cmd==='read') {
 if(process.env.AGENT_CONTEXT) console.log(term?.screen??'');
 else console.log([fault==='hook'?'Trust startup hooks?':'Do you trust this folder?',fault==='other-trust'?term.cwd+'-foreign':term.cwd,'❯ 1. Yes, I trust this folder'].join('\n'));
} else if(cmd==='label') {
 if(!term) fail('gone',3); const [key,value]=rest[0].split(/=(.*)/s); term.labels[key]=value;save();
} else if(cmd==='rm') {
 if(!term) fail('gone',3);if(fault==='rm-fail') fail('rm failed');state.splice(state.indexOf(term),1);save();
} else if(cmd==='interrupt') { if(!term) fail('gone',3);term.status.state='idle';save(); }
else if(cmd==='kill') { if(!term) fail('gone',3);if(fault!=='kill-ignored') term.state='finished';save(); }
else fail(`unexpected hc ${args}`);
