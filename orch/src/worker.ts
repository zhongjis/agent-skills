import { buildCommand, buildRouteMap } from '@stricli/core';
import { basename, join } from 'node:path';
import { addComment, beads, comments, databaseLock, dispatchHold, field, isDispatchKey, isFirstDispatchReady, isSessionTask, object, openEpic, readBeads, show, update } from './bd.ts';
import type { BeadId, Bead } from './bd.ts';
import { carriedInfo, CommandError, executable, withLocks, exit, readInput, requireOrchestrator, sections, uncertain, usage } from './exec.ts';
import { bindCheckoutIdentity, git, present, prepareDirenv, provision, sourceCheckout, worktreeRoot, worktrees } from './git-repo.ts';
import { callerTerminal, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, fleet } from './activity.ts';
import { reap } from './settle.ts';
import { claimLocalTaskLocked, claimTrackerTaskLocked, refreshBatchParentLocked } from './intake.ts';
import { parseEvent } from './events.ts';
import { emit, jsonFlag, requiredFlag, stringFlag, usageLine } from './flags.ts';
import { agentName, beadId, bootstrap, confirm, encode, isKind, launch, launchGuards, pointer, record, refused, requireAgyExclusive, sessionMode, slot, stamp } from './launch.ts';
import type { Launch } from './launch.ts';
import { modelFlag } from './models.ts';

// orch worker start|report|reap (docs/specs/orch-cli.md).

function trackerOf(ref: string) {
  if (ref.startsWith('https://linear.app/')) return 'linear';
  if (ref.startsWith('https://github.com/')) return 'github';
  if (/^https:\/\/[^/?#]+\/browse\/[a-z0-9]+-\d+$/i.test(ref)) return 'jira';
  return undefined;
}

function taskKey(bead: Bead): string {
  const stored = field(bead.metadata, 'key');
  const tracker = trackerOf(bead.ref);
  const match = bead.ref.match(tracker === 'github' ? /\/issues\/(\d+)$/ : /\/(?:issue|browse)\/([a-z0-9]+-\d+)(?:\/[^/?#]+)?$/i)?.[1];
  const key = stored || (match && tracker ? `${tracker === 'github' ? 'gh-' : ''}${match.toLowerCase()}` : '');
  if (!isDispatchKey(key)) refused(`no valid dispatch key on ${bead.id}`, { error: 'dispatch_key_invalid' });
  return key;
}

const filler = new Set(['a', 'an', 'and', 'for', 'in', 'is', 'it', 'of', 'on', 'or', 'the', 'to', 'with']);

/** `w-<key>` plus up to three task-title words (skipping key parts and filler), dropping trailing words to fit 32 characters. */
function workerName(key: string, title: string, suffix: string): string {
  const skip = new Set([...key.split(/[-_]/), ...filler]);
  const words = title.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !skip.has(w)).slice(0, 3);
  while (words.length && `w-${key}-${words.join('-')}${suffix}`.length > 32) words.pop();
  return [`w-${key}`, ...words].join('-') + suffix;
}

/** The task must be an open, non-batch task directly under the epic or under one of its batch parents. */
async function sessionTask(id: BeadId, epic: Bead): Promise<{ readonly bead: Bead; readonly batch?: Bead }> {
  const bead = await show(id);
  const [parent] = bead.parents;
  const batch = bead.parents.length === 1 && parent && parent !== epic.id ? await show(parent) : undefined;
  if (!isSessionTask(bead, epic.id, batch)) refused(`${bead.id} is not an open task of session ${epic.id}`, { error: 'task_not_in_session' });
  return batch ? { bead, batch } : { bead };
}

async function liveAgentGuard(bead: Bead): Promise<void> {
  const holder = (await fleet()).find((t) => t.state === 'live' && /^[wr]-/.test(t.name) && !t.name.startsWith('r-')
    && (t.name === bead.assignee || argvParts(t.argv).env.includes(`ORCH_BEAD=${bead.id}`)));
  if (holder) refused(`agent_live: ${holder.name} (${holder.address}) already holds ${bead.id}`);
}

/** Claims through the intake helpers: tracker tasks are re-pulled once, before their first dispatch. */
async function claimUnlocked(input: { readonly owner: TerminalId; readonly epic: Bead; readonly task: BeadId; readonly name?: string; readonly repo: string; readonly flags: string }): Promise<string> {
  const { owner, epic, task, name: requested, repo, flags } = input;
  const { bead, batch } = await sessionTask(task, epic);
  await liveAgentGuard(bead);
  if (/^w-/.test(bead.assignee)) {
    if (requested && requested !== bead.assignee) refused(`claimed: ${bead.id} is already claimed for ${bead.assignee}`);
    if (bead.status !== 'in_progress') refused(`claimed: ${bead.id} is ${bead.status} for ${bead.assignee}`);
    const hold = await dispatchHold(bead);
    if (hold) refused(hold);
    return bead.assignee;
  }
  if (!await isFirstDispatchReady(bead, epic.id, batch)) {
    const hold = await dispatchHold(bead);
    if (hold) refused(hold);
    refused(`not ready: ${bead.id} is ${bead.status}${bead.assignee ? ` for ${bead.assignee}` : ''}`, { error: 'not_ready' });
  }
  const key = taskKey(bead), root = await worktreeRoot(repo);
  const [terminals, registered, tasks] = await Promise.all([fleet(), worktrees(repo), readBeads(['list', '--all', '--limit', '0', '--brief'])]);
  const used = new Set([...terminals.filter(({ state }) => state === 'live').map(({ name }) => name), ...registered.map(({ path }) => basename(path)),
    ...tasks.filter(({ status }) => status !== 'closed').map(({ assignee }) => assignee)]);
  let worker = requested;
  for (let index = 0; !worker; index++) {
    const candidate = workerName(key, bead.title, index ? `-${index + 1}` : '');
    if (candidate.length > 32) refused(`no unique worker name fits w-${key}`, { error: 'worker_name_exhausted' });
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
    if (error instanceof CommandError && error.code !== exit.refused) refused(`claim refused for ${task}: ${error.message}`, carriedInfo(error, 'claim_rejected'));
    throw error;
  }
  return worker;
}

type StartFlags = {
  readonly taskFile?: string;
  readonly kind: string;
  readonly model?: string;
  readonly resume?: string;
  readonly base?: string;
  readonly name?: string;
};

async function start(flags: StartFlags, rawTask: string): Promise<void> {
  const task = beadId(rawTask);
  const { taskFile, name, base: baseOverride, resume, kind, model } = flags;
  // The task definition is written after re-pull and claim but before the first prompt, so the worker starts on a complete bead.
  const definition = taskFile === undefined ? undefined : sections(await readInput(taskFile)).sections;
  if (definition && !definition.get('acceptance')?.trim()) usage('--task-file needs a non-empty ## Acceptance section (and ## Description, ## Design as agreed)');
  if (!isKind(kind)) usage(`unknown agent kind ${kind}`);
  if (model !== undefined && (!model.trim() || model.startsWith('-'))) usage(`invalid model ${model}`);
  const requested = name === undefined ? undefined : agentName(name);
  if (requested && !requested.startsWith('w-')) usage('worker names start with w-');
  const owner = await requireOrchestrator();
  const mode = await sessionMode(owner) ?? refused(`no open session epic for ${owner}; run orch session init`, { error: 'session_not_active', next: 'orch session init <slug> --mode <flags>' });
  const epic = await openEpic(mode.epic, owner);
  if (!executable(kind)) refused(`agent program ${kind} not found on PATH`, { error: 'agent_program_missing' });
  const repo = await sourceCheckout(field(epic.metadata, 'repo') || process.cwd());
  await withLocks({ session: owner, group: { kind: 'epic', id: epic.id }, repo: await databaseLock(), ...(kind === 'agy' ? { exclusive: 'agy' } : {}) }, async () => {
    await requireAgyExclusive(kind);
    await slot(owner, undefined, { max: mode.max });
    const worker = await claimUnlocked({ owner, epic, task, repo, flags: mode.flags, ...(requested ? { name: requested } : {}) });
    const claimed = await show(task);
    if (claimed.assignee !== worker || claimed.status !== 'in_progress') refused(`claim lost: ${task} is ${claimed.status} for ${claimed.assignee || 'nobody'}`, { error: 'claim_lost' });
    await liveAgentGuard(claimed);
    const worktree = join(await worktreeRoot(repo), worker);
    const branch = field(claimed.metadata, 'branch') || worker;
    const recordedBase = field(claimed.metadata, 'base');
    const pin = /@([0-9a-f]{40})$/;
    const previousPin = claimed.metadata['worktree'] ? recordedBase.match(pin)?.[1] : undefined;
    if (previousPin && baseOverride !== undefined && ![recordedBase, recordedBase.replace(pin, ''), previousPin].includes(baseOverride)) {
      refused(`base override disagrees with the dispatched base ${recordedBase}`, { error: 'dispatch_base_mismatch' });
    }
    const base = baseOverride ?? (recordedBase || usage(`--base <ref> is required for ${task}`));
    if (claimed.metadata['worktree'] && claimed.metadata['worktree'] !== worktree) refused(`${task} records another worktree: ${String(claimed.metadata['worktree'])}`, { error: 'worktree_mismatch' });
    const baseHead = previousPin ?? base.match(pin)?.[1] ?? (await git(['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { cwd: repo })
      .catch((error: unknown) => { if (error instanceof CommandError) refused(`base ${base} is not a commit`, { error: 'base_not_commit' }); throw error; })).trim();
    const pinnedBase = previousPin ? recordedBase : `${base.replace(pin, '')}@${baseHead}`;
    const expectedIdentity = claimed.metadata['checkout_identity'];
    if (expectedIdentity !== undefined && !await present(worktree)) refused('recorded worktree is missing; cannot resume dispatch', { error: 'recorded_worktree_missing' });
    await provision(repo, worktree, { branch, base: baseHead });
    const identity = await bindCheckoutIdentity(worktree, task, expectedIdentity);
    await prepareDirenv(repo, worktree);
    const description = definition?.get('description')?.trim(), acceptance = definition?.get('acceptance')?.trim(), designText = definition?.get('design')?.trim();
    await update(task, { ifAssignee: worker, actor: `o-${owner}`,
      ...(description ? { description } : {}), ...(acceptance ? { acceptance } : {}), ...(designText ? { design: designText } : {}),
      set: { repo, worktree, branch, base: pinnedBase, checkout_identity: identity } });
    const design = definition?.get('design')?.trim() || claimed.design;
    const l: Launch = { name: worker, cwd: worktree, kind, bead: task, ...(resume ? { session: resume } : {}) };
    await launchGuards(l, owner, { max: mode.max });
    const address = await launch(l, owner, { context: 'orch:worker', prompt: bootstrap(pointer(task, worker), design, l), args: model === undefined ? [] : [modelFlag(kind), model] });
    const result = await confirm(address, l, undefined, { assigned: !resume });
    // Record the author kind and model only once this launch has a terminal: a refused restart keeps the last author.
    await update(task, { ifAssignee: worker, actor: `o-${owner}`, set: { agent_kind: kind, ...(model === undefined ? {} : { model_id: model }) },
      ...(model === undefined ? { unset: ['model_id'] } : {}) });
    await record(task, owner, `event=dispatched agent=${worker} terminal=${address} worktree=${encode(worktree)} kind=${kind} result=${result}`);
    if (result !== 'working') uncertain(`agent ${worker} launched as ${address} but its first turn is ${result}; read it with orch agent ${worker} read`);
    await stamp(address, 'dispatched');
    console.log(JSON.stringify({ task, name: worker, address, worktree, branch, base, result }));
  });
}

function httpUrl(value: string) { return /^https?:\/\/\S+$/.test(value) && URL.canParse(value); }

const reportKinds = ['ready-local', 'pushed', 'pr-opened', 'blocked', 'done'] as const;

type ReportFlags = {
  readonly kind: (typeof reportKinds)[number];
  readonly head: string;
  readonly pr?: string;
  readonly replaces?: string;
  readonly file: string;
  readonly json: boolean;
};

async function report(v: ReportFlags): Promise<void> {
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal) || !executable('hc') || !(await callerTerminal(terminal)).isWorker) refused('role_denied: only a worker or reviewer terminal reports');
  const actor = agentName(process.env['BEADS_ACTOR']);
  if (!/^[a-f0-9]{7,40}$/.test(v.head)) usage('--head <sha> must be a 7-40 character hex SHA');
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
      if (!known && !reported) refused('--replaces does not name a PR of this task', { error: 'replacement_pr_unknown' });
    }
    const fields = [...(v.replaces ? [`replaces=${v.replaces}`] : []), `kind=${v.kind}`, `head=${v.head}`, ...(v.pr ? [`pr=${v.pr}`] : [])];
    const comment = await addComment(bead, actor, `event=report ${fields.join(' ')}${message ? `\n\n${message}` : ''}`);
    emit(v.json, { bead, comment, kind: v.kind, head: v.head, pr: v.pr ?? null }, bead);
  });
}

const taskPositionals = { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] } as const;

export const routes = buildRouteMap({
  docs: { brief: 'Dispatch and manage workers.' },
  routes: {
    start: buildCommand({
      func: start,
      parameters: {
        positional: taskPositionals,
        flags: {
          taskFile: stringFlag('Read the task definition from a file or stdin (-).', 'path|-'),
          kind: { kind: 'parsed', parse: String, default: 'pi', placeholder: 'kind', brief: 'Choose the worker agent kind.' },
          model: stringFlag('Model ID for that kind (recorded on the task); list them with orch agent models <kind>.', 'id'),
          resume: stringFlag('Resume the given agent session.', 'session'),
          base: stringFlag('Base ref for the worktree.', 'ref'),
          name: stringFlag('Choose the worker name.', 'name'),
        },
      },
      docs: { brief: 'Start a worker in a task worktree.', ...usageLine('<task> [--task-file <path|->] [--kind <kind>] [--model <id>] [--resume <session>] [--base <ref>] [--name <name>]') },
    }),
    report: buildCommand({
      func: report,
      parameters: { flags: {
        kind: { kind: 'enum', values: reportKinds, brief: 'Report kind.' },
        head: requiredFlag('Head commit SHA.', 'sha'),
        pr: stringFlag('Pull request URL; required for pr-opened.', 'url'),
        replaces: stringFlag('URL of the previous pull request replaced by --pr.', 'url'),
        file: requiredFlag('Read the report from a file or stdin (-).', 'path|-'),
        json: jsonFlag,
      } },
      docs: { brief: 'Record progress on the assigned task.', ...usageLine('--kind <ready-local|pushed|pr-opened|blocked|done> --head <sha> --file <path|-> [--pr <url>] [--replaces <url>] [--json]') },
    }),
    reap: buildCommand({
      func: reap,
      parameters: {
        positional: taskPositionals,
        flags: {
          keepAgent: { kind: 'boolean', optional: true, withNegated: false, brief: 'Keep the worker and worktree; incompatible with --full.' },
          full: stringFlag('Reap the checkout and the given branch.', 'branch'),
          keepRemote: { kind: 'boolean', optional: true, withNegated: false, brief: 'Keep the remote branch; requires --full and excludes --ported.' },
          ported: stringFlag('Verify changes were ported to this checkout before cleanup; requires --full.', 'checkout'),
          dryRun: { kind: 'boolean', default: false, withNegated: false, brief: 'Check and preview cleanup without changing anything.' },
          json: jsonFlag,
        },
      },
      docs: { brief: 'Clean up resources for a worker task.', ...usageLine('<task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>]) [--dry-run] [--json]') },
    }),
  },
});
