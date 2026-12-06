import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { addComment, beads, comments, type BeadComment, type BeadId } from '../adapters/bd.ts';
import { CommandError, sha256, stateDir, withLocks } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { hc, isTerminalId, type TerminalId } from '../adapters/hc.ts';
import { agent, argvParts, caller, fleet, id, kindOf, line, object, refuse, repoOf, scope, str, task, type Task } from './agent-data.ts';
import { cleanResources, closeBrowser, inside, removeTerm, sameTerminals, type ResourceStage } from './agent-resources.ts';
import { eventField } from './session-fence.ts';
import { byCommentCreation } from './session-view.ts';

const gitAt=(cwd:string,...args:string[])=>git(args,{cwd}).then(s=>s.trimEnd());
async function succeeds(effect:Promise<string>, missing=1) {
  try { await effect; return true; } catch(error) { if(error instanceof CommandError && error.code===missing) return false; throw error; }
}
async function exists(path:string) {
  try { await lstat(path); return true; } catch(error) { if(error instanceof Error && 'code' in error && error.code==='ENOENT') return false; throw error; }
}
async function canonicalWorktree(path:string) {
  // The parent survives cleanup, so aliases retain their identity after the leaf is removed.
  return await exists(path) ? realpath(path) : join(await realpath(dirname(resolve(path))), basename(path));
}
function history(events:readonly BeadComment[]) {
  return events.map(c=>({trusted:c.author.startsWith('o-'), text:c.text, name:/^event=([a-z-]+)(?: |$)/.exec(line(c.text))?.[1], field:(key:string)=>eventField(line(c.text),key)}));
}
type History=ReturnType<typeof history>;
function boundAgent(t:Task,name:string,events:History) {
  if(t.assignee!==name && events.findLast(e=>e.trusted && e.name==='dispatched')?.field('agent')!==name) refuse(`refusing: ${name} is not the agent of ${t.id}`);
}
async function port(root:string,dest:string,tip:string) {
  const checkout=await realpath(dest);
  if(inside(root,checkout)) refuse('ported checkout cannot be inside the removed worktree');
  if(await realpath(await gitAt(checkout,'rev-parse','--show-toplevel'))!==checkout) refuse('ported destination must be a checkout root');
  const dir=await mkdtemp(join(tmpdir(),'orch-port-'));
  try {
    const options={cwd:root,env:{...process.env,GIT_INDEX_FILE:join(dir,'index')}};
    await git(['read-tree',tip],options); await git(['add','-A'],options);
    const patch=await git(['diff','--cached',tip,'--binary','--no-ext-diff','--no-textconv'],options);
    if(!patch) refuse(`${root} has no uncommitted diff to verify as ported`);
    await git(['apply','-R','--check'],{cwd:checkout,input:patch});
  } finally { await rm(dir,{recursive:true,force:true}); }
}
const matchesHead = (tip: string, head: string) => head.length === 40 ? tip === head : tip.startsWith(head);
async function mergedProof(repo:string,tip:string,{ t, events }: { readonly t: Task; readonly events: History }) {
  // Settlement writes one merge record per PR; task-wide merged_sha metadata is a legacy hint only.
  const merged = str(t.meta['merged_sha']);
  const base = str(t.meta['base']).split('@')[0]?.replace(/^origin\//, '') ?? '';
  const fullSha = /^[a-f0-9]{40}$/;
  const ready = new Map<string | undefined, string>();
  const proofs: { readonly sha: string; readonly head: string | undefined; readonly target: string }[] = [];
  let primary: (typeof proofs)[number] | undefined;
  for (const e of events) {
    if (!e.trusted) continue;
    const pr = e.field('pr');
    const head = e.field('head');
    if (e.name === 'ready' && head && /^[a-f0-9]{7,40}$/.test(head)) ready.set(pr, head);
    const sha = e.field('merged_sha');
    if (e.name !== 'merged' || !sha || !fullSha.test(sha)) continue;
    // A squash receipt names the actual merged head, even if dispatch never recorded ready.
    const exactHead = pr && /^https?:\/\/\S+$/.test(pr) && head && fullSha.test(head) ? head : undefined;
    const proof = { sha, head: exactHead ?? ready.get(pr) ?? ready.get(undefined), target: e.field('target') ?? base };
    // An unscoped ready applies only to the next merge, never to a later PR.
    ready.delete(undefined);
    proofs.push(proof);
    // Task-wide merge metadata can point to a sibling that landed later.
    if (exactHead === tip) primary = proof;
  }
  const targets = new Map<string, string>();
  async function targetTip(target: string) {
    const cached = targets.get(target);
    if (cached) return cached;
    if (target.startsWith('-')) refuse('no verified merge on base');
    const ref = `refs/heads/${target}`;
    await gitAt(repo, 'check-ref-format', ref);
    await gitAt(repo, 'fetch', '-q', 'origin', ref);
    const fetched = await gitAt(repo, 'rev-parse', 'FETCH_HEAD');
    targets.set(target, fetched);
    return fetched;
  }
  primary ??= fullSha.test(merged) ? proofs.findLast(({ sha }) => sha === merged) : proofs.at(-1);
  if (!primary && !fullSha.test(merged)) refuse('no verified merge on base');
  const primarySha = primary?.sha ?? merged;
  const target = primary?.target ?? base;
  if (!target) refuse('no verified merge on base');
  const targetSha = await targetTip(target);
  if (!await succeeds(gitAt(repo, 'merge-base', '--is-ancestor', primarySha, targetSha))) refuse(`no verified merge on ${target}`);
  if (primary?.head) {
    if (!matchesHead(tip, primary.head)) refuse(`branch has commits after the merged head ${primary.head}`);
  } else if (!await succeeds(gitAt(repo, 'merge-base', '--is-ancestor', tip, targetSha))) {
    refuse(`no usable orchestrator merged head for merged_sha=${merged}; tip is not on ${target}`);
  }
  const heads = new Set<string>();
  for (const proof of proofs) {
    if (!proof.head || !proof.target) continue;
    if ((proof.sha === primarySha && proof.target === target)
      || await succeeds(gitAt(repo, 'merge-base', '--is-ancestor', proof.sha, await targetTip(proof.target)))) heads.add(proof.head);
  }
  return heads;
}
type Branch = { readonly name: string; readonly tip: string };
async function checkedOut(repo: string, ref: string): Promise<boolean> {
  return (await gitAt(repo, 'worktree', 'list', '--porcelain', '-z')).split('\0').includes(`branch ${ref}`);
}
async function branches(root:string,primary:Branch,heads:ReadonlySet<string>) {
  const remove=[primary];
  if(!heads.size) return remove;
  const log=await gitAt(root,'reflog','show','--format=%gs','HEAD');
  const names=new Set(log.split('\n').flatMap(l=>/^checkout: moving from (\S+) to (\S+)$/.exec(l)?.slice(1) ?? []));
  const checkedOut=await gitAt(root,'worktree','list','--porcelain','-z');
  for(const name of names) {
    if(name===primary.name || !await succeeds(gitAt(root,'show-ref','--verify','--quiet',`refs/heads/${name}`))) continue;
    const checked=checkedOut.split('\0').includes(`branch refs/heads/${name}`);
    const tip=await gitAt(root,'rev-parse',`refs/heads/${name}`);
    if(checked || ![...heads].some(h=>matchesHead(tip,h))) console.log(`kept branch ${name}: ${checked?'checked out elsewhere':`tip ${tip} is no merged ready head`}`);
    else remove.push({name, tip});
  }
  return remove;
}
async function requireSharedOrigin(repo: string, root: string | undefined, deleteRemote: boolean) {
  // Only inspect raw config. Git resolves the named remote itself exactly once.
  // `git config --get-regexp` exits 1 when nothing matches: no origin is a refusal, not a crash.
  const routing = (cwd: string) => gitAt(cwd, 'config', '--null', '--get-regexp', '^remote\\.origin\\.(url|pushurl)$|^url\\..*\\.(insteadof|pushinsteadof)$')
    .catch((error: unknown) => { if (error instanceof CommandError && error.code === 1) return ''; throw error; });
  const config = await routing(repo);
  if (root && await routing(root) !== config) refuse('origin differs between linked and main checkout');
  const entries = config.split('\0').filter(Boolean).map(entry => {
    const separator = entry.indexOf('\n');
    return [entry.slice(0, separator), entry.slice(separator + 1)] as const;
  });
  const [url, ...rest] = entries.filter(([key]) => key === 'remote.origin.url').map(([, value]) => value);
  if (!url || rest.length) refuse('origin must use a single fetch URL');
  const independent = (value: string) => isAbsolute(value) || /^[^/]+:/.test(value);
  const rewrites = entries.filter(([key, prefix]) => key.startsWith('url.') && url.startsWith(prefix));
  if (!independent(url) || rewrites.some(([key]) => key.endsWith('.insteadof') && !independent(key.slice(4, -'.insteadof'.length)))) {
    refuse('reap requires a worktree-independent origin');
  }
  if (!deleteRemote) return;
  const pushes = entries.filter(([key]) => key === 'remote.origin.pushurl').map(([, value]) => value);
  if (pushes.length ? pushes.length !== 1 || pushes[0] !== url : rewrites.some(([key]) => key.endsWith('.pushinsteadof'))) {
    refuse('origin must use the same fetch and push destination for reap');
  }
}
const remoteTip = async (repo: string, ref: string) =>
  (await gitAt(repo, 'ls-remote', '--heads', 'origin', ref)).split(/\s+/)[0] ?? '';
async function leasePlan(repo:string,branches:readonly Branch[],abandoned:boolean) {
  const plan=[];
  for(const {name, tip} of branches) {
    const ref=`refs/heads/${name}`;
    const remote=await remoteTip(repo, ref);
    if(remote && !abandoned && remote!==tip) {
      if(name===branches[0]?.name) refuse(`origin/${name} is not at the local tip`);
      console.log(`kept branch ${name}: origin/${name} is not at its merged head`); continue;
    }
    plan.push({name,tip,remote});
  }
  return plan;
}
type CleanupPlan = {
  readonly repo: string; readonly branch: string; readonly options: string;
  readonly operation: string; readonly generation: number;
  readonly remote: 'origin'; readonly abandoned: boolean;
  // null means deliberately untouched; an empty lease pins an absent remote ref.
  readonly refs: readonly (Branch & { readonly remote: string | null })[];
  readonly terminals: readonly { readonly name: string; readonly address: TerminalId }[];
  readonly resources: readonly ResourceStage[];
  readonly composePending: boolean;
  readonly worktreeRemoved: boolean;
};

async function loadCleanup(path: string): Promise<CleanupPlan | undefined> {
  if (!await exists(path)) return;
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!object(raw) || typeof raw['repo'] !== 'string' || typeof raw['branch'] !== 'string'
    || typeof raw['options'] !== 'string' || !Array.isArray(raw['refs'])
    || !Array.isArray(raw['terminals']) || typeof raw['worktreeRemoved'] !== 'boolean'
    || !Array.isArray(raw['resources']) || !raw['resources'].every((stage: unknown) => stage === 'browser' || stage === 'compose' || stage === 'processes')
    || typeof raw['composePending'] !== 'boolean'
    || raw['remote'] !== 'origin' || typeof raw['abandoned'] !== 'boolean'
    || typeof raw['operation'] !== 'string' || typeof raw['generation'] !== 'number') refuse('invalid saved reap plan');
  const refs = raw['refs'].map((entry: unknown) => {
    if (!object(entry) || typeof entry['name'] !== 'string' || !entry['name'] || entry['name'].startsWith('-')
      || typeof entry['tip'] !== 'string' || !/^[a-f0-9]{40,64}$/.test(entry['tip'])
      || (entry['remote'] !== null && (typeof entry['remote'] !== 'string' || (entry['remote'] && !/^[a-f0-9]{40,64}$/.test(entry['remote']))))) refuse('invalid saved reap ref');
    return { name: entry['name'], tip: entry['tip'], remote: entry['remote'] };
  });
  const terminals = raw['terminals'].map((entry: unknown) => {
    if (!object(entry) || typeof entry['name'] !== 'string' || !isTerminalId(entry['address'])) refuse('invalid saved reap terminal');
    return { name: entry['name'], address: entry['address'] };
  });
  return { repo: raw['repo'], branch: raw['branch'], options: raw['options'], refs, terminals,
    operation: raw['operation'], generation: raw['generation'], remote: raw['remote'], abandoned: raw['abandoned'],
    resources: raw['resources'], composePending: raw['composePending'], worktreeRemoved: raw['worktreeRemoved'] };
}

async function saveCleanup(path: string, plan: CleanupPlan, signal: AbortSignal): Promise<void> {
  const temp = `${path}.${process.pid}`;
  try {
    await writeFile(temp, JSON.stringify(plan), { mode: 0o600, signal });
    signal.throwIfAborted();
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

async function localTipMatches(repo: string, branch: Branch): Promise<boolean> {
  const ref = `refs/heads/${branch.name}`;
  if (!await succeeds(gitAt(repo, 'show-ref', '--verify', '--quiet', ref))) return false;
  if (await gitAt(repo, 'rev-parse', '--verify', ref) !== branch.tip) refuse(`local tip changed: ${ref}`);
  return true;
}

async function removeLocalBranch(repo: string, branch: Branch): Promise<boolean> {
  const ref = `refs/heads/${branch.name}`;
  if (!await localTipMatches(repo, branch)) return true;
  // Keep Git's checkout guard, and check the pinned OID again while Git holds the ref lock.
  const original = await gitAt(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/reference-transaction');
  const hooks = await mkdtemp(join(tmpdir(), 'orch-reap-hooks-'));
  try {
    await writeFile(join(hooks, 'reference-transaction'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { readFileSync, accessSync, constants } = require('node:fs');
const env = {...process.env, GIT_CONFIG_COUNT: process.env.ORCH_REAP_CONFIG_COUNT};
delete env.ORCH_REAP_CONFIG_COUNT;
const phase = process.argv[2], input = readFileSync(0);
const ref = ${JSON.stringify(ref)}, tip = ${JSON.stringify(branch.tip)};
if (phase === 'prepared' && input.toString().split('\\n').some(row => row.split(' ')[2] === ref)) {
  const current = spawnSync('git', ['rev-parse', '--verify', ref], { env, encoding: 'utf8' });
  if (current.status !== 0 || current.stdout.trim() !== tip) {
    console.error('local tip changed: ' + ref); process.exit(1);
  }
}
const original = ${JSON.stringify(original)};
let executable = true;
try { accessSync(original, constants.X_OK); }
catch (error) { if (!['ENOENT','ENOTDIR','EACCES'].includes(error.code)) throw error; executable = false; }
if (executable) {
  const out = spawnSync(original, [phase], { env, input, stdio: ['pipe', 'inherit', 'inherit'] });
  if (out.error) throw out.error;
  process.exit(out.status ?? 1);
}
`, { mode: 0o700 });
    const count = Number(process.env['GIT_CONFIG_COUNT'] ?? '0');
    await git(['branch', '-D', '--', branch.name], { cwd: repo, env: { ...process.env,
      GIT_CONFIG_COUNT: String(count + 1), ORCH_REAP_CONFIG_COUNT: String(count),
      [`GIT_CONFIG_KEY_${count}`]: 'core.hooksPath', [`GIT_CONFIG_VALUE_${count}`]: hooks,
    } });
    return true;
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    if (!await localTipMatches(repo, branch)) return true;
    if (!await checkedOut(repo, ref)) throw error;
    console.log(`kept branch ${branch.name}: checked out elsewhere`);
    return false;
  } finally { await rm(hooks, { recursive: true, force: true }); }
}

async function latestReviewRound(review: { readonly name: string; readonly owner: TerminalId; readonly address?: TerminalId }, requested: BeadId): Promise<BeadId | undefined> {
  const { name, owner, address } = review;
  const rounds = await beads(['list', '--assignee', name, '--all', '--brief', '--limit', '0', '--json']);
  const matches: { readonly id: BeadId; readonly event: BeadComment }[] = [];
  for (const id of new Set([requested, ...rounds.map((round) => round.id)])) {
    const events = (await comments(id)).toSorted(byCommentCreation).toReversed();
    for (const event of events) {
      if (event.author !== `o-${owner}`) continue;
      const header = line(event.text);
      const target = eventField(header, 'terminal');
      if (!isTerminalId(target) || (address && target !== address) || eventField(header, 'agent') !== name) continue;
      const kind = eventField(header, 'event');
      if (kind !== 'dispatched' || eventField(header, 'result') !== 'working') continue;
      matches.push({ id, event });
      break;
    }
  }
  return matches.toSorted((a, b) => byCommentCreation(a.event, b.event)).at(-1)?.id;
}

export async function reap(args: readonly string[]) {
  const {positionals:p,values:v}=parseArgs({args:[...args],allowPositionals:true,options:{bead:{type:'string'},reviewer:{type:'string'},full:{type:'string'},'keep-agent':{type:'boolean'},'keep-remote':{type:'boolean'},ported:{type:'string'}}});
  const bead=id(v.bead), owner=await caller();
  const record=async(stopped:string[], operation?: string)=>addComment(bead,`o-${owner}`,`event=reaped stopped=${[...new Set(stopped)].join(',')||'none'}${operation ? `\n\ncleanup=${operation}` : ''}`);
  if(v.reviewer) {
    const name=agent(v.reviewer);
    if(!name.startsWith('r-') || p.length || v.full || v.ported || v['keep-remote'] || v['keep-agent']) refuse('usage: orch reviewer close <review>');
    const initial = await sameTerminals([name], await fleet());
    const cwd = initial[0]?.cwd || str((await task(bead)).meta['worktree']);
    if (!cwd) refuse('cannot resolve reviewer lifecycle scope');
    await withLocks(await scope(owner,cwd),async()=>{
      const t=await task(bead);
      const events = history(await comments(bead));
      boundAgent(t,name,events);
      const [current] = await beads(['list','--assignee',name,'--status','in_progress','--sort','updated','--brief','--limit','1','--json']);
      const terms=await sameTerminals([name],await fleet());
      if (terms.length && current && current.id !== bead) refuse(`reviewer ${name} is serving ${current.id}`);
      for (const s of terms) {
        if (s.labels['orch']!==owner || s.cwd !== cwd) refuse('reviewer belongs to another session or worktree');
        if (!current) {
          const launchBead = argvParts(s.argv).env.find((arg) => arg.startsWith('ORCH_BEAD='))?.slice(10);
          const latest = await latestReviewRound({ name, owner, address: s.address }, bead);
          if ((latest ?? launchBead) !== bead) refuse('reviewer terminal is not bound to this round');
        }
      }
      if (terms.length === 0) {
        const latest = await latestReviewRound({ name, owner }, bead);
        if ((latest ?? current?.id ?? bead) !== bead) refuse('reviewer namespace is not bound to this round');
      }
      const stopped=await closeBrowser(name);
      for(const s of terms) { await removeTerm(s); stopped.push('reviewer'); }
      await record(stopped);
    });
    return;
  }
  if(p.length!==2 || !(v.full || v.ported || v['keep-agent']) || (v['keep-agent'] && (v.full||v.ported||v['keep-remote'])) || (v['keep-remote'] && (!v.full || v.ported))) refuse('usage: orch worker reap <task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>])');
  const path=p[0] ?? '', name=agent(p[1]), keep=!!v['keep-agent'];
  const before=await task(bead);
  const root=await canonicalWorktree(path);
  if(root==='/' || root===await realpath(homedir())) refuse(`refusing to reap ${root}`);
  const planDir = join(stateDir(), 'reap');
  const planPath = join(planDir, `${sha256(JSON.stringify([owner, bead, root, name]))}.json`);
  const options = JSON.stringify([v.full, v['keep-remote'] ?? false, v.ported]);
  const source = str(before.meta['repo']);
  const repo = await exists(root) ? await repoOf(root) : (keep ? undefined : (await loadCleanup(planPath))?.repo) ?? (source ? await repoOf(source) : '');
  if(!repo) refuse('unknown-state: removed worktree has no recorded repository');
  await withLocks(await scope(owner,repo),async(signal)=>{
    const t=await task(bead), events=history(await comments(bead)); boundAgent(t,name,events);
    if(!keep && t.status!=='closed') refuse(`refusing: ${bead} is not closed`);
    if(!t.meta['worktree'] && !t.meta['branch']) refuse(`refusing: ${bead} records no worktree or branch`);
    if(t.meta['worktree'] && await canonicalWorktree(str(t.meta['worktree']))!==root) refuse('bead worktree does not match');
    const names=keep?[name]:[`w-${name.slice(2)}`,`r-${name.slice(2)}`];
    const listed = await fleet();
    const terms = await sameTerminals(names, listed);
    const present = await exists(root);
    if(t.meta['repo'] && repo!==await repoOf(str(t.meta['repo']))) refuse('bead repo does not match repository of worktree');
    const saved = keep ? undefined : await loadCleanup(planPath);
    if (saved && (saved.repo !== repo || saved.options !== options || saved.generation !== t.generation || (t.meta['branch'] && t.meta['branch'] !== saved.branch))) refuse('saved reap plan does not match this cleanup');
    if (saved && (terms.some(s => !saved.terminals.some(pinned => pinned.name === s.name && pinned.address === s.address))
      || saved.terminals.some(pinned => listed.some(s => s.address === pinned.address && s.name !== pinned.name)))) refuse('reap recovery found a replacement terminal');
    let plan = saved;
    for(const s of terms) if(!inside(root, present ? await realpath(s.cwd) : resolve(s.cwd)) || s.labels['orch']!==owner) refuse(`terminal ${s.name} is not inside ${root} or belongs to another session`);
    if(!present && !plan) {
      const branch=str(t.meta['branch']);
      if(keep || !branch || !t.meta['worktree'] || (v.full && v.full!==branch) || terms.length || await succeeds(gitAt(repo,'show-ref','--verify','--quiet',`refs/heads/${branch}`)) || !(events.some(e=>e.trusted && e.name==='reaped' && e.field('stopped')?.split(',').includes('worktree')))) refuse('unknown-state: incomplete worktree cleanup');
      console.log(`already reaped ${root}`); return;
    }
    const onBranch = present ? await gitAt(root,'symbolic-ref','-q','--short','HEAD') : '';
    if(present && t.meta['branch'] && t.meta['branch']!==onBranch) refuse('bead branch does not match worktree branch');
    if(keep) {
      const stopped=await cleanResources(root,name,{bead,keep:true,signal}), live=terms.find(s=>s.state==='live');
      if(live) { const kind=kindOf(live);
        if(kind) await hc(['label',live.address,kind==='codex'?'hibernate=':'hibernate=ok']);
        else console.log(`cannot identify the agent program of ${name}; not labelled hibernate=ok`);
      }
      await record(stopped); return;
    }
    const branch = plan?.branch ?? v.full ?? onBranch;
    if (present && (plan?.worktreeRemoved || onBranch !== branch || branch.startsWith('-') || repo === root
      || repo !== await repoOf(root) || await realpath(await gitAt(root,'rev-parse','--show-toplevel')) !== root)) refuse('refusing: not the original linked worktree on the named branch');
    if (!present && (await gitAt(repo,'worktree','list','--porcelain','-z')).split('\0').includes(`worktree ${root}`)) refuse('worktree is still registered');
    const lastSettle=events.findLastIndex(e=>e.trusted && e.name==='settled');
    const abandoned=events[lastSettle]?.field('result')==='abandoned' && !events.slice(lastSettle+1).some(e=>['dispatched','re-instructed','handed-off','adopted','report'].includes(e.name??''));
    if (plan?.abandoned && !abandoned) refuse('saved abandonment is no longer authorized');
    if (v.ported && events[lastSettle]?.field('result') !== 'succeeded') refuse('newest orchestrator settle is not result=succeeded');
    const deleteRemote = !v.ported && !v['keep-remote'];
    const discardWork = plan?.abandoned ?? (deleteRemote && abandoned);
    // Use the same Git cwd for remote reads and writes even after removing the linked worktree.
    if (!v.ported) await requireSharedOrigin(repo, present ? root : undefined, deleteRemote);
    const checkoutMarker = present ? join(await gitAt(root, 'rev-parse', '--absolute-git-dir'), 'orch-reap-identity') : undefined;
    if (checkoutMarker && plan && (!await exists(checkoutMarker) || await readFile(checkoutMarker, 'utf8') !== plan.operation)) refuse('reap recovery found a replacement worktree');
    const primaryTip = plan?.refs.find(ref => ref.name === branch)?.tip ?? await gitAt(root,'rev-parse','HEAD');
    const heads = present && deleteRemote && !discardWork ? await mergedProof(repo, primaryTip, { t, events }) : new Set<string>();
    if (present && v.ported) await port(root, v.ported, primaryTip);
    if (present && !discardWork && !v.ported
      && (!await succeeds(gitAt(root, 'diff', '--quiet', '--ignore-submodules=none', '--'))
        || !await succeeds(gitAt(root, 'diff', '--cached', '--quiet', '--ignore-submodules=none', primaryTip, '--'))
        || await gitAt(root, 'ls-files', '--others', '--exclude-standard', '-z'))) refuse('refusing: uncommitted work');
    if (v['keep-remote'] && (present || await localTipMatches(repo, { name: branch, tip: primaryTip }))) {
      await gitAt(repo, 'fetch', '-q', 'origin', `refs/heads/${branch}`);
      if (!await succeeds(gitAt(repo, 'merge-base', '--is-ancestor', primaryTip, 'FETCH_HEAD'))) refuse('branch head not on origin');
    }
    if (!plan) {
      const remove=await branches(root,{name:branch,tip:primaryTip},heads);
      const refs=deleteRemote ? await leasePlan(repo,remove,discardWork) : remove.map(b=>({...b,remote:null}));
      plan = { repo, branch, options, operation: randomUUID(), generation: t.generation, remote: 'origin', abandoned: discardWork, refs,
        terminals: terms.map(({ name, address }) => ({ name, address })), resources: [], composePending: false, worktreeRemoved: false };
      if (!checkoutMarker) refuse('checkout is missing before reap planning');
      await writeFile(checkoutMarker, plan.operation, { mode: 0o600, signal });
      await mkdir(planDir, { recursive: true, mode: 0o700 });
      await saveCleanup(planPath, plan, signal);
    }

    const leased = [];
    const eligible = [];
    for (const b of plan.refs) {
      const ref = `refs/heads/${b.name}`;
      if (b.name !== branch && await checkedOut(repo, ref)) {
        console.log(`kept branch ${b.name}: checked out elsewhere`);
        continue;
      }
      if (b.name !== branch && present && ![...heads].some(head => matchesHead(b.tip, head))) refuse(`no verified merge for sibling ${ref}`);
      await localTipMatches(repo, b);
      eligible.push(b);
      if (b.remote === null) continue;
      const current = await remoteTip(repo, ref);
      if (current && current !== b.remote) refuse(`remote tip changed: ${ref}`);
      if (current) leased.push({ ref, remote: b.remote });
    }
    if (eligible.length !== plan.refs.length) {
      plan = { ...plan, refs: eligible };
      await saveCleanup(planPath, plan, signal);
    }
    for (const { ref, remote } of leased) {
      try { await gitAt(repo,'push','-q','--no-verify',`--force-with-lease=${ref}:${remote}`,plan.remote,`:${ref}`); }
      catch (error) {
        // The host may delete a merged branch itself (GitHub "delete branch on merge") between the lease check and the push.
        if (!(error instanceof CommandError) || await remoteTip(repo, ref)) throw error;
        console.log(`remote branch ${ref} already deleted`);
      }
    }
    if (present) {
      let progress = plan;
      const priorComposePending = plan.composePending;
      await cleanResources(root, name, { bead, keep: false, signal, checkpoint: async (stage, phase) => {
        const composePending = stage === 'compose' ? priorComposePending || phase !== undefined : progress.composePending;
        const resources = phase === 'pending' || progress.resources.includes(stage) ? progress.resources : [...progress.resources, stage];
        if (resources === progress.resources && composePending === progress.composePending) return;
        progress = { ...progress, resources, composePending };
        await saveCleanup(planPath, progress, signal);
      } });
      plan = progress;
    }
    for (const s of terms) await removeTerm(s);
    if (present) {
      if (v.ported) await port(root,v.ported,primaryTip);
      await gitAt(repo,'worktree','remove',...(v.ported || plan.abandoned ? ['--force'] : []),root);
    }
    if (!plan.worktreeRemoved) {
      plan = { ...plan, worktreeRemoved: true };
      await saveCleanup(planPath, plan, signal);
    }
    const stopped = [...plan.resources, 'worktree', ...plan.terminals.map(s => s.name.startsWith('w-') ? 'worker' : 'reviewer')];
    if (plan.refs.some(b => b.remote)) stopped.push('remote-branch');
    for(const b of plan.refs) if (await removeLocalBranch(repo, b)) stopped.push(b.name===branch?'branch':'sibling-branches');
    const { operation, terminals } = plan;
    if (await exists(root) || (await gitAt(repo,'worktree','list','--porcelain','-z')).split('\0').includes(`worktree ${root}`)
      || (await fleet()).some(s => names.includes(s.name) || terminals.some(pinned => pinned.address === s.address))) refuse('full cleanup incomplete');

    if (!events.some(e => e.trusted && e.name === 'reaped' && e.text.endsWith(`\n\ncleanup=${operation}`))) await record(stopped, operation);
    await rm(planPath, { force: true });
    const summary = present ? `full cleanup ${name}: terminals, worktree and branch ${branch} removed` : `full cleanup ${name}: reconciled ${root}`;
    if (plan.composePending) console.warn(`${summary}; Compose cleanup incomplete: unverified volumes or networks may remain; inspect them manually.`);
    else console.log(summary);
  });
}
