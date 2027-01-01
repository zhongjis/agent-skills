import { finishLine } from './delivery.ts';
import { requireReviewAudit } from './findings.ts';
import { publicationPr, readFact, verifyPublication } from './publication.ts';
import { isConversation, withLocks, requireOrchestrator } from './conversation.ts';
import { buildCommand } from '@stricli/core';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { agentName, beadId, saveSession } from './launch.ts';
import { addComment, close, update, ownsReceipt, field, metadataField, readBeads, show } from './bd.ts';
import type { Bead } from './bd.ts';
import { carriedInfo, CommandError, envelope, exit, gh, home, sha256, readInput, uncertain, usage, git } from './exec.ts';
import { assertValidRef, checkoutIdentity, githubRepoOf, present, sourceOrigins, worktrees } from './git-repo.ts';
import { hc } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, fleet, kindOf, refuse, repoOf } from './activity.ts';
import { cleanResources, inside, planResources, removeTerm } from './resources.ts';
import { requireUnpublished, taskFacts } from './events.ts';
import { closeReviewUnlocked } from './reviewer.ts';
import { closeEpicIfDoneUnlocked } from './session.ts';
import { emit, outputFlags, stringFlag, usageLine } from './flags.ts';

const gitAt=(cwd:string,...args:string[])=>git(args,{cwd}).then(s=>s.trimEnd());
async function succeeds(effect:Promise<string>, missing=1) {
  try { await effect; return true; } catch(error) { if(error instanceof CommandError && error.code===missing) return false; throw error; }
}
const oid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
async function ensureCommit(proofGit: ProofGit, sha: string) {
  if (!await succeeds(proofGit('cat-file', '-e', `${sha}^{commit}`), 128)) {
    await readFact(sha, () => proofGit('fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', sha));
  }
}
async function githubTip({ repo, proofGit }: Scope, target: string, authority: string) {
  assertValidRef(`refs/heads/${target}`);
  const refPath = target.split('/').map(encodeURIComponent).join('/');
  const tip = (await readFact(target, () => gh(['api', `repos/${authority}/git/ref/heads/${refPath}`, '--jq', '.object.sha'], {cwd:repo}))).trim();
  if (!oid(tip)) refuse('invalid GitHub target tip', 1, { error: 'github_tip_invalid' });
  await ensureCommit(proofGit, tip);
  return tip;
}
async function port(scope: Scope, root: string, input: { readonly dest: string; readonly tip: string }) {
  const { dest, tip } = input;
  const checkout=await realpath(resolve(process.cwd(), dest));
  if(inside(root,checkout)) refuse('ported checkout cannot be inside the removed worktree', 1, { error: 'port_inside_worktree' });
  if(await realpath(await gitAt(checkout,'rev-parse','--show-toplevel'))!==checkout) refuse('ported destination must be a checkout root', 1, { error: 'port_not_checkout_root' });
  if (!await succeeds(gitAt(checkout,'--no-replace-objects','merge-base','--is-ancestor',tip,'HEAD')) &&
      (await gitAt(checkout,'--no-replace-objects','rev-list','--merges',`HEAD..${tip}`) ||
       (await gitAt(checkout,'--no-replace-objects','cherry','HEAD',tip)).split('\n').some(line => line.startsWith('+')))) refuse('ported destination lacks committed work', 1, { error: 'port_missing_commits' });
  const dir=await mkdtemp(join(tmpdir(),'orch-port-'));
  try {
    const env = scope.dryRun ? await scope.scratchEnv() : process.env;
    const options={cwd:root,env:{...env,GIT_INDEX_FILE:join(dir,'index')}};
    await git(['--no-replace-objects','read-tree',tip],options); await git(['add','-A'],options);
    const patch=await git(['--no-replace-objects','diff','--cached',tip,'--binary','--no-ext-diff','--no-textconv'],options);
    if(!patch) refuse(`${root} has no uncommitted diff to verify as ported`, 1, { error: 'port_missing_diff' });
    await git(['apply','-R','--check'],{cwd:checkout,input:patch});
  } finally { await rm(dir,{recursive:true,force:true}); }
}
type Branch = { readonly name: string; readonly tip: string };
export async function localRef(repo: string, ref: string): Promise<string | undefined> {
  if (!await succeeds(gitAt(repo, 'show-ref', '--verify', '--quiet', ref))) return undefined;
  return gitAt(repo, 'show-ref', '--verify', '--hash', ref);
}
async function checkedOut(repo: string, ref: string): Promise<boolean> {
  return (await gitAt(repo, 'worktree', 'list', '--porcelain', '-z')).split('\0').includes(`branch ${ref}`);
}
async function localTipMatches(repo: string, branch: Branch): Promise<boolean> {
  const ref = `refs/heads/${branch.name}`;
  const current = await localRef(repo, ref);
  if (!current) return false;
  if (current !== branch.tip) refuse(`local tip changed: ${ref}`, 1, { error: 'local_tip_changed' });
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
      current=$(git show-ref --verify --hash "$ORCH_REAP_REF" 2>/dev/null || true)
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
elif [ "$phase" = "prepared" ]; then check_prepared
fi
if [ "$phase" = "prepared" ] && [ -n "$ORCH_REAP_TARGET" ]; then
  test "$(git show-ref --verify --hash "$ORCH_REAP_TARGET")" = "$ORCH_REAP_TARGET_TIP"
fi
`;

let cachedHookDir: string | undefined;
async function ensureRefTransactionHook(): Promise<string> {
  const uid = process.getuid?.() ?? 0;
  const dir = join(tmpdir(), `orch-reap-hook-${uid}-${sha256(refTransactionHook).slice(0, 12)}`);
  const hook = join(dir, 'reference-transaction');
  if (cachedHookDir === dir && await present(hook)) return dir;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(dir);
  if (!dirStat.isDirectory() || dirStat.uid !== uid) refuse('cannot prepare reference-transaction hook directory', 1, { error: 'ref_hook_directory_unsafe' });
  const existing = await present(hook);
  if (!existing || !existing.isFile() || existing.uid !== uid) {
    const tmp = join(dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
    await writeFile(tmp, refTransactionHook, { mode: 0o700 });
    await rename(tmp, hook);
  }
  cachedHookDir = dir;
  return dir;
}

async function removeLocalBranch(repo: string, branch: Branch, target?: Branch): Promise<'deleted' | 'absent' | 'kept'> {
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
      ORCH_REAP_TARGET: target ? 'refs/heads/' + target.name : '', ORCH_REAP_TARGET_TIP: target?.tip ?? '',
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
type Merge = Awaited<ReturnType<typeof verifyPr>>;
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
export async function locked(key: string, { dryRun, json: quiet, gateWorkerOwner }: OutputFlags & { readonly gateWorkerOwner?: TerminalId }, action: (scope: Scope, facts: Facts) => Promise<void>) {
  const id = beadId(key);
  let wrote = false;
  const writing = () => { wrote = true; };
  try {
    const [owner, initial] = await Promise.all([gateWorkerOwner ?? requireOrchestrator(), show(id)]);
    const epic = await rootEpic(initial);
    const source = (t: Bead, e: Bead) => field(t.metadata, 'repo') || field(e.metadata, 'repo') || process.cwd();
    const repo = await repoOf(source(initial, epic));
    await withLocks({session:owner, group:{kind:'epic', id:epic.id}, repo}, async signal => {
      const facts = await taskFacts(id), current = await rootEpic(facts.task);
      if (current.id !== epic.id || current.metadata['session'] !== owner || repo !== await repoOf(source(facts.task, current))) refuse(`${key} is not a task of this terminal's session or repository`, 1, { error: 'task_not_in_session' });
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
        const local = facts.task.metadata['mode'] === 'manual' || facts.task.metadata['delivery'] === 'local-squash';
        if (!dryRun && !local) return gitAt(repo, '--no-replace-objects', ...args);
        const fetch = args[0] === 'fetch';
        const fetchOptions = fetch ? ['--no-auto-maintenance', '--no-write-commit-graph', '--no-recurse-submodules', '--no-prune', '--no-prune-tags'] : [];
        const env = { ...(scratch || fetch ? await scratchEnv() : process.env), GIT_NO_LAZY_FETCH: '1', ...(local ? { GIT_GRAFT_FILE: '/dev/null' } : {}) };
        return (await git(['--no-replace-objects', ...args, ...fetchOptions], { cwd: repo, env })).trimEnd();
      };
      try {
        await action({ owner, repo, epic: current, signal, dryRun, quiet, proofGit, scratchEnv, writing }, facts);
        if (!dryRun) await closeEpicIfDoneUnlocked(owner, current.id, signal);
      } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true });
      }
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (wrote) uncertain(error.message, carriedInfo(error, 'uncertain'));
    // Git also uses 128 for ordinary fatal errors; signal exits start at 129.
    if (error instanceof CommandError && (error.code === exit.usage || error.code === exit.uncertain || error.code > 128)) throw error;
    refuse(error.message, 1, carriedInfo(error));
  }
}

type ReapPlan = { readonly stopped: Set<string>; readonly deleted: string[]; readonly actions: string[] };
function reapPlan(): ReapPlan {
  return { stopped: new Set(), deleted: [], actions: [] };
}

async function reapUnlocked(scope: Scope, { task, events, workers, urls }: Facts, mode: Mode & { readonly proof?: { targets: readonly string[]; merges: readonly Merge[]; local?: Awaited<ReturnType<typeof verifyLocal>> }; readonly plan: ReapPlan }) {
  const { owner, repo, signal, writing, dryRun, quiet, proofGit } = scope;
  const { stopped, deleted, actions } = mode.plan;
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
  const local = mode.proof?.local;
  if (!keep && !local && (task.metadata['mode'] === 'manual' || task.metadata['delivery'] === 'local-squash')) {
    refuse('local squash cleanup requires orch task settle ' + task.id + ' --result succeeded', 1, { error: 'local_settle_required' });
  }
  const { ported, keepRemote } = mode;
  const name = agentName(/^w-/.test(task.assignee) ? task.assignee : [...workers].at(-1));
  const trusted = events.filter((e) => ownsReceipt(scope.epic, e.comment.author));
  const record = async () => {
    if (dryRun) actions.push(`comment on ${bead}: event=reaped stopped=${[...stopped].join(',') || 'none'}`);
    else await addComment(bead, `o-${owner}`, `event=reaped stopped=${[...stopped].join(',') || 'none'}`);
  };
  const path = field(task.metadata, 'worktree');
  const branch = field(task.metadata, 'branch');
  if (!isAbsolute(path) || !branch || branch.startsWith('-') || (!keep && (branch !== mode.full || task.status !== 'closed'))) {
    refuse('full cleanup requires closed task with its recorded worktree and branch', 1, { error: 'full_cleanup_requires_closed_task' });
  }
  const entry = await present(path);
  const root = entry ? await realpath(path) : join(await realpath(dirname(path)), basename(path));
  if (root === '/' || root === await realpath(home()) || repo === root) refuse(`refusing to reap ${root}`, 1, { error: 'unsafe_reap_path' });
  const trees = await worktrees(repo);
  const ref = `refs/heads/${branch}`;
  assertValidRef(ref);
  const checkout = trees.find((tree) => tree.path === root);
  if (entry
    ? checkout?.branch !== ref || await repoOf(root) !== repo || await gitAt(root, 'symbolic-ref', 'HEAD') !== ref
    : checkout !== undefined) {
    refuse('not the recorded registered worktree and branch', 1, { error: 'worktree_mismatch' });
  }
  const names = keep ? [name] : [name, `r-${name.slice(2)}`];
  const listed = await fleet();
  const terms = listed.filter((t) => names.includes(t.name));
  const verifyCheckout = async () => {
    const identity = task.metadata['checkout_identity'];
    if (identity !== undefined) {
      if (await checkoutIdentity(root, bead) !== identity) refuse('replacement worktree: checkout identity changed', 1, { error: 'worktree_replaced' });
    }
  };
  if (entry) await verifyCheckout();
  for (const t of terms) {
    // A resumed agent runs in a new terminal: `rebound` records it after dispatch.
    const dispatched = trusted.findLast((e) => (e.name === 'dispatched' || e.name === 'rebound') && e.fields.get('agent') === t.name)?.fields.get('terminal');
    if (!entry
      || t.labels['orch'] !== owner
      || !inside(root, await realpath(t.cwd))
      || (dispatched && dispatched !== t.address)
      || !argvParts(t.argv).env.includes(`ORCH_BEAD=${bead}`)) {
      refuse(`replacement terminal ${t.name} is not bound to ${bead} at ${root}`, 1, { error: 'terminal_replaced' });
    }
  }
  if (keep) {
    if (!entry) refuse('cannot clean resources of an absent checkout', 1, { error: 'resource_checkout_missing' });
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
  const removeRemote = !ported && !keepRemote && !local;
  const remoteTip = async () => {
    return (await gitAt(repo, 'ls-remote', '--heads', 'origin', ref))
      .split('\n').find((line) => line.endsWith(`\t${ref}`))?.split('\t')[0] ?? '';
  };
  if (removeRemote || keepRemote) {
    const [pushOut, fetchOut, origins] = await Promise.all([
      gitAt(repo, 'remote', 'get-url', '--push', '--all', 'origin'),
      gitAt(repo, 'remote', 'get-url', '--all', 'origin'),
      removeRemote ? sourceOrigins(repo) : Promise.resolve(undefined),
    ]);
    const pushes = pushOut.split('\n');
    if (removeRemote) {
      const authorized = githubRepoOf(origins ?? []);
      if (!authorized || githubRepoOf(pushes) !== authorized) {
        refuse('origin push destination is not the authorized GitHub repository', 1, { error: 'push_origin_unauthorized' });
      }
    }
    const fetches = fetchOut.split('\n');
    const fetchIdentity = githubRepoOf(fetches);
    const sameGitHub = fetchIdentity && fetchIdentity === githubRepoOf(pushes);
    if (pushes.length !== 1 || fetches.length !== 1 || (pushes[0] !== fetches[0] && !sameGitHub)) {
      refuse('cannot verify remote refs: origin fetch and push destinations differ', 1, { error: 'origin_transport_mismatch' });
    }
  }
  const localTip = await localRef(repo, ref);
  const existsRef = localTip !== undefined;
  if (entry && !existsRef) refuse('cannot verify HEAD of the registered worktree', 1, { error: 'worktree_head_unverified' });
  if (!entry && !existsRef && trusted.some((e) => e.name === 'reaped' && e.fields.get('stopped')?.split(',').includes('worktree'))) return;
  if (!entry && (trees.some((tree) => tree.branch === ref) || ported || keepRemote)) {
    refuse('cleanup pending: missing worktree; cannot prove ownership of remaining ref', 1, { error: 'remaining_ref_unattributed' });
  }
  const upstream = removeRemote ? await remoteTip() : '';
  if (!entry && !existsRef && upstream) {
    refuse('cleanup pending: cannot attribute remote branch without its local ref', 1, { error: 'remote_ref_unattributed' });
  }
  const targets = mode.proof?.targets ?? await landingTargets(task);
  const base = field(task.metadata, 'base').split('@')[0]?.replace(/^origin\//, '');
  if (targets.includes(branch) || branch === base || trusted.some(e => e.name === 'merged' && e.fields.get('target') === branch)) {
    refuse('cannot delete the landing branch', 1, { error: 'landing_branch_protected' });
  }
  if (local && localTip !== undefined && localTip !== local.head) refuse('worker tip changed after local proof', 1, { error: 'local_tip_changed' });
  if (removeRemote) {
    const merges = mode.proof?.merges ?? await verifyMerges(scope, { task, urls }, targets);
    if (!merges.length) refuse('no verified merged PR', 1, { error: 'merge_unverified' });
    if (localTip && !await containsTip(proofGit, localTip, merges)) {
      refuse('branch tip is outside the merged heads and landing branches', 1, { error: 'branch_ahead_of_merge' });
    }
    if (upstream && upstream !== localTip) {
      if (!oid(upstream)) refuse(`invalid remote tip: ${ref}`, 1, { error: 'remote_tip_invalid' });
      await ensureCommit(proofGit, upstream);
      if (!await containsTip(proofGit, upstream, merges)) refuse(`remote tip changed: ${ref}`, 1, { error: 'remote_tip_changed' });
    }
  }
  if (!localTip) {
    stopped.add('branch');
    stopped.add('worktree');
    return record();
  }
  const tip = localTip;
  if (ported) {
    if (trusted.findLast((e) => e.name === 'settled')?.fields.get('result') !== 'succeeded') refuse('port requires result=succeeded', 1, { error: 'port_requires_success' });
    await port(scope, root, { dest: ported, tip });
  } else if (entry && await gitAt(root, ...(dryRun ? ['--no-optional-locks'] : []), '--no-replace-objects', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) {
    refuse('refusing: uncommitted work', 1, { error: 'uncommitted_work' });
  }
  if (keepRemote) {
    const upstream = await remoteTip();
    if (!oid(upstream)) refuse('branch is not published', 1, { error: 'branch_unpublished' });
    await ensureCommit(proofGit, upstream);
    if (!await succeeds(proofGit('merge-base', '--is-ancestor', tip, upstream))) {
      refuse('branch head not on origin', 1, { error: 'head_not_on_origin' });
    }
  }
  const pinned = { name: branch, tip };
  if ((await worktrees(repo)).some(tree => tree.branch === ref && tree.path !== root)) {
    refuse(`primary branch ${branch} checked out elsewhere`, 1, { error: 'checked_out_elsewhere' });
  }
  await localTipMatches(repo, pinned);
  if (upstream) {
    if (dryRun) actions.push(`push deletion of origin/${branch}`);
    else {
      try {
        await gitAt(repo, 'push', '--no-verify', `--force-with-lease=${ref}:${upstream}`, 'origin', '--delete', ref);
      } catch (error) {
        const after = await remoteTip().catch(() => undefined);
        if (after === undefined) {
          writing();
          throw error;
        }
        if (after) throw error;
      }
      writing();
    }
    stopped.add('remote-branch');
    deleted.push(`origin/${branch}`);
  }
  if (entry) {
    await clean(root, name, false);
    for (const t of terms) {
      if (dryRun) actions.push(`stop and remove terminal ${t.name} (${t.address})`);
      else {
        if (t.name === name) await saveSession(bead, `o-${owner}`, t);
        await removeTerm(t);
      }
      stopped.add(t.name === name ? 'worker' : 'reviewer');
    }
    if ((await fleet()).some((t) => names.includes(t.name) && (!dryRun || !terms.some((term) => term.address === t.address)))) {
      refuse('replacement terminal present before worktree removal', 1, { error: 'terminal_replaced' });
    }
    if (!await localTipMatches(repo, pinned)
      || await gitAt(root, 'symbolic-ref', 'HEAD') !== ref
      || (await present(root))?.ino !== entry.ino) {
      refuse('replacement worktree or branch', 1, { error: 'worktree_mismatch' });
    }
    if (ported) await port(scope, root, { dest: ported, tip });
    await verifyCheckout();
    if (local && !await localTipMatches(repo, local.target)) refuse('local landing target disappeared', 1, { error: 'local_target_missing' });
    if (dryRun) actions.push(`remove worktree ${root}`);
    else await gitAt(repo, 'worktree', 'remove', ...(ported ? ['--force'] : []), '--', root);
  }
  if (!dryRun) writing();
  if (local && !await localTipMatches(repo, local.target)) refuse('local landing target disappeared', 1, { error: 'local_target_missing' });
  const removal = dryRun ? (await localTipMatches(repo, pinned) ? 'deleted' : 'absent') : await removeLocalBranch(repo, pinned, local?.target);
  if (removal === 'kept') refuse('primary branch checked out elsewhere', 1, { error: 'checked_out_elsewhere' });
  if (removal === 'deleted') {
    if (dryRun) actions.push(`delete local branch ${branch}`);
    deleted.push(branch);
  }
  stopped.add('branch');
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
  if (keepAgent ? full !== undefined || ported !== undefined || keepRemote : !full || (keepRemote && ported !== undefined) || ported === '') usage('usage: orch task reap <task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>])');
  const plan = reapPlan();
  await locked(task, flags, async (scope, facts) => reapUnlocked(scope, facts, { full, keepRemote, ported, plan }));
  emit(flags.json, {
    task, dry_run: flags.dryRun, stopped: [...plan.stopped], deleted: plan.deleted,
    kept: [],
  }, flags.dryRun ? [...plan.actions.map((line) => `would ${line}`), 'dry run: no changes'].join('\n') : undefined);
}

export function recordTargetHint(id: Bead['id']): string {
  return `From the orchestrator, run bd update ${id} --set-metadata target=<approved-branch>, replacing <approved-branch> with the agreed landing branch.`;
}

export async function localFacts(scope: Scope, { task, events, workers }: Facts) {
  const target = field(task.metadata, 'target');
  const branch = field(task.metadata, 'branch');
  if (target) assertValidRef(`refs/heads/${target}`);
  assertValidRef(`refs/heads/${branch}`);
  const report = events.findLast(e => e.name === 'report' && workers.has(e.comment.author));
  const audit = events.findLast(e => e.name === 'claims' && ownsReceipt(scope.epic, e.comment.author));
  const head = audit?.fields.get('head');
  const claims = report && audit?.fields.get('target') === target && audit.fields.get('report') === report.comment.id
    ? audit.fields.get('result') : undefined;
  const tip = await localRef(scope.repo, `refs/heads/${branch}`);
  const reported = report?.fields.get('kind') === (task.metadata['review_plan'] ? 'done' : 'ready-local') ? report.fields.get('head') : undefined;
  return { head, claims, tip, reported, target, branch, reportId: report?.comment.id };
}

async function verifyLocal(scope: Scope, facts: Facts) {
  const { task, urls, events } = facts;
  const { head, claims, tip, reported, target, branch, reportId } = await localFacts(scope, facts);
  const own = events.filter(e => ownsReceipt(scope.epic, e.comment.author));
  const receipt = own.findLast(e => e.name === 'landed');
  const sha = receipt?.fields.get('sha'), parent = receipt?.fields.get('parent');
  if (!target || (task.metadata['mode'] !== 'manual' && task.metadata['mode'] !== 'watch' && task.metadata['mode'] !== 'auto') || urls.length || !oid(head) || !oid(sha) || !oid(parent) || claims !== 'clear' || reported !== head
    || (!!task.metadata['review_plan'] && receipt?.fields.get('report') !== reportId) || receipt?.fields.get('target') !== target || receipt.fields.get('head') !== head) {
    refuse('expected a reviewed local squash receipt for the recorded target', 1, { error: 'local_proof_missing' });
  }
  if (branch === target) refuse('cannot delete the landing branch', 1, { error: 'landing_branch_protected' });
  const removed = !tip && task.status === 'closed' && own.findLast(e => e.name === 'settled')?.fields.get('result') === 'succeeded'
    && !await present(field(task.metadata, 'worktree'));
  if (tip !== head && !removed) refuse('worker tip differs from the reviewed head', 1, { error: 'local_tip_changed' });
  const git = scope.proofGit;
  const targetTip = await localRef(scope.repo, 'refs/heads/' + target);
  if (!targetTip || await git('show', '-s', '--format=%P', sha) !== parent
    || !(await git('rev-list', '--first-parent', parent + '..' + targetTip, '--')).split('\n').includes(sha)) {
    refuse('squash is not a single-parent commit on the local target first-parent history', 1, { error: 'local_history_mismatch' });
  }
  const tree = await git('rev-parse', `${sha}^{tree}`);
  if (tree !== await git('rev-parse', `${head}^{tree}`) || tree === await git('rev-parse', `${parent}^{tree}`)) {
    refuse('expected a nonempty squash matching the reviewed tree', 1, { error: 'local_tree_mismatch' });
  }
  return { head, target: { name: target, tip: targetTip } };
}

async function containsTip(git: ProofGit, tip: string, merges: readonly Merge[]) {
  for (const merge of merges) {
    if (await succeeds(git('merge-base', '--is-ancestor', tip, merge.tip))) return true;
  }
  for (const { head } of merges) {
    await ensureCommit(git, head);
    if (await succeeds(git('merge-base', '--is-ancestor', tip, head))) return true;
  }
  return false;
}

async function verifyMerges(scope: Scope, { task, urls }: Pick<Facts, 'task' | 'urls'>, targets: readonly string[]) {
  if (!isAbsolute(field(task.metadata, 'repo') || field(scope.epic.metadata, 'repo'))) refuse('PR requires a recorded source checkout', 1, { error: 'pr_source_missing' });
  if (!field(task.metadata, 'target')) refuse(`no landing target for ${task.id}. ${recordTargetHint(task.id)}`, 1, { error: 'pr_target_missing' });
  const authorized = githubRepoOf(await sourceOrigins(scope.repo));
  const merges: Merge[] = [];
  // Legacy auto/pr accepts final-stack ancestry; explicit released requires the recorded target.
  const recorded = task.metadata['delivery'];
  const target = task.metadata['mode_words'] || recorded === 'merged' || recorded === 'released' ? field(task.metadata, 'target') : undefined;
  for (const url of urls) merges.push(await verifyPr(scope, { authorized, targets: target ? [target] : targets, target }, url));
  return merges;
}

async function landingTargets(task: Bead) {
  const recorded = field(task.metadata, 'target');
  const parent = task.parents[0];
  if (!recorded || !parent) return [recorded];
  const tasks = await readBeads(['list', '--parent', parent, '--all', '--limit', '0']);
  const seen = new Set<string>();
  let target = recorded;
  while (!seen.has(target)) {
    seen.add(target);
    const layers = tasks.filter(t => t.metadata['repo'] === task.metadata['repo'] && t.metadata['branch'] === target);
    if (!layers.length && target !== recorded) return [target, recorded];
    if (layers.length !== 1 || !layers[0]) break;
    target = field(layers[0].metadata, 'target');
    if (!target) break;
  }
  return [recorded];
}

async function verifyPr(scope: Scope, { authorized, targets, target: expected }: { authorized: string | undefined; targets: readonly string[]; target: string | undefined }, url: string) {
  const { repo, proofGit } = scope;
  const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
  if (!authorized || !match || match[1]?.toLowerCase() !== authorized) refuse(`PR repository is not authorized: ${url}`, 1, { error: 'pr_repo_unauthorized' });
  const pr = await publicationPr(repo, url);
  if (pr.url !== `https://github.com/${authorized}/pull/${match[2]}` || pr.state !== 'MERGED') {
    refuse(`no verified merged PR at ${url}`, 1, { error: 'pr_merge_unverified' });
  }
  if (expected && pr.base !== expected) refuse(`${url} merged into ${pr.base}, expected target ${expected}`, 1, { error: 'pr_target_mismatch' });
  const { sha } = pr;
  await ensureCommit(proofGit, sha);
  for (const target of targets) {
    const tip = await githubTip(scope, target, authorized);
    if (await succeeds(proofGit('merge-base', '--is-ancestor', sha, tip))) return { url, sha, head: pr.head, target, tip };
  }
  refuse(`merge ${sha} is not on GitHub's ${targets.join(' or ')}`, 1, { error: 'pr_merge_not_on_target' });
}

const settleResults = ['succeeded', 'failed', 'blocked', 'uncertain'] as const;
type SettleFlags = OutputFlags & { readonly unlanded?: boolean; readonly result: (typeof settleResults)[number]; readonly file?: string };
type Pending = { readonly guard: string; readonly branch: string | null; readonly step: string | null; readonly message: string };

async function settleTask(flags: SettleFlags, id: string) {
  const { result, file, dryRun } = flags;
  const evidence = file ? await readInput(file) : '';
  await locked(id, flags, async (scope, facts) => {
    const { task, workers, events, urls, reported } = facts, actor = `o-${scope.owner}`;
    if (task.metadata['review_head'] && task.metadata['review_agent']) refuse(`${task.id} is a review bead, not a task`, 1, { error: 'settle_review_bead', next: `orch agent close ${field(task.metadata, 'review_agent')}` });
    const own = events.filter(e => ownsReceipt(scope.epic, e.comment.author));
    const line = finishLine(task, result === 'succeeded');
    const marked = !!task.metadata['mode_words'];
    if (flags.unlanded && (!marked || result !== 'succeeded' || !evidence.trim())) refuse('--unlanded requires a permission task, --result succeeded and a reason in --file', 1, { error: 'unlanded_reason_required' });
    if (marked && result === 'succeeded' && task.metadata['mode'] === 'auto' && !evidence.trim()) {
      refuse('include release evidence or the User’s exclusion with --file', 1, { error: 'release_evidence_missing' });
    }
    if (line === 'local-squash' || line === 'local') requireUnpublished(task, events);
    const targets = result === 'succeeded' && urls.length && line !== 'pr-open' && line !== 'pushed' ? await landingTargets(task) : [];
    let local: Awaited<ReturnType<typeof verifyLocal>> | undefined;
    let receipts: readonly Merge[] = [];
    const closed: Bead['id'][] = [];
    const actions: string[] = [];
    const done = new Set<string>();
    const pending: Pending[] = [];
    const pendingText: string[] = [];
    const comment = async (text: string) => {
      if (dryRun) {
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
      let heads: readonly (string | undefined)[] = [];
      if (flags.unlanded) {
        if (urls.length) await verifyPublication(task, events, { line: 'pr-open' });
      } else if (line === 'pushed' || line === 'pr-open') heads = await verifyPublication(task, events, { line });
      else if (line === 'local-squash' || task.metadata['mode'] === 'manual' && !urls.length) {
        requireUnpublished(task, events);
        local = await verifyLocal(scope, facts);
        if (task.metadata['mode'] === 'manual') await requireReviewAudit(task, events, [local.head]);
      }
      else if (line !== 'local') {
        if (!urls.length) refuse('published work has no recorded PR; PR delivery requires a recorded PR', 1, { error: 'published_pr_missing' });
        receipts = await verifyMerges(scope, facts, targets);
        if (marked) await requireReviewAudit(task, events, receipts.map(r => r.head));
        const unreported = urls.find(url => !reported.has(url));
        if (unreported) refuse(`no worker of ${task.id} reported ${unreported}`, 1, { error: 'pr_unreported' });
        if (line === 'released' && !evidence.trim() && !own.some(e => e.name === 'settled' && e.fields.get('result') === 'succeeded' && e.body.trim())) {
          refuse('accept release evidence with --file', 1, { error: 'release_evidence_missing' });
        }
      }
      if (task.metadata['mode'] === 'dispatch' && task.metadata['review_plan']) {
        if (line === 'local') {
          const branch = field(task.metadata, 'branch');
          const ref = `refs/heads/${branch}`;
          if (branch) assertValidRef(ref);
          heads = [branch ? await localRef(scope.repo, ref) : undefined];
        } else if (receipts.length) heads = receipts.map(receipt => receipt.head);
        await requireReviewAudit(task, events, heads);
      }
      for (const {url,sha,head,target} of receipts) {
        if (own.some(e => e.name === 'merged' && e.fields.get('pr') === url && e.fields.get('merged_sha') === sha && e.fields.get('head') === head && e.fields.get('target') === target)) continue;
        await comment(`event=merged sha=${sha} merged_sha=${sha} head=${head} target=${target} pr=${url}`);
      }
      if (isConversation(scope.owner) && !dryRun) {
        scope.writing();
        await update(task.id, { actor, set: { cleanup_pending: 'yes' } });
      }
      if (task.status !== 'closed') {
        const claimant = task.assignee || actor;
        if (claimant !== actor && !workers.has(claimant)) refuse(`unexpected claimant ${claimant}`, 1, { error: 'unexpected_claimant' });
        await closeTask(task.id, claimant);
        projectedTask = { ...task, status: 'closed' };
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
      await comment(`event=settled result=${result}${flags.unlanded ? ' unlanded=yes' : ''}${evidence?`\n\n${evidence}`:''}`);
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
        if (review.status === 'closed' && review.metadata['session'] !== scope.owner && review.metadata['scoped_epic'] !== scope.epic.id) continue;
        await attempt(review.id, async () => {
          const cleanup = await closeReviewUnlocked({ owner: scope.owner, id: review.id, dryRun, quiet: scope.quiet }, scope.signal);
          if (cleanup.closed) closed.push(review.id);
          for (const step of cleanup.stopped) done.add(step);
          actions.push(...cleanup.actions.filter((action) => !actions.includes(action)));
        });
      }
    });
    if (task.metadata['worktree'] && workers.size) {
      const plan = reapPlan();
      await attempt('worker', async () => {
        const full = result === 'succeeded' && (receipts.length || local) ? field(task.metadata,'branch') || refuse('no branch recorded', 1, { error: 'branch_not_recorded' }) : undefined;
        const reapFacts = { ...facts, task: projectedTask };
        await reapUnlocked(scope, reapFacts, { full, plan, proof: { targets, merges: receipts, ...(local ? { local } : {}) } });
      });
      actions.push(...plan.actions);
      for (const step of plan.stopped) done.add(step);
    }
    if (!dryRun && result === 'succeeded' && !pending.length && isConversation(scope.owner)) {
      await update(task.id, { actor, unset: ['cleanup_pending'] });
    }
    const rerun = `orch task settle ${task.id} --result ${result}${dryRun ? ' --dry-run' : ''}`;
    const summary = `settled ${task.id} result=${result}; ${pendingText.length ? `cleanup pending:\n${pendingText.join('\n')}\nrerun: ${rerun}` : 'cleanup done'}`;
    const merged = receipts.map(({ url, sha, head, target }) => ({ pr: url, merge_sha: sha, head, target, in_target: true }));
    emit(flags.json, { task: task.id, result, dry_run: dryRun, merged, closed,
      cleanup: { done: dryRun ? [] : [...done], planned: dryRun ? [...done] : [], pending },
      next: pending.length ? rerun : null },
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
      unlanded: { kind: 'boolean', optional: true, withNegated: false, brief: 'Release dependents and keep the branch. Give the reason in --file.' },
      result: { kind: 'enum', values: settleResults, brief: 'Task result.' },
      file: stringFlag('Read evidence from a file or stdin (-).', 'path|-'),
      dryRun: { kind: 'boolean', default: false, withNegated: false, brief: 'Check and preview settlement without changing anything.' },
      ...outputFlags,
    },
    positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] },
  },
  docs: { brief: 'Record the result. Local squash success requires a verified landed event. Pushed and open PR deliveries keep the branch. Later finish lines require verified merges; released also needs --file evidence.', ...usageLine('<task> --result <succeeded|failed|blocked|uncertain> [--unlanded] [--file <path|->] [--dry-run] [--json | --text]') },
});

const taskPositionals = { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] } as const;

export const reapCommand = buildCommand({
  func: reap,
  parameters: {
    positional: taskPositionals,
    flags: {
      keepAgent: { kind: 'boolean', optional: true, withNegated: false, brief: 'Keep the worker and worktree; incompatible with --full.' },
      full: stringFlag('Reap the checkout and the given branch.', 'branch'),
      keepRemote: { kind: 'boolean', optional: true, withNegated: false, brief: 'Keep the remote branch; requires --full and excludes --ported.' },
      ported: stringFlag('Verify changes were ported to this checkout before cleanup; requires --full.', 'checkout'),
      dryRun: { kind: 'boolean', default: false, withNegated: false, brief: 'Check and preview cleanup without changing anything.' },
      ...outputFlags,
    },
  },
  docs: { brief: 'Clean up only the task branch and its resources. Merged cleanup requires a clean checkout and local and remote tips contained in a merged PR head or landing branch.', ...usageLine('<task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>]) [--dry-run] [--json | --text]') },
});
