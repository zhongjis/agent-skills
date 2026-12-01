import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bd } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, executable, run, withLocks } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { isTerminalId } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { agent, available, caller, fleet } from './agent-data.ts';
import { batchRefresh, databaseLock, field, json, object, openEpic, readBeads, show, slug } from './intake-data.ts';
import { owningSession } from './next-data.ts';
import type { IntakeBead } from './intake-data.ts';
import { claimLocalTaskLocked, claimTrackerTaskLocked, refreshBatchParentLocked } from './intake-import.ts';
import { offFence } from './session-fence.ts';

export type DispatchContext = { readonly epic: BeadId; readonly owner: TerminalId; readonly repo: string; readonly bead: BeadId };
export type DispatchDefinition = { readonly branch: string; readonly base: string; readonly kind?: string; readonly resetToRemote?: boolean };

async function present(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function source(cwd: string): Promise<string> {
  const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd })).trimEnd();
  const repo = await realpath(dirname(common));
  if (await realpath((await git(['rev-parse', '--show-toplevel'], { cwd: repo })).trimEnd()) !== repo) {
    throw new CommandError('cannot resolve source checkout');
  }
  return repo;
}

async function worktreeRoot(repo: string): Promise<string> {
  const root = join(await realpath(homedir()), '.herdr', 'worktrees', basename(repo));
  const rel = relative(repo, root);
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) throw new CommandError('worktree must be outside the source checkout');
  for (const path of [dirname(dirname(root)), dirname(root), root]) {
    const entry = await present(path);
    if (entry && !entry.isDirectory()) throw new CommandError(`not a worktree directory: ${path}`);
  }
  return root;
}

async function worktrees(repo: string) {
  const output = await git(['worktree', 'list', '--porcelain', '-z'], { cwd: repo });
  return output.split('\0\0').flatMap((record) => {
    const [path, ...fields] = record.split('\0');
    if (!path?.startsWith('worktree ')) return [];
    return [{ path: path.slice(9), branch: fields.find((item) => item.startsWith('branch '))?.slice(7) }];
  });
}

function trackerOf(ref: string) {
  if (ref.startsWith('https://linear.app/')) return 'linear';
  if (ref.startsWith('https://github.com/')) return 'github';
  if (/^https:\/\/[^/?#]+\/browse\/[a-z0-9]+-\d+$/i.test(ref)) return 'jira';
}

function taskKey(bead: IntakeBead) {
  const stored = field(bead.metadata, 'key');
  const tracker = trackerOf(bead.ref);
  const match = bead.ref.match(tracker === 'github' ? /\/issues\/(\d+)$/ : /\/(?:issue|browse)\/([a-z0-9]+-\d+)(?:\/[^/?#]+)?$/i)?.[1];
  const key = stored || (match && tracker ? `${tracker === 'github' ? 'gh-' : ''}${match.toLowerCase()}` : '');
  if (!slug(key) || key.length > 30) throw new CommandError(`no valid dispatch key on ${bead.id}`);
  return key;
}

function claimedWorker(bead: IntakeBead) {
  const key = taskKey(bead), prefix = `w-${key}`;
  if (bead.status !== 'in_progress' || (bead.assignee !== prefix && !bead.assignee.startsWith(`${prefix}-`))) {
    throw new CommandError(`${bead.id} has no first-dispatch worker claim`, 2);
  }
  return agent(bead.assignee);
}

async function dispatchBead(context: DispatchContext) {
  if (await caller() !== context.owner || await present(offFence(context.owner))) throw new CommandError('dispatch session is not active for the caller');
  const epic = await openEpic(context.epic, context.owner);
  const bead = await show(context.bead);
  const [parent] = bead.parents;
  const batch = parent && parent !== epic.id ? await show(parent) : undefined;
  const belongsToBatch = batch && ((batch.metadata['batch'] === true && batch.parents.length === 1 && batch.parents[0] === epic.id) || batchRefresh(epic, batch));
  if (bead.parents.length !== 1 || (parent !== epic.id && !belongsToBatch) ||
      bead.issueType !== 'task' || bead.metadata['batch'] === true || bead.status === 'closed') {
    throw new CommandError(`${bead.id} is not an open dispatch task in ${epic.id}`);
  }
  if (bead.metadata['blocked_reason']) throw new CommandError(`${bead.id} is held`, 2);
  for (const dep of bead.deps) {
    if (dep.type === 'blocks' && (dep.status || (await show(dep.id)).status) !== 'closed') {
      throw new CommandError(`not ready: ${bead.id}; prerequisite ${dep.id} is open`);
    }
  }
  return { epic, bead, batch };
}

export async function prepareDispatch(context: DispatchContext): Promise<{ readonly worker: string }> {
  const repo = await source(context.repo);
  return withLocks({ session: context.owner, group: { kind: 'epic', id: context.epic }, repo: await databaseLock() }, async () => {
    const session = await owningSession(context.owner);
    if (session?.epic.id !== context.epic) throw new CommandError('orchestration session is no longer active', 2);
    const { epic, bead, batch } = await dispatchBead(context);
    if (/^[owrh]-/.test(bead.assignee)) return { worker: claimedWorker(bead) };
    await available(context.owner);
    const key = taskKey(bead), root = await worktreeRoot(repo);
    const [terminals, registered, tasks] = await Promise.all([fleet(), worktrees(repo), readBeads(['list', '--all', '--limit', '0', '--brief'])]);
    const used = new Set([
      ...terminals.filter(({ state }) => state === 'live').map(({ name }) => name),
      ...registered.map(({ path }) => basename(path)),
      ...tasks.filter(({ status }) => status !== 'closed').map(({ assignee }) => assignee),
    ]);
    const prefix = `w-${key}`;
    for (let index = 0; ; index++) {
      const worker = index ? `${prefix}-${index + 1}` : prefix;
      if (worker.length > 32) throw new CommandError(`no unique worker name fits ${prefix}`);
      if (used.has(worker) || await present(join(root, worker))) continue;
      const parentTracker = batch && trackerOf(batch.ref);
      if (batch && parentTracker) await refreshBatchParentLocked(batch, epic, { tracker: parentTracker, actor: session.actor });
      const current = batch && parentTracker ? (await dispatchBead(context)).bead : bead;
      const tracker = trackerOf(current.ref), mode = session.flags;
      if (tracker) await claimTrackerTaskLocked({ tracker, url: current.ref, key, worker, bead: current.id, mode }, epic, session.actor);
      else await claimLocalTaskLocked(current, epic.id, { worker, mode });
      return { worker };
    }
  });
}

async function checkCheckout(repo: string, worktree: string, branch: string) {
  const registered = (await worktrees(repo)).find(({ path }) => path === worktree);
  if (registered?.branch !== `refs/heads/${branch}` || !(await present(worktree))?.isDirectory() || await realpath(worktree) !== worktree ||
      await source(worktree) !== repo || (await git(['symbolic-ref', 'HEAD'], { cwd: worktree })).trimEnd() !== registered.branch) {
    throw new CommandError(`unknown-state: worktree ${worktree} is not bound to ${branch} in ${repo}`, 2);
  }
}

async function allowed(path: string): Promise<boolean> {
  if (!executable('direnv')) return false;
  const status = json(await run('direnv', ['status', '--json'], { cwd: dirname(path) }), 'direnv status');
  const state = object(status) ? status['state'] : undefined;
  const rc = object(state) ? state['foundRC'] : undefined;
  return object(rc) && rc['path'] === path && rc['allowed'] === 0;
}

async function prepareDirenv(repo: string, worktree: string) {
  const target = join(worktree, '.envrc'), original = join(repo, '.envrc');
  const targetEntry = await present(target);
  if (!targetEntry || await allowed(target)) return;
  if (targetEntry.isFile() && (await present(original))?.isFile()) {
    const approvedBytes = await readFile(original);
    if (await allowed(original) && approvedBytes.equals(await readFile(original)) && approvedBytes.equals(await readFile(target))) {
      await run('direnv', ['allow', worktree], { cwd: worktree });
      return;
    }
  }
  throw new CommandError(`direnv approval required for ${worktree}; only the operator may approve it`, 2);
}

async function provisionCheckout(repo: string, path: string, definition: DispatchDefinition) {
  const { branch, base, resetToRemote } = definition, ref = `refs/heads/${branch}`;
  if (!branch || branch.startsWith('-') || branch === 'HEAD' || !base) throw new CommandError('dispatch definition requires branch and base');
  await git(['check-ref-format', ref], { cwd: repo });
  const baseHead = (await git(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { cwd: repo })).trimEnd();
  const registered = (await worktrees(repo)).find(({ path: existing }) => existing === path);
  const existing = (await git(['for-each-ref', '--format=%(refname)', ref], { cwd: repo })).split('\n').includes(ref);
  if (registered) await checkCheckout(repo, path, branch);
  else if (await present(path)) throw new CommandError(`unknown-state: unregistered worktree path ${path}`, 2);
  let remoteHead = '';
  if (resetToRemote) {
    const remoteRef = `refs/remotes/origin/${branch}`;
    await git(['fetch', '--no-tags', '--', 'origin', `${ref}:${remoteRef}`], { cwd: repo });
    remoteHead = (await git(['rev-parse', '--verify', `${remoteRef}^{commit}`], { cwd: repo })).trimEnd();
  }
  if (!registered) {
    await mkdir(dirname(path), { recursive: true });
    await git(['worktree', 'add', ...(existing ? ['--', path, branch] : ['-b', branch, '--', path, remoteHead || baseHead])], { cwd: repo });
    await checkCheckout(repo, path, branch);
    if (existing && remoteHead) {
      if (await git(['status', '--porcelain', '-z', '--untracked-files=all', '--ignored'], { cwd: path })) {
        throw new CommandError(`not resetting dirty worktree ${path}`, 2);
      }
      await git(['reset', '--hard', remoteHead], { cwd: path });
    }
  }
  if (remoteHead && (await git(['rev-parse', 'HEAD'], { cwd: path })).trimEnd() !== remoteHead) {
    throw new CommandError(`unknown-state: ${path} is not at verified origin/${branch}; refusing to reset a reused worktree`, 2);
  }
}

export async function provisionDispatch(context: DispatchContext, definition: DispatchDefinition) {
  const repo = await source(context.repo);
  return withLocks({ group: { kind: 'epic', id: context.epic }, repo }, async () => {
    const { bead } = await dispatchBead(context);
    const worker = claimedWorker(bead);
    const worktree = join(await worktreeRoot(repo), worker);
    const { branch, base, kind } = definition;
    const binding = { repo, worktree, branch, base, ...(kind === undefined ? {} : { kind }) };
    if (bead.metadata['worktree']) {
      for (const key of ['repo', 'worktree', 'branch', 'base', 'kind'] as const) {
        if (bead.metadata[key] !== binding[key]) throw new CommandError(`provisioned dispatch ${key} changed on ${bead.id}`, 2);
      }
      await checkCheckout(repo, worktree, branch);
      return { worktree, branch, base, worker };
    }
    await provisionCheckout(repo, worktree, definition);
    await prepareDirenv(repo, worktree);
    await bd(['update', bead.id, '--if-status', bead.status, '--if-assignee', worker, '--actor', `o-${context.owner}`,
      ...Object.entries(binding).flatMap(([key, value]) => ['--set-metadata', `${key}=${value}`])]);
    return { worktree, branch, base, worker };
  });
}

export async function startDispatch(context: DispatchContext): Promise<{ readonly address: TerminalId }> {
  const repo = await source(context.repo);
  const { bead } = await dispatchBead(context);
  const worker = claimedWorker(bead), worktree = join(await worktreeRoot(repo), worker);
  const branch = field(bead.metadata, 'branch'), kind = field(bead.metadata, 'kind');
  if (bead.metadata['repo'] !== repo || bead.metadata['worktree'] !== worktree || !branch || !field(bead.metadata, 'base')) {
    throw new CommandError(`${bead.id} has no provisioned worktree`, 2);
  }
  await checkCheckout(repo, worktree, branch);
  const envrc = join(worktree, '.envrc');
  if (await present(envrc) && !await allowed(envrc)) throw new CommandError(`direnv approval required for ${worktree}`, 2);
  // The CLI owns the launch lock and receipt. Collect its JSON without printing a second response.
  const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
  const output = json(await run(process.execPath, [cli, 'start', worker, worktree, bead.id, '--op', 'first-dispatch',
    ...(kind ? ['--kind', kind] : [])]), 'orch start');
  if (!object(output) || !isTerminalId(output['address'])) throw new CommandError('orch start did not return a terminal address', 2);
  return { address: output['address'] };
}
