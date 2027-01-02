import { requirePermission, permissionOf } from './delivery.ts';
import { requireReviewAudit } from './findings.ts';
import { publicationPr, readFact, verifyPublication } from './publication.ts';
import { isConversation, withLocks, requireOrchestrator } from './conversation.ts';
import { buildCommand } from '@stricli/core';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { agentName, beadId, saveSession } from './launch.ts';
import { addComment, children, close, dep, taskEnding, json, object, update, ownsReceipt, field, metadataField, readBeads, show } from './bd.ts';
import type { Bead } from './bd.ts';
import { carriedInfo, CommandError, envelope, exit, gh, home, sha256, readInput, uncertain, usage, git } from './exec.ts';
import { assertValidRef, checkoutIdentity, githubRepoOf, present, sourceOrigins, worktrees } from './git-repo.ts';
import { hc } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, fleet, kindOf, namedAgent, refuse, repoOf } from './activity.ts';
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
type Mode = {
  readonly full?: string | undefined;
  readonly ported?: string | undefined;
  readonly keepRemote?: boolean | undefined;
  readonly confirmDiscard?: boolean | undefined;
};
async function rootEpic(task: Bead) {
  while (task.parents[0]) task = await show(task.parents[0]);
  return task;
}
export async function locked(key: string, { dryRun, json: quiet }: OutputFlags, action: (scope: Scope, facts: Facts) => Promise<void>) {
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
        const local = taskEnding(facts.task) || (facts.task.status !== 'closed' && permissionOf(facts.task) === 'manual');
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

async function discardFacts({ repo, proofGit }: Scope, { task, urls }: Pick<Facts, 'task' | 'urls'>,
  branch: string, targets: readonly string[], base: string | undefined, authorized: string | undefined, upstream: string) {
  const openPrs = new Set<string>();
  const stacked = await readBeads(['list', ...metadataField('target', branch), '--all', '--limit', '0']);
  for (const other of stacked) {
    if (other.id === task.id || other.status === 'closed' || other.issueType === 'epic') continue;
    const source = field(other.metadata, 'repo') || field((await rootEpic(other)).metadata, 'repo');
    if (!source || await repoOf(source) === repo || (authorized && githubRepoOf(await sourceOrigins(source)) === authorized)) {
      refuse(`cannot delete ${branch}: landing target of ${other.id}`, 1, { error: 'landing_branch_protected' });
    }
  }
  const landed = new Set<string>();
  const targetRefs = [...new Set(targets.some(Boolean) ? targets.filter(Boolean) : base ? [base] : [])].map(target => `refs/heads/${target}`);
  for (const targetRef of targetRefs) assertValidRef(targetRef);
  const recorded = new Map<string, string>(urls.map(url => {
    const { number, repo: source } = authorizedPr(authorized, url);
    return [`https://github.com/${source}/pull/${number}`, `p${number}`] as const;
  }));
  const merged: { readonly head: string; readonly sha: string }[] = [];
  if (authorized) {
    const [org, name] = authorized.split('/');
    const fields = 'url baseRefName headRefName headRefOid headRepository { nameWithOwner }';
    const known = [...recorded.values()].map(key => `${key}: pullRequest(number: ${key.slice(1)}) { ${fields} state mergeCommit { oid } }`).join('\n');
    const refs = targetRefs.map((target, i) => `t${i}: ref(qualifiedName: ${JSON.stringify(target)}) { target { oid } }`).join('\n');
    // One paginated connection sees both directions without relying on search indexing or recorded URLs.
    const query = `query($org: String!, $name: String!, $endCursor: String) {
      repository(owner: $org, name: $name) {
        nameWithOwner
        pullRequests(states: [OPEN], first: 100, after: $endCursor) {
          nodes { ${fields} }
          pageInfo { hasNextPage endCursor }
        }
        ${known}
        ${refs}
      }
    }`;
    const pages = await readFact(authorized, async () => json(await gh(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-f', `org=${org}`, '-f', `name=${name}`], { cwd: repo }), 'gh api pull requests'));
    if (!Array.isArray(pages) || !pages.length) uncertain(`missing PR inventory for ${authorized}`);
    for (const [i, page] of pages.entries()) {
      const data = object(page) ? page['data'] : undefined;
      const host = object(data) ? data['repository'] : undefined;
      const connection = object(host) ? host['pullRequests'] : undefined;
      const pageInfo = object(connection) ? connection['pageInfo'] : undefined;
      if (!object(host) || field(host, 'nameWithOwner').toLowerCase() !== authorized || !object(connection) || !Array.isArray(connection['nodes'])
        || !object(pageInfo) || pageInfo['hasNextPage'] !== (i + 1 < pages.length)) uncertain(`unreadable PR inventory for ${authorized}`);
      const open: unknown[] = [...connection['nodes']];
      if (i === 0) {
        for (const [url, key] of recorded) {
          const pr = host[key];
          if (!object(pr) || field(pr, 'url').toLowerCase() !== url) uncertain(`unreadable PR facts for ${url}`);
          if (pr['state'] === 'OPEN') open.push(pr);
          else if (pr['state'] === 'MERGED') {
            const head = pr['headRefOid'], merge = pr['mergeCommit'], sha = object(merge) ? merge['oid'] : undefined;
            if (!oid(head) || !oid(sha)) uncertain(`unreadable merge facts for ${url}`);
            merged.push({ head, sha });
          } else if (pr['state'] !== 'CLOSED') uncertain(`unreadable PR facts for ${url}`);
        }
        for (const [index, target] of targetRefs.entries()) {
          const ref = host[`t${index}`];
          if (ref === null) continue;
          const commit = object(ref) ? ref['target'] : undefined;
          const tip = object(commit) ? commit['oid'] : undefined;
          if (!oid(tip)) uncertain(`unreadable GitHub tip for ${target}`);
          await ensureCommit(proofGit, tip);
          landed.add(tip);
        }
      }
      for (const pr of open) {
        if (!object(pr)) uncertain(`unreadable open PR for ${authorized}`);
        const url = field(pr, 'url').toLowerCase(), headBranch = field(pr, 'headRefName'), baseBranch = field(pr, 'baseRefName');
        const headRepo = pr['headRepository'];
        if (!url || !headBranch || !baseBranch || (headRepo !== null && !object(headRepo))) uncertain(`unreadable open PR for ${authorized}`);
        if (baseBranch === branch) refuse(`cannot delete ${branch}: base of open PR ${url}`, 1, { error: 'landing_branch_protected' });
        const matchesHead = headBranch === branch && object(headRepo) && field(headRepo, 'nameWithOwner').toLowerCase() === authorized;
        if (!matchesHead && !recorded.has(url)) continue;
        authorizedPr(authorized, url);
        if (!matchesHead || !oid(upstream) || field(pr, 'headRefOid') !== upstream) {
          refuse(`PR head does not match the task's remote branch: ${url}`, 1, { error: 'pr_head_mismatch' });
        }
        openPrs.add(url);
      }
    }
  } else for (const target of targetRefs) {
    const tip = await localRef(repo, target);
    if (tip) landed.add(tip);
  }
  const landingTips = [...landed];
  for (const { head, sha } of merged) {
    await ensureCommit(proofGit, sha);
    const contains = await Promise.all(landingTips.map(tip => succeeds(proofGit('merge-base', '--is-ancestor', sha, tip))));
    if (!contains.some(Boolean)) refuse(`merge ${sha} is not on ${targetRefs.join(' or ')}`, 1, { error: 'pr_merge_not_on_target' });
    await ensureCommit(proofGit, head);
    landed.add(head);
  }
  return { landed, openPrs };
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
  const discard = !keep && taskEnding(task) !== undefined;
  if (mode.confirmDiscard && !discard) refuse('discard requires a canceled or replaced task', 1, { error: 'discard_ending_required' });
  const local = mode.proof?.local;
  const trusted = events.filter((e) => ownsReceipt(scope.epic, e.comment.author));
  const squash = task.metadata['mode_words'] === undefined ? task.metadata['delivery'] === 'local-squash'
    : trusted.some(e => e.name === 'landed');
  if (!keep && !local && !discard && squash) {
    refuse('local squash cleanup requires orch task settle ' + task.id, 1, { error: 'local_settle_required' });
  }
  const { ported, keepRemote } = mode;
  if (discard && (ported || keepRemote)) refuse('canceled or replaced tasks require full discard cleanup', 1, { error: 'discard_mode_required' });
  const name = agentName(/^w-/.test(task.assignee) ? task.assignee : [...workers].at(-1));
  const record = async (head?: string) => {
    const message = `event=reaped stopped=${[...stopped].join(',') || 'none'}${head ? ` head=${head}` : ''}`;
    if (dryRun) actions.push(`comment on ${bead}: ${message}`);
    else await addComment(bead, `o-${owner}`, message);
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
    await clean(root, name, true);
    const live = terms.find((t) => t.state === 'live');
    if (live && kindOf(live)) {
      const label = kindOf(live) === 'codex' ? 'hibernate=' : 'hibernate=ok';
      if (dryRun) actions.push(`label terminal ${live.name} ${label}`);
      else await hc(['label', live.address, label]);
    }
    await record();
    return;
  }
  const removeRemote = discard ? (await gitAt(repo, 'remote')).split('\n').includes('origin') : !ported && !keepRemote && !local;
  const remoteTip = async () => (await gitAt(repo, 'ls-remote', '--heads', 'origin', ref))
    .split('\n').find((line) => line.endsWith(`\t${ref}`))?.split('\t')[0] ?? '';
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
  if (removeRemote && !discard) {
    const merges = mode.proof?.merges ?? await verifyMerges(scope, { task, urls });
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
  const discardBinding = discard ? sha256(JSON.stringify([repo, root, ref, task.metadata['checkout_identity'], authorized])) : undefined;
  const checkpoint = discardBinding ? trusted.findLast(e => e.name === 'discarding' && e.fields.get('checkout') === discardBinding)?.fields : undefined;
  const lastDiscard = checkpoint?.get('head');
  let openPrs = new Set<string>();
  if (discard) {
    if (!entry && localTip && localTip !== lastDiscard) {
      refuse('cleanup pending: missing worktree; cannot prove ownership of remaining ref', 1, { error: 'remaining_ref_unattributed' });
    }
    if (lastDiscard && localTip && localTip !== lastDiscard) refuse('local tip changed after discard was recorded', 1, { error: 'local_tip_changed' });
    const recordedUpstream = checkpoint?.get('upstream');
    if (recordedUpstream && upstream && upstream !== recordedUpstream) refuse(`remote tip changed: ${ref}`, 1, { error: 'remote_tip_changed' });
    const { landed, openPrs: discovered } = await discardFacts(scope, { task, urls }, branch, targets, base, authorized, upstream);
    openPrs = discovered;
    const basePin = /@([a-f0-9]{40})$/.exec(field(task.metadata, 'base'))?.[1];
    if (basePin) landed.add(basePin);
    if (upstream) {
      if (!oid(upstream)) refuse(`invalid remote tip: ${ref}`, 1, { error: 'remote_tip_invalid' });
      await ensureCommit(proofGit, upstream);
      if (localTip && upstream !== localTip && upstream !== recordedUpstream && !openPrs.size && !landed.has(upstream)
        && !await succeeds(proofGit('merge-base', '--is-ancestor', upstream, localTip))) {
        refuse(`remote tip changed: ${ref}`, 1, { error: 'remote_tip_changed' });
      }
    }
    const tips = [...new Set([localTip, upstream].filter((tip): tip is string => !!tip))];
    const commits = tips.length ? await proofGit('rev-list', ...tips, ...[...landed].map(head => `^${head}`), '--') : '';
    const files = entry ? await gitAt(root, '--no-optional-locks', '--no-replace-objects', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none', '--ignored=matching') : '';
    const losses = [`Open PRs:\n${[...openPrs].join('\n') || 'none'}`, `Unlanded commits:\n${commits || 'none'}`, `Uncommitted paths:\n${files || 'none'}`];
    if (!mode.confirmDiscard) refuse(losses.join('\n'), 1, { error: 'discard_confirmation_required' });
    if (dryRun) actions.push(...losses.map(loss => `discard ${loss}`));
  }
  if (!localTip) {
    stopped.add('branch');
    stopped.add('worktree');
    return record(lastDiscard);
  }
  const tip = localTip;
  if (ported) {
    if (trusted.findLast((e) => e.name === 'settled')?.fields.get('result') !== 'succeeded') refuse('port requires result=succeeded', 1, { error: 'port_requires_success' });
    await port(scope, root, { dest: ported, tip });
  } else if (!discard && entry && await gitAt(root, ...(dryRun ? ['--no-optional-locks'] : []), '--no-replace-objects', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) {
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
  if (!await localTipMatches(repo, pinned) && discard) refuse('local branch disappeared', 1, { error: 'local_tip_changed' });
  if (discardBinding && !checkpoint && !dryRun) {
    writing();
    await addComment(bead, `o-${owner}`, `event=discarding checkout=${discardBinding} head=${tip} upstream=${upstream || 'none'}`);
  }
  for (const url of openPrs) {
    if (dryRun) actions.push(`close ${url}`);
    else {
      writing();
      await gh(['pr', 'close', url], { cwd: repo });
    }
  }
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
    else await gitAt(repo, 'worktree', 'remove', ...(ported || discard ? ['--force'] : []), '--', root);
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
  await record(discard ? tip : undefined);
}

const reapUsage = '<task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout> | --confirm-discard])';

export async function reap(flags: OutputFlags & {
  readonly full?: string;
  readonly keepAgent?: boolean;
  readonly keepRemote?: boolean;
  readonly ported?: string;
  readonly confirmDiscard?: boolean;
}, task: string) {
  const { full, ported, confirmDiscard } = flags;
  // Supplying a keep switch must never authorize deletion, even with an explicit false value.
  const keepAgent = flags.keepAgent !== undefined, keepRemote = flags.keepRemote !== undefined;
  if ((confirmDiscard && (keepAgent || keepRemote || ported !== undefined)) ||
    (keepAgent ? full !== undefined || ported !== undefined || keepRemote : !full || (keepRemote && ported !== undefined) || ported === '')) {
    usage(`usage: orch task reap ${reapUsage}`);
  }
  const plan = reapPlan();
  await locked(task, flags, async (scope, facts) => reapUnlocked(scope, facts, { full, keepRemote, ported, confirmDiscard, plan }));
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
  if (!target || requirePermission(task) !== 'manual' || urls.length || !oid(head) || !oid(sha) || !oid(parent) || claims !== 'clear' || reported !== head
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

async function verifyMerges(scope: Scope, { task, urls }: Pick<Facts, 'task' | 'urls'>) {
  if (!isAbsolute(field(task.metadata, 'repo') || field(scope.epic.metadata, 'repo'))) refuse('PR requires a recorded source checkout', 1, { error: 'pr_source_missing' });
  if (!field(task.metadata, 'target')) refuse(`no landing target for ${task.id}. ${recordTargetHint(task.id)}`, 1, { error: 'pr_target_missing' });
  const authorized = githubRepoOf(await sourceOrigins(scope.repo));
  const merges: Merge[] = [];
  const target = field(task.metadata, 'target');
  for (const url of urls) merges.push(await verifyPr(scope, { authorized, targets: [target], target }, url));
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

function authorizedPr(authorized: string | undefined, url: string) {
  const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
  if (!authorized || !match || match[1]?.toLowerCase() !== authorized) refuse(`PR repository is not authorized: ${url}`, 1, { error: 'pr_repo_unauthorized' });
  return { number: match[2], repo: authorized };
}

async function verifyPr(scope: Scope, { authorized, targets, target: expected }: { authorized: string | undefined; targets: readonly string[]; target: string | undefined }, url: string) {
  const { repo, proofGit } = scope;
  const { number, repo: source } = authorizedPr(authorized, url);
  const pr = await publicationPr(repo, url);
  if (pr.url !== `https://github.com/${source}/pull/${number}` || pr.state !== 'MERGED') {
    refuse(`no verified merged PR at ${url}`, 1, { error: 'pr_merge_unverified' });
  }
  if (expected && pr.base !== expected) refuse(`${url} merged into ${pr.base}, expected target ${expected}`, 1, { error: 'pr_target_mismatch' });
  const { sha } = pr;
  await ensureCommit(proofGit, sha);
  for (const target of targets) {
    const tip = await githubTip(scope, target, source);
    if (await succeeds(proofGit('merge-base', '--is-ancestor', sha, tip))) return { url, sha, head: pr.head, target, tip, baseOid: pr.baseOid };
  }
  refuse(`merge ${sha} is not on GitHub's ${targets.join(' or ')}`, 1, { error: 'pr_merge_not_on_target' });
}

async function completedBatch(task: Bead, epic: Bead) {
  const parent = task.parents[0];
  if (!parent || parent === epic.id) return;
  const batch = await show(parent);
  if (batch.metadata['batch'] !== true || batch.status === 'closed') return;
  const siblings = await children(parent);
  if (siblings.length && siblings.every(c => c.id === task.id || c.status === 'closed')) return parent;
}

type CancelFlags = { readonly json: boolean; readonly file?: string; readonly replacedBy: readonly string[] };

async function cancelTask(flags: CancelFlags, id: string) {
  const replacements = [...new Set(flags.replacedBy.map(beadId))];
  if (Boolean(flags.file) === Boolean(replacements.length)) usage('give either --file or --replaced-by');
  const reason = flags.file ? (await readInput(flags.file)).trim() : 'Replaced by ' + replacements.join(', ');
  if (!reason) usage('give a cancellation reason in --file');
  const ending = replacements.length ? 'replaced' : 'canceled';
  await locked(id, { json: flags.json, dryRun: false }, async (scope, facts) => {
    const { task, workers, urls } = facts;
    const actor = 'o-' + scope.owner;
    if (task.issueType === 'epic' || task.metadata['review_agent'] || task.metadata['batch']) refuse('expected a task', 1, { error: 'not_task' });
    if (task.status === 'closed' && taskEnding(task) !== ending) refuse('task already closed', 1, { error: 'task_closed' });
    if (task.assignee && task.assignee !== actor && !workers.has(task.assignee)) refuse('unexpected claimant ' + task.assignee, 1, { error: 'unexpected_claimant' });
    if ((await children(task.id)).some(child => child.status !== 'closed')) refuse('close child tasks first', 1, { error: 'open_children' });
    const waiters = (id: string) => readBeads(['dep', 'list', '--direction', 'up', '--type', 'blocks', id]);
    const waiting = await waiters(task.id);
    const broken: { task: string; title: string }[] = [];
    const move: Bead[] = [];
    for (const row of waiting) {
      if (row.status === 'closed') continue;
      if (replacements.length) {
        const waiter = await show(row.id);
        if ((await rootEpic(waiter)).id === scope.epic.id) {
          move.push(waiter);
          continue;
        }
      }
      broken.push({ task: row.id, title: row.title });
    }
    const parent = task.parents[0];
    if (!replacements.length && parent && parent !== scope.epic.id && (await show(parent)).metadata['batch'] === true) {
      for (const row of await waiters(parent)) {
        if (row.status !== 'closed' && !broken.some(b => b.task === row.id)) broken.push({ task: row.id, title: row.title });
      }
    }
    const recorded = task.deps.filter(d => d.type === 'supersedes').map(d => d.id);
    if (recorded.some(id => !replacements.includes(id)) || (task.status === 'closed' && recorded.length !== replacements.length)) {
      refuse('replacement list differs from existing supersedes links', 1, { error: 'replacement_mismatch' });
    }
    if (task.status !== 'closed') {
      for (const next of replacements) {
        if (task.deps.some(d => d.id === next && d.type !== 'supersedes') || move.some(w => w.deps.some(d => d.id === next && d.type !== 'blocks'))) {
          refuse('existing dependency conflicts with replacement ' + next, 1, { error: 'dependency_conflict' });
        }
        const replacement = await show(next);
        if (next === task.id || replacement.status === 'closed' || replacement.issueType === 'epic' || replacement.metadata['review_agent'] || move.some(w => w.id === next)) {
          refuse('expected an open replacement task: ' + next, 1, { error: 'invalid_replacement' });
        }
      }
      scope.writing();
      for (const next of replacements) {
        if (!task.deps.some(d => d.type === 'supersedes' && d.id === next)) await dep.add(task.id, next, { actor, type: 'supersedes' });
        for (const waiter of move) {
          if (!waiter.deps.some(d => d.type === 'blocks' && d.id === next)) await dep.add(waiter.id, next, { actor, type: 'blocks' });
        }
      }
      for (const waiter of move) await dep.remove(waiter.id, task.id, { actor });
      await update(task.id, { actor, set: { ending, cleanup_pending: 'yes' } });
      await close(task.id, { actor: task.assignee || actor, reason, force: true });
    }
    if (task.status !== 'closed' || task.metadata['cleanup_pending']) {
      scope.writing();
      const batch = await completedBatch(task, scope.epic);
      if (batch) await close(batch, { actor });
      for (const review of await taskReviews(scope, task)) {
        await closeReviewUnlocked({ owner: scope.owner, id: review.id, dryRun: false, quiet: true }, scope.signal);
      }
      if (workers.size) {
        const name = agentName(/^w-/.test(task.assignee) ? task.assignee : [...workers].at(-1));
        const term = await namedAgent(name, scope.owner);
        const dispatched = facts.events.findLast(e => ownsReceipt(scope.epic, e.comment.author) && (e.name === 'dispatched' || e.name === 'rebound') && e.fields.get('agent') === name);
        if (term && ((dispatched && dispatched.fields.get('terminal') !== term.address) || !argvParts(term.argv).env.includes(`ORCH_BEAD=${task.id}`))) {
          refuse(`replacement terminal ${name} is not bound to ${task.id}`, 1, { error: 'terminal_replaced' });
        }
        if (term) {
          await saveSession(task.id, actor, term);
          await removeTerm(term);
        }
        await cleanResources(undefined, name, { bead: task.id, keep: false, signal: scope.signal });
      }
      await update(task.id, { actor, unset: ['cleanup_pending'] });
    }
    const kept = { worktree: task.metadata['worktree'] ?? null, branch: task.metadata['branch'] ?? null, prs: urls };
    const response = { task: task.id, ending, broken_dependencies: broken.sort((a,b) => a.task.localeCompare(b.task)), kept, ticket: task.ref || null };
    emit(flags.json, response, JSON.stringify(response, null, 2));
  });
}

async function taskReviews(scope: Scope, task: Bead) {
  const reviews = await readBeads(['list', ...metadataField('review_task', task.id), '--all', '--limit', '0']);
  return reviews.filter(r => r.status !== 'closed' || r.metadata['session'] === scope.owner || r.metadata['scoped_epic'] === scope.epic.id)
    .sort((a,b) => b.created_at.localeCompare(a.created_at));
}

type SettleFlags = OutputFlags & { readonly unlanded?: boolean; readonly file?: string };
type Pending = { readonly guard: string; readonly branch: string | null; readonly step: string | null; readonly message: string };

async function settleTask(flags: SettleFlags, id: string) {
  const { file, dryRun } = flags;
  const evidence = file ? await readInput(file) : '';
  await locked(id, flags, async (scope, facts) => {
    const { task, workers, events, urls, reported } = facts, actor = `o-${scope.owner}`;
    if (task.metadata['review_head'] && task.metadata['review_agent']) refuse(`${task.id} is a review bead, not a task`, 1, { error: 'settle_review_bead', next: `orch agent close ${field(task.metadata, 'review_agent')}` });
    const own = events.filter(e => ownsReceipt(scope.epic, e.comment.author));
    if (taskEnding(task)) refuse('task already canceled or replaced', 1, { error: 'task_closed' });
    const mode = requirePermission(task);
    if (flags.unlanded && !evidence.trim()) refuse('--unlanded requires a reason in --file', 1, { error: 'unlanded_reason_required' });
    if (mode === 'auto' && !evidence.trim()) {
      refuse('include release evidence or the User’s exclusion with --file', 1, { error: 'release_evidence_missing' });
    }
    if (mode === 'manual' && own.some(e => e.name === 'landed')) requireUnpublished(task, events);
    const targets = urls.length ? await landingTargets(task) : [];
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
    if (flags.unlanded) {
      if (urls.length) await verifyPublication(task, events);
    } else if (mode === 'manual' && !urls.length) {
      requireUnpublished(task, events);
      local = await verifyLocal(scope, facts);
      await requireReviewAudit(task, events, [local.head], scope.scratchEnv);
    } else {
      if (!urls.length) refuse('published work has no recorded PR; PR delivery requires a recorded PR', 1, { error: 'published_pr_missing' });
      receipts = await verifyMerges(scope, facts);
      await requireReviewAudit(task, events, receipts, scope.scratchEnv);
      const unreported = urls.find(url => !reported.has(url));
      if (unreported) refuse(`no worker of ${task.id} reported ${unreported}`, 1, { error: 'pr_unreported' });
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
    const batch = await completedBatch(task, scope.epic);
    if (batch) await closeTask(batch, actor);
    if (own.findLast(e=>e.name==='settled')?.fields.get('result') !== 'succeeded') {
      await comment(`event=settled result=succeeded${flags.unlanded ? ' unlanded=yes' : ''}${evidence?`\n\n${evidence}`:''}`);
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
      for (const review of await taskReviews(scope, task)) {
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
        const full = (receipts.length || local) ? field(task.metadata,'branch') || refuse('no branch recorded', 1, { error: 'branch_not_recorded' }) : undefined;
        const reapFacts = { ...facts, task: projectedTask };
        await reapUnlocked(scope, reapFacts, { full, plan, proof: { targets, merges: receipts, ...(local ? { local } : {}) } });
      });
      actions.push(...plan.actions);
      for (const step of plan.stopped) done.add(step);
    }
    if (!dryRun && !pending.length && isConversation(scope.owner)) {
      await update(task.id, { actor, unset: ['cleanup_pending'] });
    }
    const rerun = `orch task settle ${task.id}${dryRun ? ' --dry-run' : ''}`;
    const summary = `settled ${task.id} result=succeeded; ${pendingText.length ? `cleanup pending:\n${pendingText.join('\n')}\nrerun: ${rerun}` : 'cleanup done'}`;
    const merged = receipts.map(({ url, sha, head, target }) => ({ pr: url, merge_sha: sha, head, target, in_target: true }));
    emit(flags.json, { task: task.id, result: 'succeeded', dry_run: dryRun, merged, closed,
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
      file: stringFlag('Read evidence from a file or stdin (-).', 'path|-'),
      dryRun: { kind: 'boolean', default: false, withNegated: false, brief: 'Check and preview settlement without changing anything.' },
      ...outputFlags,
    },
    positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] },
  },
  docs: { brief: 'Success requires verified merges or a local squash, unless explicitly unlanded. Auto requires release evidence or a User exclusion.', ...usageLine('<task> [--unlanded] [--file <path|->] [--dry-run] [--json | --text]') },
});

const taskPositionals = { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] } as const;

export const cancel = buildCommand({
  func: cancelTask,
  parameters: {
    positional: taskPositionals,
    flags: {
      file: stringFlag('Read the cancellation reason from a file or stdin (-).', 'path|-'),
      replacedBy: { kind: 'parsed', variadic: true, default: [], parse: String, placeholder: 'task', brief: 'Replacement task. Repeat for each replacement.' },
      ...outputFlags,
    },
  },
  docs: { brief: 'Close a canceled or replaced task and retain its worktree, branch and PRs.', ...usageLine('<task> (--file <path|-> | --replaced-by <task>…) [--json | --text]') },
});

export const reapCommand = buildCommand({
  func: reap,
  parameters: {
    positional: taskPositionals,
    flags: {
      keepAgent: { kind: 'boolean', optional: true, withNegated: false, brief: 'Keep the worker and worktree; incompatible with --full.' },
      full: stringFlag('Reap the checkout and the given branch.', 'branch'),
      keepRemote: { kind: 'boolean', optional: true, withNegated: false, brief: 'Keep the remote branch; requires --full and excludes --ported.' },
      ported: stringFlag('Verify changes were ported to this checkout before cleanup; requires --full.', 'checkout'),
      confirmDiscard: { kind: 'boolean', optional: true, withNegated: false, brief: 'Discard remaining work and close open PRs for a canceled or replaced task; requires --full.' },
      dryRun: { kind: 'boolean', default: false, withNegated: false, brief: 'Check and preview cleanup without changing anything.' },
      ...outputFlags,
    },
  },
  docs: { brief: 'Clean up only the task branch and its resources. Merged cleanup requires a clean checkout and local and remote tips contained in a merged PR head or landing branch.', ...usageLine(`${reapUsage} [--dry-run] [--json | --text]`) },
});
