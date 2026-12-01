import { randomUUID } from 'node:crypto';
import { glob, open, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { text as stdinText } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { addComment, beads, comments } from '../adapters/bd.ts';
import { CommandError, sha256, withLocks } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { hc, isTerminalId, type TerminalId } from '../adapters/hc.ts';
import { agent, argvParts, available, caller, clearIntent, complete, encode, id, intent, key, kindOf, line, maybeTerminal, object, pending, refuse, replacement, scope, sent, str, task, type Terminal } from './agent-data.ts';
import { bootstrap, confirm, launchGuards, launchWorker, resume, skills, stamp } from './agent-launch.ts';
import { show } from './intake-data.ts';
import { eventField } from './session-fence.ts';
export { start, revive } from './agent-launch.ts';
export { slot } from './agent-data.ts';
export { reap } from './agent-reap.ts';

async function body(path: string | undefined) {
  if (!path) refuse('a text file (or - for stdin) is required');
  return path === '-' ? stdinText(process.stdin) : readFile(path,'utf8');
}
async function current(actor: string, fallback: unknown) {
  const [latest] = await beads(['list','--assignee',actor,'--status','in_progress','--sort','updated','--brief','--limit','1','--json']);
  return latest?.id ?? id(fallback);
}
function httpUrl(value: string) { return /^https?:\/\/[^\s]+$/.test(value) && URL.canParse(value); }
export async function report(args: readonly string[]) {
  const {values:v}=parseArgs({args:[...args], options:{kind:{type:'string'},head:{type:'string'},pr:{type:'string'},replaces:{type:'string'},'body-file':{type:'string'}}});
  const actor=agent(process.env['BEADS_ACTOR']);
  if (!v.kind || !['ready-local','pushed','pr-opened','blocked','done'].includes(v.kind) || !v.head || !/^[a-f0-9]{7,40}$/.test(v.head)) refuse('report needs a valid --kind and --head');
  if(v.pr!==undefined && !httpUrl(v.pr)) refuse('invalid PR URL');
  if(v.kind==='pr-opened' && !v.pr) refuse('pr-opened needs --pr');
  if(v.replaces!==undefined && (!httpUrl(v.replaces) || !v.pr || v.pr===v.replaces)) refuse('--replaces needs a distinct replacement PR');
  const bead=await current(actor,process.env['ORCH_BEAD']), message=await body(v['body-file']);
  await withLocks({group:{kind:'bead',id:bead}},async()=>{
    const t=await task(bead);
    if (t.assignee && t.assignee!==actor) refuse(`bead ${bead} is assigned to another actor`);
    if (v.replaces) {
      const raw=t.meta['prs'];
      const prs: unknown=typeof raw==='string' ? JSON.parse(raw) : raw;
      const known=prs===undefined ? t.meta['pr_url']===v.replaces : Array.isArray(prs) && prs.some((p:unknown)=>p===v.replaces || (object(p) && (p['url']===v.replaces || p['pr']===v.replaces)));
      if (!known) refuse('--replaces does not name a task PR entry');
    }
    const fields=[...(v.replaces?[`replaces=${v.replaces}`]:[]),`kind=${v.kind}`,`head=${v.head}`,...(v.pr?[`pr=${v.pr}`]:[])];
    await addComment(bead,actor,`event=report ${fields.join(' ')}${message ? `\n\n${message}`:''}`);
    console.log(bead);
  });
}
function validateTarget(t: Terminal, owner: string, name: string) {
  if (t.name!==name || t.labels['orch']!==owner) refuse(`terminal ${t.address} does not belong to ${owner} as ${name}`);
}
async function missing(name:string):Promise<Terminal> { return (await maybeTerminal(name)) ?? refuse(`agent ${name}: no such terminal`,2); }
function typed(text:string) {
  if (!/^\/.+$/s.test(text)) refuse('orch type accepts slash commands only');
  return [...text].map(c=>{
    if(c===' ') return 'space';
    if(/^[A-Z]$/.test(c)) return `shift+${c.toLowerCase()}`;
    if(/^[a-z0-9',./;=\[\\\]`-]$/.test(c)) return c;
    return refuse(`cannot type ${JSON.stringify(c)} as a key`);
  });
}
export async function type(args: readonly string[]) {
  const [raw,cmd,flag,op]=args;
  if(!cmd || (args.length!==2 && (args.length!==4 || flag!=='--op' || !op?.trim()))) refuse('usage: orch type <agent> </command> [--op id]');
  const name=agent(raw), keys=typed(cmd), owner=await caller(), initial=await missing(name);
  validateTarget(initial,owner,name);
  const fallback=argvParts(initial.argv).env.find(s=>s.startsWith('ORCH_BEAD='))?.slice(10);
  const bead=await current(name,fallback);
  await withLocks(await scope(owner,initial.cwd),async()=>{
    const t=await task(bead), receipt=key(t,'type',name,[cmd,op ?? randomUUID()]);
    const leftover=pending(t,receipt);
    if(sent(t,receipt)) { if(leftover) await clearIntent(t); return; }
    const term=await missing(initial.address); validateTarget(term,owner,name);
    if(term.state!=='live' || term.status==='blocked') refuse(`agent ${name}: not live or blocked`,2);
    await intent(t,{receipt,owner},term);
    await hc(['keys',term.address,...keys,'enter']);
    await complete(t,receipt); await stamp(term.address,'command');
  });
}
function oldAddress(value:unknown) {
  const raw:unknown=typeof value==='string'?JSON.parse(value):value;
  return object(raw) && isTerminalId(raw['address']) ? raw['address'] : undefined;
}
export type PausedTurn = { readonly terminal: TerminalId; readonly turn: number };
export async function send(args: readonly string[], paused?: PausedTurn) {
  const {positionals,values:v}=parseArgs({args:[...args],allowPositionals:true,options:{'text-file':{type:'string'},worktree:{type:'string'},'new-context':{type:'boolean'},'last-reviewed':{type:'string'},op:{type:'string'}}});
  if(positionals.length!==2 || !v['text-file'] || (v.op!==undefined && !v.op.trim())) refuse('usage: orch send <name> <bead> --text-file <file|-> [--op id]');
  const name=agent(positionals[0]), bead=id(positionals[1]), owner=await caller();
  const initial=paused ? undefined : await missing(name);
  if (initial) validateTarget(initial,owner,name);
  const worktree=initial?.cwd ?? str((await task(bead)).meta['worktree']);
  if (!worktree) refuse(`no recorded worktree for paused task ${bead}`,2);
  const text=await body(v['text-file']);
  if(!text.trim()) refuse('empty instruction');
  if(/^\s*\//.test(text)) refuse('slash command: use orch type',2);
  const cwd=await realpath(v.worktree ?? worktree);
  if (cwd!==await realpath(worktree)) refuse('worktree does not match the terminal');
  await withLocks(await scope(owner,cwd),async(signal)=>{
    const inputs = [text, v['last-reviewed'] ?? '', !!v['new-context'], cwd];
    const t=await task(bead), receipt=key(t,'send',name,v.op===undefined ? inputs : [v.op]);
    const prefix=`event=re-instructed receipt=${receipt} `;
    const history = await comments(bead);
    const recorded = history.find(c => c.author === `o-${owner}` && line(c.text).startsWith(prefix));
    const completed=sent(t,receipt);
    const signature=v.op===undefined ? undefined : `send-inputs=${sha256(JSON.stringify(inputs))}`;
    if(signature && (recorded || completed) && recorded?.text.split('\n',3)[2]!==signature) {
      refuse('send --op was already used with different send inputs',2);
    }
    const leftover=pending(t,receipt);
    if (paused && t.meta['worktree']!==worktree) refuse(`worktree changed for paused task ${bead}`,2);
    if(completed) { if(leftover) await clearIntent(t); return; }
    const finish = async (target: TerminalId, restarting: boolean) => {
      if (restarting && name.startsWith('r-')) {
        const binding = `event=re-instruction-completed receipt=${receipt} agent=${name} terminal=${target}`;
        if (!history.some(c => c.author === `o-${owner}` && c.text === binding)) await addComment(bead, `o-${owner}`, binding);
      }
      await complete(t,receipt);
      await stamp(target,'re-instructed');
      if (!paused) console.log(`agent ${name}: ${restarting?'working':'sent'}`);
    };
    const recovered=await replacement(receipt);
    if(recovered) {
      const old=oldAddress(t.meta['orch_pre']);
      const launched=await missing(recovered.address); validateTarget(launched,owner,name);
      const observed=await confirm(launched.address,{name,cwd,kind:kindOf(launched),session:''},{ signal });
      if(observed!=='working') refuse(`unknown-state: replacement terminal ${name} exists but is ${observed}; old terminal kept`,2);
      if(old && old!==recovered.address && (await maybeTerminal(old))?.state==='finished') await hc(['rm',old]);
      await finish(launched.address,true); return;
    }
    if(leftover) refuse(`unknown-state: no send completion proof for ${receipt}`,2);
    const term=await missing(name); validateTarget(term,owner,name);
    if (paused && (t.status !== 'in_progress' || t.assignee !== name || term.address !== paused.terminal || term.turn !== paused.turn ||
      term.state !== 'live' || (term.status !== 'idle' && term.status !== 'done') || await realpath(term.cwd) !== cwd)) {
      refuse(`paused worker turn no longer matches ${bead}`, 2);
    }
    await available(owner,name);
    let base='';
    if(name.startsWith('r-')) {
      if(!v['last-reviewed']) refuse('reviewer requires --last-reviewed <commit>',3);
      try { base=(await git(['rev-parse','--verify','--end-of-options',`${v['last-reviewed']}^{commit}`],{cwd})).trim(); }
      catch(error) { if(error instanceof CommandError) refuse('last-reviewed is not a commit',3); throw error; }
      const review = t.meta['orch_review'];
      const pinned = object(review) && (review['reviewPr'] || review['fallbackPr']) && /^[0-9a-f]{40}$/.test(str(review['head'])) ? str(review['head']) : 'HEAD';
      try { await git(['--no-replace-objects','merge-base','--is-ancestor',base,pinned],{cwd}); }
      catch(error) { if(error instanceof CommandError && error.code===1) refuse(`last-reviewed is not an ancestor of ${pinned}`,3); throw error; }
    } else if(v['last-reviewed']) refuse('only reviewers accept --last-reviewed');
    if(t.assignee!==name || (name.startsWith('r-') && t.status!=='in_progress')) refuse(`bead ${bead} not assigned in progress to ${name}`,3);
    if(term.state==='live' && (term.status==='blocked' || term.status==='error')) refuse(`agent ${name}: blocked`,2);
    const restarting=term.state==='finished';
    const l={name,cwd,...(restarting ? resume(term) : {kind:kindOf(term),session:''})};
    if(restarting) await launchGuards(l,t,owner);
    if(recorded && eventField(line(recorded.text),'terminal')!==(restarting ? undefined : term.address)) {
      refuse(`unknown-state: send ${receipt} no longer targets the recorded terminal`,2);
    }
    const context=v['new-context'] || restarting;
    const pointer=`${context ? `Load the orchestrate-worker skill, run bd prime and bd show ${bead}. ` : ''}${base?`Use review bead ${bead} for all reads, notes and reports; ignore older ORCH_BEAD. Read its design with bd show ${bead}. `:''}Read the event=re-instructed comment with receipt=${receipt} and agent=${name} in bd comments ${bead}. Follow it, report on that bead, then end your turn; never hc send to the orchestrator.`;
    const reload=context && !restarting && l.kind==='claude' && base ? skills(t).map(s=>typed(`/${s.slice(7)}`)) : [];
    if (paused) {
      const current=await show(bead);
      const prerequisites=await Promise.all(current.deps.filter(({ type }) => type==='blocks').map(({ id }) => show(id)));
      const hold=[current,...prerequisites].find(({ metadata }) => metadata['orch_shared_release']!==undefined ||
        metadata['blocked_reason']==='shared' || metadata['blocked_reason']==='needs-user');
      if (hold) refuse(`cannot resume paused task ${bead}: ${hold.id} is held`,2);
    }
    await intent(t,{receipt,owner},term);
    if(!recorded) await addComment(bead,`o-${owner}`,`${prefix}agent=${name}${base?` bead=${bead} last-reviewed=${base}`:''}${restarting?` session=${encode(l.session)} kind=${l.kind} worktree=${encode(cwd)}`:` terminal=${term.address}`}\n\n${signature ? `${signature}\n\n` : ''}${base?`Review scope for this round (supersedes any scope in the following instructions): ${base}..HEAD\n\n`:''}${text}`);
    let target=term.address;
    if(restarting) target=await launchWorker(l,t,{owner,receipt,pointer});
    else {
      for(const keys of reload) await hc(['keys',target,...keys,'enter']);
      try { await hc(['send',target,context && l.kind==='pi' ? bootstrap(pointer,t,l) : pointer]); }
      catch(error) { if(error instanceof CommandError && error.code===3) refuse(`agent ${name}: no such terminal`,2); throw error; }
    }
    const result=await confirm(target,l,{ signal, ...(restarting ? {} : { previous: term.turn }) });
    if(result!=='working') refuse(`unknown-state: ${result==='blocked'?'blocked':'no turn started'}`,2);
    if(restarting) await hc(['rm',term.address]);
    await finish(target,restarting);
  });
}
export async function modelFamily(args: readonly string[]) {
  if(args.length!==1 || !isTerminalId(args[0])) refuse('usage: orch model-family <terminal>');
  if(process.env['HC_TERMINAL_ID']) await caller();
  const term=await missing(args[0]), kind=kindOf(term);
  if(['claude','codex','agy'].includes(kind)) { console.log(kind==='codex'?'gpt':kind==='agy'?'gemini':'claude'); return; }
  if(!['pi','copilot'].includes(kind)) refuse('unknown agent kind; read the status line',2);
  let model=str(term.labels['model']);
  if(!model && kind==='pi') {
    const session=/(?:^|\s)--session[= ]([a-zA-Z0-9_-]+)(?=\s|$)/.exec(str(term.labels['resume']))?.[1];
    if(session) for await(const path of glob(resolve(homedir(),`.pi/agent/sessions/*/*_${session}.jsonl`))) {
      await using file = await open(path);
      for await(const row of file.readLines()) {
        if (!row) continue;
        const event:unknown=JSON.parse(row);
        if(object(event) && event['type']==='model_change' && typeof event['modelId']==='string') model=`${str(event['provider'])}/${event['modelId']}`;
      }
      break;
    }
  }
  if(!model) refuse('no model label or session record; read the status line',2);
  const [,modelId]=model.toLowerCase().split(/\/(.*)/);
  console.log((modelId??model).includes('gpt')?'gpt':(modelId??model).includes('gemini') || /^google/i.test(model)?'gemini':'claude');
}
