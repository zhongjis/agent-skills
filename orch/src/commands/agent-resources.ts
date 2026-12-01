import { readdir, readlink } from 'node:fs/promises';
import { sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CommandError, executable, run } from '../adapters/exec.ts';
import { hc } from '../adapters/hc.ts';
import { maybeTerminal, snapshot, type Terminal } from './agent-data.ts';

export const inside = (root:string,path:string) => path===root || path.startsWith(root+sep);
export async function closeBrowser(name:string) {
  if (!executable('agent-browser')) return [];
  await run('agent-browser',['close','--all'],{env:{...process.env,AGENT_BROWSER_NAMESPACE:name}});
  return ['browser'];
}
export async function removeTerm(t:Terminal) {
  if (t.state==='live') {
    try { await hc(['kill',t.address]); }
    catch(error) {
      if(!(error instanceof CommandError)) throw error;
      const now=await maybeTerminal(t.address);
      if(!now) return;
      if(now.state!=='finished') throw error;
    }
  }
  await hc(['rm',t.address]);
}
const words=(s:string)=>s.trim().split(/\s+/).filter(Boolean);
async function compose(root:string, checkpoint?: (phase: 'pending' | 'removed') => Promise<void>) {
  if (!executable('docker')) return [];
  const list=await run('docker',['ps','-a','--format','{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}']);
  const projects=new Map<string,string[]>();
  for(const line of list.split('\n')) {
    const [p,cwd]=line.split('\t'); if(p && cwd) projects.set(p,[...projects.get(p)??[],cwd]);
  }
  let removed=false;
  for(const [p,paths] of projects) {
    if(!paths.every(path=>inside(root,path))) continue;
    const filter=['--filter',`label=com.docker.compose.project=${p}`];
    for(const [query,action] of [ [['ps','-aq'],['rm','-f','-v']], [['volume','ls','-q'],['volume','rm','-f']], [['network','ls','-q'],['network','rm']] ] as const) {
      const ids=words(await run('docker',[...query,...filter]));
      if(ids.length) {
        if (!removed) await checkpoint?.('pending');
        await run('docker',[...action,...ids]);
        if (!removed) await checkpoint?.('removed');
        removed=true;
      }
    }
  }
  return removed?['compose']:[];
}
async function processCwd(pid:number,mac:boolean) {
  try {
    if(mac) return (await run('lsof',['-a','-p',String(pid),'-d','cwd','-Fn'])).split('\n').find(s=>s.startsWith('n'))?.slice(1) ?? '';
    return (await readlink(`/proc/${pid}/cwd`)).replace(/ \(deleted\)$/,'');
  } catch(error) {
    if(error instanceof CommandError && mac && error.code===1) return '';
    if(error instanceof Error && 'code' in error && ['ENOENT','EACCES','ESRCH'].some(code=>error.code===code)) return '';
    throw error;
  }
}
async function processList(keep:boolean, mac:boolean) {
  if(!keep) return mac ? words(await run('ps',['-axo','pid='])) : (await readdir('/proc')).filter(s=>/^\d+$/.test(s));
  if(!mac) return Array.from((await run('ss',['-ltnpH'])).matchAll(/pid=(\d+)/g),m=>m[1] ?? '');
  try { return words(await run('lsof',['-nP','-iTCP','-sTCP:LISTEN','-t'])); }
  catch(error) { if(error instanceof CommandError && error.code===1) return []; throw error; }
}
function signal(pid:number,signum:NodeJS.Signals) {
  try { process.kill(pid,signum); }
  catch(error) { if(!(error instanceof Error && 'code' in error && error.code==='ESRCH')) throw error; }
}
export type ResourceStage = 'browser' | 'compose' | 'processes';
export async function cleanResources(root:string, name:string, options: {
  readonly keep: boolean; readonly signal: AbortSignal;
  readonly checkpoint?: (stage: ResourceStage, phase?: 'pending' | 'removed') => Promise<void>;
}) {
  const { keep, signal: cancellation, checkpoint } = options;
  const stopped = await closeBrowser(name);
  if (stopped.length) await checkpoint?.('browser');
  if ((await compose(root, async phase => checkpoint?.('compose', phase))).length) {
    stopped.push('compose');
    await checkpoint?.('compose');
  }
  const mac=process.platform==='darwin';
  const candidates=await processList(keep,mac);
  // Protect the shell's ancestors and our own flock helper, even when the caller's cwd is the worktree.
  const ancestry=mac ? await run('ps',['-axo','pid=,ppid=']) : await run('python3',['-I','-c',`import os
for pid in os.listdir('/proc'):
 if pid.isdigit():
  try:
   with open('/proc/'+pid+'/stat') as f: print(pid, f.read().rsplit(')',1)[1].split()[1])
  except (FileNotFoundError,ProcessLookupError,PermissionError): pass`]);
  const parents=new Map<number,number>();
  for(const row of ancestry.trim().split('\n')) { const [pid,ppid]=words(row).map(Number); if(pid && ppid!==undefined) parents.set(pid,ppid); }
  const spare=new Set<number>([0,1]);
  for(let p=process.pid;p>1 && !spare.has(p);p=parents.get(p) ?? 0) spare.add(p);
  for(const [pid,ppid] of parents) if(ppid===process.pid) spare.add(pid);
  const victims:number[]=[];
  for(const pid of new Set(candidates.map(Number))) {
    if(Number.isSafeInteger(pid) && pid>1 && !spare.has(pid) && inside(root,await processCwd(pid,mac))) { cancellation.throwIfAborted(); signal(pid,'SIGTERM'); victims.push(pid); }
  }
  let alive=victims;
  const noteProcess = async () => {
    if (!stopped.includes('processes')) {
      await checkpoint?.('processes');
      stopped.push('processes');
    }
  };
  for(let i=0;alive.length && i<5;i++) {
    await delay(1000, undefined, { signal: cancellation });
    const pending: number[] = [];
    for (const pid of alive) {
      if (inside(root, await processCwd(pid, mac))) pending.push(pid);
      else await noteProcess();
    }
    alive = pending;
  }
  for(const pid of alive) { cancellation.throwIfAborted(); signal(pid,'SIGKILL'); await noteProcess(); }
  console.log(`processes under ${root}: ${victims.length} stopped`);
  return stopped;
}
export async function sameTerminals(names: readonly string[], listed: readonly Terminal[]) {
  return Promise.all(listed.filter(t=>names.includes(t.name)).map(t=>snapshot(t.address)));
}
