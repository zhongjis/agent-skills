import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCommand } from '@stricli/core';
import { emit, outputFlags, modelFamilyFlags, requiredFlag, stringFlag, usageLine } from './flags.ts';
import { modelArgs } from './models.ts';
import { resolveChoice, reviewType } from './config.ts';
import { selectModel, type ReviewModel } from './model-selection.ts';
import { submitted, sha, plannedReviews, roundsLeft } from './findings.ts';
import { assignments, reviewPlan } from './review-plan.ts';
import { assignedTask, landingWorker, type LandingWorker } from './records.ts';
import { bindingOf, currentOwner, isConversation, withLocks, requireOrchestrator } from './conversation.ts';
import { closeEpicIfDoneUnlocked, orchestratorModeOn, reviewEpicUnlocked } from './session.ts';
import { addComment, activeEpics, workRoot, close as closeBead, comments, create, field, isBeadId, json, metadataField, object, readBeads, show, update } from './bd.ts';
import type { BeadId, Bead, MetaKey } from './bd.ts';
import { CommandError, executable, run, exit, readInput, uncertain, usage, git } from './exec.ts';
import { assertValidRef, present, prepareDirenv, sourceCheckout, worktreeRoot, worktrees, addDetachedCheckout } from './git-repo.ts';
import { callerTerminal, hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { fleet, maybeTerminal, namedAgent, str } from './activity.ts';
import { closeBrowser, inside, removeTerm } from './resources.ts';
import { history, currentReports, parseEvent } from './events.ts';
import { currentBead, beadId, bootstrap, confirm, isFamily, isKind, launch, launchGuards, record, refused, requireAgyExclusive, saveSession, savedSession, sessionOf, slot, stamp, effectiveStatus } from './launch.ts';
import type { Launch, Terminal } from './launch.ts';

// orch agent start reviewer, round, result and close (docs/specs/orch-agent-consolidation.md). Review beads are parentless with
// `session=<caller>`; the reviewer works in its own detached checkout pinned at the reviewed head.

const basePin = /@([0-9a-f]{40})$/;

async function commit(cwd: string, ref: string): Promise<string> {
  if (!ref || ref.startsWith('-')) usage(`not a commit: ${ref}`);
  try { return (await git(['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd })).trim(); }
  catch (error) { if (error instanceof CommandError) refused(`not a commit: ${ref}`, { error: 'invalid_commit' }); throw error; }
}

/** HEAD refers to the source checkout, not the worker or detached reviewer. */
async function sourceRef(repo: string, ref: string): Promise<string> {
  if (ref !== 'HEAD') return ref;
  try { return (await git(['symbolic-ref', '--quiet', 'HEAD'], { cwd: repo })).trim(); }
  catch (error) {
    if (error instanceof CommandError && error.code === 1) return commit(repo, ref);
    throw error;
  }
}

async function reviewBase(cwd: string, ref: string, head: string): Promise<string> {
  if (!ref || ref.startsWith('-')) refused(`invalid review base ref: ${ref}`, { error: 'invalid_review_base' });
  const tracking = ref.replace(/^refs\/remotes\//, '');
  const remotes = tracking.includes('/') ? (await git(['remote'], { cwd })).trim().split('\n') : [];
  const remote = remotes.find((name) => name && tracking.startsWith(`${name}/`));
  let tip: string;
  if (remote) {
    const branch = `refs/heads/${tracking.slice(remote.length + 1)}`;
    try {
      // Validate a source ref, not a refspec: a colon could supply a destination.
      assertValidRef(branch);
      await git(['fetch', '--no-tags', '--no-prune', '--no-prune-tags', '--no-recurse-submodules', '--refmap=', '--', remote, branch], { cwd });
    } catch (error) {
      if (error instanceof CommandError) refused(`cannot fetch review base ${ref}: ${error.message}`, { error: 'review_base_fetch_failed' });
      throw error;
    }
    tip = await commit(cwd, 'FETCH_HEAD');
  } else {
    tip = await commit(cwd, ref);
  }
  try { return (await git(['--no-replace-objects', 'merge-base', tip, head], { cwd })).trim(); }
  catch (error) {
    if (error instanceof CommandError && error.code === 1) refused(`no merge base between ${ref} and ${head}`, { error: 'no_merge_base' });
    throw error;
  }
}

/** orch regenerates the pinned-range and report-footer lines each round; stored briefs never carry them. */
const withoutGenerated = (text: string): string => text.split('\n').filter((line) => !/^(Pinned range: |Report done at )/.test(line)).join('\n').replace(/\n{3,}/g, '\n\n').trim();

type Review = {
  readonly bead: Bead; readonly name: string; readonly head: string; readonly round: number;
  readonly worktree: string; readonly repo: string; readonly task: string; readonly brief: string;
};

/** A review bead of this caller: parentless, `session=<owner>`, pinned head, own worktree. */
async function review(id: BeadId, owner?: TerminalId): Promise<Review> {
  const bead = await show(id);
  const m = bead.metadata;
  const head = field(m, 'review_head'), worktree = field(m, 'worktree'), repo = field(m, 'repo');
  const name = /^r-/.test(bead.assignee) ? bead.assignee : field(m, 'review_agent');
  if (!head || !sha.test(head) || !worktree || !repo || !/^r-/.test(name)) refused(`${id} is not a review bead`, { error: 'invalid_review_bead' });
  if (owner && (await workRoot(bead)).session !== owner) refused(`review ${id} belongs to session ${String(m['session'])}`, { error: 'review_owner_mismatch' });
  return { bead, name, head, worktree, repo, round: Number(m['round'] ?? 1), task: field(m, 'review_task'), brief: withoutGenerated(field(m, 'review_brief') || bead.design) };
}

/** The checkout must be a detached worktree of the repo that no task records: never a worker's checkout or branch. */
async function detachedCheckout(repo: string, path: string): Promise<boolean> {
  const canonical = await realpath(path).catch(() => path);
  const entry = (await worktrees(repo)).find((tree) => tree.path === path || tree.path === canonical);
  if (!entry) return false;
  if (!entry.detached) refused(`shared_checkout: ${path} is on a branch, not a detached review checkout`);
  const recorded = await Promise.all([...new Set([path, canonical])].map((value) => readBeads(['list', '--all', '--limit', '0', '--brief', ...metadataField('worktree', value)])));
  const owners = recorded.flat().filter((b) => !b.metadata['review_head']);
  if (owners.length) refused(`shared_checkout: ${path} is the worktree of ${owners.map((b) => b.id).join(', ')}`);
  return true;
}

/** `r-<stem>[-<scope>]`, numbered from `-2` only when taken; the stem is cut so the scope and number fit 32 characters. */
async function nextName(owner: TerminalId, slot: { readonly stem: string; readonly scope: string; readonly root: string }): Promise<string> {
  const { stem, scope, root } = slot;
  const inherited = isConversation(owner)
    ? (await readBeads(['list', '--type', 'epic', '--all', '--limit', '0', ...metadataField('session', owner)])).filter(row => row.metadata['previous_owners'])
    : [];
  const used = new Set([
    ...(await Promise.all(inherited.map(epic => readBeads(['list', '--all', '--limit', '0', '--brief', ...metadataField('scoped_epic', epic.id)]))))
      .flat().map(row => row.assignee || field(row.metadata, 'review_agent')),
    ...(await readBeads(['list', '--all', '--limit', '0', '--brief', ...metadataField('session', owner)])).map((b) => b.assignee || field(b.metadata, 'review_agent')),
    ...(await fleet()).map((t) => t.name),
  ]);
  for (let n = 1; n < 1000; n++) {
    const suffix = `${scope ? `-${scope}` : ''}${n > 1 ? `-${n}` : ''}`;
    const name = `r-${stem.slice(0, 30 - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!used.has(name) && !existsSync(join(root, name))) return name;
  }
  return refused('no free reviewer name', { error: 'reviewer_names_exhausted' });
}

/** One launch path for every kind: the chosen model goes through the kind's model flag. */
export async function launchReviewer(l: Launch, owner: TerminalId, input: { readonly role: 'reviewer' | 'council'; readonly prompt: string; readonly model: string; readonly effort?: string | undefined; readonly max?: string | undefined; readonly assigned?: boolean; readonly question?: number; readonly parent?: TerminalId }) {
  await launchGuards(l, owner, 'max' in input ? { max: input.max } : undefined);
  const { role } = input;
  const address = await launch(l, owner, {
    ...(role === 'council' ? { labels: [`orch-consult=${input.question ?? 1}`, 'orch-role=council'] } : { context: 'orch:worker', labels: ['orch-role=reviewer'] }),
    ...(input.parent && { parent: input.parent }),
    prompt: input.prompt, args: modelArgs(l.kind, input.model, input.effort),
  });
  const result = await confirm(address, l, undefined, { assigned: input.assigned === true && l.session === undefined });
  if (l.bead !== undefined) await record(l.bead, owner, `event=dispatched agent=${l.name} terminal=${address} worktree=${l.cwd} kind=${l.kind} result=${result}`);
  if (result !== 'working') uncertain(`${role} ${l.name} launched as ${address} but its first turn is ${result}`);
  if (l.bead !== undefined) await stamp(address, 'dispatched');
  return address;
}

const modelMetadata = (chosen: ReviewModel) => ({
  reviewer: chosen.kind, model: chosen.family, model_id: chosen.model, review_excluded: chosen.excluded, same_family: chosen.sameFamily,
});

const rangeLine = (range: string, worktree: string, size: unknown) => `Pinned range: ${range} in ${worktree}; size ${JSON.stringify(size)}.`;

function taskBrief(task: Bead): string {
  return [
    `Review ${task.id} (${task.ref || 'the task bead is the authority'}), author ${task.assignee}. Read the task definition and acceptance criteria with bd show ${task.id} --json | jq '.[0] | {title, description, acceptance_criteria, design}' (never the human bd show, which dumps every comment).`,
    'Review only: no edits, commits or remote comments. Record findings under Findings in this bead’s notes; tag pre-existing issues fix-here, widen, or ticket.',
  ].join('\n');
}

/** Creates a review bead pinned to its epic, with its design passed by file, never as a long argument. */
async function createReview(input: { readonly title: string; readonly design: string; readonly owner: TerminalId; readonly epic?: BeadId; readonly metadata: Readonly<Partial<Record<MetaKey, unknown>>> }): Promise<BeadId> {
  const dir = await mkdtemp(join(tmpdir(), 'orch-review-'));
  try {
    const file = join(dir, 'design');
    await writeFile(file, input.design, { mode: 0o600 });
    return await create({ title: input.title, designFile: file, actor: `o-${input.owner}`, metadata: input.metadata,
      ...(input.epic ? { deps: `discovered-from:${input.epic}` } : {}), body: input.title });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function bumpReviewRound(taskOrId: BeadId | Bead, owner: TerminalId): Promise<void> {
  const task = typeof taskOrId === 'string' ? await show(taskOrId) : taskOrId;
  const next = Number(task.metadata['review_round'] ?? 0) + 1;
  await update(task.id, { actor: `o-${owner}`, set: { review_round: String(next) } });
}

async function rollbackReview(input: {
  readonly error: CommandError;
  readonly owner: TerminalId;
  readonly name?: string;
  readonly bead?: BeadId;
  readonly checkout?: { readonly repo: string; readonly worktree: string };
  readonly epic?: BeadId;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { error, owner, name, bead, checkout, epic, signal } = input;
  if (name && (await maybeTerminal(name))?.state === 'live') {
    uncertain(`reviewer ${name} is live after failure: ${error.message}`);
  }
  if (bead) {
    const row = await show(bead);
    if (error.info.error === 'no_slot' && row.metadata['review_request']) {
      await update(bead, { unset: ['review_request'], actor: row.assignee });
    }
    if (row.status !== 'closed') {
      if (error.code === exit.notInstalled && row.assignee === name) {
        await update(bead, { status: 'closed', assignee: '',
          ifStatus: 'in_progress', ifAssignee: row.assignee, actor: row.assignee,
        });
      } else {
        await closeBead(bead, { actor: row.assignee || `o-${owner}` });
      }
    }
  }
  if (checkout) await git(['worktree', 'remove', '--force', '--', checkout.worktree], { cwd: checkout.repo });
  if (bead && isConversation(owner)) {
    const path = field((await show(bead)).metadata, 'worktree');
    if (!path || await present(path)) {
      console.error(`warning: review cleanup unconfirmed for ${bead}; inspect its checkout before transfer`);
      return;
    }
    await record(bead, owner, 'event=reaped stopped=rollback');
  }
  if (epic) await closeEpicIfDoneUnlocked(owner, epic, signal);
}

const footer = (head: string, planned: boolean) => [
  ...(planned ? ['For done, submit a JSON array of {"id":"B1","text":"verbatim finding"} in --file. Use unique IDs. Submit [] for no findings.'] : []),
  `Report done at ${head} with orch agent report --kind done --head ${head} --file <${planned ? 'findings.json' : 'report.md'}> (blocked only if the review cannot proceed), then end your turn.`,
].join('\n\n');

type StartFlags = {
  readonly json: boolean;
  readonly confirmSameModelFamily: boolean;
  readonly task?: string; readonly target?: string; readonly file?: string;
  readonly harness?: string; readonly effort?: string; readonly model: string; readonly author?: string; readonly base?: string; readonly scope?: string;
};

const startUsage = '(--task <task> [--file <path|->] | --target <commit> --file <path|-> [--base <ref>]) [--harness <harness>] --model <id> [--effort <level>] [--author <agent|family>] [--scope <name>] [--confirm-same-model-family] [--json | --text]';

async function pendingRequest(task: Bead) {
  const events = await history(task.id);
  const request = events.findLast(e => e.name === 'review-plan-amended' || e.comment.author === task.assignee && e.name === 'review-request');
  if (request?.name !== 'review-request') return;
  if (!events.some(e => e.comment.author === task.assignee && e.name === 'report' && e.fields.get('request') === request.comment.id)) return request;
}

export const requestReview = buildCommand({
  func: async ({ json }: { json: boolean }) => {
    const worker = landingWorker(await callerTerminal());
    await withLocks({ session: worker.owner }, async () => {
      const task = await assignedTask(worker);
      const plan = reviewPlan(task) ?? refused('review_plan_missing: no recorded review plan');
      const head = await commit(field(task.metadata, 'worktree'), 'HEAD');
      const reviews = await plannedReviews(task);
      const pending = await pendingRequest(task);
      if (pending && !reviews.some(r => r.metadata['review_request'] === pending.comment.id)) refused('review_request_pending: review request pending');
      const completed: Bead[] = [];
      for (const r of reviews) {
        if (await submitted(r)) completed.push(r);
        else if (r.status !== 'closed') refused('review_open: review still open: ' + r.id);
      }
      const missing = assignments(plan).filter(s => !completed.some(r => r.metadata['review_scope'] === s.name && r.metadata['review_head'] === head));
      if (!missing.length) refused('all scopes already requested at ' + head);
      const events = await history(task.id);
      const eligible = missing.filter(s => roundsLeft({ task, events, completed, scope: s.name }) > 0);
      const scope = eligible[0]?.name ?? refused('review round limit reached for ' + missing.map(s => s.name).join(', '));
      const round = 1 + completed.filter(r => r.metadata['review_scope'] === scope).length;
      const batch = plan.harness === undefined ? ' scopes=' + eligible.map(s => s.name).join(',') : '';
      const id = await addComment(task.id, worker.actor, 'event=review-request head=' + head + ' scope=' + scope + ' round=' + round + batch);
      emit(json, { request: id, scope, head, round, scopes: batch ? eligible.map(s => s.name) : [scope] }, 'request=' + id + ' scope=' + scope + ' head=' + head + '; end your turn');
    });
  },
  parameters: { flags: { ...outputFlags } }, docs: { brief: 'Request planned review at the assigned HEAD.', ...usageLine('[--json | --text]') },
});

export async function handOff(worker: LandingWorker, task: Bead, reviews: readonly Bead[]) {
  const plan = reviewPlan(task);
  if (!plan) throw new CommandError('inbox requires a planned task', 1, '', { error: 'role_denied' });
  const pending = await pendingRequest(task);
  if (!pending) return;
  const request = pending.comment.id;
  const names = [...new Set((pending.fields.get('scopes') ?? pending.fields.get('scope') ?? '').split(','))];
  const head = pending.fields.get('head') ?? '';
  const batch = names.length > 1 ? { request, names } : undefined;
  try {
    const choices = assignments(plan);
    const events = await history(task.id);
    for (const scope of names) {
      if (reviews.some(r => r.metadata['review_request'] === request && r.metadata['review_scope'] === scope)) continue;
      const choice = choices.find(s => s.name === scope) ?? refused('review_scope_unknown: unknown scope');
      const rounds = reviews.filter(r => r.metadata['review_scope'] === scope).sort(byRound);
      const completed = [];
      for (const r of rounds) if (await submitted(r)) completed.push(r);
      if (roundsLeft({ task, events, completed, scope }) < 1) refused('review round limit reached for ' + scope, { error: 'review_round_limit' });
      const handoff: Handoff = { worker, request, head, round: completed.length + 1,
        focus: ['Scope: ' + scope, plan.focus, choice.focus].filter(Boolean).join('\n') };
      /** The latest submitted review of a scope by the plan's reviewer. An amended harness or model has none and starts a new reviewer. */
      const last = completed.at(-1);
      if (last && (last.metadata['requested_model'] ?? last.metadata['model_id']) === choice.model
        && (!choice.harness || last.metadata['reviewer'] === choice.harness)
        && last.metadata['model_effort'] === choice.effort
        && (!last.metadata['same_family'] || choice.confirmSameModelFamily)) {
        await continuePlanned(task.id, handoff, last);
      } else {
        await start({ ...choice, task: task.id, scope, json: false, confirmSameModelFamily: choice.confirmSameModelFamily ?? false }, handoff);
      }
    }
  } catch (error) {
    // The request stays recorded, so the next poll retries it.
    if (error instanceof CommandError && ['no_slot', 'reviewer_still_working'].includes(error.info.error ?? '')) return batch;
    if (!(error instanceof CommandError && error.code <= 128 || error instanceof Error && error.name === 'TimeoutError')) throw error;
    await addComment(task.id, worker.actor, 'event=report kind=failed head=' + head + ' request=' + request + '\n\nReview launch: ' + error.message);
    return;
  }
  return batch;
}

type Handoff = { readonly worker: LandingWorker; readonly request: string; readonly head: string; readonly round: number; readonly focus: string };

/** Rechecks a recorded request under the session lock. Undefined when it was answered or withdrawn meanwhile. */
async function claimRequest(id: BeadId, { worker, request, head }: Handoff): Promise<Bead | undefined> {
  const [epic] = await activeEpics(worker.owner);
  const task = await assignedTask(worker);
  if (!epic || task.id !== id || (await workRoot(task)).id !== epic.id) refused('review_assignment_changed: review assignment changed');
  if ((await pendingRequest(task))?.comment.id !== request) return undefined;
  if (await commit(field(task.metadata, 'worktree'), 'HEAD') !== head) refused('review_head_changed: worker HEAD changed after review request');
  return task;
}

/** Worker-requested reviewers belong under the lead's terminal, not the worker's. */
async function leadTerminal(owner: TerminalId): Promise<TerminalId | undefined> {
  return isConversation(owner) ? (await bindingOf(owner))?.terminal || refused('lead_terminal_missing: lead conversation has no terminal') : undefined;
}

const launchFailure = (cause: unknown, handoff: Handoff | undefined) => handoff && cause instanceof Error && cause.name === 'TimeoutError'
  ? new CommandError('review_launch_timeout: ' + cause.message) : cause;

async function start(v: StartFlags, handoff?: Handoff): Promise<void> {
  const shape = `usage: orch agent start reviewer ${startUsage}`;
  if ((v.task === undefined) === (v.target === undefined) || (v.target !== undefined && !v.file) || (v.task !== undefined && v.base !== undefined)) usage(shape);
  const choice = handoff && v.harness ? { ...v, harness: v.harness, allowAuthor: false } : await resolveChoice(v, reviewType(v.scope));
  const selection = selectModel(choice);
  if (v.scope !== undefined && !/^[a-z0-9][a-z0-9_-]{0,15}$/.test(v.scope)) usage('--scope takes 1-16 of a-z 0-9 - _, starting with a letter or digit');
  const owner = handoff?.worker.owner ?? await requireOrchestrator();
  const [active] = await activeEpics(owner);
  await withLocks({ session: owner, ...(active ? { group: { kind: 'epic', id: active.id } } : {}),
    ...(selection.kind === 'agy' ? { exclusive: 'agy' } : {}) }, async (signal) => {
    const [current] = await activeEpics(owner);
    const task = v.task === undefined ? undefined : await show(beadId(v.task));
    if (task && isConversation(owner) && (await workRoot(task)).session !== owner) {
      refused('task belongs to a different conversation', { error: 'task_not_in_session' });
    }
    if (task && reviewPlan(task) && !handoff) refused('review_request_required: use agent request-review for a planned task');
    if (handoff && task && !await claimRequest(task.id, handoff)) return;
    const chosen = await selection.reviewAgainst({ ...v, confirmSameModelFamily: v.confirmSameModelFamily || !!choice.allowAuthor, role: 'reviewer', owner, task });
    let name: string | undefined;
    let bead: BeadId | undefined;
    let checkout: { readonly repo: string; readonly worktree: string } | undefined;
    let epic: BeadId | undefined;
    try {
      const brief = handoff ? handoff.focus : v.file ? await readInput(v.file) : '';
      const source = task ? field(task.metadata, 'worktree') || refused(`${task.id} records no worktree`, { error: 'task_worktree_missing' }) : process.cwd();
      const repo = await sourceCheckout(source);
      const head = await commit(source, handoff?.head ?? (task ? 'HEAD' : v.target ?? ''));
      await slot(owner);
      let baseRef = v.base;
      const standaloneFrom = baseRef === undefined ? '' : await reviewBase(repo, await sourceRef(repo, baseRef), head);
      if (chosen.kind === 'agy') await requireAgyExclusive('agy');
      const root = await worktreeRoot(repo);
      const stem = (task ? field(task.metadata, 'key') || task.assignee.replace(/^w-/, '') : owner).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+/, '') || 'review';
      name = await nextName(owner, { stem, scope: v.scope ?? '', root });
      const worktree = join(root, name);
      await addDetachedCheckout(repo, worktree, head);
      checkout = { worktree, repo };
      await detachedCheckout(repo, worktree);
      await prepareDirenv(repo, worktree);
      let from = standaloneFrom, size: unknown = undefined, body = withoutGenerated(brief);
      if (task) {
        const declaredBase = field(task.metadata, 'base') || refused(`${task.id} records no base`, { error: 'task_base_missing' });
        baseRef = declaredBase.replace(basePin, '');
        const base = await commit(repo, declaredBase.match(basePin)?.[1] ?? await sourceRef(repo, baseRef));
        const out = await mkdtemp(join(tmpdir(), 'orch-review-'));
        try {
          const scope = json(await run(process.env['ORCH_REVIEW_DIFF'] ?? 'review-diff.sh', [worktree, '--base', base, '--head', head, '--out', out]), 'review-diff');
          if (!object(scope) || typeof scope['from'] !== 'string' || !sha.test(scope['from']) || !object(scope['size'])) refused('review-diff returned no range', { error: 'review_range_missing' });
          from = scope['from'];
          size = scope['size'];
          body = [taskBrief(task), body].filter(Boolean).join('\n\n');
        } finally { await rm(out, { recursive: true, force: true }); }
      }
      const range = task ? rangeLine(`${from}..${head}`, worktree, size) : from ? `Pinned range: ${from}..${head} in ${worktree}.` : '';
      const design = [body, range, footer(head, handoff !== undefined)].filter(Boolean).join('\n\n');
      const title = `Review ${task?.id ?? head.slice(0, 12)}`;
      epic = handoff && current ? current.id : await reviewEpicUnlocked(owner, { open: current, title, repo }, signal);
      bead = await createReview({ title: `${title} round ${handoff?.round ?? 1}`, design, owner, epic, metadata: {
        session: owner, review_head: head, review_from: from, round: handoff?.round ?? 1, ...(handoff && { review_request: handoff.request }), worktree, repo, review_agent: name, ...modelMetadata(chosen), ...(v.model !== chosen.model && { requested_model: v.model }), ...(choice.effort && { model_effort: choice.effort }),
        scoped_epic: epic,
        ...(baseRef === undefined ? {} : { review_base_ref: baseRef }), review_brief: body,
        ...(task ? { review_task: task.id } : {}), ...(v.scope ? { review_scope: v.scope } : {}) } });
      await update(bead, { claim: true, actor: name });
      if (task) await bumpReviewRound(task, owner);
      const l: Launch = { name, cwd: worktree, kind: chosen.kind, bead };
      const prompt = bootstrap(
        `Run orch agent context, and review the bead it prints (expected ${bead}) per its design. `
        + `It includes your re-instructions since dispatch. Later instructions arrive as new messages; never poll the bead for them.`,
        l,
      );
      const parent = handoff && await leadTerminal(owner);
      const address = await launchReviewer(l, owner, { role: 'reviewer', prompt, model: chosen.model, effort: choice.effort, assigned: true, ...(parent && { parent }) });
      if (handoff) return;
      if (chosen.warning) console.error(chosen.warning);
      emit(v.json, { role: 'reviewer', review: bead, name, address, worktree, head, harness: chosen.kind, family: chosen.family },
        `Started ${name} for ${bead} at ${address}\n  Model     ${chosen.model} on ${chosen.kind}\n  Head      ${head}\n  Worktree  ${worktree}`);
    } catch (cause) {
      const error = launchFailure(cause, handoff);
      if (error instanceof CommandError && error.code !== exit.uncertain) {
        await rollbackReview({
          error, owner, signal,
          ...(name === undefined ? {} : { name }),
          ...(bead === undefined ? {} : { bead }),
          ...(checkout === undefined ? {} : { checkout }),
          ...(epic === undefined ? {} : { epic }),
        });
      }
      throw error;
    }
  });
}

const roundPointer = (bead: BeadId, name: string, instruction?: string) => `Review bead ${bead} is your current bead for all reads, notes and reports; ignore any older ORCH_BEAD. Run orch agent context, then follow ${instruction ? `event=re-instructed comment ${instruction} for ${name}` : 'the pinned design on this bead'}. Follow it, report on that bead, then end your turn; never hc send to the orchestrator.`;

async function currentReview(name: string, owner: TerminalId, options?: { readonly reopen: boolean }) {
  if (!name.startsWith('r-')) usage('expected a reviewer name');
  const active = await currentBead(name);
  if (!active && options?.reopen) return closedReview(name, owner);
  const id = active ?? refused(`no active review for ${name}`, { error: 'review_not_found' });
  const r = await review(id, owner);
  if (r.name !== name || r.bead.assignee !== name) refused('review assignment changed', { error: 'review_assignment_changed' });
  return r;
}

const reaped = async (id: BeadId, owner: TerminalId) => (await comments(id)).some((comment) =>
  comment.author === `o-${owner}` && parseEvent(comment)?.name === 'reaped');

const byRound = (a: Bead, b: Bead) => Number(a.metadata['round'] ?? 1) - Number(b.metadata['round'] ?? 1);

/** Every round this owner's reviewer was assigned, oldest first. */
async function reviewerRounds(name: string, owner: TerminalId): Promise<Bead[]> {
  const rows = [];
  for (const row of await readBeads(['list', '--assignee', name, '--all', '--limit', '0', '--brief'])) {
    if (row.metadata['review_head'] && (await workRoot(row)).session === owner) rows.push(row);
  }
  return rows.sort(byRound);
}

/** The latest round of a review closed by `orch agent close`, which a round reopens. */
export async function closedReview(name: string, owner: TerminalId): Promise<Review> {
  const rows = (await reviewerRounds(name, owner)).filter(row => row.status === 'closed');
  const top = Math.max(...rows.map((b) => Number(b.metadata['round'] ?? 1)));
  const latest = rows.filter((b) => Number(b.metadata['round'] ?? 1) === top);
  if (latest.length > 1) refused(`multiple closed reviews for ${name} at round ${top}`, { error: 'ambiguous_review' });
  const id = latest[0]?.id ?? refused(`no active review for ${name}`, { error: 'review_not_found' });
  if (!await reaped(id, latest[0]?.session ?? owner)) refused(`review ${id} is closed but was not closed by orch agent close`, { error: 'review_round_closed' });
  return review(id, owner);
}

type RoundFlags = { readonly json: boolean; readonly confirmSameModelFamily: boolean; readonly target: string; readonly repin: boolean; readonly base?: string; readonly harness?: string; readonly model?: string; readonly author?: string };

async function round(flags: RoundFlags, subject: string): Promise<void> {
  const target = flags.target;
  if (flags.base !== undefined && !flags.repin) usage('--base requires --repin');
  const { harness, model } = flags;
  if ((harness === undefined) !== (model === undefined)) usage('--harness and --model go together');
  const selection = harness !== undefined && model !== undefined ? selectModel({ harness, model }) : undefined;
  const owner = await requireOrchestrator();
  const initial = await currentReview(subject, owner, { reopen: true });
  const id = initial.bead.id;
  if (initial.bead.metadata['review_request']) refused('review_request_required: use agent request-review for a planned task');
  const reopen = initial.bead.status === 'closed';
  const pinned = initial.bead.metadata['scoped_epic'];
  // A closed review's epic may have closed with it; a reopened round then joins the active epic or a new one.
  const pinnedEpic = isBeadId(pinned) && (!reopen || (await show(pinned, 'optional'))?.status !== 'closed') ? pinned : undefined;
  const group = pinnedEpic ?? (await activeEpics(owner))[0]?.id;
  const previousKind = initial.bead.metadata['reviewer'];
  await withLocks({ session: owner, ...(group ? { group: { kind: 'epic', id: group } } : {}),
    ...(previousKind === 'agy' || selection?.kind === 'agy' ? { exclusive: 'agy' } : {}) }, async (signal) => {
    const prev = await review(id, owner);
    if (prev.name !== subject || prev.bead.assignee !== subject || await currentBead(subject) !== (reopen ? undefined : id)) refused('review assignment changed', { error: 'review_assignment_changed' });
    if ((prev.bead.status === 'closed') !== reopen || (reopen && !await reaped(id, prev.bead.session ?? owner))) refused('review round is already closed', { error: 'review_round_closed' });
    const recordedModel = field(prev.bead.metadata, 'model_id');
    const recordedKind = str(prev.bead.metadata['reviewer']);
    const excluded = prev.bead.metadata['review_excluded'];
    if ((recordedModel || !selection) && (flags.author !== undefined || flags.confirmSameModelFamily)) {
      usage('--author and --confirm-same-model-family apply only when choosing a new harness and model');
    }
    if (selection && recordedModel && (selection.kind !== recordedKind || selection.model !== recordedModel)) {
      refused(`${prev.bead.id} records ${recordedKind} ${recordedModel}; a round keeps the reviewer's kind and model`, { error: 'review_model_recorded' });
    }
    await advance({ owner, prev, target, json: flags.json, covered: prev.head, range: flags.repin ? 'full' : 'incremental', base: flags.base, epic: pinnedEpic,
      ...(selection && !recordedModel ? { choose: async () => {
        const task = prev.task ? await show(beadId(prev.task)) : undefined;
        return selection.reviewAgainst({ ...flags, role: 'reviewer', owner, task, excluded: isFamily(excluded) ? excluded : undefined });
      } } : {}) }, signal);
  });
}

/** The next round of a planned scope: the same reviewer, assessing what changed since its last submitted review. */
async function continuePlanned(id: BeadId, handoff: Handoff, last: Bead): Promise<void> {
  const { owner } = handoff.worker;
  const [active] = await activeEpics(owner);
  await withLocks({ session: owner, ...(active ? { group: { kind: 'epic', id: active.id } } : {}),
    ...(last.metadata['reviewer'] === 'agy' ? { exclusive: 'agy' } : {}) }, async (signal) => {
    const task = await claimRequest(id, handoff);
    if (!task) return;
    // A stalled or failed round after the last submission still holds the reviewer's checkout, session and round number.
    const latest = (await reviewerRounds(last.assignee, owner)).at(-1) ?? last;
    const serving = await currentBead(last.assignee);
    if (serving && serving !== latest.id) refused('review assignment changed', { error: 'review_assignment_changed' });
    await advance({ owner, prev: await review(latest.id, owner), target: handoff.head, covered: field(last.metadata, 'review_head'),
      range: 'auto', epic: active?.id, handoff, brief: [taskBrief(task), handoff.focus].join('\n\n') }, signal);
  });
}

type NextRound = {
  readonly json?: boolean;
  readonly owner: TerminalId;
  /** The reviewer's latest round: it holds the name, checkout, model and saved session. */
  readonly prev: Review;
  readonly target: string;
  /** The last head this reviewer assessed, where an incremental range starts. */
  readonly covered: string;
  /** `auto` follows a rewritten branch; `incremental` refuses one; `full` repeats the whole range of an unrewritten branch. */
  readonly range: 'incremental' | 'full' | 'auto';
  readonly base?: string | undefined;
  readonly epic: BeadId | undefined;
  readonly choose?: () => Promise<ReviewModel>;
  readonly handoff?: Handoff;
  readonly brief?: string;
};

async function descends(ancestor: string, head: string, cwd: string): Promise<boolean> {
  try { await git(['--no-replace-objects', 'merge-base', '--is-ancestor', ancestor, head], { cwd }); return true; }
  catch (error) { if (error instanceof CommandError && error.code === 1) return false; throw error; }
}

/** Every later round, requested by a lead or a planned task: the same reviewer moves to a new head and a new review bead. */
async function advance({ owner, prev, target, covered, range, epic: pinnedEpic, handoff, ...input }: NextRound, signal: AbortSignal): Promise<void> {
  const reopen = prev.bead.status === 'closed';
  const recordedModel = field(prev.bead.metadata, 'model_id');
  const recordedKind = str(prev.bead.metadata['reviewer']);
  // Close removes the checkout; a reopened round recreates it at the original path, where the harness session lives.
  const missing = !await detachedCheckout(prev.repo, prev.worktree);
  if (missing && !reopen) refused(`review checkout ${prev.worktree} is gone; start a new review`, { error: 'review_checkout_missing' });
  const cwd = missing ? prev.repo : prev.worktree;
  const head = await commit(cwd, target);
  const term = await namedAgent(prev.name, owner);
  if (reopen && term) refused(`close the conversation with orch agent close ${prev.name} before starting a round`, { error: 'review_conversation_open' });
  if (term && (term.labels['orch'] !== owner || !inside(prev.worktree, term.cwd))) refused(`${prev.name} belongs to another session or checkout`, { error: 'reviewer_identity_mismatch' });
  let chosen: ReviewModel | undefined;
  if (input.choose) {
    if (term?.state === 'live') refused(`${prev.name} is live; a round cannot change the model of a live reviewer`, {
      error: 'reviewer_live_model_choice', next: 'Omit --harness and --model to keep the live reviewer.',
    });
    chosen = await input.choose();
  }
  if (term?.state !== 'live' && (chosen?.kind ?? recordedKind) === 'agy') await requireAgyExclusive('agy');
  // A live reviewer keeps its session; only a relaunch needs the kind and model.
  const recorded = isKind(recordedKind) && recordedModel ? { kind: recordedKind, model: recordedModel } : undefined;
  const launchAs = chosen ?? recorded;
  const saved = term?.state === 'live' ? undefined : term ? sessionOf(term)
    : (await reviewerRounds(prev.name, owner)).map((row) => savedSession(row.metadata)).findLast((session) => session !== undefined);
  const session = saved?.kind === launchAs?.kind ? saved : undefined;
  const continuous = await descends(covered, head, cwd);
  if (range === 'incremental' && !continuous) {
    refused(`not_ancestor: ${covered} is not an ancestor of ${head}; if the branch was rebased, rerun with --repin to review the patches that changed`, { error: 'not_ancestor', next: `orch agent round ${prev.name} --target ${head} --repin` });
  }
  const full = range === 'full' && continuous;
  const baseRef = input.base ?? field(prev.bead.metadata, 'review_base_ref');
  if ((full || !continuous) && !baseRef) refused(`${prev.bead.id} records no review base ref; pass --base <ref>`, { error: 'review_base_missing' });
  const base = full || !continuous ? await reviewBase(prev.repo, await sourceRef(prev.repo, baseRef), head) : covered;
  const reviewed = continuous ? `${base}..${head}`
    : `what changed from ${await reviewBase(prev.repo, base, covered)}..${covered} to ${base}..${head} (rewritten branch)`;
  const relaunch = term?.state === 'live' ? undefined
    : launchAs ?? refused(`${prev.bead.id} records no reviewer kind and model; rerun with --harness <harness> --model <id>`, { error: 'review_model_missing' });
  if (term?.state === 'live' && (await effectiveStatus(term)).status === 'working') refused(`${prev.name} is still working on ${prev.bead.id}`, { error: 'reviewer_still_working' });
  if (term?.state === 'live' && (term.status === 'blocked' || term.status === 'error')) refused(`blocked: ${prev.name} is ${term.status} on a dialog`, { error: 'agent_blocked', next: `orch agent screen ${prev.name}` });
  await slot(owner);
  // Save the session before its terminal goes, so a failed launch can still be retried in the same conversation.
  if (session && term) await update(prev.bead.id, { actor: prev.name, set: { resume_kind: session.kind, resume_session: session.session } });
  if (!reopen) await closeBead(prev.bead.id, { actor: prev.name });
  const n = prev.round + 1;
  const lead = full ? `Review round ${n}: review the full range again.`
    : `Incremental review round ${n}: review only ${reviewed}; earlier rounds covered up to ${covered}.`;
  const brief = input.brief ?? prev.brief;
  const design = [lead, brief, `Pinned range: ${reviewed} in ${prev.worktree}.`, footer(head, handoff !== undefined)].filter(Boolean).join('\n\n');
  const { resume_kind: _kind, resume_session: _session, ...kept } = prev.bead.metadata;
  const epic = pinnedEpic ?? (reopen ? await reviewEpicUnlocked(owner, { open: (await activeEpics(owner))[0], title: `Review ${prev.task || prev.head.slice(0, 12)}`, repo: prev.repo }, signal) : undefined);
  const bead = await createReview({
    ...(epic ? { epic } : {}),
    title: `Review ${prev.task || head.slice(0, 12)} round ${n}`,
    design,
    owner,
    metadata: {
      ...kept,
      ...(epic ? { scoped_epic: epic, session: owner } : {}),
      review_head: head,
      review_from: base,
      review_range: reviewed,
      round: n,
      review_previous: prev.bead.id,
      review_brief: brief,
      ...(handoff ? { review_request: handoff.request } : {}),
      ...(baseRef ? { review_base_ref: baseRef } : {}),
      ...(chosen ? modelMetadata(chosen) : {}),
    },
  });
  await update(bead, { claim: true, actor: prev.name });
  let checkout: { readonly repo: string; readonly worktree: string } | undefined;
  try {
    if (missing) {
      await addDetachedCheckout(prev.repo, prev.worktree, head);
      checkout = { repo: prev.repo, worktree: prev.worktree };
      await detachedCheckout(prev.repo, prev.worktree);
    } else await git(['-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '--detach', head], { cwd: prev.worktree });
    await prepareDirenv(prev.repo, prev.worktree);
    if (prev.task) await bumpReviewRound(beadId(prev.task), owner);
    const scope = `Commit range for this round (supersedes any commit range in the following instructions; any path or axis limit in them still applies): ${reviewed}`;
    const l: Launch = { name: prev.name, cwd: prev.worktree, kind: relaunch?.kind ?? recordedKind, bead };
    const prompt = bootstrap(roundPointer(bead, prev.name), l);
    const instruct = (where: string) => record(bead, owner, `event=re-instructed agent=${prev.name} ${where} bead=${bead} last-reviewed=${covered}`, `${scope}\n\n${design}`);
    let address: TerminalId;
    if (term?.state === 'live') {
      const instruction = await instruct(`terminal=${term.address}`);
      try { await hc(['send', term.address, roundPointer(bead, prev.name, instruction)]); }
      catch (error) { if (error instanceof CommandError) uncertain(`round delivery to ${prev.name} failed: ${error.message}`); throw error; }
      if (await confirm(term.address, l, term) !== 'working') uncertain(`round delivery to ${prev.name} not confirmed`);
      address = term.address;
    } else {
      const { model } = relaunch ?? uncertain(`no reviewer process for ${prev.name}`);
      const parent = handoff && await leadTerminal(owner);
      if (term) await hc(['rm', term.address]);
      if (session) await instruct(`session=${session.session}`);
      else if (reopen) console.error(`warning: ${prev.name} saved no resumable session; starting a fresh reviewer`);
      address = await launchReviewer({ ...l, ...(session && { session: session.session }) }, owner, { role: 'reviewer', prompt, model, effort: field(kept, 'model_effort') || undefined, ...(parent && { parent }) });
    }
    await stamp(address, 're-instructed');
    if (handoff) return;
    if (chosen?.warning) console.error(chosen.warning);
    emit(input.json ?? false, { role: 'reviewer', review: bead, name: prev.name, address, head, from: base },
      `Round ${n} for ${prev.name} at ${address} (${bead})\n  Range  ${base}..${head}`);
  } catch (cause) {
    const error = launchFailure(cause, handoff);
    if (error instanceof CommandError && error.code !== exit.uncertain) {
      await rollbackReview({ error, owner, name: prev.name, bead, signal, ...(checkout === undefined ? {} : { checkout }), ...(epic === undefined ? {} : { epic }) });
    }
    throw error;
  }
}

export function reviewReportNotes(encoded: string | undefined): string | undefined {
  return encoded === undefined ? undefined : Buffer.from(encoded, 'base64').toString('utf8');
}

export async function findings(json: boolean, id: BeadId, owner: TerminalId): Promise<void> {
  const r = await review(id, owner);
  const reports = await currentReports(id, r.name, await workRoot(r.bead), r.head);
  const latest = reports.at(-1);
  if (latest?.fields.get('kind') !== 'done') {
    const term = await namedAgent(r.name, owner);
    const session = r.bead.metadata['session'];
    if (!latest && r.bead.status === 'in_progress' && r.bead.assignee === r.name && term?.state === 'live'
      && ['', 'unknown', 'working'].includes((await effectiveStatus(term)).status) && isTerminalId(session) && term.labels['orch'] === session && inside(r.worktree, term.cwd)) {
      throw new CommandError(`pending: ${r.name} has not reported at ${r.head} on ${r.bead.id}`, exit.pending, '',
        { error: 'pending', next: `orch epic watch --task ${r.bead.id}` });
    }
    if (latest) refused(`review_incomplete: latest report from ${r.name} at ${r.head} on ${r.bead.id} has kind=${latest.fields.get('kind')}`);
    refused(`review_incomplete: ${r.name} cannot report at ${r.head} on ${r.bead.id}`);
  }
  const notes = reviewReportNotes(latest.fields.get('notes64')) ?? r.bead.notes;
  const text = notes.trim() ? notes : latest.body;
  if (!text.trim()) refused(`review_incomplete: no findings recorded on ${r.bead.id}`);
  // Verbatim notes, without the newline emit() adds: text output stays byte-compatible.
  if (!json) process.stdout.write(text);
  // Reading does not consume reports. Return their identities for explicit acknowledgement.
  emit(json, { review: r.bead.id, name: r.name, head: r.head, findings: text, reports: reports.map(event => event.comment.id) });
}

export async function close({ json }: { readonly json: boolean }, subject: string): Promise<void> {
  const owner = await requireOrchestrator();
  const initial = await currentReview(subject, owner);
  const id = initial.bead.id;
  const pinned = initial.bead.metadata['scoped_epic'];
  const group = isBeadId(pinned) ? pinned : (await activeEpics(owner))[0]?.id;
  await withLocks({ session: owner, ...(group ? { group: { kind: 'epic', id: group } } : {}) }, async (signal) => {
    if (await currentBead(subject) !== id) refused('review assignment changed', { error: 'review_assignment_changed' });
    await finishReview({ owner, id, json }, signal);
  });
}

type ReviewClose = { readonly owner: TerminalId; readonly id: BeadId; readonly dryRun?: boolean; readonly quiet?: boolean };

export function closeReviewUnlocked(input: ReviewClose, signal: AbortSignal) {
  return finishReview({ ...input, json: false }, signal);
}

/** The planned close of the review's epic, for an open epic whose orchestrator mode is off. */
async function plannedEpicClose(epic: unknown): Promise<readonly string[]> {
  if (!isBeadId(epic) || (await show(epic)).status === 'closed' || (!currentOwner() && await orchestratorModeOn(epic))) return [];
  return [`close epic ${epic} once no other review or open task remains`];
}

async function finishReview({ owner, id, json, dryRun = false, quiet = false }: ReviewClose & { readonly json: boolean }, signal: AbortSignal) {
  const r = await review(id, owner);
  const pinned = r.bead.metadata['scoped_epic'];
  const finish = async (stopped: readonly string[], text?: string) => {
    if (!json && !quiet) emit(false, undefined, text);
    const epicClosed = isBeadId(pinned) && await closeEpicIfDoneUnlocked(owner, pinned, signal);
    if (json) emit(true, { review: id, stopped, epic_closed: epicClosed });
  };
  if (r.bead.status === 'closed' && (await comments(id)).some((comment) =>
    comment.author === `o-${r.bead.session ?? owner}` && parseEvent(comment)?.name === 'reaped')) {
    if (!dryRun) await finish([]);
    return { stopped: [], actions: dryRun ? await plannedEpicClose(pinned) : [], closed: false };
  }
  const serving = (await readBeads(['list', '--assignee', r.name, '--status', 'in_progress', '--limit', '0', '--brief'])).find((b) => b.id !== r.bead.id);
  if (serving) refused(`reviewer_serving: ${r.name} is on newer round ${serving.id}`);
  const present = await detachedCheckout(r.repo, r.worktree);
  const terms = (await fleet()).filter((t: Terminal) => t.name === r.name);
  if (terms.length > 1) refused(`multiple instances of ${r.name}`, { error: 'ambiguous_agent' });
  for (const t of terms) if (t.labels['orch'] !== owner || !inside(r.worktree, t.cwd)) refused(`${t.address} named ${r.name} is not this reviewer`, { error: 'reviewer_identity_mismatch' });
  const actions: string[] = [];
  const stopped = dryRun ? (executable('agent-browser') ? ['browser'] : []) : await closeBrowser(r.name);
  if (dryRun && stopped.length) actions.push(`stop browser for ${r.name}`);
  for (const t of terms) {
    if (dryRun) actions.push(`stop and remove terminal ${t.name} (${t.address})`);
    else {
      if (r.bead.status !== 'closed') await saveSession(r.bead.id, r.name, t);
      await removeTerm(t);
    }
    stopped.push('reviewer');
  }
  if (present) {
    if (dryRun) actions.push(`remove worktree ${r.worktree}`);
    else await git(['worktree', 'remove', '--force', '--', r.worktree], { cwd: r.repo });
    stopped.push('worktree');
  }
  const closed = r.bead.status !== 'closed';
  if (closed) {
    if (dryRun) actions.push(`close review ${r.bead.id}`);
    else await closeBead(r.bead.id, { actor: r.name });
  }
  const receipt = `event=reaped stopped=${stopped.join(',') || 'none'}`;
  if (dryRun) actions.push(`comment on ${r.bead.id}: ${receipt}`);
  else await record(r.bead.id, owner, receipt);
  if (dryRun) actions.push(...await plannedEpicClose(pinned));
  else await finish(stopped, `review ${r.bead.id} closed: ${stopped.join(', ') || 'nothing to stop'}`);
  return { stopped, actions, closed };
}

const reviewArgument = { placeholder: 'name', brief: 'Reviewer name.', parse: String } as const;
const reviewPositionals = { kind: 'tuple', parameters: [reviewArgument] } as const;

export const startReviewer = buildCommand({
  func: (v: StartFlags) => start(v),
  parameters: {
    flags: {
      task: stringFlag('Review the head of this task checkout instead of --target.', 'task'),
      target: stringFlag('Review a commit directly; requires --file.', 'commit'),
      file: stringFlag('Read the review brief from a file or stdin (-).', 'path|-'),
      base: stringFlag('Base ref for a standalone review.', 'ref'),
      effort: stringFlag('Override reasoning effort.', 'level'),
      harness: stringFlag('Reviewer harness.', 'harness'),
      model: requiredFlag('Model ID for that harness; list them with orch agent models --harness <harness>.', 'id'),
      ...outputFlags, ...modelFamilyFlags,
      scope: stringFlag('Split-review scope (module group or cross) appended to the reviewer name.', 'name'),
    },
  },
  docs: { brief: 'Start a review in a detached checkout.', ...usageLine(startUsage) },
});

export const roundCommand = buildCommand({
  func: round,
  parameters: {
    positional: reviewPositionals,
    flags: {
      target: requiredFlag('Commit to review next.', 'commit'),
      ...outputFlags, ...modelFamilyFlags,
      repin: { kind: 'boolean', default: false, brief: 'After a rewrite, review the patches that changed; otherwise review the full range again.' },
      base: stringFlag('Override the saved base ref when repinning.', 'ref'),
      harness: stringFlag('Reviewer harness for a review that records none; requires --model.', 'harness'),
      model: stringFlag('Model ID for a review that records none; requires --harness.', 'id'),
    },
  },
  docs: { brief: 'Review a new commit in the same checkout.', ...usageLine('<name> --target <commit> [--repin [--base <ref>]] [--harness <harness> --model <id> [--author <agent|family>] [--confirm-same-model-family]] [--json | --text]') },
});
