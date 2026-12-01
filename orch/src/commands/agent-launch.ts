import { access, constants, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { addComment, comments } from '../adapters/bd.ts';
import { CommandError, executable, sha256, withLocks } from '../adapters/exec.ts';
import { hc, isTerminalId, type TerminalId } from '../adapters/hc.ts';
import { agent, argvParts, available, caller, clearIntent, encode, fleet, id, intent, key, kindOf, line, maybeTerminal, object, pending, refuse, replacement, scope, snapshot, str, task, type Task, type Terminal } from './agent-data.ts';
import { eventField } from './session-fence.ts';

export type Launch = { readonly name: string; readonly cwd: string; readonly kind: string; readonly session: string; readonly savedPath?: string; readonly program?: string };
export function skills(t: Task) { return [...new Set(t.design.match(/\$skill:[a-zA-Z0-9_-]+/g))].sort(); }
export function bootstrap(prompt: string, t: Task, launch: Launch): string {
  const tokens = skills(t);
  if (launch.kind === 'pi') return [prompt,'$skill:orchestrate-worker',...tokens,'ulw'].join(' ');
  if (!launch.name.startsWith('r-')) return prompt;
  if (launch.kind === 'claude') return [...tokens.map(s => `/${s.slice(7)}`),prompt].join(' ');
  return [prompt, ...tokens.map(s => `Load the ${s.slice(7)} skill and use it for this review.`)].join(' ');
}
function resumeArgs(kind: string, session: string) {
  if (!session) return [];
  switch (kind) {
    case 'pi': return ['--session',session];
    case 'claude': return ['--resume',session];
    case 'agy': return [`--conversation=${session}`];
    case 'copilot': return [`--resume=${session}`];
    default: return refuse(`cannot resume a ${kind} worker`);
  }
}
export function resume(t: Terminal) {
  const parts = argvParts(str(t.labels['resume']).trim().split(/\s+/));
  const kind = basename(parts.cmd[0] ?? '');
  if (kind === 'codex' || kindOf(t) === 'codex') refuse('cannot revive Codex', 2);
  const flags = { pi: '--session', claude: '--resume', agy: '--conversation', copilot: '--resume' } as const;
  const flag = Object.entries(flags).find(([candidate]) => candidate === kind)?.[1];
  if (!flag) refuse(`${t.name}: unknown resumable kind`, 2);
  const at = parts.cmd.findIndex(w => w === flag || w.startsWith(`${flag}=`));
  const session = flag && at > 0 ? parts.cmd[at]?.slice(flag.length+1) || parts.cmd[at+1] : '';
  if (!session || session.startsWith('-')) refuse(`${t.name}: finished without a resumable session`, 2);
  return {kind, session, parts};
}
export async function launchGuards(l: Launch, t: Task, owner: TerminalId) {
  if (t.assignee !== l.name || (l.name.startsWith('r-') && t.status !== 'in_progress')) {
    refuse(`${l.name.startsWith('r-') ? 'review bead' : 'bead'} ${t.id} is not assigned ${l.name.startsWith('r-') ? 'in progress ' : ''}to ${l.name}`,3);
  }
  if (!(await stat(l.cwd)).isDirectory()) refuse(`no worktree ${l.cwd}`);
  const terminals = await fleet();
  if (terminals.some(s => s.name === l.name && s.state === 'live')) refuse(`name_taken: ${l.name}`);
  if (l.name.startsWith('r-')) {
    for (const s of terminals) {
      if (s.state === 'live' && s.status === 'working' && !s.name.startsWith('r-') && await realpath(s.cwd) === l.cwd) {
        refuse(`${s.address} working in worktree ${l.cwd}`,3);
      }
    }
  }
  resumeArgs(l.kind,l.session);
  if (l.savedPath !== undefined || l.program?.includes('/')) {
    const program = l.program ?? l.kind;
    const candidates = program.includes('/') ? [resolve(l.cwd,program)] : (l.savedPath ?? '').split(delimiter).map(dir => resolve(l.cwd,dir,program));
    let found = false;
    for (const file of candidates) {
      try { await access(file,constants.X_OK); if ((await stat(file)).isFile()) { found=true; break; } }
      catch(error) { if (!(error instanceof Error && 'code' in error && ['ENOENT','ENOTDIR','EACCES','ELOOP'].some(code=>error.code===code))) throw error; }
    }
    if(!found) refuse(`agent program ${program} not found on saved PATH`);
  } else if (!executable(l.kind)) refuse(`agent program ${l.kind} not found on PATH`);
  await available(owner);
}
export async function runTerminal(args: readonly string[]) {
  const out: unknown = JSON.parse(await hc(['run','--bg','--json','--no-notify',...args]));
  if (!object(out) || !isTerminalId(out['address'])) refuse('unknown-state: hc run supplied no address',2);
  return out['address'];
}
export async function launchWorker(l: Launch, t: Task, effect: { readonly owner: TerminalId; readonly receipt: string; readonly pointer: string; readonly inputs?: string }) {
  const parent = await snapshot(effect.owner);
  const space = str(parent.labels['space'] || parent.labels['herdr.space']);
  return runTerminal(['--name',l.name,'--cwd',l.cwd,'--parent', effect.owner,'--outlive-parent',
    '--label',`orch=${effect.owner}`,'--label','orch-context=orch:worker','--label',`orch.receipt=${effect.receipt}`,
    ...(effect.inputs ? ['--label', `orch.inputs=${effect.inputs}`] : []),
    ...(space ? ['--label',`space=${space}`] : []),'--','env',`PATH=${process.env['PATH'] ?? ''}`,`AGENT_BROWSER_NAMESPACE=${l.name}`,`BEADS_ACTOR=${l.name}`,`ORCH_BEAD=${t.id}`,
    `BEADS_DIR=${process.env['BEADS_DIR'] ?? ''}`,`BEADS_DOLT_SHARED_SERVER=${process.env['BEADS_DOLT_SHARED_SERVER'] ?? ''}`, l.kind,
    ...(l.kind === 'codex' ? ['--no-daemon'] : []), ...resumeArgs(l.kind,l.session),
    ...(l.kind === 'agy' ? ['--settings', JSON.stringify({trustedWorkspaces:[l.cwd]})] : []), ...(['agy','copilot'].includes(l.kind) ? ['-i'] : []),
    bootstrap(effect.pointer,t,l)]);
}
// Approve only a recognized, selected folder-trust choice showing the exact canonical checkout.
function folderTrust(screen: string, l: Launch): boolean {
  if (!['codex','agy','claude'].includes(l.kind) || /hook|plugin|(?:allow|approve) (?:command|tool)/i.test(screen)) return false;
  const lines = screen.split('\n').map(s => s.replace(/^[│┃\s]+|[│┃\s]+$/gu,''));
  return lines.some(s => s === l.cwd || s === `Working directory: ${l.cwd}`) &&
    lines.some(s => /^[❯›>]\s*(?:1[.)]\s*)?Yes, (?:I )?trust (?:this|the) (?:folder|directory|workspace)[.!]?$/i.test(s));
}
export async function confirm(address: TerminalId, l: Launch, options: { readonly signal: AbortSignal; readonly previous?: number; readonly recheck?: boolean }) {
  const { signal, previous, recheck } = options;
  let answered = false;
  for (let n=0; n<30; n++) {
    const t = await maybeTerminal(address);
    if (!t) refuse(`agent ${l.name}: no such terminal`,2);
    if (t.state !== 'live') refuse(`agent ${l.name}: terminal ${t.state}`,2);
    if (t.status === 'blocked' || t.status === 'error') {
      if (!recheck && previous === undefined && t.status === 'blocked' && !answered && resolve(t.cwd) === l.cwd && folderTrust(await hc(['read',address,'--lines','0']),l)) {
        await hc(['keys',address,'enter']); answered = true;
      } else return 'blocked';
    } else if (t.status === 'working' || t.turn > (previous ?? 0)) return 'working';
    if (n < 29) await delay(2000, undefined, { signal });
  }
  return 'unconfirmed';
}
export async function stamp(address: TerminalId, action: string) {
  try { await hc(['label',address,`orch.in=${Date.now()}:${action}`]); }
  catch (error) { if (!(error instanceof CommandError)) throw error; console.error(`warning: ${error.message}`); }
}
export async function start(args: readonly string[]) {
  const [rawName,path,rawId,...opts] = args;
  if (!path || !rawId) refuse('usage: orch start <name> <worktree> <bead> [--kind kind] [--resume session] [--op id] [--check]');
  const name=agent(rawName), bead=id(rawId), owner=await caller();
  let kind='pi', session='', check=false, op: string | undefined;
  for (let i=0;i<opts.length;i++) {
    const opt=opts[i], value=opts[i+1];
    if (opt==='--check') check=true;
    else if (opt==='--kind' && value) { kind=value; i++; }
    else if (opt==='--resume' && value) { session=value; i++; }
    else if (opt==='--op' && value?.trim() && !value.startsWith('--')) { op=value; i++; }
    else refuse('usage: orch start: invalid option');
  }
  const cwd=await realpath(path), l={name,cwd,kind,session};
  await withLocks(await scope(owner,cwd), async (signal) => {
    const t=await task(bead);
    if (check) { await launchGuards(l,t,owner); return; }
    const receipt=key(t,'start',name,op===undefined ? [cwd,kind,session] : [op]);
    const leftover=pending(t,receipt);
    const event=(await comments(bead)).findLast(c => c.author===`o-${owner}` && line(c.text).startsWith(`event=dispatched receipt=${receipt} `));
    const inputs = op === undefined ? undefined : sha256(JSON.stringify([cwd, kind, session]));
    if (event && inputs && !event.text.endsWith(`\n\nlaunch-inputs=${inputs}`)) refuse('start --op was already used with different launch inputs', 2);
    const previousResult=event && eventField(line(event.text),'result');
    const previousAddress=event && eventField(line(event.text),'terminal');
    if (previousResult==='working') {
      if (leftover) await clearIntent(t);
      console.log(JSON.stringify({address:previousAddress})); return;
    }
    const found=await replacement(receipt);
    if (found && (found.name!==name || found.labels['orch']!==owner || (inputs && found.labels['orch.inputs'] !== inputs) || (event && found.address!==previousAddress))) {
      refuse(`unknown-state: terminal does not match dispatch ${receipt}`,2);
    }
    let address=found?.address;
    if (!address) {
      if (event) {
        if (leftover) await clearIntent(t);
        refuse(`unknown-state: previous dispatch ${previousResult}`,2);
      }
      if (leftover) refuse(`unknown-state: pending start ${receipt}`,2);
      await launchGuards(l,t,owner); await intent(t,{receipt,owner});
      address=await launchWorker(l,t,{owner,receipt,...(inputs ? { inputs } : {}),pointer:`Load the orchestrate-worker skill, run bd prime, run bd show ${bead}, and work that bead. Read its latest event=re-instructed comment with agent=${name} in bd comments ${bead} for any later instructions.`});
    }
    const result=await confirm(address,l,{ signal, recheck: event!==undefined });
    if (result!==previousResult) await addComment(bead,`o-${owner}`,`event=dispatched receipt=${receipt} agent=${name} terminal=${address} worktree=${encode(cwd)} kind=${encode(kind)} result=${result}${inputs ? `\n\nlaunch-inputs=${inputs}` : ''}`);
    if (!event || leftover) await clearIntent(t);
    if (result!=='working') refuse(`unknown-state: agent ${name}: ${result}`,2);
    await stamp(address,'dispatched'); console.log(JSON.stringify({address,result}));
  });
}

async function removeFinished(address:TerminalId) {
  // Another caller reconciling the same atomic receipt can remove the source first.
  try { await hc(['rm',address]); } catch(error) { if(!(error instanceof CommandError && error.code===3)) throw error; }
}
export async function revive(args: readonly string[]) {
  const [address]=args;
  if(args.length!==1 || !isTerminalId(address)) refuse('usage: orch revive <finished-address>');
  if(process.env['HC_TERMINAL_ID']) await caller();
  const receipt=`revive:${address}`;
  const known=await replacement(receipt);
  const original=await maybeTerminal(address);
  if (original && original.address!==address) refuse('revive needs the finished address, not its name');
  const anchor=original ?? known ?? refuse('finished orchestrated terminal not found');
  const owner=anchor.labels['orch'];
  if (!isTerminalId(owner) || anchor.labels['orch-context']!=='orch:worker') refuse('not an orchestrated worker');
  const env=argvParts(anchor.argv).env;
  const saved=env.length ? env : argvParts(str(anchor.labels['resume']).trim().split(/\s+/)).env;
  const envValue=(name:string) => saved.find(s=>s.startsWith(`${name}=`))?.slice(name.length+1);
  const bead=id(envValue('ORCH_BEAD'));
  // The panel does not inherit the worker's database or shim PATH. Use the saved identity for its launch checks.
  const previous=new Map<string,string|undefined>();
  try {
    for(const k of ['BEADS_DIR','BEADS_DOLT_SHARED_SERVER']) {
      const v=envValue(k); if(v!==undefined) { previous.set(k,process.env[k]); process.env[k]=v; }
    }
    await withLocks(await scope(owner,anchor.cwd),async()=>{
      const existing=await replacement(receipt);
      const old=await maybeTerminal(address);
      if (old && old.state!=='finished') refuse('terminal is still running');
      let next=existing?.address;
      if (!next) {
        if (!old || old.labels['orch-context']!=='orch:worker') refuse('finished orchestrated terminal not found');
        const {kind,session,parts}=resume(old), name=agent(old.name), cwd=await realpath(old.cwd);
        const t=await task(bead);
        if (pending(t, receipt)) refuse(`unknown-state: pending revive ${receipt}`, 2);
        const savedPath=envValue('PATH');
        await launchGuards({name,cwd,kind,session,program:parts.cmd[0] ?? kind,...(savedPath===undefined?{}:{savedPath})},t,owner);
        const labels=Object.entries(old.labels).filter(([k,v])=>!(/^(resume(?:\.pid)?|hibernated|hibernate|settled|snoozed|orch\.in|orch\.receipt|where)$|^herdr\./.test(k)) || (k==='hibernate' && v==='ok'));
        const parent=isTerminalId(old.parent) && (await maybeTerminal(old.parent))?.state==='live' ? old.parent : '';
        await intent(t, { receipt, owner });
        next=await runTerminal(['--cwd',cwd,'--name',name,...(parent?['--parent',parent]:['--no-parent']),...(old.diesWithParent?[]:['--outlive-parent']),
          ...labels.flatMap(([k,v])=>['--label',`${k}=${v}`]),'--label',`orch.receipt=${receipt}`,'--','env',...saved,...parts.cmd]);
      }
      if ((await snapshot(next)).state!=='live') refuse('unknown-state: replacement is not live; old terminal kept',2);
      if(old) await removeFinished(address);
      const current = await task(bead);
      if (current.pendingReceipt === receipt) await clearIntent(current);
      console.log(JSON.stringify({address:next}));
    });
  } finally { for(const [k,v] of previous) { if(v===undefined) delete process.env[k]; else process.env[k]=v; } }
}
