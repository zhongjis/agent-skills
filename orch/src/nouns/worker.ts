import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { addComment, bd, beads, comments, type BeadId } from '../adapters/bd.ts';
import { CommandError, executable, run, withLocks } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { isTerminalId, isWorkerTerminal, type TerminalId } from '../adapters/hc.ts';
import { argvParts, fleet, object } from '../commands/agent-data.ts';
import { reap as reapWorktree } from '../commands/agent-reap.ts';
import { databaseLock, field, isDispatchKey, json, openEpic, readBeads, show, type IntakeBead } from '../commands/intake-data.ts';
import { claimLocalTaskLocked, claimTrackerTaskLocked, refreshBatchParentLocked } from '../commands/intake-import.ts';
import { parseEvent } from '../commands/event-parser.ts';
import { eventField } from '../commands/session-fence.ts';
import { exit, readInput, requireOrchestrator, sections, uncertain, usage } from './common.ts';
import { agentName, beadId, bootstrap, confirm, encode, isKind, launch, launchGuards, parse, pointer, record, refused, requireAgyExclusive, sessionMode, slot, stamp, type Launch } from './agents.ts';

// orch worker start|report|reap (docs/specs/orch-cli.md).

async function present(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The main checkout behind any linked worktree. */
export async function sourceCheckout(cwd: string): Promise<string> {
  const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd })).trimEnd();
  const repo = await realpath(dirname(common));
  if (await realpath((await git(['rev-parse', '--show-toplevel'], { cwd: repo })).trimEnd()) !== repo) refused('cannot resolve source checkout');
  return repo;
}

/** `~/.herdr/worktrees/<repo>`, outside the source checkout. */
export async function worktreeRoot(repo: string): Promise<string> {
  const root = join(await realpath(homedir()), '.herdr', 'worktrees', basename(repo));
  const rel = relative(repo, root);
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) refused('worktree must be outside the source checkout');
  for (const path of [dirname(dirname(root)), dirname(root), root]) {
    const entry = await present(path);
    if (entry && !entry.isDirectory()) refused(`not a worktree directory: ${path}`);
  }
  return root;
}

async function worktrees(repo: string) {
  const output = await git(['worktree', 'list', '--porcelain', '-z'], { cwd: repo });
  return output.split('\0\0').flatMap((entry) => {
    const [path, ...fields] = entry.split('\0');
    if (!path?.startsWith('worktree ')) return [];
    return [{ path: path.slice(9), branch: fields.find((item) => item.startsWith('branch '))?.slice(7) }];
  });
}

function trackerOf(ref: string) {
  if (ref.startsWith('https://linear.app/')) return 'linear';
  if (ref.startsWith('https://github.com/')) return 'github';
  if (/^https:\/\/[^/?#]+\/browse\/[a-z0-9]+-\d+$/i.test(ref)) return 'jira';
  return undefined;
}

function taskKey(bead: IntakeBead): string {
  const stored = field(bead.metadata, 'key');
  const tracker = trackerOf(bead.ref);
  const match = bead.ref.match(tracker === 'github' ? /\/issues\/(\d+)$/ : /\/(?:issue|browse)\/([a-z0-9]+-\d+)(?:\/[^/?#]+)?$/i)?.[1];
  const key = stored || (match && tracker ? `${tracker === 'github' ? 'gh-' : ''}${match.toLowerCase()}` : '');
  if (!isDispatchKey(key)) refused(`no valid dispatch key on ${bead.id}`);
  return key;
}

async function checkCheckout(repo: string, worktree: string, branch: string): Promise<void> {
  const registered = (await worktrees(repo)).find(({ path }) => path === worktree);
  if (registered?.branch !== `refs/heads/${branch}` || !(await present(worktree))?.isDirectory() || await realpath(worktree) !== worktree
    || await sourceCheckout(worktree) !== repo || (await git(['symbolic-ref', 'HEAD'], { cwd: worktree })).trimEnd() !== registered.branch) {
    refused(`worktree ${worktree} is not bound to ${branch} in ${repo}`);
  }
}

async function allowed(path: string): Promise<boolean> {
  if (!executable('direnv')) return false;
  const status = json(await run('direnv', ['status', '--json'], { cwd: dirname(path) }), 'direnv status');
  const state = object(status) ? status['state'] : undefined;
  const rc = object(state) ? state['foundRC'] : undefined;
  return object(rc) && rc['path'] === path && rc['allowed'] === 0;
}

/** `direnv allow` only when the source `.envrc` is allowed and byte-identical. */
export async function prepareDirenv(repo: string, worktree: string): Promise<void> {
  const target = join(worktree, '.envrc'), original = join(repo, '.envrc');
  const entry = await present(target);
  if (!entry || await allowed(target)) return;
  if (entry.isFile() && (await present(original))?.isFile() && await allowed(original)
    && (await readFile(original)).equals(await readFile(target))) {
    await run('direnv', ['allow', worktree], { cwd: worktree });
    return;
  }
  refused(`direnv approval required for ${worktree}; only the operator may approve it`);
}

async function provision(repo: string, path: string, plan: { readonly branch: string; readonly base: string }): Promise<void> {
  const { branch, base } = plan, ref = `refs/heads/${branch}`;
  if (!branch || branch.startsWith('-') || branch === 'HEAD' || !base || base.startsWith('-')) refused('worktree needs a branch and base');
  await git(['check-ref-format', ref], { cwd: repo });
  const registered = (await worktrees(repo)).find(({ path: existing }) => existing === path);
  if (registered) return checkCheckout(repo, path, branch);
  if (await present(path)) refused(`unregistered path already exists: ${path}`);
  const baseHead = (await git(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { cwd: repo })
    .catch((error: unknown) => { if (error instanceof CommandError) refused(`base ${base} is not a commit`); throw error; })).trimEnd();
  const existing = (await git(['for-each-ref', '--format=%(refname)', ref], { cwd: repo })).split('\n').includes(ref);
  await mkdir(dirname(path), { recursive: true });
  await git(['worktree', 'add', ...(existing ? ['--', path, branch] : ['-b', branch, '--', path, baseHead])], { cwd: repo });
  await checkCheckout(repo, path, branch);
}

/** The task must be an open, non-batch task directly under the epic or under one of its batch parents. */
async function sessionTask(id: BeadId, epic: IntakeBead): Promise<{ readonly bead: IntakeBead; readonly batch?: IntakeBead }> {
  const bead = await show(id);
  const [parent] = bead.parents;
  const batch = parent && parent !== epic.id ? await show(parent) : undefined;
  const inBatch = batch && batch.metadata['batch'] === true && batch.parents.length === 1 && batch.parents[0] === epic.id;
  if (bead.parents.length !== 1 || (parent !== epic.id && !inBatch) || bead.issueType !== 'task' || bead.metadata['batch'] === true || bead.status === 'closed') {
    refused(`${bead.id} is not an open task of session ${epic.id}`);
  }
  return batch ? { bead, batch } : { bead };
}

async function readyGuards(bead: IntakeBead): Promise<void> {
  if (bead.metadata['blocked_reason']) refused(`held: ${bead.id} has blocked_reason=${String(bead.metadata['blocked_reason'])}`);
  for (const dep of bead.deps) {
    if (dep.type === 'blocks' && (dep.status || (await show(dep.id)).status) !== 'closed') refused(`prerequisite_open: ${dep.id} blocks ${bead.id}`);
  }
}

async function liveAgentGuard(bead: IntakeBead): Promise<void> {
  const holder = (await fleet()).find((t) => t.state === 'live' && /^[wr]-/.test(t.name) && !t.name.startsWith('r-')
    && (t.name === bead.assignee || argvParts(t.argv).env.includes(`ORCH_BEAD=${bead.id}`)));
  if (holder) refused(`agent_live: ${holder.name} (${holder.address}) already holds ${bead.id}`);
}

/** Claims through the intake helpers: tracker tasks are re-pulled once, before their first dispatch. */
async function claim(input: { readonly owner: TerminalId; readonly epic: IntakeBead; readonly task: BeadId; readonly name?: string; readonly repo: string; readonly flags: string }): Promise<string> {
  const { owner, epic, task, name: requested, repo, flags } = input;
  return withLocks({ session: owner, group: { kind: 'epic', id: epic.id }, repo: await databaseLock() }, async () => {
    const { bead, batch } = await sessionTask(task, epic);
    if (/^w-/.test(bead.assignee)) {
      if (requested && requested !== bead.assignee) refused(`claimed: ${bead.id} is already claimed for ${bead.assignee}`);
      if (bead.status !== 'in_progress') refused(`claimed: ${bead.id} is ${bead.status} for ${bead.assignee}`);
      return bead.assignee;
    }
    if (/^[orh]-/.test(bead.assignee)) refused(`claimed: ${bead.id} is claimed by ${bead.assignee}`);
    await readyGuards(bead);
    const key = taskKey(bead), root = await worktreeRoot(repo);
    const [terminals, registered, tasks] = await Promise.all([fleet(), worktrees(repo), readBeads(['list', '--all', '--limit', '0', '--brief'])]);
    const used = new Set([...terminals.filter(({ state }) => state === 'live').map(({ name }) => name), ...registered.map(({ path }) => basename(path)),
      ...tasks.filter(({ status }) => status !== 'closed').map(({ assignee }) => assignee)]);
    let worker = requested;
    for (let index = 0; !worker; index++) {
      const candidate = index ? `w-${key}-${index + 1}` : `w-${key}`;
      if (candidate.length > 32) refused(`no unique worker name fits w-${key}`);
      if (!used.has(candidate) && !await present(join(root, candidate))) worker = candidate;
    }
    if (requested && (used.has(requested) || await present(join(root, requested)))) refused(`name_taken: ${requested}`);
    const actor = `o-${owner}`;
    try {
      const parentTracker = batch && trackerOf(batch.ref);
      if (batch && parentTracker) await refreshBatchParentLocked(batch, epic, { tracker: parentTracker, actor });
      const current = batch && parentTracker ? (await sessionTask(task, epic)).bead : bead;
      const tracker = trackerOf(current.ref);
      if (tracker) await claimTrackerTaskLocked({ tracker, url: current.ref, key, worker, bead: current.id, mode: flags }, epic, actor);
      else await claimLocalTaskLocked(current, epic.id, { worker, mode: flags });
    } catch (error) {
      if (error instanceof CommandError && error.code !== exit.refused) refused(`claim refused for ${task}: ${error.message}`);
      throw error;
    }
    return worker;
  });
}

async function start(args: readonly string[]): Promise<void> {
  const { values, positionals } = parse(args, { kind: { type: 'string' }, resume: { type: 'string' }, base: { type: 'string' }, name: { type: 'string' }, 'task-file': { type: 'string' } }, 1);
  const task = beadId(positionals[0] ?? usage('usage: orch worker start <task> [--task-file <task.md>] [--kind <kind>] [--resume <session>] [--base <ref>] [--name <name>]'));
  // The task definition is written after re-pull and claim but before the first prompt, so the worker starts on a complete bead.
  const definition = values['task-file'] === undefined ? undefined : sections(await readInput(values['task-file'])).sections;
  if (definition && !definition.get('acceptance')?.trim()) usage('--task-file needs a non-empty ## Acceptance section (and ## Description, ## Design as agreed)');
  const kind = values.kind ?? 'pi';
  if (!isKind(kind)) usage(`unknown agent kind ${kind}`);
  const requested = values.name === undefined ? undefined : agentName(values.name);
  if (requested && !requested.startsWith('w-')) usage('worker names start with w-');
  const owner = await requireOrchestrator();
  const mode = await sessionMode(owner) ?? refused(`no open session epic for ${owner}; run orch session init`);
  const epic = await openEpic(mode.epic, owner);
  // Guards before any effect: a live agent already on the task, a held task, open prerequisites, a full slot.
  const { bead } = await sessionTask(task, epic);
  await liveAgentGuard(bead);
  await readyGuards(bead);
  await slot(owner);
  if (!executable(kind)) refused(`agent program ${kind} not found on PATH`);
  await requireAgyExclusive(kind);
  const repo = await sourceCheckout(field(epic.metadata, 'repo') || process.cwd());
  const worker = await claim({ owner, epic, task, repo, flags: mode.flags, ...(requested ? { name: requested } : {}) });
  await withLocks({ group: { kind: 'epic', id: epic.id }, repo, ...(kind === 'agy' ? { exclusive: 'agy' } : {}) }, async () => {
    const claimed = await show(task);
    if (claimed.assignee !== worker || claimed.status !== 'in_progress') refused(`claim lost: ${task} is ${claimed.status} for ${claimed.assignee || 'nobody'}`);
    await liveAgentGuard(claimed);
    const worktree = join(await worktreeRoot(repo), worker);
    const branch = field(claimed.metadata, 'branch') || worker;
    const base = values.base ?? (field(claimed.metadata, 'base') || usage(`--base <ref> is required for ${task}`));
    if (claimed.metadata['worktree'] && claimed.metadata['worktree'] !== worktree) refused(`${task} records another worktree: ${String(claimed.metadata['worktree'])}`);
    await provision(repo, worktree, { branch, base });
    await prepareDirenv(repo, worktree);
    const fields = definition ? [['--description', 'description'], ['--acceptance', 'acceptance'], ['--design', 'design']].flatMap(([flag, name]) => {
      const text = definition.get(name ?? '')?.trim();
      return text && flag ? [flag, text] : [];
    }) : [];
    await bd(['update', task, '--if-assignee', worker, '--actor', `o-${owner}`, ...fields, '--set-metadata', `repo=${repo}`,
      '--set-metadata', `worktree=${worktree}`, '--set-metadata', `branch=${branch}`, '--set-metadata', `base=${base}`]);
    const design = definition?.get('design')?.trim() || claimed.design;
    const l: Launch = { name: worker, cwd: worktree, kind, bead: task, ...(values.resume ? { session: values.resume } : {}) };
    await launchGuards(l, owner);
    const address = await launch(l, owner, bootstrap(pointer(task, worker), design, l));
    const result = await confirm(address, l);
    await record(task, owner, `event=dispatched agent=${worker} terminal=${address} worktree=${encode(worktree)} kind=${kind} result=${result}`);
    if (result !== 'working') uncertain(`agent ${worker} launched as ${address} but its first turn is ${result}; read it with orch agent ${worker} read`);
    await stamp(address, 'dispatched');
    console.log(JSON.stringify({ task, name: worker, address, worktree, branch, base, result }));
  });
}

function httpUrl(value: string) { return /^https?:\/\/\S+$/.test(value) && URL.canParse(value); }

async function report(args: readonly string[]): Promise<void> {
  const { values: v } = parse(args, { kind: { type: 'string' }, head: { type: 'string' }, pr: { type: 'string' }, replaces: { type: 'string' }, file: { type: 'string' } });
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal) || !executable('hc') || !await isWorkerTerminal(terminal)) refused('role_denied: only a worker or reviewer terminal reports');
  const actor = agentName(process.env['BEADS_ACTOR']);
  if (!v.kind || !['ready-local', 'pushed', 'pr-opened', 'blocked', 'done'].includes(v.kind)) usage('--kind ready-local|pushed|pr-opened|blocked|done is required');
  if (!v.head || !/^[a-f0-9]{7,40}$/.test(v.head)) usage('--head <sha> must be a 7-40 character hex SHA');
  if (!v.file) usage('--file <r.md|-> is required');
  if (v.pr !== undefined && !httpUrl(v.pr)) usage('invalid --pr URL');
  if (v.kind === 'pr-opened' && !v.pr) usage('pr-opened needs --pr');
  if (v.replaces !== undefined && (!httpUrl(v.replaces) || !v.pr || v.pr === v.replaces)) usage('--replaces needs a distinct --pr');
  const [latest] = await beads(['list', '--assignee', actor, '--status', 'in_progress', '--sort', 'updated', '--brief', '--limit', '1', '--json']);
  const bead = latest?.id ?? beadId(process.env['ORCH_BEAD']);
  const message = (await readInput(v.file)).trim();
  await withLocks({ group: { kind: 'bead', id: bead } }, async () => {
    const t = await show(bead);
    if (t.assignee !== actor) refused(`not_assigned: ${bead} is assigned to ${t.assignee || 'nobody'}, not ${actor}`);
    if (v.replaces) {
      const raw = t.metadata['prs'];
      const prs: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const known = t.metadata['pr_url'] === v.replaces || Array.isArray(prs) && prs.some((p: unknown) => p === v.replaces || (object(p) && (p['url'] === v.replaces || p['pr'] === v.replaces)));
      const reported = (await comments(bead)).some(comment => {
        const event = parseEvent(comment);
        return comment.author === actor && event?.name === 'report' && event.fields.get('pr') === v.replaces;
      });
      if (!known && !reported) refused('--replaces does not name a PR of this task');
    }
    const fields = [...(v.replaces ? [`replaces=${v.replaces}`] : []), `kind=${v.kind}`, `head=${v.head}`, ...(v.pr ? [`pr=${v.pr}`] : [])];
    await addComment(bead, actor, `event=report ${fields.join(' ')}${message ? `\n\n${message}` : ''}`);
    console.log(bead);
  });
}

async function reap(args: readonly string[]): Promise<void> {
  const { values: v, positionals } = parse(args, { full: { type: 'string' }, 'keep-agent': { type: 'boolean' }, 'keep-remote': { type: 'boolean' }, ported: { type: 'string' } }, 1);
  const shape = 'usage: orch worker reap <task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>])';
  const task = beadId(positionals[0] ?? usage(shape));
  if (v['keep-agent'] ? v.full !== undefined || v.ported !== undefined || v['keep-remote'] : !v.full || (v['keep-remote'] && v.ported !== undefined)) usage(shape);
  const owner = await requireOrchestrator();
  const t = await show(task);
  const worktree = field(t.metadata, 'worktree') || refused(`${task} records no worktree`);
  const dispatched = (await comments(task)).findLast((c) => c.author === `o-${owner}` && c.text.startsWith('event=dispatched '));
  const name = /^w-/.test(t.assignee) ? t.assignee : eventField(dispatched?.text.split('\n')[0] ?? '', 'agent') ?? refused(`no worker recorded on ${task}`);
  const flags = v['keep-agent'] ? ['--keep-agent'] : ['--full', v.full ?? '', ...(v['keep-remote'] ? ['--keep-remote'] : []), ...(v.ported ? ['--ported', v.ported] : [])];
  try {
    await reapWorktree(['--bead', task, worktree, agentName(name), ...flags]);
  } catch (error) {
    if (error instanceof CommandError && error.code === exit.usage && /unknown-state/.test(error.message)) uncertain(error.message);
    throw error;
  }
}

export async function worker(args: readonly string[]): Promise<void> {
  const [verb, ...rest] = args;
  switch (verb) {
    case 'start': return start(rest);
    case 'report': return report(rest);
    case 'reap': return reap(rest);
    default: usage(`usage: orch worker start|report|reap (got ${verb ?? 'nothing'})`);
  }
}
