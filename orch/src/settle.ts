import { buildCommand } from '@stricli/core';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { agentName, beadId } from './launch.ts';
import { addComment, close, field, json, metadataField, object, readBeads, show } from './bd.ts';
import type { Bead } from './bd.ts';
import { CommandError, envelope, exit, gh, home, sha256, stateDir, withLocks, readInput, requireOrchestrator, uncertain, usage } from './exec.ts';
import { assertValidRef, checkoutIdentity, git, githubRepoOf, present, sourceOrigins, worktrees } from './git-repo.ts';
import { hc } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, fleet, kindOf, refuse, repoOf, str } from './activity.ts';
import { cleanResources, inside, planResources, removeTerm } from './resources.ts';
import { parseEvent, taskFacts } from './events.ts';
import type { History } from './events.ts';
import { closeReviewUnlocked } from './reviewer.ts';
import { emit, jsonFlag, stringFlag, usageLine } from './flags.ts';

const gitAt=(cwd:string,...args:string[])=>git(args,{cwd}).then(s=>s.trimEnd());
async function succeeds(effect:Promise<string>, missing=1) {
  try { await effect; return true; } catch(error) { if(error instanceof CommandError && error.code===missing) return false; throw error; }
}
const oid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
async function ensureCommit(proofGit: ProofGit, sha: string) {
  if (!await succeeds(proofGit('cat-file', '-e', `${sha}^{commit}`), 128)) {
    await proofGit('fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', sha);
  }
}
async function githubTip({ repo, proofGit }: Scope, target: string, authorized?: string) {
  assertValidRef(`refs/heads/${target}`);
  const authority = authorized ?? githubRepoOf(await sourceOrigins(repo)) ?? refuse('source origin must identify one GitHub repository');
  const refPath = target.split('/').map(encodeURIComponent).join('/');
  const tip = (await gh(['api', `repos/${authority}/git/ref/heads/${refPath}`, '--jq', '.object.sha'], {cwd:repo})).trim();
  if (!oid(tip)) refuse('invalid GitHub target tip');
  await ensureCommit(proofGit, tip);
  return tip;
}
async function port(scope: Scope, root: string, input: { readonly dest: string; readonly tip: string }) {
  const { dest, tip } = input;
  const checkout=await realpath(resolve(process.cwd(), dest));
  if(inside(root,checkout)) refuse('ported checkout cannot be inside the removed worktree');
  if(await realpath(await gitAt(checkout,'rev-parse','--show-toplevel'))!==checkout) refuse('ported destination must be a checkout root');
  if (!await succeeds(gitAt(checkout,'--no-replace-objects','merge-base','--is-ancestor',tip,'HEAD')) &&
      (await gitAt(checkout,'--no-replace-objects','rev-list','--merges',`HEAD..${tip}`) ||
       (await gitAt(checkout,'--no-replace-objects','cherry','HEAD',tip)).split('\n').some(line => line.startsWith('+')))) refuse('ported destination lacks committed work');
  const dir=await mkdtemp(join(tmpdir(),'orch-port-'));
  try {
    const env = scope.dryRun ? await scope.scratchEnv() : process.env;
    const options={cwd:root,env:{...env,GIT_INDEX_FILE:join(dir,'index')}};
    await git(['--no-replace-objects','read-tree',tip],options); await git(['add','-A'],options);
    const patch=await git(['--no-replace-objects','diff','--cached',tip,'--binary','--no-ext-diff','--no-textconv'],options);
    if(!patch) refuse(`${root} has no uncommitted diff to verify as ported`);
    await git(['apply','-R','--check'],{cwd:checkout,input:patch});
  } finally { await rm(dir,{recursive:true,force:true}); }
}
const matchesHead = (tip: string, head: string) => head.length === 40 ? tip === head : tip.startsWith(head);
async function mergedProof(scope: Scope, tip: string, input: { readonly task: Bead; readonly events: readonly ReapEvent[]; readonly authorized: string | undefined }) {
  const { task: t, events, authorized } = input;
  const { proofGit } = scope;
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
    const fetched = await githubTip(scope, target, authorized);
    targets.set(target, fetched);
    return fetched;
  }
  primary ??= fullSha.test(merged) ? proofs.findLast(({ sha }) => sha === merged) : proofs.at(-1);
  if (!primary && !fullSha.test(merged)) refuse('no verified merge on base');
  const primarySha = primary?.sha ?? merged;
  const target = primary?.target ?? base;
  if (!target) refuse('no verified merge on base');
  const targetSha = await targetTip(target);
  if (!await succeeds(proofGit('merge-base', '--is-ancestor', primarySha, targetSha))) refuse(`no verified merge on ${target}`);
  if (primary?.head) {
    if (!matchesHead(tip, primary.head)) refuse(`branch has commits after the merged head ${primary.head}`);
  } else if (!await succeeds(proofGit('merge-base', '--is-ancestor', tip, targetSha))) {
    refuse(`no usable orchestrator merged head for merged_sha=${merged}; tip is not on ${target}`);
  }
  const heads = new Set<string>();
  for (const proof of proofs) {
    if (!proof.head || !proof.target) continue;
    if ((proof.sha === primarySha && proof.target === target)
      || await succeeds(proofGit('merge-base', '--is-ancestor', proof.sha, await targetTip(proof.target)))) heads.add(proof.head);
  }
  return heads;
}
type Branch = { readonly name: string; readonly tip: string };
async function localRef(repo: string, ref: string): Promise<string | undefined> {
  try { return await gitAt(repo, 'rev-parse', '--verify', '--quiet', ref); }
  catch (error) { if (error instanceof CommandError && error.code === 1) return undefined; throw error; }
}
async function checkedOut(repo: string, ref: string): Promise<boolean> {
  return (await gitAt(repo, 'worktree', 'list', '--porcelain', '-z')).split('\0').includes(`branch ${ref}`);
}
type KeepReason = 'checked_out_elsewhere' | 'not_merged_head' | 'remote_tip_changed' | 'landing_branch';
type KeptBranch = { readonly branch: string; readonly reason: KeepReason; readonly message: string };
type NoteKept = (branch: string, reason: KeepReason, detail: string) => void;

async function branches(root: string, primary: Branch, checks: {
  readonly heads: ReadonlySet<string>;
  readonly trees: Awaited<ReturnType<typeof worktrees>>;
  readonly noteKept: NoteKept;
}) {
  const { heads, trees, noteKept } = checks;
  const remove=[primary];
  if(!heads.size) return remove;
  const log=await gitAt(root,'reflog','show','--format=%gs','HEAD');
  const names=new Set(log.split('\n').flatMap(l=>/^checkout: moving from (\S+) to (\S+)$/.exec(l)?.slice(1) ?? []));
  const checkedOutRefs=new Set(trees.flatMap((tree)=>tree.branch ? [tree.branch] : []));
  for(const name of names) {
    if(name===primary.name) continue;
    const tip=await localRef(root,`refs/heads/${name}`);
    if(!tip) continue;
    const checked=checkedOutRefs.has(`refs/heads/${name}`);
    if (checked) noteKept(name, 'checked_out_elsewhere', 'checked out elsewhere');
    else if (![...heads].some(h=>matchesHead(tip,h))) noteKept(name, 'not_merged_head', `tip ${tip} is no merged ready head`);
    else remove.push({name, tip});
  }
  return remove;
}
async function localTipMatches(repo: string, branch: Branch): Promise<boolean> {
  const ref = `refs/heads/${branch.name}`;
  const current = await localRef(repo, ref);
  if (!current) return false;
  if (current !== branch.tip) refuse(`local tip changed: ${ref}`);
  return true;
}

const refTransactionHook = `#!/bin/sh
set -eu
GIT_CONFIG_COUNT="$ORCH_REAP_CONFIG_COUNT"
export GIT_CONFIG_COUNT
unset ORCH_REAP_CONFIG_COUNT
phase="$1"
check_prepared() {
  while IFS=' ' read -r _old _new line_ref _rest || [ -n "\${line_ref:-}" ]; do
    if [ "\${line_ref:-}" = "$ORCH_REAP_REF" ]; then
      current=$(git rev-parse --verify "$ORCH_REAP_REF" 2>/dev/null || true)
      if [ "$current" != "$ORCH_REAP_TIP" ]; then
        printf 'local tip changed: %s\\n' "$ORCH_REAP_REF" >&2
        exit 1
      fi
      break
    fi
  done
}
if [ -f "$ORCH_REAP_ORIG" ] && [ -x "$ORCH_REAP_ORIG" ]; then
  input_file=$(mktemp)
  trap 'rm -f "$input_file"' EXIT
  cat > "$input_file"
  if [ "$phase" = "prepared" ]; then check_prepared < "$input_file"; fi
  "$ORCH_REAP_ORIG" "$phase" < "$input_file"
  exit $?
fi
if [ "$phase" = "prepared" ]; then check_prepared; fi
`;

let cachedHookDir: string | undefined;
async function ensureRefTransactionHook(): Promise<string> {
  const uid = process.getuid?.() ?? 0;
  const dir = join(tmpdir(), `orch-reap-hook-${uid}-${sha256(refTransactionHook).slice(0, 12)}`);
  const hook = join(dir, 'reference-transaction');
  if (cachedHookDir === dir && await present(hook)) return dir;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(dir);
  if (!dirStat.isDirectory() || dirStat.uid !== uid) refuse('cannot prepare reference-transaction hook directory');
  const existing = await present(hook);
  if (!existing || !existing.isFile() || existing.uid !== uid) {
    const tmp = join(dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
    await writeFile(tmp, refTransactionHook, { mode: 0o700 });
    await rename(tmp, hook);
  }
  cachedHookDir = dir;
  return dir;
}

async function removeLocalBranch(repo: string, branch: Branch): Promise<'deleted' | 'absent' | 'kept'> {
  const ref = `refs/heads/${branch.name}`;
  if (!await localTipMatches(repo, branch)) return 'absent';
  // Keep Git's checkout guard, and check the pinned OID again while Git holds the ref lock.
  const [original, hooks] = await Promise.all([
    gitAt(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/reference-transaction'),
    ensureRefTransactionHook(),
  ]);
  try {
    const count = Number(process.env['GIT_CONFIG_COUNT'] ?? '0');
    await git(['branch', '-D', '--', branch.name], { cwd: repo, env: { ...process.env,
      GIT_CONFIG_COUNT: String(count + 1), ORCH_REAP_CONFIG_COUNT: String(count),
      ORCH_REAP_REF: ref, ORCH_REAP_TIP: branch.tip, ORCH_REAP_ORIG: original,
      [`GIT_CONFIG_KEY_${count}`]: 'core.hooksPath', [`GIT_CONFIG_VALUE_${count}`]: hooks,
    } });
    return 'deleted';
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    if (!await localTipMatches(repo, branch)) return 'absent';
    if (!await checkedOut(repo, ref)) throw error;
    return 'kept';
  }
}

type Facts = Awaited<ReturnType<typeof taskFacts>>;
type ReapEvent = Pick<History[number], 'name' | 'fields'> & { readonly comment: Pick<History[number]['comment'], 'author'> };
type ReapFacts = Pick<Facts, 'task' | 'workers'> & { readonly events: readonly ReapEvent[] };
type ProofGit = (...args: string[]) => Promise<string>;
type OutputFlags = { readonly dryRun: boolean; readonly json: boolean };
type Scope = {
  readonly owner: TerminalId;
  readonly repo: string;
  readonly epic: Bead;
  readonly signal: AbortSignal;
  readonly dryRun: boolean;
  readonly quiet: boolean;
  readonly proofGit: ProofGit;
  readonly scratchEnv: () => Promise<NodeJS.ProcessEnv>;
  readonly writing: () => void;
};
type Mode = { readonly full?: string | undefined; readonly ported?: string | undefined; readonly keepRemote?: boolean | undefined };
async function rootEpic(task: Bead) {
  while (task.parents[0]) task = await show(task.parents[0]);
  return task;
}
async function locked(key: string, { dryRun, json: quiet }: OutputFlags, action: (scope: Scope, facts: Facts) => Promise<void>) {
  const id = beadId(key);
  let wrote = false;
  const writing = () => { wrote = true; };
  try {
    const [owner, initial] = await Promise.all([requireOrchestrator(), show(id)]);
    const epic = await rootEpic(initial);
    const source = (t: Bead, e: Bead) => field(t.metadata, 'repo') || field(e.metadata, 'repo') || process.cwd();
    const repo = await repoOf(source(initial, epic));
    await withLocks({session:owner, group:{kind:'epic', id:epic.id}, repo}, async signal => {
      const facts = await taskFacts(id), current = await rootEpic(facts.task);
      if (current.id !== epic.id || current.metadata['session'] !== owner || repo !== await repoOf(source(facts.task, current))) refuse(`${key} is not a task of this terminal's session or repository`);
      // Fetch an uncached proof into scratch storage, never the source object store.
      let scratch: string | undefined;
      const scratchEnv = async () => {
        if (!scratch) {
          const [objects, shallow] = await Promise.all([
            gitAt(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects'),
            gitAt(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'shallow'),
          ]);
          scratch = await mkdtemp(join(tmpdir(), 'orch-proof-'));
          await mkdir(join(scratch, 'info'));
          await writeFile(join(scratch, 'info', 'alternates'), `${objects}\n`);
          if (await present(shallow)) await copyFile(shallow, join(scratch, 'shallow'));
        }
        return { ...process.env, GIT_OBJECT_DIRECTORY: scratch, GIT_SHALLOW_FILE: join(scratch, 'shallow'), GIT_NO_LAZY_FETCH: '1' };
      };
      const proofGit: ProofGit = async (...args) => {
        if (!dryRun) return gitAt(repo, '--no-replace-objects', ...args);
        const fetch = args[0] === 'fetch';
        const fetchOptions = fetch ? ['--no-auto-maintenance', '--no-write-commit-graph', '--no-recurse-submodules', '--no-prune', '--no-prune-tags'] : [];
        const env = scratch || fetch ? await scratchEnv() : { ...process.env, GIT_NO_LAZY_FETCH: '1' };
        return (await git(['--no-replace-objects', ...args, ...fetchOptions], { cwd: repo, env })).trimEnd();
      };
      try {
        await action({ owner, repo, epic: current, signal, dryRun, quiet, proofGit, scratchEnv, writing }, facts);
      } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true });
      }
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (wrote) uncertain(error.message);
    // Git also uses 128 for ordinary fatal errors; signal exits start at 129.
    if (error instanceof CommandError && (error.code === exit.usage || error.code > 128)) throw error;
    refuse(error.message);
  }
}

async function refuseLegacyJournals(key: readonly string[], repo: string, branch: string): Promise<void> {
  const dir = join(stateDir(), 'reap');
  if (!await present(dir)) return;
  const exact = join(dir, `${sha256(JSON.stringify(key))}.json`);
  if (await present(exact)) {
    refuse(`v2 reap journal present: inspect ${exact} and reconcile its pinned resources manually`);
  }
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.json')) continue;
    const entry = join(dir, file);
    let raw: unknown;
    try {
      raw = json(await readFile(entry, 'utf8'), entry);
    } catch (error) {
      if (error instanceof CommandError) continue;
      throw error;
    }
    if (object(raw) && ((raw['repo'] === repo && raw['branch'] === branch) || raw['bead'] === key[1])) {
      refuse(`v2 reap journal belongs to another cleanup identity: inspect ${entry} before retrying`);
    }
  }
}

type ReapPlan = { readonly stopped: Set<string>; readonly deleted: string[]; readonly kept: KeptBranch[]; readonly actions: string[] };
function reapPlan(): ReapPlan {
  return { stopped: new Set(), deleted: [], kept: [], actions: [] };
}

async function reapUnlocked(scope: Scope, { task, events, workers }: ReapFacts, mode: Mode & { readonly plan: ReapPlan }) {
  const { owner, repo, signal, writing, dryRun, quiet, proofGit } = scope;
  const { stopped, deleted, kept, actions } = mode.plan;
  const noteKept: NoteKept = (branch, reason, detail) => {
    const message = `kept branch ${branch}: ${detail}`;
    kept.push({ branch, reason, message });
    if (!quiet) emit(false, null, message);
  };
  const clean = async (root: string, name: string, keep: boolean) => {
    if (dryRun) {
      for (const step of await planResources(root, { bead: task.id, keep })) {
        stopped.add(step);
        actions.push(`stop ${step} for ${name}`);
      }
    } else {
      writing();
      const resources = await cleanResources(root, name, { bead: task.id, keep, signal });
      for (const step of resources.stopped) stopped.add(step);
      if (!quiet) emit(false, undefined, resources.summary);
    }
  };
  const bead = task.id;
  const keep = !mode.full;
  const { ported, keepRemote } = mode;
  const name = agentName(/^w-/.test(task.assignee) ? task.assignee : [...workers].at(-1));
  const trusted = events.filter((e) => e.comment.author === `o-${owner}`);
  const record = async () => {
    if (dryRun) actions.push(`comment on ${bead}: event=reaped stopped=${[...stopped].join(',') || 'none'}`);
    else await addComment(bead, `o-${owner}`, `event=reaped stopped=${[...stopped].join(',') || 'none'}`);
  };
  const path = field(task.metadata, 'worktree');
  const branch = field(task.metadata, 'branch');
  if (!isAbsolute(path) || !branch || branch.startsWith('-') || (!keep && (branch !== mode.full || task.status !== 'closed'))) {
    refuse('full cleanup requires closed task with its recorded worktree and branch');
  }
  const entry = await present(path);
  const root = entry ? await realpath(path) : join(await realpath(dirname(path)), basename(path));
  if (root === '/' || root === await realpath(home()) || repo === root) refuse(`refusing to reap ${root}`);
  const trees = await worktrees(repo);
  const ref = `refs/heads/${branch}`;
  assertValidRef(ref);
  const checkout = trees.find((tree) => tree.path === root);
  if (entry
    ? checkout?.branch !== ref || await repoOf(root) !== repo || await gitAt(root, 'symbolic-ref', 'HEAD') !== ref
    : checkout !== undefined) {
    refuse('not the recorded registered worktree and branch');
  }
  const names = keep ? [name] : [name, `r-${name.slice(2)}`];
  const listed = await fleet();
  const terms = listed.filter((t) => names.includes(t.name));
  await refuseLegacyJournals([owner, bead, root, name], repo, branch);
  const verifyCheckout = async () => {
    const identity = task.metadata['checkout_identity'];
    if (identity !== undefined) {
      if (await checkoutIdentity(root, bead) !== identity) refuse('replacement worktree: checkout identity changed');
    } else if (!keep) {
      // A legacy checkout must strictly predate the recorded close. A coarse timestamp
      // cannot distinguish a same-second close from a same-second replacement.
      const closed = Date.parse(task.closedAt);
      const admin = await present(await gitAt(root, 'rev-parse', '--absolute-git-dir'));
      if (!admin?.birthtimeMs || !(admin.birthtimeMs < closed)) {
        refuse('cannot prove checkout predates task close: possible replacement worktree');
      }
    }
  };
  if (entry) await verifyCheckout();
  for (const t of terms) {
    const dispatched = trusted.findLast((e) => e.name === 'dispatched' && e.fields.get('agent') === t.name)?.fields.get('terminal');
    if (!entry
      || t.labels['orch'] !== owner
      || !inside(root, await realpath(t.cwd))
      || (dispatched && dispatched !== t.address)
      || !argvParts(t.argv).env.includes(`ORCH_BEAD=${bead}`)) {
      refuse(`replacement terminal ${t.name} is not bound to ${bead} at ${root}`);
    }
  }
  if (keep) {
    if (!entry) refuse('cannot clean resources of an absent checkout');
    await clean(root, name, keep);
    const live = terms.find((t) => t.state === 'live');
    if (live && kindOf(live)) {
      const label = kindOf(live) === 'codex' ? 'hibernate=' : 'hibernate=ok';
      if (dryRun) actions.push(`label terminal ${live.name} ${label}`);
      else await hc(['label', live.address, label]);
    }
    await record();
    return;
  }
  const removeRemote = !ported && !keepRemote;
  const remoteTip = async (branchName: string) => {
    const branchRef = `refs/heads/${branchName}`;
    return (await gitAt(repo, 'ls-remote', '--heads', 'origin', branchRef))
      .split('\n').find((line) => line.endsWith(`\t${branchRef}`))?.split('\t')[0] ?? '';
  };
  let authorized: string | undefined;
  if (removeRemote || keepRemote) {
    const [pushOut, fetchOut, origins] = await Promise.all([
      gitAt(repo, 'remote', 'get-url', '--push', '--all', 'origin'),
      gitAt(repo, 'remote', 'get-url', '--all', 'origin'),
      removeRemote ? sourceOrigins(repo) : Promise.resolve(undefined),
    ]);
    const pushes = pushOut.split('\n');
    if (removeRemote) {
      authorized = githubRepoOf(origins ?? []);
      if (!authorized || githubRepoOf(pushes) !== authorized) {
        refuse('origin push destination is not the authorized GitHub repository');
      }
    }
    const fetches = fetchOut.split('\n');
    const fetchIdentity = githubRepoOf(fetches);
    const sameGitHub = fetchIdentity && fetchIdentity === githubRepoOf(pushes);
    if (pushes.length !== 1 || fetches.length !== 1 || (pushes[0] !== fetches[0] && !sameGitHub)) {
      refuse('cannot verify remote refs: origin fetch and push destinations differ');
    }
  }
  const localTip = await localRef(repo, ref);
  const existsRef = localTip !== undefined;
  if (entry && !existsRef) refuse('cannot verify HEAD of the registered worktree');
  if (!entry && !existsRef && trusted.some((e) => e.name === 'reaped' && e.fields.get('stopped')?.split(',').includes('worktree'))) return;
  if (!entry && (trees.some((tree) => tree.branch === ref) || ported)) {
    refuse('cleanup pending: missing worktree; cannot prove ownership of remaining ref');
  }
  const receipts = trusted.filter((e) => e.name === 'merged' && oid(e.fields.get('head')) && e.fields.get('target'));
  const tip = localTip ?? receipts.at(-1)?.fields.get('head') ?? '';
  if (!entry && !receipts.some((e) => e.fields.get('head') === tip)) {
    refuse('cleanup pending: missing worktree without a matching merged head and target');
  }
  if (!entry && !existsRef && removeRemote && await remoteTip(branch)) {
    refuse('cleanup pending: cannot attribute remote branch without its local ref');
  }
  const heads = removeRemote || !entry ? await mergedProof(scope, tip, { task, events: trusted, authorized }) : new Set<string>();
  const targets = new Set([
    field(task.metadata, 'base').split('@')[0]?.replace(/^origin\//, ''),
    ...trusted.filter((e) => e.name === 'merged').map((e) => e.fields.get('target')),
  ]);
  if (targets.has(branch)) refuse('cannot delete the landing branch');
  if (ported) {
    if (trusted.findLast((e) => e.name === 'settled')?.fields.get('result') !== 'succeeded') refuse('port requires result=succeeded');
    await port(scope, root, { dest: ported, tip });
  } else if (entry && await gitAt(root, ...(dryRun ? ['--no-optional-locks'] : []), '--no-replace-objects', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) {
    refuse('refusing: uncommitted work');
  }
  if (keepRemote) {
    const upstream = await remoteTip(branch);
    if (!oid(upstream)) refuse('branch is not published');
    await ensureCommit(proofGit, upstream);
    if (!await succeeds(proofGit('merge-base', '--is-ancestor', tip, upstream))) {
      refuse('branch head not on origin');
    }
  }
  const primary = { name: branch, tip };
  const primaryRemote = removeRemote ? await remoteTip(branch) : '';
  if (primaryRemote && primaryRemote !== tip) refuse(`remote tip changed: ${ref}`);
  const refs = entry ? await branches(root, primary, { heads, trees, noteKept }) : [primary];
  // Finish siblings while the task's worktree reflog still identifies them on retry.
  for (const b of [...refs.slice(1), primary]) {
    const r = `refs/heads/${b.name}`;
    const upstream = b === primary ? primaryRemote : await remoteTip(b.name);
    const elsewhere = (await worktrees(repo)).some((tree) => tree.branch === r && tree.path !== root);
    if (elsewhere || targets.has(b.name)) {
      if (b === primary) refuse(`primary branch ${branch} checked out elsewhere`);
      noteKept(b.name, elsewhere ? 'checked_out_elsewhere' : 'landing_branch', 'checked out elsewhere or landing branch');
      continue;
    }
    if (upstream && upstream !== b.tip) {
      noteKept(b.name, 'remote_tip_changed', 'remote tip changed');
      continue;
    }
    await localTipMatches(repo, b);
    if (upstream) {
      if (dryRun) actions.push(`push deletion of origin/${b.name}`);
      else {
        try {
          await gitAt(repo, 'push', '--no-verify', `--force-with-lease=${r}:${b.tip}`, 'origin', '--delete', r);
        } catch (error) {
          const after = await remoteTip(b.name).catch(() => undefined);
          if (after === undefined) {
            writing();
            throw error;
          }
          if (after) throw error;
        }
        writing();
      }
      stopped.add('remote-branch');
      deleted.push(`origin/${b.name}`);
    }
    if (b === primary && entry) {
      await clean(root, name, false);
      for (const t of terms) {
        if (dryRun) actions.push(`stop and remove terminal ${t.name} (${t.address})`);
        else await removeTerm(t);
        stopped.add(t.name === name ? 'worker' : 'reviewer');
      }
      if ((await fleet()).some((t) => names.includes(t.name) && (!dryRun || !terms.some((term) => term.address === t.address)))) {
        refuse('replacement terminal present before worktree removal');
      }
      if (!await localTipMatches(repo, b)
        || await gitAt(root, 'symbolic-ref', 'HEAD') !== ref
        || (await present(root))?.ino !== entry.ino) {
        refuse('replacement worktree or branch');
      }
      if (ported) await port(scope, root, { dest: ported, tip });
      await verifyCheckout();
      if (dryRun) actions.push(`remove worktree ${root}`);
      else await gitAt(repo, 'worktree', 'remove', ...(ported ? ['--force'] : []), '--', root);
    }
    if (!dryRun) writing();
    const removal = dryRun ? (await localTipMatches(repo, b) ? 'deleted' : 'absent') : await removeLocalBranch(repo, b);
    if (removal !== 'kept') {
      if (removal === 'deleted') {
        if (dryRun) actions.push(`delete local branch ${b.name}`);
        deleted.push(b.name);
      }
      stopped.add(b === primary ? 'branch' : 'sibling-branches');
    } else {
      noteKept(b.name, 'checked_out_elsewhere', 'checked out elsewhere');
      if (b === primary) refuse('primary branch checked out elsewhere');
    }
  }
  stopped.add('worktree');
  await record();
}

export async function reap(flags: OutputFlags & {
  readonly full?: string;
  readonly keepAgent?: boolean;
  readonly keepRemote?: boolean;
  readonly ported?: string;
}, task: string) {
  const { full, ported } = flags;
  // Supplying a keep switch must never authorize deletion, even with an explicit false value.
  const keepAgent = flags.keepAgent !== undefined, keepRemote = flags.keepRemote !== undefined;
  if (keepAgent ? full !== undefined || ported !== undefined || keepRemote : !full || (keepRemote && ported !== undefined) || ported === '') usage('usage: orch worker reap <task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>])');
  const plan = reapPlan();
  await locked(task, flags, async (scope, facts) => reapUnlocked(scope, facts, { full, keepRemote, ported, plan }));
  emit(flags.json, {
    task, dry_run: flags.dryRun, stopped: [...plan.stopped], deleted: plan.deleted,
    kept: plan.kept.map(({ branch, reason }) => ({ branch, reason })),
  }, flags.dryRun ? [...plan.actions.map((line) => `would ${line}`), 'dry run: no changes'].join('\n') : undefined);
}

async function verifyPr(scope: Scope, task: Bead, url: string) {
  const {repo, epic, proofGit} = scope;
  if (!isAbsolute(field(task.metadata,'repo') || field(epic.metadata,'repo'))) refuse('PR requires a recorded source checkout');
  const authorized = githubRepoOf(await sourceOrigins(repo));
  const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
  if (!authorized || !match || match[1]?.toLowerCase() !== authorized) refuse(`PR repository is not authorized: ${url}`);
  const pr = json(await gh(['pr','view',url,'--json','url,state,baseRefName,headRefOid,mergeCommit'],{cwd:repo}),'gh pr view');
  if (!object(pr)
    || str(pr['url']).toLowerCase() !== `https://github.com/${authorized}/pull/${match[2]}`
    || pr['state'] !== 'MERGED'
    || !oid(pr['headRefOid'])
    || !object(pr['mergeCommit'])
    || !oid(pr['mergeCommit']['oid'])) {
    refuse(`no verified merged PR at ${url}`);
  }
  const definition = task.metadata['orch_definition'];
  const d = typeof definition === 'string' ? json(definition,'orch_definition') : definition;
  const landing = object(d) ? d['landing'] : undefined;
  const expected = task.metadata['target'] ?? (object(landing) ? landing['target'] : undefined) ?? epic.metadata['target'];
  const target = pr['baseRefName'];
  if (typeof target !== 'string' || !target || (expected !== undefined && target !== expected)) refuse(`PR target mismatch: ${url}`);
  const sha = pr['mergeCommit']['oid'], tip = await githubTip(scope,target,authorized);
  await ensureCommit(proofGit, sha);
  if (!await succeeds(proofGit('merge-base','--is-ancestor',sha,tip))) refuse(`merge ${sha} is not on GitHub's ${target}`);
  return {url, sha, head:pr['headRefOid'], target};
}

const settleResults = ['succeeded', 'failed', 'blocked', 'uncertain'] as const;
type SettleFlags = OutputFlags & { readonly result: (typeof settleResults)[number]; readonly file?: string };
type Pending = { readonly guard: string; readonly branch: string | null; readonly step: string | null; readonly message: string };

async function settleTask(flags: SettleFlags, id: string) {
  const { result, file, dryRun } = flags;
  const evidence = file ? await readInput(file) : '';
  await locked(id, flags, async (scope, facts) => {
    const { task, workers, events, urls } = facts, actor = `o-${scope.owner}`;
    const own = events.filter(e => e.comment.author === actor);
    const projected: ReapEvent[] = [...events];
    const receipts: Awaited<ReturnType<typeof verifyPr>>[] = [];
    const closed: Bead['id'][] = [];
    const actions: string[] = [];
    const done = new Set<string>();
    const pending: Pending[] = [];
    const pendingText: string[] = [];
    const comment = async (text: string) => {
      if (dryRun) {
        const event = parseEvent({ text });
        if (event) projected.push({ ...event, comment: { author: actor } });
        actions.push(`comment on ${task.id}: ${text.split('\n')[0]}`);
      } else {
        scope.writing();
        await addComment(task.id, actor, text);
      }
    };
    const closeTask = async (bead: Bead['id'], claimant: string) => {
      if (dryRun) actions.push(`close ${bead}`);
      else {
        scope.writing();
        await close(bead, { actor: claimant });
      }
      closed.push(bead);
    };
    let projectedTask = task;
    if (result === 'succeeded') {
      if (!urls.length && events.some(e => e.name === 'report' && workers.has(e.comment.author) && ['pushed','pr-opened'].includes(e.fields.get('kind') ?? ''))) refuse('published work has no recorded PR');
      for (const url of urls) receipts.push(await verifyPr(scope,task,url));
      for (const {url,sha,head,target} of receipts) {
        if (own.some(e => e.name === 'merged' && e.fields.get('pr') === url && e.fields.get('merged_sha') === sha && e.fields.get('head') === head && e.fields.get('target') === target)) continue;
        await comment(`event=merged sha=${sha} merged_sha=${sha} head=${head} target=${target} pr=${url}`);
      }
      if (task.status !== 'closed') {
        const claimant = task.assignee || actor;
        if (claimant !== actor && !workers.has(claimant)) refuse(`unexpected claimant ${claimant}`);
        await closeTask(task.id, claimant);
        if (dryRun) projectedTask = { ...task, status: 'closed', closedAt: new Date(Math.floor(Date.now() / 1000) * 1000).toISOString() };
      }
      for (const parent of task.parents) {
        const batch = parent === scope.epic.id ? scope.epic : await show(parent);
        if (batch.metadata['batch'] === true && batch.status !== 'closed') {
          const children = await readBeads(['list','--parent',parent,'--all','--limit','0']);
          if (children.length && children.every(c=>c.status==='closed' || (dryRun && closed.includes(c.id)))) {
            await closeTask(parent, actor);
          }
        }
      }
    }
    if (own.findLast(e=>e.name==='settled')?.fields.get('result') !== result) {
      await comment(`event=settled result=${result}${evidence?`\n\n${evidence}`:''}`);
    }
    const attempt = async (what: string, run: () => Promise<void>) => {
      try { await run(); }
      catch (error) {
        if (!(error instanceof Error)) throw error;
        const { code, message } = envelope(error);
        pending.push({ guard: code, branch: null, step: what, message });
        pendingText.push(`${what}: ${error.message}`);
      }
    };
    await attempt('reviews',async()=>{
      const reviews = await readBeads(['list',...metadataField('review_task',task.id),'--all','--status','open,in_progress,blocked,closed','--limit','0']);
      for (const review of reviews.toSorted((a,b)=>b.created_at.localeCompare(a.created_at))) {
        if (review.status === 'closed' && review.metadata['session'] !== scope.owner) continue;
        await attempt(review.id, async () => {
          const cleanup = await closeReviewUnlocked({ owner: scope.owner, id: review.id, dryRun, quiet: scope.quiet }, scope.signal);
          if (cleanup.closed) closed.push(review.id);
          for (const step of cleanup.stopped) done.add(step);
          actions.push(...cleanup.actions);
        });
      }
    });
    if (task.metadata['worktree'] && workers.size) {
      const plan = reapPlan();
      await attempt('worker', async () => {
        const full = result === 'succeeded' && urls.length ? field(task.metadata,'branch') || refuse('no branch recorded') : undefined;
        const reapFacts = dryRun ? { task: projectedTask, events: projected, workers } : await taskFacts(task.id);
        await reapUnlocked(scope, reapFacts, { full, plan });
      });
      actions.push(...plan.actions);
      for (const step of plan.stopped) done.add(step);
      for (const { branch, reason, message } of plan.kept) pending.push({ guard: reason, branch, step: null, message });
    }
    const rerun = `orch task settle ${task.id} --result ${result}`;
    const summary = `settled ${task.id} result=${result}; ${pendingText.length ? `cleanup pending:\n${pendingText.join('\n')}\nrerun: ${rerun}` : 'cleanup done'}`;
    const merged = receipts.map(({ url, sha, head, target }) => ({ pr: url, merge_sha: sha, head, target, in_target: true }));
    emit(flags.json, { task: task.id, result, dry_run: dryRun, merged, closed,
      cleanup: { done: [...done], pending }, next: pending.length ? rerun : null },
      dryRun ? [
        ...merged.map(proof => `verified merge ${proof.merge_sha} in ${proof.target} (head ${proof.head}, PR ${proof.pr})`),
        ...actions.map(line => `would ${line}`), ...pendingText, 'dry run: no changes',
      ].join('\n') : summary);
  });
}

export const settle = buildCommand({
  func: settleTask,
  parameters: {
    flags: {
      result: { kind: 'enum', values: settleResults, brief: 'Task result.' },
      file: stringFlag('Read evidence from a file or stdin (-).', 'path|-'),
      dryRun: { kind: 'boolean', default: false, withNegated: false, brief: 'Check and preview settlement without changing anything.' },
      json: jsonFlag,
    },
    positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] },
  },
  docs: { brief: 'Record a task result and clean up its resources.', ...usageLine('<task> --result <succeeded|failed|blocked|uncertain> [--file <path|->] [--dry-run] [--json]') },
});
