import { withLocks, requireOrchestrator } from './conversation.ts';
import { buildCommand } from '@stricli/core';
import { finishLine, normalizeDelivery, deliveries } from './delivery.ts';
import { checkReviewPlanAuthor, reviewPlan, parseFindings } from './review-plan.ts';
import { cleanHead, verifyPublication } from './publication.ts';
import { requireReviewAudit } from './findings.ts';
import { loadPlaybook, savedPlaybook } from './playbook.ts';
import { basename, join } from 'node:path';
import { activeEpics, addComment, databaseLock, dispatchHold, field, isDispatchKey, isFirstDispatchReady, isSessionTask, openEpic, readBeads, replaceNotes, show, update } from './bd.ts';
import type { BeadId, Bead } from './bd.ts';
import { carriedInfo, CommandError, executable, exit, readInput, sections, uncertain, usage, git } from './exec.ts';
import { assertValidRef, bindCheckoutIdentity, present, prepareDirenv, provision, sourceCheckout, worktreeRoot, worktrees } from './git-repo.ts';
import { callerTerminal, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, fleet } from './activity.ts';
import { claimLocalTaskLocked, claimTrackerTaskLocked, refreshBatchParentLocked } from './intake.ts';
import { history, reportKinds, requireUnpublished, taskPullRequests, withPullRequest } from './events.ts';
import { emit, isDispatchMode, outputFlags, requiredFlag, skillFlag, stringFlag, usageLine } from './flags.ts';
import { agentName, beadId, bootstrap, confirm, encode, launch, launchGuards, pointer, record, refused, requireAgyExclusive, requireAssignmentActor, requireLiveAssignment, resumeArgs, savedSession, slot, stamp, withAssignmentLock } from './launch.ts';
import type { Launch } from './launch.ts';
import { modelArgs } from './models.ts';
import { resolveChoice } from './config.ts';
import { selectModel } from './model-selection.ts';

// orch agent start worker, agent report and task reap (docs/specs/orch-agent-consolidation.md).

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
async function claimUnlocked(input: { readonly owner: TerminalId; readonly epic: Bead; readonly playbook: string | undefined; readonly task: BeadId; readonly base: string | undefined; readonly delivery: string | undefined; readonly target: string | undefined; readonly name?: string; readonly repo: string }): Promise<string> {
  const { owner, epic, task, name: requested, repo } = input;
  const { bead, batch } = await sessionTask(task, epic);
  const recorded = bead.metadata['mode'];
  if (input.delivery === 'local-squash' && recorded === 'dispatch') {
    refused('--delivery local-squash requires watch or auto', { error: 'local_delivery_unsupervised' });
  }
  const line = finishLine(bead);
  if (input.delivery && (!isDispatchMode(recorded) || normalizeDelivery(recorded, input.delivery) !== line)) {
    refused('preserve the recorded delivery at launch', { error: 'local_binding_mismatch' });
  }
  if (line === 'local-squash') {
    if (bead.metadata['worktree'] && (bead.metadata['delivery'] !== 'local-squash'
      || (input.target !== undefined && input.target !== bead.metadata['target']))) {
      refused('relaunch must preserve the recorded delivery and target', { error: 'local_binding_mismatch' });
    }
    requireUnpublished(bead, await history(task));
  }
  if (!(input.base ?? field(bead.metadata, 'base'))) usage(`--base <ref> is required for ${task}`);
  if (!input.playbook) {
    if (!bead.metadata['worktree']) usage('first launch needs --playbook <name|/path/to/file.md>');
    savedPlaybook(bead.metadata['playbook']);
  }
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
    if (tracker) await claimTrackerTaskLocked({ tracker, url: current.ref, key, worker, bead: current.id }, epic, actor);
    else await claimLocalTaskLocked(current, epic.id, worker);
  } catch (error) {
    if (error instanceof CommandError && error.code !== exit.refused) refused(`claim refused for ${task}: ${error.message}`, carriedInfo(error, 'claim_rejected'));
    throw error;
  }
  return worker;
}

type StartFlags = {
  readonly skill?: string;
  readonly json: boolean;
  readonly task: string;
  readonly file?: string;
  readonly harness?: string;
  readonly effort?: string;
  readonly model?: string;
  readonly resume?: string;
  readonly base?: string;
  readonly target?: string;
  readonly playbook?: string;
  readonly delivery?: typeof deliveries[number];
  readonly name?: string;
};

async function workerChoice(flags: StartFlags, task: BeadId) {
  if (!flags.resume) return resolveChoice(flags, 'worker');
  const { metadata } = await show(task);
  const saved = savedSession(metadata);
  if (!saved || saved.session !== flags.resume) return resolveChoice(flags, 'worker');
  const model = field(metadata, 'model_id');
  const effort = field(metadata, 'model_effort');
  if ((flags.harness && flags.harness !== saved.kind) || (flags.model && flags.model !== model) || (flags.effort && flags.effort !== effort)) {
    usage('Resume with the recorded harness, model and effort or start a new session');
  }
  return { harness: saved.kind, ...(model && { model }), ...(effort && { effort }) };
}

async function start(flags: StartFlags): Promise<void> {
  const task = beadId(flags.task);
  const { file: taskFile, name, base: baseOverride, resume, target: targetOverride } = flags;
  if (targetOverride !== undefined) assertValidRef(`refs/heads/${targetOverride}`);
  // The task definition is written after re-pull and claim but before the first prompt, so the worker starts on a complete bead.
  const playbook = flags.playbook === undefined ? undefined : await loadPlaybook(flags.playbook);
  const definition = taskFile === undefined ? undefined : sections(await readInput(taskFile)).sections;
  if (definition && !definition.get('acceptance')?.trim()) usage('--file needs a non-empty ## Acceptance section (and ## Description, ## Design as agreed)');
  if (resume) resumeArgs(flags.harness ?? 'pi', resume);
  const choice = await workerChoice(flags, task);
  const { kind, model } = selectModel(choice);
  const { effort } = choice;
  const requested = name === undefined ? undefined : agentName(name);
  if (requested && !requested.startsWith('w-')) usage('worker names start with w-');
  const owner = await requireOrchestrator();
  const [pinned] = await activeEpics(owner);
  if (!pinned) refused(`no open session epic for ${owner}; run orch epic start`, { error: 'session_not_active', next: 'orch epic start --name <slug>' });
  if (!executable(kind)) refused(`agent program ${kind} not found on PATH`, { error: 'agent_program_missing' });
  await withLocks({ session: owner, group: { kind: 'epic', id: pinned.id }, repo: await databaseLock(), ...(kind === 'agy' ? { exclusive: 'agy' } : {}) }, async () => {
    const epic = await openEpic(pinned.id, owner);
    const current = await show(task);
    const repo = await sourceCheckout(field(current.metadata, 'repo') || field(epic.metadata, 'repo') || process.cwd());
    const plan = reviewPlan(current);
    if (plan) checkReviewPlanAuthor(plan, { harness: kind, model });
    await requireAgyExclusive(kind);
    await slot(owner);
    const worker = await claimUnlocked({ owner, epic, playbook, task, repo, base: baseOverride, delivery: flags.delivery, target: targetOverride, ...(requested ? { name: requested } : {}) });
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
    let target = targetOverride ?? field(claimed.metadata, 'target');
    if (!target) {
      const needsTarget = () => usage('--target <branch> is required when --base does not name a branch');
      const baseRef = pinnedBase.replace(pin, '');
      const ref = (await git(['rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', baseRef], { cwd: repo })
        .catch((error: unknown) => { if (error instanceof CommandError) return needsTarget(); throw error; })).trim();
      if (ref.startsWith('refs/remotes/')) {
        const unresolvedRemote = () => usage('--target <branch> is required because the remote could not be resolved');
        const remotes = (await git(['remote'], { cwd: repo }).catch((error: unknown) => {
          if (error instanceof CommandError) return unresolvedRemote();
          throw error;
        })).trimEnd().split('\n');
        const remote = remotes.toSorted((a, b) => b.length - a.length)
          .find(name => name && ref.startsWith(`refs/remotes/${name}/`)) ?? unresolvedRemote();
        if ([remote, `${remote}/HEAD`, `remotes/${remote}/HEAD`, `refs/remotes/${remote}/HEAD`].includes(baseRef)) needsTarget();
        target = ref.slice(`refs/remotes/${remote}/`.length);
      } else {
        target = /^refs\/heads\/(.+)$/.exec(ref)?.[1] ?? needsTarget();
      }
    }
    if (targetOverride === undefined) assertValidRef(`refs/heads/${target}`);
    const expectedIdentity = claimed.metadata['checkout_identity'];
    if (expectedIdentity !== undefined && !await present(worktree)) refused('recorded worktree is missing; cannot resume dispatch', { error: 'recorded_worktree_missing' });
    await provision(repo, worktree, { branch, base: baseHead });
    const identity = await bindCheckoutIdentity(worktree, task, expectedIdentity);
    await prepareDirenv(repo, worktree);
    const l: Launch = { name: worker, cwd: worktree, kind, bead: task, ...(resume ? { session: resume } : {}) };
    await launchGuards(l, owner);
    const description = definition?.get('description')?.trim(), acceptance = definition?.get('acceptance')?.trim(), designText = definition?.get('design')?.trim();
    await update(task, { ifAssignee: worker, actor: `o-${owner}`,
      ...(description ? { description } : {}), ...(acceptance ? { acceptance } : {}), ...(designText ? { design: designText } : {}),
      set: { repo, worktree, branch, base: pinnedBase, target, checkout_identity: identity,
        ...(playbook ? { playbook } : {}) } });
    const address = await launch(l, owner, { context: 'orch:worker', labels: ['orch-role=worker'], prompt: bootstrap(pointer(task, worker), l, flags.skill), args: modelArgs(kind, model, effort) });
    const result = await confirm(address, l, undefined, { assigned: !resume });
    // Record the author kind and model only once this launch has a terminal: a refused restart keeps the last author.
    await update(task, { ifAssignee: worker, actor: `o-${owner}`, set: { agent_harness: kind, ...(effort && { model_effort: effort }), ...(model === undefined ? {} : { model_id: model }) },
      unset: ['resume_kind', 'resume_session', ...(!model ? ['model_id' as const] : []), ...(!effort ? ['model_effort' as const] : [])] });
    await record(task, owner, `event=dispatched agent=${worker} terminal=${address} worktree=${encode(worktree)} kind=${kind} result=${result}`);
    if (result !== 'working') uncertain(`agent ${worker} launched as ${address} but its first turn is ${result}; read it with orch agent screen ${worker}`);
    await stamp(address, 'dispatched');
    emit(flags.json, { role: 'worker', harness: kind, task, name: worker, address, worktree, branch, base, result },
      [`Started ${worker} for ${task} at ${address}`, `  Harness   ${kind}`, `  Model     ${model ?? 'default'}`,
        `  Effort    ${effort ?? 'default'}`, `  Branch    ${branch} (base ${base})`, `  Worktree  ${worktree}`].join('\n'));
  });
}

function httpUrl(value: string) { return /^https?:\/\/\S+$/.test(value) && URL.canParse(value); }

type ReportFlags = {
  readonly kind: (typeof reportKinds)[number];
  readonly head: string;
  readonly pr?: string;
  readonly replaces?: string;
  readonly release?: string;
  readonly fullPass?: boolean;
  readonly file: string;
  readonly json: boolean;
};

async function report(v: ReportFlags): Promise<void> {
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal) || !executable('hc')) refused('role_denied: only a worker or reviewer can report');
  const caller = await callerTerminal(terminal);
  if (!caller.isWorker || caller.labels['orch-consult']) refused('role_denied: only a worker or reviewer can report');
  const actor = agentName(process.env['BEADS_ACTOR']);
  requireAssignmentActor(actor, caller.snapshot['name']);
  if (!/^[a-f0-9]{7,40}$/.test(v.head)) usage('--head <sha> must be a 7-40 character hex SHA');
  if (v.pr !== undefined && !httpUrl(v.pr)) usage('invalid --pr URL');
  if (v.kind === 'pr-opened' && !v.pr) usage('pr-opened needs --pr');
  if (v.replaces !== undefined && (!httpUrl(v.replaces) || !v.pr || v.pr === v.replaces)) usage('--replaces needs a distinct --pr');
  const assignment = await requireLiveAssignment(actor);
  const message = (await readInput(v.file)).trim();
  await withAssignmentLock(assignment, async (t) => {
    const bead = t.id;
    // A valid --replaces always carries a distinct --pr.
    const pin = field(t.metadata, 'review_head');
    if (pin && !pin.startsWith(v.head)) refused(`review head ${pin} differs from reported head ${v.head}`, { error: 'review_head_mismatch' });
    if (t.metadata['review_request']) {
      if ((await history(bead)).some(e => e.comment.author === actor && e.name === 'report' && e.fields.get('kind') === 'done')) refused('review_already_submitted: review already submitted');
      if (v.kind === 'done') parseFindings(message);
      else if (!['blocked', 'failed', 'question'].includes(v.kind)) usage('planned review requires done, question or failed');
    }
    const line = pin ? undefined : finishLine(t, v.kind === 'done' || v.kind === 'pushed' || v.pr !== undefined);
    if ((t.metadata['mode'] === 'manual' || line === 'local-squash' || line === 'local') && (v.kind === 'pushed' || v.pr !== undefined)) {
      refused('local tasks cannot report publication', { error: 'local_publication_denied' });
    }
    if (line === 'local-squash' && v.head.length !== 40) {
      refused('local reports require a full 40-hex head', { error: 'local_head_invalid' });
    }
    const planned = !!t.metadata['review_plan'];
    const dispatch = t.metadata['mode'] === 'dispatch';
    const ready = line === 'pr-ready' || (!dispatch && planned && (line === 'merged' || line === 'released'));
    if (v.fullPass && (!ready || (!dispatch && !planned) || t.metadata['no_ci'] !== 'yes'
      || !['pr-opened', 'done'].includes(v.kind) || v.head.length !== 40)) usage('--full-pass requires a dispatch pr-ready no-CI report at the full commit');
    if (v.release !== undefined && (line !== 'released' || v.kind !== 'done' || /[\r\n]/.test(v.release) || !v.release.trim())) usage('--release requires one line of release evidence on a released done report');
    const recorded = v.pr && !pin ? taskPullRequests(t, await history(bead)) : undefined;
    if (v.replaces) {
      // A repeated report still names the PR it already replaced, so the log counts too.
      const known = t.metadata['pr_url'] === v.replaces || recorded?.urls.includes(v.replaces) || recorded?.reported.has(v.replaces);
      if (!known) refused('--replaces does not name a PR of this task', { error: 'replacement_pr_unknown' });
    }
    if (t.metadata['mode_words'] && v.kind === 'done') {
      await cleanHead(t, v.head);
      if (v.pr) await verifyPublication(t, await history(bead), { line: 'pr-open', pending: v });
    }
    if (v.kind === 'done' && (dispatch || planned) && line) {
      if (dispatch && (line === 'merged' || line === 'released') && (!v.pr || !message)) refused('include --pr and nonempty merge evidence', { error: 'merge_evidence_missing' });
      if (line === 'local' || line === 'local-squash') {
        const head = await cleanHead(t, v.head);
        if (dispatch && planned) await requireReviewAudit(t, await history(bead), [head]);
      } else {
        const events = await history(bead);
        const heads = await verifyPublication(t, events, { line: ready ? 'pr-ready' : line, pending: v });
        if (dispatch && planned) await requireReviewAudit(t, events, heads);
      }
    }
    const kind = planned && v.kind === 'blocked' ? 'question' : v.kind;
    const fields = [...(v.replaces ? [`replaces=${v.replaces}`] : []), `kind=${kind}`, `head=${v.head}`, ...(v.pr ? [`pr=${v.pr}`] : []), ...(v.fullPass ? ['full=pass'] : []), ...(v.release ? [`release=${JSON.stringify(v.release)}`] : [])];
    if (pin) fields.push(`notes64=${Buffer.from(t.notes).toString('base64')}`);
    const comment = await addComment(bead, actor, `event=report ${fields.join(' ')}${message ? `\n\n${message}` : ''}`);
    // An interrupted report leaves `prs` stale until the worker reports again.
    if (recorded) await update(bead, { actor, set: { prs: JSON.stringify(withPullRequest(recorded.urls, v)) } });
    emit(v.json, { bead, comment, kind, head: v.head, pr: v.pr ?? null }, bead);
  });
}

export const notesCommand = buildCommand({
  func: async ({ file, json }: { readonly file: string; readonly json: boolean }) => {
    const terminal = process.env['HC_TERMINAL_ID'];
    if (!isTerminalId(terminal) || !executable('hc')) refused('role_denied: only a worker or reviewer can write notes');
    const caller = await callerTerminal(terminal);
    if (!caller.isWorker || caller.labels['orch-consult']) refused('role_denied: only a worker or reviewer can write notes');
    const actor = agentName(process.env['BEADS_ACTOR']);
    requireAssignmentActor(actor, caller.snapshot['name']);
    const assignment = await requireLiveAssignment(actor);
    const notes = await readInput(file);
    if (!notes.trim()) usage('notes must not be empty');
    await withAssignmentLock(assignment, async ({ id }) => {
      await replaceNotes(id, { actor, notes });
      emit(json, { bead: id }, id);
    });
  },
  parameters: { flags: { file: requiredFlag('Read the whole notepad from a file or stdin (-).', 'path|-'), ...outputFlags } },
  docs: { brief: 'Replace the notepad on the caller’s unique live assignment.', ...usageLine('--file <path|-> [--json | --text]') },
});

export const startWorker = buildCommand({
  func: start,
  parameters: {
    flags: {
      task: requiredFlag('Task bead ID.', 'task'), ...outputFlags,
      file: stringFlag('Read the task definition from a file or stdin (-).', 'path|-'),
      harness: stringFlag('Choose the worker harness.', 'harness'),
      effort: stringFlag('Override reasoning effort.', 'level'),
      model: stringFlag('Model ID for that harness (recorded on the task); list them with orch agent models --harness <harness>.', 'id'),
      resume: stringFlag('Resume the given agent session.', 'session'),
      base: stringFlag('Checkout base ref and start of the review range. Its branch becomes the landing target unless overridden or already recorded. Remote HEAD aliases require --target.', 'ref'),
      skill: skillFlag,
      playbook: stringFlag('First launch requires feature, bug-fix, refactoring, investigation or an absolute .md path. Omit to reuse the saved playbook.', 'name|path'),
      delivery: { kind: 'enum', values: deliveries, optional: true, brief: 'Confirm the recorded finish line.' },
      target: stringFlag('Record a different landing branch, or supply one when --base is not a branch.', 'branch'),
      name: stringFlag('Choose the worker name.', 'name'),
    },
  },
  docs: { brief: 'Start a worker in a task worktree.', ...usageLine('--task <task> [--skill <name>] [--playbook <name|path>] [--file <path|->] [--harness <harness>] [--model <id>] [--effort <level>] [--resume <session>] [--base <ref>] [--target <branch>] [--delivery <local|local-squash|pushed|pr-open|pr-ready|merged|released|none|pr>] [--name <name>] [--json | --text]') },
});

export const reportCommand = buildCommand({
  func: report,
  parameters: { flags: {
    kind: { kind: 'enum', values: reportKinds, brief: 'Report kind.' },
    head: requiredFlag('Head commit SHA.', 'sha'),
    pr: stringFlag('Pull request URL; required for pr-opened.', 'url'),
    fullPass: { kind: 'boolean', optional: true, withNegated: false, brief: 'Attest the full suite passed at --head for dispatch pr-ready without CI.' },
    release: stringFlag('Release evidence.', 'evidence'),
    replaces: stringFlag('URL of the previous pull request replaced by --pr.', 'url'),
    file: requiredFlag('Read the report from a file or stdin (-).', 'path|-'),
    ...outputFlags,
  } },
  docs: { brief: 'Record progress on the caller’s unique live assignment.', ...usageLine('--kind <ready-local|pushed|pr-opened|blocked|question|failed|done> --head <sha> --file <path|-> [--pr <url>] [--replaces <url>] [--release <evidence>] [--full-pass] [--json | --text]') },
});
