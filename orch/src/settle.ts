import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { agentName, beadId, parse } from './launch.ts';
import { addComment, bd, field, json, object, readBeads, show } from './bd.ts';
import type { Bead } from './bd.ts';
import { CommandError, exit, gh, sha256, stateDir, withLocks, readInput, requireOrchestrator, uncertain, usage } from './exec.ts';
import { checkoutIdentity, git, githubRepoOf, present, sourceOrigins, worktrees } from './git-repo.ts';
import { hc } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, fleet, kindOf, refuse, repoOf, str } from './activity.ts';
import { cleanResources, inside, removeTerm } from './resources.ts';
import { taskFacts } from './events.ts';
import type { History } from './events.ts';
import { closeReviewUnlocked } from './reviewer.ts';

const gitAt=(cwd:string,...args:string[])=>git(args,{cwd}).then(s=>s.trimEnd());
async function succeeds(effect:Promise<string>, missing=1) {
  try { await effect; return true; } catch(error) { if(error instanceof CommandError && error.code===missing) return false; throw error; }
}
const oid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
async function fetchOid(repo: string, sha: string) {
  await gitAt(repo, '--no-replace-objects', 'fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', sha);
}
async function githubTip(repo: string, target: string, authorized?: string) {
  await gitAt(repo, 'check-ref-format', `refs/heads/${target}`);
  const authority = authorized ?? githubRepoOf(await sourceOrigins(repo)) ?? refuse('source origin must identify one GitHub repository');
  const refPath = target.split('/').map(encodeURIComponent).join('/');
  const tip = (await gh(['api', `repos/${authority}/git/ref/heads/${refPath}`, '--jq', '.object.sha'], {cwd:repo})).trim();
  if (!oid(tip)) refuse('invalid GitHub target tip');
  await fetchOid(repo, tip);
  return tip;
}
async function port(root:string,dest:string,tip:string) {
  const checkout=await realpath(dest);
  if(inside(root,checkout)) refuse('ported checkout cannot be inside the removed worktree');
  if(await realpath(await gitAt(checkout,'rev-parse','--show-toplevel'))!==checkout) refuse('ported destination must be a checkout root');
  if (!await succeeds(gitAt(checkout,'--no-replace-objects','merge-base','--is-ancestor',tip,'HEAD')) &&
      (await gitAt(checkout,'--no-replace-objects','rev-list','--merges',`HEAD..${tip}`) ||
       (await gitAt(checkout,'--no-replace-objects','cherry','HEAD',tip)).split('\n').some(line => line.startsWith('+')))) refuse('ported destination lacks committed work');
  const dir=await mkdtemp(join(tmpdir(),'orch-port-'));
  try {
    const options={cwd:root,env:{...process.env,GIT_INDEX_FILE:join(dir,'index')}};
    await git(['--no-replace-objects','read-tree',tip],options); await git(['add','-A'],options);
    const patch=await git(['--no-replace-objects','diff','--cached',tip,'--binary','--no-ext-diff','--no-textconv'],options);
    if(!patch) refuse(`${root} has no uncommitted diff to verify as ported`);
    await git(['apply','-R','--check'],{cwd:checkout,input:patch});
  } finally { await rm(dir,{recursive:true,force:true}); }
}
const matchesHead = (tip: string, head: string) => head.length === 40 ? tip === head : tip.startsWith(head);
async function mergedProof(repo:string,tip:string,{ t, events }: { readonly t: Bead; readonly events: History }) {
  // Settlement writes one merge record per PR; task-wide merged_sha metadata is a legacy hint only.
  const merged = str(t.metadata['merged_sha']);
  const base = str(t.metadata['base']).split('@')[0]?.replace(/^origin\//, '') ?? '';
  const fullSha = /^[a-f0-9]{40}$/;
  const ready = new Map<string | undefined, string>();
  const proofs: { readonly sha: string; readonly head: string | undefined; readonly target: string }[] = [];
  let primary: (typeof proofs)[number] | undefined;
  for (const e of events) {
    const pr = e.fields.get('pr');
    const head = e.fields.get('head');
    if (e.name === 'ready' && head && /^[a-f0-9]{7,40}$/.test(head)) ready.set(pr, head);
    const sha = e.fields.get('merged_sha');
    if (e.name !== 'merged' || !sha || !fullSha.test(sha)) continue;
    // A squash receipt names the actual merged head, even if dispatch never recorded ready.
    const exactHead = pr && /^https?:\/\/\S+$/.test(pr) && head && fullSha.test(head) ? head : undefined;
    const proof = { sha, head: exactHead ?? ready.get(pr) ?? ready.get(undefined), target: e.fields.get('target') ?? base };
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
    const fetched = await githubTip(repo, target);
    targets.set(target, fetched);
    return fetched;
  }
  primary ??= fullSha.test(merged) ? proofs.findLast(({ sha }) => sha === merged) : proofs.at(-1);
  if (!primary && !fullSha.test(merged)) refuse('no verified merge on base');
  const primarySha = primary?.sha ?? merged;
  const target = primary?.target ?? base;
  if (!target) refuse('no verified merge on base');
  const targetSha = await targetTip(target);
  if (!await succeeds(gitAt(repo, '--no-replace-objects', 'merge-base', '--is-ancestor', primarySha, targetSha))) refuse(`no verified merge on ${target}`);
  if (primary?.head) {
    if (!matchesHead(tip, primary.head)) refuse(`branch has commits after the merged head ${primary.head}`);
  } else if (!await succeeds(gitAt(repo, '--no-replace-objects', 'merge-base', '--is-ancestor', tip, targetSha))) {
    refuse(`no usable orchestrator merged head for merged_sha=${merged}; tip is not on ${target}`);
  }
  const heads = new Set<string>();
  for (const proof of proofs) {
    if (!proof.head || !proof.target) continue;
    if ((proof.sha === primarySha && proof.target === target)
      || await succeeds(gitAt(repo, '--no-replace-objects', 'merge-base', '--is-ancestor', proof.sha, await targetTip(proof.target)))) heads.add(proof.head);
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

type Facts = Awaited<ReturnType<typeof taskFacts>>;
type Scope = { readonly owner: TerminalId; readonly repo: string; readonly epic: Bead; readonly signal: AbortSignal; readonly writing: () => void };
type Mode = { readonly full?: string | undefined; readonly ported?: string | undefined; readonly keepRemote?: boolean | undefined };
async function rootEpic(task: Bead) {
  while (task.parents[0]) task = await show(task.parents[0]);
  return task;
}
async function locked(key: string, action: (scope: Scope, facts: Facts) => Promise<void>) {
  const id = beadId(key);
  let wrote = false;
  const writing = () => { wrote = true; };
  try {
    const owner = await requireOrchestrator(), initial = await show(id), epic = await rootEpic(initial);
    const source = (t: Bead, e: Bead) => field(t.metadata, 'repo') || field(e.metadata, 'repo') || process.cwd();
    const repo = await repoOf(source(initial, epic));
    await withLocks({session:owner, group:{kind:'epic', id:epic.id}, repo}, async signal => {
      const facts = await taskFacts(id), current = await rootEpic(facts.task);
      if (current.id !== epic.id || current.metadata['session'] !== owner || repo !== await repoOf(source(facts.task, current))) refuse(`${key} is not a task of this terminal's session or repository`);
      await action({owner, repo, epic:current, signal, writing}, facts);
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (wrote) uncertain(error.message);
    // Git also uses 128 for ordinary fatal errors; signal exits start at 129.
    if (error instanceof CommandError && (error.code === exit.usage || error.code > 128)) throw error;
    refuse(error.message);
  }
}

// V2 did not store the bead in the body. The exact hash, checkout marker and pinned
// ref/lease bind a simple plan. Never infer permissions from an ambiguous saved plan.
async function legacyPlan(key: readonly string[], branch: string, mode: Mode) {
  const dir = join(stateDir(), 'reap');
  if (!await present(dir)) return;
  const path = join(dir, `${sha256(JSON.stringify(key))}.json`);
  let saved: unknown;
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.json')) continue;
    const entry = join(dir, file), raw = json(await readFile(entry, 'utf8'), entry);
    if (entry === path) saved = raw;
    else if (object(raw) && raw['bead'] === key[1]) refuse(`v2 reap journal belongs to another cleanup identity: inspect ${entry} before retrying`);
  }
  if (saved === undefined) return;
  const stop = () => refuse(`cannot safely drain v2 reap journal: inspect ${path} and reconcile its pinned resources manually`);
  if (!object(saved) || saved['branch'] !== branch || saved['options'] !== JSON.stringify([mode.full, !!mode.keepRemote, mode.ported]) || typeof saved['operation'] !== 'string'
      || saved['abandoned'] !== false || saved['remote'] !== 'origin' || saved['composePending'] !== false || !Array.isArray(saved['resources']) || !Array.isArray(saved['refs']) || saved['refs'].length !== 1 || !Array.isArray(saved['terminals'])) return stop();
  const ref: unknown = saved['refs'][0];
  if (!object(ref) || ref['name'] !== branch || !oid(ref['tip']) || (mode.keepRemote || mode.ported ? ref['remote'] !== null : ref['remote'] !== '' && ref['remote'] !== ref['tip'])) return stop();
  const terminals = saved['terminals'].map((t: unknown) => object(t) && typeof t['address'] === 'string' && typeof t['name'] === 'string' ? {address:t['address'],name:t['name']} : stop());
  return { path, tip:ref['tip'], remote:ref['remote'], terminals, raw:saved, stop };
}

async function reapUnlocked({owner, repo, signal, writing}: Scope, {task, events, workers}: Facts, mode: Mode) {
  const bead = task.id, keep = !mode.full, {ported, keepRemote} = mode;
  const name = agentName(/^w-/.test(task.assignee) ? task.assignee : [...workers].at(-1));
  const trusted = events.filter(e => e.comment.author === `o-${owner}`);
  const record = (stopped: string[]) => addComment(bead, `o-${owner}`, `event=reaped stopped=${[...new Set(stopped)].join(',') || 'none'}`);
  const path = field(task.metadata, 'worktree'), branch = field(task.metadata, 'branch');
  if (!isAbsolute(path) || !branch || branch.startsWith('-') || (!keep && (branch !== mode.full || task.status !== 'closed'))) refuse('full cleanup requires closed task with its recorded worktree and branch');
  const entry = await present(path), root = entry ? await realpath(path) : join(await realpath(dirname(path)), basename(path));
  if (root === '/' || root === await realpath(homedir()) || repo === root) refuse(`refusing to reap ${root}`);
  const trees = await worktrees(repo), ref = `refs/heads/${branch}`;
  await gitAt(repo, 'check-ref-format', ref);
  const checkout = trees.find(tree => tree.path === root);
  if (entry ? checkout?.branch !== ref || await repoOf(root) !== repo || await gitAt(root,'symbolic-ref','HEAD') !== ref : checkout !== undefined) refuse('not the recorded registered worktree and branch');
  const names = keep ? [name] : [name, `r-${name.slice(2)}`];
  const listed = await fleet(), terms = listed.filter(t => names.includes(t.name));
  const journal = await legacyPlan([owner,bead,root,name], branch, mode);
  if (journal && (journal.raw['repo'] !== repo || journal.raw['generation'] !== 1 ||
    terms.some(t => !journal.terminals.some(p => p.address === t.address && p.name === t.name)) || journal.terminals.some(p => listed.some(t => t.address === p.address && t.name !== p.name)))) journal.stop();
  const verifyCheckout = async () => {
    if (journal) {
      const marker = join(await gitAt(root,'rev-parse','--absolute-git-dir'), 'orch-reap-identity');
      if (journal.raw['worktreeRemoved'] !== false || !await present(marker) || await readFile(marker,'utf8') !== journal.raw['operation']) journal.stop();
    }
    const identity = task.metadata['checkout_identity'];
    if (identity !== undefined) {
      if (await checkoutIdentity(root, bead) !== identity) refuse('replacement worktree: checkout identity changed');
    } else if (!keep && !journal) {
      // A legacy checkout must strictly predate the recorded close. A coarse timestamp
      // cannot distinguish a same-second close from a same-second replacement.
      const closed = Date.parse(task.closedAt);
      const admin = await present(await gitAt(root,'rev-parse','--absolute-git-dir'));
      if (!admin?.birthtimeMs || !(admin.birthtimeMs < closed)) refuse('cannot prove checkout predates task close: possible replacement worktree');
    }
  };
  if (entry) await verifyCheckout();
  for (const t of terms) {
    const dispatched = trusted.findLast(e => e.name === 'dispatched' && e.fields.get('agent') === t.name)?.fields.get('terminal');
    if (!entry || t.labels['orch'] !== owner || !inside(root, await realpath(t.cwd)) || (dispatched && dispatched !== t.address) ||
        !argvParts(t.argv).env.includes(`ORCH_BEAD=${bead}`)) refuse(`replacement terminal ${t.name} is not bound to ${bead} at ${root}`);
  }
  if (keep) {
    if (!entry) refuse('cannot clean resources of an absent checkout');
    writing();
    const stopped = await cleanResources(root,name,{bead,keep,signal});
    const live = terms.find(t => t.state === 'live');
    if (live && kindOf(live)) await hc(['label',live.address,kindOf(live)==='codex'?'hibernate=':'hibernate=ok']);
    await record(stopped); return;
  }
  const removeRemote = !ported && !keepRemote;
  const remoteTip = async (name: string) => {
    const ref = `refs/heads/${name}`;
    return (await gitAt(repo,'ls-remote','--heads','origin',ref)).split('\n').find(line=>line.endsWith(`\t${ref}`))?.split('\t')[0] ?? '';
  };
  if (removeRemote || keepRemote) {
    const pushes = (await gitAt(repo,'remote','get-url','--push','--all','origin')).split('\n');
    if (removeRemote) {
      const authorized = githubRepoOf(await sourceOrigins(repo));
      if (!authorized || githubRepoOf(pushes) !== authorized) refuse('origin push destination is not the authorized GitHub repository');
    }
    const fetches = (await gitAt(repo,'remote','get-url','--all','origin')).split('\n');
    const fetchIdentity = githubRepoOf(fetches);
    const sameGitHub = fetchIdentity && fetchIdentity === githubRepoOf(pushes);
    if (pushes.length !== 1 || fetches.length !== 1 || (pushes[0] !== fetches[0] && !sameGitHub)) refuse('cannot verify remote refs: origin fetch and push destinations differ');
  }
  const existsRef = await succeeds(gitAt(repo,'show-ref','--verify','--quiet',ref));
  if (entry && !existsRef) refuse('cannot verify HEAD of the registered worktree');
  if (!entry && !existsRef && !journal && trusted.some(e => e.name === 'reaped' && e.fields.get('stopped')?.split(',').includes('worktree'))) return;
  if (!entry && (trees.some(tree => tree.branch === ref) || ported)) refuse('cleanup pending: missing worktree; cannot prove ownership of remaining ref');
  const receipts = trusted.filter(e => e.name === 'merged' && oid(e.fields.get('head')) && e.fields.get('target'));
  const tip = journal?.tip ?? (existsRef ? await gitAt(repo,'rev-parse',ref) : receipts.at(-1)?.fields.get('head') ?? '');
  if (!entry && !journal && !receipts.some(e=>e.fields.get('head')===tip)) refuse('cleanup pending: missing worktree without a matching merged head and target');
  if (journal && existsRef && await gitAt(repo,'rev-parse',ref) !== tip) journal.stop();
  if (!entry && !existsRef && !journal && removeRemote && await remoteTip(branch)) refuse('cleanup pending: cannot attribute remote branch without its local ref');
  const heads = removeRemote || (!entry && !journal) ? await mergedProof(repo,tip,{t:task, events:trusted}) : new Set<string>();
  const targets = new Set([field(task.metadata,'base').split('@')[0]?.replace(/^origin\//,''), ...trusted.filter(e=>e.name==='merged').map(e=>e.fields.get('target'))]);
  if (targets.has(branch)) refuse('cannot delete the landing branch');
  if (ported) {
    if (trusted.findLast(e=>e.name==='settled')?.fields.get('result') !== 'succeeded') refuse('port requires result=succeeded');
    await port(root,ported,tip);
  } else if (entry && await gitAt(root,'--no-replace-objects','status','--porcelain','--untracked-files=all','--ignore-submodules=none')) refuse('refusing: uncommitted work');
  if (keepRemote) {
    const upstream = await remoteTip(branch);
    if (!oid(upstream)) refuse('branch is not published');
    await fetchOid(repo, upstream);
    if (!await succeeds(gitAt(repo,'--no-replace-objects','merge-base','--is-ancestor',tip,upstream))) refuse('branch head not on origin');
  }
  const primary = {name:branch,tip};
  const primaryRemote = removeRemote ? await remoteTip(branch) : '';
  if (primaryRemote && primaryRemote !== tip) refuse(`remote tip changed: ${ref}`);
  if ((await worktrees(repo)).some(tree=>tree.branch===ref && tree.path!==root)) refuse(`primary branch ${branch} checked out elsewhere`);
  const refs = entry && !journal ? await branches(root,primary,heads) : [primary];
  const stopped: string[] = [];
  // Finish siblings while the task's worktree reflog still identifies them on retry.
  for (const b of [...refs.slice(1), primary]) {
    const r = `refs/heads/${b.name}`;
    const upstream = b === primary ? primaryRemote : await remoteTip(b.name);
    if ((await worktrees(repo)).some(tree => tree.branch === r && tree.path !== root) || targets.has(b.name)) {
      if (b === primary) refuse(`primary branch ${branch} checked out elsewhere`);
      console.log(`kept branch ${b.name}: checked out elsewhere or landing branch`); continue;
    }
    if (journal && upstream && upstream !== journal.remote) journal.stop();
    if (upstream && upstream !== b.tip) { console.log(`kept branch ${b.name}: remote tip changed`); continue; }
    await localTipMatches(repo,b);
    if (upstream) {
      try { await gitAt(repo,'push','--no-verify',`--force-with-lease=${r}:${b.tip}`,'origin','--delete',r); }
      catch (error) {
        const after = await remoteTip(b.name).catch(() => undefined);
        if (after === undefined) {
          writing();
          throw error;
        }
        if (after) throw error;
      }
      writing(); stopped.push('remote-branch');
    }
    if (b === primary && entry) {
      writing();
      stopped.push(...await cleanResources(root,name,{bead,keep:false,signal}));
      for (const t of terms) { await removeTerm(t); stopped.push(t.name === name ? 'worker' : 'reviewer'); }
      if ((await fleet()).some(t=>names.includes(t.name))) refuse('replacement terminal present before worktree removal');
      if (!await localTipMatches(repo,b) || await gitAt(root,'symbolic-ref','HEAD') !== ref || (await present(root))?.ino !== entry.ino) refuse('replacement worktree or branch');
      if (ported) await port(root,ported,tip);
      await verifyCheckout();
      await gitAt(repo,'worktree','remove',...(ported?['--force']:[]),'--',root);
    }
    writing();
    if (await removeLocalBranch(repo,b)) stopped.push(b===primary?'branch':'sibling-branches');
    else if (b === primary) refuse('primary branch checked out elsewhere');
  }
  await record([...stopped,'worktree']);
  if (journal) await rm(journal.path);
}

export async function reap(args: readonly string[]) {
  const {values:v,positionals:p} = parse(args,{full:{type:'string'},'keep-agent':{type:'boolean'},'keep-remote':{type:'boolean'},ported:{type:'string'}},1);
  if (p.length !== 1 || !p[0] || (v['keep-agent'] ? v.full !== undefined || v.ported !== undefined || v['keep-remote'] : !v.full || (v['keep-remote'] && v.ported !== undefined) || v.ported === '')) usage('usage: orch worker reap <task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>])');
  await locked(p[0], (scope, facts) => reapUnlocked(scope, facts, {full:v.full, keepRemote:v['keep-remote'], ported:v.ported}));
}

async function verifyPr(scope: Scope, task: Bead, url: string) {
  const {repo, epic} = scope;
  if (!isAbsolute(field(task.metadata,'repo') || field(epic.metadata,'repo'))) refuse('PR requires a recorded source checkout');
  const authorized = githubRepoOf(await sourceOrigins(repo));
  const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
  if (!authorized || !match || match[1]?.toLowerCase() !== authorized) refuse(`PR repository is not authorized: ${url}`);
  const pr = json(await gh(['pr','view',url,'--json','url,state,baseRefName,headRefOid,mergeCommit'],{cwd:repo}),'gh pr view');
  if (!object(pr) || str(pr['url']).toLowerCase() !== `https://github.com/${authorized}/pull/${match[2]}` || pr['state'] !== 'MERGED' || !oid(pr['headRefOid']) || !object(pr['mergeCommit']) || !oid(pr['mergeCommit']['oid'])) refuse(`no verified merged PR at ${url}`);
  const definition = task.metadata['orch_definition'];
  const d = typeof definition === 'string' ? json(definition,'orch_definition') : definition;
  const landing = object(d) ? d['landing'] : undefined;
  const expected = task.metadata['target'] ?? (object(landing) ? landing['target'] : undefined) ?? epic.metadata['target'];
  const target = pr['baseRefName'];
  if (typeof target !== 'string' || !target || (expected !== undefined && target !== expected)) refuse(`PR target mismatch: ${url}`);
  const sha = pr['mergeCommit']['oid'], tip = await githubTip(repo,target,authorized);
  if (!await succeeds(gitAt(repo,'--no-replace-objects','cat-file','-e',`${sha}^{commit}`),128)) await fetchOid(repo,sha);
  if (!await succeeds(gitAt(repo,'--no-replace-objects','merge-base','--is-ancestor',sha,tip))) refuse(`merge ${sha} is not on GitHub's ${target}`);
  return {url, sha, head:pr['headRefOid'], target};
}

export async function settle(args: readonly string[]) {
  const {values,positionals:p} = parse(args,{result:{type:'string'},file:{type:'string'}},1);
  const result = values.result ?? '';
  if (p.length !== 1 || !p[0] || !['succeeded','blocked','failed','uncertain'].includes(result)) usage('usage: settle <task> --result succeeded|failed|blocked|uncertain [--file <evidence.md>]');
  const evidence = values.file ? await readInput(values.file) : '';
  await locked(p[0],async (scope, facts) => {
    const {task, workers, events, urls} = facts, actor = `o-${scope.owner}`;
    const own = events.filter(e => e.comment.author === actor);
    if (result === 'succeeded') {
      if (!urls.length && events.some(e => e.name === 'report' && workers.has(e.comment.author) && ['pushed','pr-opened'].includes(e.fields.get('kind') ?? ''))) refuse('published work has no recorded PR');
      const receipts = [];
      for (const url of urls) receipts.push(await verifyPr(scope,task,url));
      for (const {url,sha,head,target} of receipts) {
        if (own.some(e => e.name === 'merged' && e.fields.get('pr') === url && e.fields.get('merged_sha') === sha && e.fields.get('head') === head && e.fields.get('target') === target)) continue;
        scope.writing();
        await addComment(task.id,actor,`event=merged sha=${sha} merged_sha=${sha} head=${head} target=${target} pr=${url}`);
      }
      if (task.status !== 'closed') {
        const claimant = task.assignee || actor;
        if (claimant !== actor && !workers.has(claimant)) refuse(`unexpected claimant ${claimant}`);
        scope.writing();
        await bd(['close',task.id,'--actor',claimant]);
      }
      for (const parent of task.parents) {
        const batch = await show(parent);
        if (batch.metadata['batch'] === true && batch.status !== 'closed') {
          const children = await readBeads(['list','--parent',parent,'--all','--limit','0']);
          if (children.length && children.every(c=>c.status==='closed')) {
            scope.writing();
            await bd(['close',parent,'--actor',actor]);
          }
        }
      }
    }
    if (own.findLast(e=>e.name==='settled')?.fields.get('result') !== result) {
      scope.writing();
      await addComment(task.id,actor,`event=settled result=${result}${evidence?`\n\n${evidence}`:''}`);
    }
    const pending: string[] = [];
    const attempt = async (what: string, run: () => Promise<void>) => {
      try { await run(); } catch (error) { if (!(error instanceof Error)) throw error; pending.push(`${what}: ${error.message}`); }
    };
    await attempt('reviews',async()=>{
      const reviews = await readBeads(['list','--metadata-field',`review_task=${task.id}`,'--all','--status','open,in_progress,blocked,closed','--limit','0']);
      for (const review of reviews.toSorted((a,b)=>b.created_at.localeCompare(a.created_at))) {
        if (review.status === 'closed' && review.metadata['session'] !== scope.owner) continue;
        await attempt(review.id,()=>closeReviewUnlocked(scope.owner,review.id,scope.signal));
      }
    });
    if (task.metadata['worktree'] && workers.size) await attempt('worker',async()=>{
      const full = result === 'succeeded' && urls.length ? field(task.metadata,'branch') || refuse('no branch recorded') : undefined;
      await reapUnlocked(scope,await taskFacts(task.id),{full});
    });
    console.log(`settled ${task.id} result=${result}; ${pending.length ? `cleanup pending:\n${pending.join('\n')}\nrerun: orch task settle ${task.id} --result ${result}` : 'cleanup done'}`);
  });
}
