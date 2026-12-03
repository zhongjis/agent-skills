import { sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BeadId } from '../adapters/bd.ts';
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
const markedProcesses = String.raw`
import os, sys

marker = os.fsencode(sys.argv[1])
caller = os.getppid()
uid = os.getuid()
protected = {0, 1}

if sys.platform == 'darwin':
    import ctypes as c
    import struct
    import subprocess

    rows = [tuple(map(int, row.split())) for row in
            subprocess.check_output(['ps', '-axo', 'pid=,ppid=,uid=']).splitlines()]
    parents = {pid: ppid for pid, ppid, _ in rows}
    ancestor = caller
    while ancestor not in protected:
        protected.add(ancestor)
        ancestor = parents.get(ancestor, 0)

    libc = c.CDLL(None, use_errno=True)
    sysctl = libc.sysctl
    sysctl.argtypes = [c.POINTER(c.c_int), c.c_uint, c.c_void_p,
                       c.POINTER(c.c_size_t), c.c_void_p, c.c_size_t]
    kern, argmax, procargs2 = 1, 8, 49
    capacity = c.c_int()
    size = c.c_size_t(c.sizeof(capacity))
    if sysctl((c.c_int * 2)(kern, argmax), 2, c.byref(capacity), c.byref(size), None, 0):
        errno = c.get_errno()
        raise OSError(errno, os.strerror(errno))
    buf = c.create_string_buffer(capacity.value)
    int_size = c.sizeof(c.c_int)
    for pid, ppid, owner in rows:
        if owner != uid or pid in protected or ppid == caller:
            continue
        size.value = len(buf)
        if sysctl((c.c_int * 3)(kern, procargs2, pid), 3, buf, c.byref(size), None, 0):
            continue
        if size.value < int_size:
            continue
        argc, = struct.unpack_from('@i', buf)
        # KERN_PROCARGS2: argc, exec path, NUL padding, argv, then envp.
        _, separator, args = buf[int_size:size.value].partition(b'\0')
        if not separator or argc <= 0:
            continue
        fields = args.lstrip(b'\0').split(b'\0', argc)
        if len(fields) != argc + 1:
            continue
        for entry in fields[-1].split(b'\0')[:-1]:
            if not entry:
                break
            if entry == marker:
                print(pid)
                break
else:
    def parent(pid: int) -> int:
        with open(f'/proc/{pid}/stat', 'rb') as f:
            return int(f.read().rsplit(b')', 1)[1].split()[1])

    ancestor = caller
    while ancestor not in protected:
        protected.add(ancestor)
        try:
            ancestor = parent(ancestor)
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            break
    for entry in os.listdir('/proc'):
        if not entry.isdecimal():
            continue
        pid = int(entry)
        if pid in protected:
            continue
        path = f'/proc/{pid}'
        try:
            if os.stat(path).st_uid != uid:
                continue
            with open(path + '/environ', 'rb') as f:
                if marker in f.read().split(b'\0') and parent(pid) != caller:
                    print(pid)
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
`;
async function tcpListeners(mac:boolean) {
  if(!mac) return Array.from((await run('ss',['-ltnpH'])).matchAll(/pid=(\d+)/g),m=>m[1] ?? '');
  try { return words(await run('lsof',['-nP','-iTCP','-sTCP:LISTEN','-t'])); }
  catch(error) { if(error instanceof CommandError && error.code===1) return []; throw error; }
}
function signal(pid:number,signum:NodeJS.Signals | 0) {
  try { return process.kill(pid,signum); }
  catch(error) { if(error instanceof Error && 'code' in error && error.code==='ESRCH') return false; throw error; }
}
export type ResourceStage = 'browser' | 'compose' | 'processes';
export async function cleanResources(root:string, name:string, options: {
  readonly bead: BeadId; readonly keep: boolean; readonly signal: AbortSignal;
  readonly checkpoint?: (stage: ResourceStage, phase?: 'pending' | 'removed') => Promise<void>;
}) {
  const { bead, keep, signal: cancellation, checkpoint } = options;
  const stopped = await closeBrowser(name);
  if (stopped.length) await checkpoint?.('browser');
  if ((await compose(root, async phase => checkpoint?.('compose', phase))).length) {
    stopped.push('compose');
    await checkpoint?.('compose');
  }
  const listeners=keep ? new Set(await tcpListeners(process.platform==='darwin')) : undefined;
  // The scan excludes this CLI, its ancestors, and its own children (including the lock helper).
  const candidates=words(await run('python3',['-I','-c',markedProcesses,`ORCH_BEAD=${bead}`]));
  const victims:number[]=[];
  for(const entry of new Set(candidates)) {
    const pid=Number(entry);
    if(Number.isSafeInteger(pid) && pid>1 && (!listeners || listeners.has(entry))) { cancellation.throwIfAborted(); signal(pid,'SIGTERM'); victims.push(pid); }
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
      if (signal(pid, 0)) pending.push(pid);
      else await noteProcess();
    }
    alive = pending;
  }
  for(const pid of alive) { cancellation.throwIfAborted(); signal(pid,'SIGKILL'); await noteProcess(); }
  console.log(`processes for ${bead}: ${victims.length} stopped`);
  return stopped;
}
export async function sameTerminals(names: readonly string[], listed: readonly Terminal[]) {
  return Promise.all(listed.filter(t=>names.includes(t.name)).map(t=>snapshot(t.address)));
}
