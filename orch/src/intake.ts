import { addressOf, callerId, withLocks, requireOrchestrator } from './conversation.ts';
import { checkReviewPlanAuthor, parsePlan, pinPlan, recordedReviewAuthor, reviewPlan } from './review-plan.ts';
import { finding, plannedReviews } from './findings.ts';
import { gate } from './task-gate.ts';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { addComment, bd, isBeadId, batchRefresh, batchRefreshKey, byRef, caller, databaseLock, field, inspectParents, isFirstDispatchReady, isSessionTask, json, normalizeKey, object, openEpic, readBeads, requireUnclaimed, sessionId, show, slug as intakeImportSlug, create, dep, metadataField, supersede, update, dispatchKeyLimit, idList, isDispatchKey, textField, activeEpics, comments, sourceFolder, workRoot } from './bd.ts';
import type { BeadId, Bead, JsonObject } from './bd.ts';
import { carriedInfo, CommandError, executable, run, sha256, readInput, sections, uncertain, usage as taskUsage } from './exec.ts';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubRepoOf, sourceCheckout, sourceOrigins } from './git-repo.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { listTasks, readyTasks } from './session.ts';
import { eventField, byCommentCreation, parseEvent, parseHistory, recordedFacts, taskPullRequests } from './events.ts';
import { assignedAgent, modeOfEpic, requireAgyExclusive, requireLiveAssignment } from './launch.ts';
import { settle, reapCommand } from './settle.ts';
import { maybeTerminal } from './activity.ts';
import { ack, answer, ask, followUp, log } from './records.ts';
import { dispatchModes, permissions, type TaskMode, type Permission, emit, isTaskMode, outputFlags, modeFlags, modeOf, type DispatchMode, type ModeFlags, requiredFlag, stringFlag, usageLine } from './flags.ts';

import { deliveries, finishLine, modeWords, normalizeDelivery } from './delivery.ts';

const handoffModes = ['plain', 'dispatch', 'watch', 'auto'] as const;
type HandoffMode = typeof handoffModes[number];

type Tracker = 'linear' | 'jira' | 'github';
type Ticket = { readonly tracker: Tracker; readonly ref: string; readonly identifier: string; readonly owner: string; readonly repo: string };
type ImportOptions = { readonly key: string; readonly adopt: string; readonly blocker: boolean; readonly worker: string };
type Delivery = typeof deliveries[number];
type Selection = { readonly repo?: string; readonly reviewPlan?: string; readonly mode?: TaskMode; readonly delivery?: Delivery; readonly independentReview: boolean; readonly noCi: boolean };
type InheritedAuthority = { readonly mode: TaskMode; readonly delivery?: Delivery };
const defaultDelivery = { dispatch: 'local', watch: 'pr-ready', auto: 'released' } as const;

function requireDispatchDelivery(mode: DispatchMode, delivery: string, independentReview: boolean): void {
  if (mode !== 'dispatch') return;
  if (delivery === 'local-squash') taskUsage('local-squash requires --mode watch or auto');
  if (independentReview) taskUsage('independent review requires --mode watch or auto');
}

function taskAuthority(existing: Bead | undefined, requested: Selection, fallback: DispatchMode | InheritedAuthority) {
  const saved = existing?.metadata;
  function recover(key: 'mode' | 'delivery'): never {
    if (saved?.[key] == null) taskUsage(`missing recorded ${key} for ${existing?.id}; supply the agreed --mode and --delivery`);
    taskUsage(`invalid recorded ${key}; owning lead: bd update ${existing?.id} --set-metadata ${key}=<agreed-${key}>`);
  }
  const inherited = typeof fallback === 'string' ? undefined : fallback;
  const expectedMode = inherited?.mode ?? requested.mode;
  const expectedDelivery = inherited?.delivery ?? requested.delivery;
  const mode = saved?.['mode'] ?? (existing ? requested.mode : expectedMode ?? fallback);
  if (!isTaskMode(mode)) recover('mode');
  const words = existing ? modeWords(existing) : mode === 'manual' ? [] : undefined;
  if (words && (expectedDelivery || expectedMode && !inherited && expectedMode !== mode)) taskUsage('use orch task mode to change the recorded permission');
  const savedDelivery = saved?.['delivery'] ?? undefined;
  const rawDelivery = savedDelivery ?? (existing ? requested.delivery : expectedDelivery ?? (mode === 'manual' ? undefined : defaultDelivery[mode]));
  const endpoint = deliveries.find(value => value === rawDelivery);
  const recorded = existing && reviewPlan(existing);
  // A batch plan seeds its targets; a target's recorded plan survives reconciliation.
  const plan = requested.reviewPlan && !(inherited && recorded) ? parsePlan(requested.reviewPlan) : recorded;
  if (recorded && JSON.stringify(plan) !== JSON.stringify(recorded)) taskUsage('preserve the recorded review plan; use orch task amend-review');
  if (plan && existing) checkReviewPlanAuthor(plan, recordedReviewAuthor(existing));
  const independentReview = !!plan || requested.independentReview || saved?.['independent_review'] === 'yes';
  const binding = () => {
    if (words) return { mode_words: JSON.stringify(words) };
    if (!endpoint || mode === 'manual') return recover('delivery');
    requireDispatchDelivery(mode, endpoint, independentReview && !plan);
    const delivery = normalizeDelivery(mode, endpoint);
    if (!delivery) taskUsage(`invalid delivery ${endpoint} for mode ${mode}`);
    if ((expectedMode && expectedMode !== mode) || (expectedDelivery && normalizeDelivery(mode, expectedDelivery) !== delivery)) {
      taskUsage('preserve the recorded task mode and delivery');
    }
    return { delivery: savedDelivery === undefined ? delivery : endpoint };
  };
  const savedRepo = field(saved ?? {}, 'repo');
  if (requested.repo && savedRepo && savedRepo !== requested.repo && saved?.['worktree']) {
    taskUsage(`${existing?.id} already has a worktree of ${savedRepo}; add a new task for ${requested.repo}`);
  }
  const repo = requested.repo ?? savedRepo;
  return { mode, ...binding(),
    ...(independentReview && { independent_review: 'yes' }),
    ...(plan && { review_plan: JSON.stringify(plan) }),
    ...((requested.noCi || saved?.['no_ci'] === 'yes') && { no_ci: 'yes' }), ...(repo && { repo }) };
}

/** `orch epic start` checks only the epic's repository, so a task's own --repo needs the same check. */
async function requirePrHost({ repo, mode, delivery }: { readonly repo?: string; readonly mode: TaskMode; readonly delivery?: Delivery }): Promise<void> {
  if (mode === 'manual') return;
  const line = normalizeDelivery(mode, delivery);
  if (!repo || line === 'local' || line === 'local-squash' || line === 'pushed') return;
  const origins = await sourceOrigins(repo);
  if (!githubRepoOf(origins)) {
    throw new CommandError(`no_pr_host: ${repo} origin ${origins.join(', ') || 'none'} is not a supported PR host; ${delivery ?? mode} needs GitHub PRs`, 1, '', { error: 'no_pr_host' });
  }
}

function requireClaimAuthority(bead: Bead): void {
  if (bead.metadata['mode'] === 'dispatch') requireDispatchDelivery('dispatch', field(bead.metadata, 'delivery'), bead.metadata['independent_review'] === 'yes' && !reviewPlan(bead));
  finishLine(bead);
}

type ImportContext = ImportOptions & { readonly intake?: { readonly selection: Selection; readonly fallback: DispatchMode }; readonly epic: BeadId; readonly actor: string; readonly dispatch?: BeadId };

async function ticket(tracker: string, ref: string): Promise<Ticket> {
  switch (tracker) {
    case 'linear': {
      const [, team, key] = /^https:\/\/linear\.app\/([^/?#]+)\/issue\/([A-Za-z0-9]+-\d+)(?:\/[^/?#]+)?$/.exec(ref) ?? [];
      if (!team || !key) throw new CommandError('expected Linear ticket URL', 1, '', { error: 'invalid_tracker_url' });
      const identifier = key.toUpperCase();
      return { tracker, ref: `https://linear.app/${team}/issue/${identifier}`, identifier, owner: '', repo: '' };
    }
    case 'jira': {
      const [, site, key] = /^(https:\/\/[^/?#]+)\/browse\/([A-Za-z0-9]+-\d+)$/.exec(ref) ?? [];
      if (!site || !key) throw new CommandError('expected Jira ticket URL', 1, '', { error: 'invalid_tracker_url' });
      const config = json(await bd(['config', 'get', 'jira.url', '--json']), 'bd config');
      const configured = object(config) ? field(config, 'value').replace(/\/$/, '') : '';
      if (site !== configured) throw new CommandError(`Jira URL must be on configured jira.url (${configured || 'unset'})`, 1, '', { error: 'jira_site_mismatch' });
      const identifier = key.toUpperCase();
      return { tracker, ref: `${configured}/browse/${identifier}`, identifier, owner: '', repo: '' };
    }
    case 'github': {
      const [, owner, repo, identifier] = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)$/.exec(ref) ?? [];
      if (!owner || !repo || !identifier) throw new CommandError('expected GitHub issue URL', 1, '', { error: 'invalid_tracker_url' });
      return { tracker, ref, identifier, owner, repo };
    }
    default: throw new CommandError(`unsupported tracker: ${tracker}`, 1, '', { error: 'unsupported_tracker' });
  }
}

function checkWorker(worker: string, key: string): void {
  if (!intakeImportSlug(worker) || (worker !== `w-${key}` && !worker.startsWith(`w-${key}-`))) {
    throw new CommandError('dispatch worker must be w-<key> or w-<key>-<slug>', 1, '', { error: 'invalid_dispatch_worker', next: `orch agent start worker --task <task> --name w-${key}-<slug> --file <path> --base <ref>` });
  }
}

async function pull(input: Ticket, actor: string, expected?: BeadId): Promise<Bead> {
  const env = input.tracker === 'github' ? {
    ...process.env, GITHUB_TOKEN: (await run('gh', ['auth', 'token'])).trim(), GITHUB_OWNER: input.owner, GITHUB_REPO: input.repo,
  } : undefined;
  const args = [input.tracker, 'pull', input.identifier, '--json', ...(input.tracker === 'linear' ? ['--relations'] : [])];
  const hold = async (reason: string, message: string, error: string): Promise<never> => {
    const held = await byRef(input.ref);
    if (held) {
      requireUnclaimed(held);
      await addComment(held.id, actor, `event=blocked reason=${reason}`);
      await update(held.id, { actor, set: { blocked_reason: reason } });
    }
    throw new CommandError(message, 1, '', { error });
  };
  // bd counts both "local edit since last sync" and "remote equals local" as skipped, and every pull moves
  // last_sync forward. So a second skip with no bead write since the first pull means the ticket is unchanged.
  // updated_at has whole-second precision; bd's guard needs updated_at past the first pull's next-second
  // last_sync, so any write that can trip it shows up as a changed updated_at here.
  let firstUpdated: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await byRef(input.ref);
    if (expected && current?.id !== expected) throw new CommandError(`reference no longer identifies ${expected}`, 13, '', { error: 'reference_identity_changed' });
    if (current) requireUnclaimed(current);
    const result = json(await bd(args, env ? { env } : undefined), 'pull');
    const stats = object(result) ? result['stats'] : undefined;
    if (!object(result) || !object(stats) || typeof stats['skipped'] !== 'number' || (stats['errors'] ?? 0) !== 0) {
      throw new CommandError(`pull failed: ${input.ref}`, 1, '', { error: 'tracker_pull_failed' });
    }
    const warnings = Array.isArray(result['warnings']) ? result['warnings'] : [];
    if (warnings.some((warning) => typeof warning === 'string' && /\bnot found\b/i.test(warning))) {
      await hold('pull-not-found', `held: ${input.ref} not found in ${input.tracker}; no dispatch`, 'tracker_ticket_not_found');
    }
    if (stats['skipped'] === 0) break;
    if (attempt === 0) {
      firstUpdated = (await byRef(input.ref))?.updated;
      continue;
    }
    const second = await byRef(input.ref);
    if (second && firstUpdated !== undefined && second.updated === firstUpdated) break;
    await hold('pull-skipped', `held: second pull skipped ${input.ref} after local changes; no dispatch`, 'pull_skipped_after_write');
  }
  const after = await byRef(input.ref);
  if (!after) throw new CommandError(`pull did not produce external_ref=${input.ref}`, 1, '', { error: 'pull_missing_ref' });
  requireUnclaimed(after);
  return show(after.id);
}

async function attachToSession(bead: Bead, epic: Bead, context: ImportContext): Promise<void> {
  const old = await inspectParents(bead, context);
  const sources = new Set(field(epic.metadata, 'source').split(/\s+/).filter(Boolean));
  const previousSize = sources.size;
  for (const parent of bead.parents) {
    if (parent === epic.id) continue;
    if (!old.includes(parent)) {
      const planning = await show(parent);
      sources.add(planning.ref || planning.id);
    }
    await dep.remove(bead.id, parent, { actor: context.actor });
  }
  if (sources.size > previousSize) {
    await update(epic.id, { actor: context.actor, set: { source: [...sources].join(' ') } });
  }
  if (!bead.parents.includes(epic.id)) await dep.add(bead.id, epic.id, { type: 'parent-child', actor: context.actor });
  if (old.some((parent) => parent === context.adopt)) await addComment(bead.id, context.actor, `event=adopted from=${context.adopt}`);
}

async function claim(bead: Bead, key: string, worker: string): Promise<BeadId> {
  try {
    await update(bead.id, { claim: true, actor: worker, set: bead.metadata['key'] === key ? {} : { key } });
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    throw new CommandError(`race: claim failed for ${bead.id}: ${error.message}`, error.code, '', { ...error.info, error: 'claim_failed' });
  }
  return bead.id;
}

async function restoreFollowUp(before: Bead, actor: string): Promise<void> {
  const after = await show(before.id);
  if (after.status === 'deferred' && !after.assignee && after.labels.includes('follow-up') &&
      ['repo', 'session'].every((key) => after.metadata[key] === before.metadata[key])) return;
  requireUnclaimed(after);
  const repo = field(before.metadata, 'repo'), session = field(before.metadata, 'session');
  await update(before.id, { status: 'deferred', labels: before.labels.join(','), assignee: '', actor,
    set: { ...(repo ? { repo } : {}), ...(session ? { session } : {}) } });
}

async function importLocked(input: Ticket, epic: Bead, context: ImportContext): Promise<{ readonly bead: BeadId; readonly created: boolean }> {
  const expected = context.dispatch;
  const exact = await byRef(input.ref);
  if (expected !== undefined && exact?.id !== expected) throw new CommandError(`reference no longer identifies ${expected}`, 13, '', { error: 'reference_identity_changed' });
  const keyed = context.blocker ? [] : await readBeads(['list', '--parent', epic.id, '--all', '--limit', '0', '--brief',
    ...metadataField('key', context.key)]);
  const taken = context.dispatch ? undefined : keyed.find((row) => row.ref && row.id !== exact?.id);
  if (taken) throw new CommandError(`key "${context.key}" already belongs to ${taken.id}: ${taken.ref}`, 1, '', { error: 'task_key_conflict' });
  const drafts = keyed.filter((row) => !row.ref);
  if (drafts.length > 1) throw new CommandError(`ambiguous local key: ${context.key}`, 1, '', { error: 'ambiguous_task_key' });
  const [draft] = drafts;
  if (exact && draft) throw new CommandError(`reconciliation conflict: ${draft.id} and ${exact.id}; resolve duplicate identity before pulling`, 1, '', { error: 'reconciliation_conflict' });
  const found = exact ?? draft;
  const created = found === undefined;
  const before = found && await show(found.id);
  if (before) {
    requireUnclaimed(before);
    if (before.issueType === 'epic') throw new CommandError(`cannot import or adopt epic ${before.id}`, 1, '', { error: 'cannot_import_epic' });
    if (context.dispatch) {
      if (before.metadata['batch'] === true) throw new CommandError('batch parents are never claimed', 1, '', { error: 'cannot_claim_batch' });
      requireClaimAuthority(before);
    }
    await inspectParents(before, context);
  }
  const authority = context.intake
    ? taskAuthority(before, context.intake.selection, context.intake.fallback) : undefined;
  if (authority && context.intake?.selection.repo) await requirePrHost(authority);
  if (draft) await update(draft.id, { externalRef: input.ref, actor: context.actor });
  const followUp = context.blocker && before?.status === 'deferred' && !before.parents.length && before.labels.includes('follow-up') ? before : undefined;
  let after: Bead;
  try {
    after = await pull(input, context.actor);
  } finally {
    if (followUp) await restoreFollowUp(followUp, context.actor);
  }
  if (before && after.id !== before.id) throw new CommandError(`pull changed bead identity for ${before.id}`, 13, '', { error: 'pull_identity_changed' });
  if (before) {
    // A pull can replace local metadata; restore the recorded authority, playbook, landing target and key.
    const playbook = field(before.metadata, 'playbook');
    const target = field(before.metadata, 'target');
    const restore = {
      ...(authority ?? savedAuthority(before)),
      ...(playbook && after.metadata['playbook'] !== playbook ? { playbook } : {}),
      ...(target && field(after.metadata, 'target') !== target ? { target } : {}),
      ...(before.key && { key: before.key }),
    };
    if (Object.entries(restore).some(([key, value]) => after.metadata[key] !== value)) await update(after.id, { actor: context.actor, set: restore });
    await auditBodyChange(before, after, context.actor);
  } else if (authority) {
    await update(after.id, { actor: context.actor, set: authority });
  }
  if (context.blocker) return { bead: after.id, created };
  if (!context.dispatch) {
    await attachToSession(after, epic, context);
    if (after.metadata['key'] !== context.key) await update(after.id, { actor: context.actor, set: { key: context.key } });
  }
  if (!context.worker) return { bead: after.id, created };
  const current = await show(after.id);
  requireUnclaimed(current);
  if (current.status === 'closed') {
    await update(current.id, { status: 'blocked', ifStatus: current.status, ifAssignee: current.assignee, actor: context.actor });
    await addComment(current.id, context.actor, 'event=blocked reason=remote-closed');
    throw new CommandError(`remote closed: ${current.id} blocked; ask user before dispatch`, 1, '', { error: 'remote_closed' });
  }
  const [parent] = current.parents;
  const batch = parent && parent !== epic.id ? await show(parent) : undefined;
  if (!await isFirstDispatchReady(current, epic.id, batch)) throw new CommandError(`not ready: ${current.id}; no claim`, 1, '', { error: 'not_ready' });
  const bead = await claim(current, context.key, context.worker);
  return { bead, created };
}

function savedAuthority(task: Bead) {
  const mode = field(task.metadata, 'mode'), delivery = field(task.metadata, 'delivery');
  const independentReview = field(task.metadata, 'independent_review'), noCi = field(task.metadata, 'no_ci'), repo = field(task.metadata, 'repo');
  const plan = reviewPlan(task);
  return { ...(mode && { mode }), ...(modeWords(task) && { mode_words: JSON.stringify(modeWords(task)) }), ...(delivery && { delivery }), ...(plan && { review_plan: JSON.stringify(plan) }),
    ...(independentReview && { independent_review: independentReview }), ...(noCi && { no_ci: noCi }), ...(repo && { repo }) };
}

type ImportFlags = Selection & { readonly key: string; readonly adopt?: string; readonly blocker: boolean; readonly json: boolean };

async function importTicket(flags: ImportFlags, url: string): Promise<void> {
  await requireOrchestrator();
  if (!url) taskUsage('orch task import <tracker-url> --key <slug>');
  if (!flags.key || flags.key.startsWith('--')) taskUsage('missing value for --key');
  if (flags.adopt !== undefined && (!flags.adopt || flags.adopt.startsWith('--'))) taskUsage('missing value for --adopt');
  if (flags.adopt && !isBeadId(flags.adopt)) taskUsage('invalid adoption epic ID');
  if (flags.blocker && (flags.mode || flags.delivery || flags.independentReview || flags.reviewPlan || flags.noCi || flags.repo)) {
    taskUsage('--repo, --mode, --delivery, --independent-review and --no-ci apply to session tasks, not --blocker imports');
  }
  const tracker = url.startsWith('https://linear.app/') ? 'linear' : url.startsWith('https://github.com/') ? 'github' : 'jira';
  const selection = await readPlan(flags);
  const input = await ticket(tracker, url);
  const key = normalizeKey(flags.key);
  const { actor, terminal } = await caller();
  const epic = await sessionId();
  const { bead, created } = await withLocks({ group: { kind: 'epic', id: epic }, repo: await databaseLock() }, async () => {
    return importLocked(input, await openEpic(epic, terminal), {
      key, worker: '', adopt: flags.adopt ?? '', blocker: flags.blocker, epic, actor,
      ...(!flags.blocker && { intake: { selection, fallback: (await modeOfEpic(epic, terminal)).mode } }),
    });
  });
  emit(flags.json, { bead, key, created }, `bead=${bead}`);
}

// Caller holds the epic and database locks and has verified the epic owner.
export async function claimTrackerTaskLocked(input: { readonly tracker: Tracker; readonly url: string; readonly key: string; readonly worker: string; readonly bead: BeadId }, epic: Bead, actor: string): Promise<BeadId> {
  checkWorker(input.worker, input.key);
  const { bead } = await importLocked(await ticket(input.tracker, input.url), epic,
    { key: input.key, worker: input.worker, epic: epic.id, actor, adopt: '', blocker: false, dispatch: input.bead });
  return bead;
}

async function auditBodyChange(before: Bead, after: Bead, actor: string): Promise<void> {
  if (before.title === after.title && before.description === after.description) return;
  const body = (item: Bead) => JSON.stringify({ title: item.title, description: item.description });
  await addComment(after.id, actor, `event=note detail=remote body changed before dispatch\nBefore: ${body(before)}\nAfter: ${body(after)}`);
}

export async function refreshBatchParentLocked(parent: Bead, epic: Bead, source: { readonly tracker: Tracker; readonly actor: string }): Promise<void> {
  const { tracker, actor } = source;
  requireUnclaimed(parent);
  const receipt = batchRefresh(epic, parent);
  if (receipt?.phase === 'pending') throw new CommandError(`batch refresh completion is uncertain for ${parent.id}; inspect tracker state before resolving the receipt`, 2);
  const marker = batchRefreshKey(parent.id);
  const key = receipt?.key ?? field(parent.metadata, 'key');
  if (!intakeImportSlug(key)) throw new CommandError(`missing batch key on ${parent.id}`, 1, '', { error: 'missing_batch_key' });
  if (!receipt && (parent.status === 'closed' || parent.metadata['blocked_reason'])) throw new CommandError(`batch parent ${parent.id} is closed or held`, 1, '', { error: 'batch_not_ready' });
  if (!receipt && parent.metadata['orch_batch_refreshed'] === parent.ref) return;
  const input = await ticket(tracker, parent.ref);
  if (input.ref !== parent.ref || (await byRef(input.ref))?.id !== parent.id) {
    throw new CommandError(`batch parent ${parent.id} must own its canonical tracker reference ${input.ref}`, 1, '', { error: 'batch_ref_mismatch' });
  }
  const context = { epic: epic.id, actor, key, worker: '', blocker: false, adopt: '' };
  await inspectParents(parent, context);
  let refreshed = parent;
  if (!receipt) {
    await update(epic.id, { actor, set: { [marker]: `pending ${key} ${input.ref}` } });
    refreshed = await pull(input, actor, parent.id);
    if (refreshed.id !== parent.id) throw new CommandError(`pull changed bead identity for ${parent.id}`, 1, '', { error: 'pull_identity_changed' });
    const saved = savedAuthority(parent);
    if (Object.entries(saved).some(([key, value]) => refreshed.metadata[key] !== value)) await update(parent.id, { actor, set: saved });
    await auditBodyChange(parent, refreshed, actor);
    await update(epic.id, { actor, set: { [marker]: `pulled ${key} ${input.ref}` } });
  }
  await attachToSession(refreshed, epic, context);
  const status = refreshed.status;
  const held = status === 'closed' || Boolean(refreshed.metadata['blocked_reason']);
  await update(parent.id, { actor, ifStatus: status, ifAssignee: refreshed.assignee, set: { batch: 'true', key,
    ...(status === 'closed' && !refreshed.metadata['blocked_reason'] ? { blocked_reason: 'remote-closed' } : {}),
    ...(held ? {} : { orch_batch_refreshed: input.ref }),
  } });
  await update(epic.id, { actor, unset: [marker] });
  if (held) throw new CommandError(`batch parent ${parent.id} is closed or held after refresh`, 1, '', { error: 'batch_not_ready' });
}

export async function claimLocalTaskLocked(bead: Bead, epic: BeadId, worker: string): Promise<BeadId> {
  const parent = bead.parents[0];
  const batch = parent && parent !== epic ? await show(parent) : undefined;
  if (!await isFirstDispatchReady(bead, epic, batch)) throw new CommandError(`not ready: ${bead.id}; no claim`, 1, '', { error: 'not_ready' });
  const key = field(bead.metadata, 'key');
  if (!intakeImportSlug(key)) throw new CommandError(`missing task key on ${bead.id}`, 1, '', { error: 'missing_task_key' });
  checkWorker(worker, key);
  if (bead.ref && /^https:\/\/(linear\.app\/|github\.com\/)|\/browse\/[A-Z0-9]+-\d+$/.test(bead.ref)) {
    throw new CommandError('tracker work must be re-pulled before claim', 1, '', { error: 'tracker_refresh_required' });
  }
  requireClaimAuthority(bead);
  return claim(bead, key, worker);
}

type Definition = {
  readonly title: string;
  readonly key: string;
  readonly description: string;
  readonly acceptance: string;
  readonly design: string;
  readonly blockers: readonly BeadId[];
};

function definition(row: JsonObject, base?: Definition): Definition {
  const localKey = textField(row, 'key');
  const key = base ? `${base.key}-${localKey}` : localKey;
  const title = textField(row, 'title', base?.title);
  const description = textField(row, 'description', base?.description ?? '');
  const acceptance = textField(row, 'acceptance', base?.acceptance ?? '').trim();
  const design = textField(row, 'design', base?.design ?? '');
  if (!isDispatchKey(key)) {
    const subject = base ? `combined key for target "${localKey}"` : 'task key';
    throw new CommandError(`${subject} must be a lowercase slug (a-z, 0-9, - and _) of at most ${dispatchKeyLimit} characters, e.g. a2a-885`, 2);
  }
  if (base && !intakeImportSlug(localKey)) throw new CommandError(`invalid target key: ${localKey}`, 2);
  if (!title.trim()) throw new CommandError('task needs a nonempty title', 1, '', { error: 'missing_task_title' });
  if (!acceptance) throw new CommandError('task acceptance criteria must not be empty', 1, '', { error: 'missing_acceptance' });
  if (Buffer.byteLength(acceptance) > 32_768) throw new CommandError('task acceptance criteria exceed 32 KiB', 1, '', { error: 'acceptance_too_large' });
  const blockers = idList(row['blockers'] ?? [], 'blockers');
  return { key, title, description, acceptance, design, blockers };
}

async function byKey(parent: BeadId, { key, title }: Definition): Promise<Bead | undefined> {
  const matches = await readBeads(['list', '--all', '--limit', '0', '--brief', '--parent', parent, ...metadataField('key', key)]);
  if (matches.length > 1) throw new CommandError(`ambiguous local key: ${key}`, 1, '', { error: 'ambiguous_task_key' });
  const existing = matches[0];
  if (existing && existing.title !== title) {
    throw new CommandError(`key "${key}" already belongs to ${existing.id}: "${existing.title}" conflicts with "${title}"`, 1, '', { error: 'task_key_conflict' });
  }
  return existing;
}

type Placement = {
  readonly parent: BeadId;
  readonly actor: string;
  readonly ref?: string;
  readonly batch?: boolean;
  readonly existing?: Bead;
  /** The task's own mode, which wins over the epic default when its worker starts. */
  readonly authority: ReturnType<typeof taskAuthority>;
};

async function putTask(def: Definition, placement: Placement): Promise<BeadId> {
  const dir = await mkdtemp(join(tmpdir(), 'orch-design-'));
  try {
    const file = join(dir, 'design');
    await writeFile(file, def.design, { mode: 0o600 });
    return await saveTask(def, placement, file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function saveTask(def: Definition, { parent, actor, ref, batch, existing, authority: own }: Placement, file: string): Promise<BeadId> {
  const metadata = { key: def.key, ...own, ...(own.review_plan && { review_plan: parsePlan(own.review_plan) }), ...(batch ? { batch: true } : {}) };
  const fields = { actor, title: def.title, acceptance: def.acceptance, designFile: file, body: def.description };
  let id: BeadId;
  if (existing) {
    requireUnclaimed(existing);
    if (existing.issueType !== 'task' || existing.status === 'closed') throw new CommandError(`cannot redefine ${existing.id}`, 1, '', { error: 'task_not_redefinable' });
    if ((existing.metadata['batch'] === true) !== Boolean(batch)) throw new CommandError(`cannot change batch role of ${existing.id}`, 1, '', { error: 'batch_role_conflict' });
    if (def.blockers.includes(existing.id)) throw new CommandError('a task cannot block itself', 1, '', { error: 'self_dependency' });
    await update(existing.id, { ...fields, set: { key: def.key, ...own }, ...(ref && !existing.ref ? { externalRef: ref } : {}) });
    for (const previous of existing.parents) {
      if (previous !== parent) await dep.remove(existing.id, previous, { actor });
    }
    if (!existing.parents.includes(parent)) await dep.add(existing.id, parent, { type: 'parent-child', actor });
    id = existing.id;
  } else {
    id = await create({ type: 'task', parent, metadata, ...fields, ...(ref ? { externalRef: ref } : {}) });
  }
  for (const blocker of def.blockers) {
    if (!existing?.deps.some((dep) => dep.id === blocker && dep.type === 'blocks')) {
      await dep.add(id, blocker, { type: 'blocks', actor });
    }
  }
  return id;
}

async function addTask(row: JsonObject, selection: Selection, json: boolean): Promise<void> {
  const base = definition(row);
  const ref = textField(row, 'external_ref', '').trim();
  const adopt = textField(row, 'adopt', '');
  if (adopt && !isBeadId(adopt)) throw new CommandError('invalid adoption epic ID', 1, '', { error: 'invalid_adoption_epic' });
  const rawTargets: unknown = row['targets'] ?? [];
  if (!Array.isArray(rawTargets)) throw new CommandError('targets must be an array', 1, '', { error: 'invalid_batch_targets' });
  const targets = rawTargets.map((entry: unknown) => {
    if (!object(entry)) throw new CommandError('expected a target object', 1, '', { error: 'invalid_batch_target' });
    const target = definition(entry, base);
    return { ...target, blockers: [...new Set([...base.blockers, ...target.blockers])] };
  });
  if (new Set(targets.map((target) => target.key)).size !== targets.length) throw new CommandError('duplicate target key', 1, '', { error: 'duplicate_target_key' });
  const epic = await sessionId();
  const { actor, terminal } = await caller();
  const result = await withLocks({ group: { kind: 'epic', id: epic }, repo: await databaseLock() }, async () => {
    await openEpic(epic, terminal);
    for (const id of new Set([...base.blockers, ...targets.flatMap((target) => target.blockers)])) await show(id);
    const keyed = await byKey(epic, base);
    const referenced = ref ? await byRef(ref) : undefined;
    if (keyed && ((keyed.ref && keyed.ref !== ref) || (referenced && keyed.id !== referenced.id))) {
      throw new CommandError(`reconciliation conflict for key ${base.key}`, 1, '', { error: 'reconciliation_conflict' });
    }
    const match = referenced ?? keyed;
    const existing = match && await show(match.id);
    const previous = existing ? await inspectParents(existing, { epic, adopt }) : [];
    const children = new Map<string, Bead>();
    if (existing) {
      for (const target of targets) {
        const keyedChild = await byKey(existing.id, target);
        if (keyedChild) children.set(target.key, await show(keyedChild.id));
      }
    }
    const authority = taskAuthority(existing, selection, (await modeOfEpic(epic, terminal)).mode);
    if (selection.repo) await requirePrHost(authority);
    const childSelection = { ...selection, ...(authority.repo && { repo: authority.repo }), ...(authority.review_plan && { reviewPlan: authority.review_plan }), independentReview: authority.independent_review === 'yes', noCi: authority.no_ci === 'yes' };
    const childAuthorities = targets.map(target => ({ target, authority: taskAuthority(children.get(target.key), childSelection, authority) }));
    const bead = await putTask(base, { parent: epic, actor, ref, batch: targets.length > 0, authority, ...(existing ? { existing } : {}) });
    if (previous.some((id) => id === adopt)) await addComment(bead, actor, `event=adopted from=${adopt}`);
    const ids: BeadId[] = [];
    for (const { target, authority } of childAuthorities) {
      const child = children.get(target.key);
      ids.push(await putTask(target, { parent: bead, actor, authority, ...(child ? { existing: child } : {}) }));
    }
    return { bead, targets: ids };
  });
  emit(json, result, [`Task ${result.bead}`, ...result.targets.map(id => `  Target ${id}`)].join('\n'));
}

const kinds = { pi: 'pi', claude: 'claude', 'claude-code': 'claude', codex: 'codex', antigravity: 'agy', agy: 'agy', grok: 'grok', copilot: 'copilot' } as const;
type Kind = (typeof kinds)[keyof typeof kinds];
type Peer = { readonly tab: string; readonly terminal: TerminalId };
type Pointers = { readonly actor: string; readonly tasks: readonly BeadId[]; readonly epic: BeadId | undefined };

function kindOf(value: string): Kind {
  for (const [name, kind] of Object.entries(kinds)) if (value === name) return kind;
  throw new CommandError(`unsupported handoff agent kind: ${value || 'unknown'}`, 1, '', { error: 'unsupported_handoff_agent' });
}

function prompt(bead: BeadId, claimant: string, options: { readonly kind: Kind; readonly mode: HandoffMode; readonly flags: string }): string {
  const { kind, mode, flags } = options;
  const pointer = `Run bd prime, then bd show ${bead}.`;
  const plain = `${pointer} Do that work yourself on your own branch; when finished run bd close ${bead} --actor ${claimant}.`;
  const skill = kind === 'pi' ? '$skill:orchestrate-mode' : kind === 'claude' ? '/orchestrate-mode' : 'Load the orchestrate-mode skill with flags';
  const orchestrated = `${[skill, flags].filter(Boolean).join(' ')}\n${pointer} If you start an epic, pass --from ${bead} to orch epic start.`;
  return `${mode === 'plain' ? plain : orchestrated}${kind === 'pi' ? ' ulw' : ''}`;
}

type Tab = { readonly id: string; readonly name: string; readonly terminals: readonly TerminalId[] };
type Space = { readonly id: string; readonly tabs: readonly Tab[] };
const hostId = /^[A-Za-z0-9._:-]+$/;

async function layout(): Promise<readonly Space[]> {
  const inventory = json(await run('herdr-app', ['ls']), 'herdr-app ls');
  const spaces = object(inventory) ? inventory['spaces'] : undefined;
  if (!Array.isArray(spaces)) throw new CommandError('herdr-app ls: invalid spaces', 1, '', { error: 'herdr_layout_invalid' });
  return spaces.map((space: unknown) => {
    if (!object(space) || !hostId.test(field(space, 'id')) || !Array.isArray(space['tabs'])) throw new CommandError('herdr-app ls: invalid space', 1, '', { error: 'herdr_layout_invalid' });
    const tabs = space['tabs'].map((tab: unknown) => {
      if (!object(tab) || !hostId.test(field(tab, 'id')) || !Array.isArray(tab['terminals'])) throw new CommandError('herdr-app ls: invalid tab', 1, '', { error: 'herdr_layout_invalid' });
      const terminals = tab['terminals'].flatMap((entry: unknown) => object(entry) && isTerminalId(entry['terminal']) ? [entry['terminal']] : []);
      return { id: field(tab, 'id'), name: field(tab, 'name'), terminals };
    });
    return { id: field(space, 'id'), tabs };
  });
}

async function verifyOverlap(tasks: readonly Bead[]): Promise<void> {
  if (!tasks.length) return;
  const fleet = json(await hc(['ls', '--json']), 'hc ls');
  const terminals = object(fleet) ? fleet['terminals'] : undefined;
  if (!Array.isArray(terminals)) throw new CommandError('hc ls: invalid terminals', 1, '', { error: 'hc_invalid_output' });
  const liveNames = terminals.flatMap((terminal: unknown) => {
    if (!object(terminal) || typeof terminal['state'] !== 'string') throw new CommandError('hc ls: invalid terminal', 1, '', { error: 'hc_invalid_output' });
    return terminal['state'] === 'finished' ? [] : [field(terminal, 'name')];
  });
  for (const item of tasks) {
    const key = field(item.metadata, 'key');
    if (!intakeImportSlug(key)) throw new CommandError(`cannot check overlap on ${item.id} without a task key`, 1, '', { error: 'missing_task_key' });
    const live = liveNames.find((name) => ['w', 'r'].some((role) => name === `${role}-${key}` || name.startsWith(`${role}-${key}-`)));
    if (!live) continue;
    const history = (await comments(item.id)).filter((comment) => comment.author.startsWith('o-')).toSorted(byCommentCreation);
    const last = history.map((comment) => eventField(comment.text.split('\n')[0] ?? '', 'event'))
      .findLast((event) => event === 'dispatched' || event === 'settled');
    if (last !== 'settled') throw new CommandError(`handoff overlap: ${item.id} has live worker or reviewer ${live}`, 1, '', { error: 'handoff_overlap' });
  }
}

async function checkPeer(terminal: TerminalId, tab: string): Promise<Peer | undefined> {
  const snapshot = json(await hc(['get', terminal, '--json']), 'hc get');
  if (!hostId.test(terminal) || !object(snapshot) || field(snapshot, 'address') !== terminal || !Object.hasOwn(snapshot, 'parent')) {
    throw new CommandError('handoff peer cannot be verified', 1, '', { error: 'handoff_peer_unverified' });
  }
  if (snapshot['parent'] !== null && snapshot['parent'] !== '') throw new CommandError(`handoff peer ${terminal} is not top-level`, 1, '', { error: 'handoff_peer_not_top_level' });
  const status = object(snapshot['status']) ? field(snapshot['status'], 'state') : field(snapshot, 'status');
  if (snapshot['state'] === 'live' && status === 'working') return { tab, terminal };
  if (snapshot['state'] === 'finished' || status === 'blocked' || status === 'error') {
    throw new CommandError(`handoff peer ${terminal} did not start (${status || field(snapshot, 'state')})`, 1, '', { error: 'handoff_peer_not_started' });
  }
}

async function locatePeer(name: string): Promise<Peer | undefined> {
  const tabs = (await layout()).flatMap((space) => space.tabs.filter((tab) => tab.name === name));
  const [tab] = tabs;
  if (tabs.length > 1 || (tab && tab.terminals.length > 1)) throw new CommandError('ambiguous handoff peer tab', 1, '', { error: 'ambiguous_handoff_tab' });
  const terminal = tab?.terminals[0];
  if (tab && terminal) return checkPeer(terminal, tab.id);
}

function proof(metadata: JsonObject): Peer | undefined {
  const tab = field(metadata, 'handoff_tab');
  const terminal = metadata['handoff_terminal'];
  if (hostId.test(tab) && isTerminalId(terminal) && hostId.test(terminal)) return { tab, terminal };
}

async function openSourceTasks(bead: Bead, epic: BeadId | undefined): Promise<readonly Bead[]> {
  if (!epic || !bead.parents.includes(epic) || bead.status === 'closed' || bead.issueType !== 'task') {
    throw new CommandError(`${bead.id} is not an open task under ${epic}`, 1, '', { error: 'invalid_handoff_task' });
  }
  if (bead.metadata['batch'] !== true) return [bead];
  const children = await readBeads(['list', '--parent', bead.id, '--all', '--limit', '0']);
  return [bead, ...children.filter((child) => child.status !== 'closed')];
}

async function recordCut(id: BeadId, peer: Peer, pointers: Pointers): Promise<void> {
  const event = `event=handed-off handoff=${id} tab=${peer.tab} terminal=${peer.terminal}`;
  for (const source of pointers.tasks.length ? pointers.tasks : [pointers.epic ?? id]) {
    if ((await comments(source)).some((comment) => comment.author === pointers.actor && comment.text === event)) continue;
    if (pointers.tasks.length) {
      const before = await show(source);
      if (!before.deps.some((dep) => dep.type === 'supersedes' && dep.id === id) &&
          !(await show(id)).deps.some((dep) => dep.type === 'supersedes' && dep.id === source)) {
        await verifyOverlap(await openSourceTasks(before, pointers.epic));
        await supersede(source, id, { actor: pointers.actor });
      }
    }
    await addComment(source, pointers.actor, event);
  }
  await update(id, { actor: pointers.actor, unset: ['orch_intent'] });
}

async function handoff(input: JsonObject, mode: HandoffMode, json: boolean): Promise<void> {
  const name = textField(input, 'slug');
  const title = textField(input, 'title');
  const description = textField(input, 'description');
  const request = textField(input, 'request', name);
  if (!intakeImportSlug(name) || !intakeImportSlug(request) || !title.trim() || !description.trim()) throw new CommandError('handoff needs a valid slug, request, title and description', 1, '', { error: 'invalid_handoff_definition' });
  const flags = textField(input, 'flags', '');
  const tasks = idList(input['tasks'] ?? [], 'tasks');
  if (process.env['T3_MCP_URL']) throw new CommandError('T3 Code detected: unsupported host', 1, '', { error: 'unsupported_host' });
  const { terminal, actor, snapshot } = await caller();
  const status = snapshot['status'];
  const kind = kindOf(textField(input, 'kind', field(snapshot, 'agent') || (object(status) ? field(status, 'app') : '')));
  await bd(['ping']);
  const epic = (await activeEpics(terminal))[0]?.id;
  if (tasks.length && !epic) throw new CommandError('handoff task beads require an active epic', 1, '', { error: 'active_epic_required' });
  const receipt = `${epic ?? terminal}:handoff:${request}`;
  const signature = sha256(JSON.stringify({ name, title, description, kind, mode, flags, tasks: [...tasks].sort() }));
  const result = await withLocks({ session: terminal, ...(epic ? { group: { kind: 'epic' as const, id: epic } } : {}),
    ...(kind === 'agy' ? { exclusive: 'agy' } : {}) }, async (signal) => {
    if (epic) await openEpic(epic, terminal);
    const [existing, ...duplicates] = await readBeads(['list', '--all', '--limit', '0', '--brief', ...metadataField('handoff_receipt', receipt)]);
    if (duplicates.length) throw new CommandError(`ambiguous handoff receipt ${receipt}`, 1, '', { error: 'ambiguous_handoff_receipt' });
    if (existing) {
      if (existing.metadata['handoff_signature'] !== signature) throw new CommandError(`handoff request ${request} already has a different definition`, 1, '', { error: 'handoff_request_conflict' });
      const confirmed = proof(existing.metadata);
      if (confirmed && !existing.metadata['orch_intent']) return { bead: existing.id, ...confirmed };
      const peer = confirmed ?? await locatePeer(`${name} (${existing.id})`);
      if (!peer) throw new CommandError(`unknown-state: unresolved handoff ${existing.id}; inspect the peer before retrying`, 1, '', { error: 'handoff_unresolved' });
      if (!confirmed) await saveProof(existing.id, actor, peer);
      await recordCut(existing.id, peer, { actor, tasks, epic });
      return { bead: existing.id, ...peer };
    }
    await requireAgyExclusive(kind);
    const sources: Bead[] = [];
    for (const task of tasks) {
      sources.push(...await openSourceTasks(await show(task), epic));
    }
    await verifyOverlap(sources);
    const space = (await layout()).find((candidate) => candidate.tabs.some((tab) => tab.terminals.includes(addressOf(terminal))));
    if (!space) throw new CommandError(`herdr-app ls does not show the caller ${terminal} in a space`, 1, '', { error: 'caller_space_missing' });
    const folder = await sourceFolder();
    const links = tasks.length ? tasks : epic ? [epic] : [];
    const id = await create({ type: 'task', actor, title, body: description,
      metadata: { repo: folder, handoff_receipt: receipt, handoff_signature: signature, orch_intent: receipt },
      ...(links.length ? { deps: links.map((source) => `discovered-from:${source}`).join(',') } : {}) });
    const claimant = `h-${name}`;
    await update(id, { claim: true, actor: claimant });
    const tabName = `${name} (${id})`;
    await run('herdr-app', ['do', 'tab.new', JSON.stringify({ name: tabName, space: space.id, folder, argv: [kind], task: prompt(id, claimant, { kind, mode, flags }) })]);
    // tab.new can return before the terminal and its first agent turn are visible.
    for (let attempt = 0; attempt < 120; attempt++) {
      const peer = await locatePeer(tabName);
      if (peer) {
        await saveProof(id, actor, peer);
        await recordCut(id, peer, { actor, tasks, epic });
        return { bead: id, ...peer };
      }
      await delay(500, undefined, { signal });
    }
    throw new CommandError(`unknown-state: handoff ${id} did not show a working top-level peer after 60s`, 1, '', { error: 'handoff_peer_timeout' });
  });
  emit(json, result, `Handed off ${result.bead} to ${result.tab} at ${result.terminal}`);
}

async function saveProof(id: BeadId, actor: string, peer: Peer): Promise<void> {
  await update(id, { actor, set: { handoff_tab: peer.tab, handoff_terminal: peer.terminal } });
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

type HandoffFlags = ModeFlags<HandoffMode> & {
  readonly json: boolean;
  readonly file: string;
  readonly task?: readonly string[];
  readonly harness?: string;
};

const taskTitleUsage = 'file needs a "# Title" first line, then ## Description, ## Acceptance and ## Design sections';

async function readPlan(flags: Selection): Promise<Selection> {
  return { ...flags,
    ...(flags.reviewPlan !== undefined && { reviewPlan: JSON.stringify(await pinPlan(await readInput(flags.reviewPlan))) }),
    ...(flags.repo !== undefined && { repo: await taskRepo(flags.repo) }) };
}

async function taskRepo(path: string): Promise<string> {
  if (!(await stat(path).catch(() => undefined))?.isDirectory()) taskUsage(`--repo ${path} is not a directory`);
  try { return await sourceCheckout(path); }
  catch (error) {
    if (error instanceof CommandError && error.code === 128) taskUsage(`--repo ${path} is not a Git checkout: ${error.message}`);
    throw error;
  }
}

async function addFromFile(values: Selection & { readonly json: boolean; readonly file: string; readonly key?: string }): Promise<void> {
  const body = await readInput(values.file);
  const doc = sections(body);
  if (!doc.title) taskUsage(taskTitleUsage);
  await requireOrchestrator();
  const key = slug(doc.title);
  const rawKey = values.key;
  const explicitKey = rawKey === undefined ? undefined : normalizeKey(rawKey);
  if (explicitKey === undefined && !key) taskUsage('file needs # Title');
  const boundary = key.lastIndexOf('-', dispatchKeyLimit);
  const dispatchKey = explicitKey ?? (key.length <= dispatchKeyLimit ? key : key.slice(0, boundary > 0 ? boundary : dispatchKeyLimit));
  const targets = (doc.sections.get('targets') ?? '').split('\n').filter((line) => line.trim()).map((line) => {
    const name = /^-\s+(.+)$/.exec(line)?.[1];
    if (!name || !slug(name)) taskUsage('## Targets needs one - <target> per line');
    return { key: slug(name), title: `${doc.title}: ${name}` };
  });
  await addTask({ title: doc.title, key: dispatchKey, description: doc.sections.get('description') ?? '',
    acceptance: doc.sections.get('acceptance') ?? '', design: doc.sections.get('design') ?? '', targets }, await readPlan(values), values.json);
}

async function followUpFromFile(values: { readonly file: string; readonly json: boolean }): Promise<void> {
  const body = await readInput(values.file);
  const { title } = sections(body);
  if (!slug(title)) taskUsage('file needs a "# Title" first line, then the gap, its size and area (for example under "## Description")');
  const bead = await followUp(title, body);
  emit(values.json, { bead, status: 'deferred' }, bead);
}

async function handoffFromFile(values: HandoffFlags): Promise<void> {
  const flags = modeOf(values);
  await requireOrchestrator();
  const body = await readInput(values.file);
  const { title } = sections(body);
  const key = slug(title);
  if (!key) taskUsage(taskTitleUsage);
  const kind = values.harness;
  try {
    await handoff({ slug: key, title, description: body, tasks: values.task ?? [], ...(kind ? { kind } : {}), flags }, values.mode, values.json);
  } catch (error) {
    if (error instanceof CommandError && /unknown-state|peer.*(verified|top-level|start)|ambiguous handoff|launch connection lost|cannot open tab/.test(error.message)) uncertain(error.message, carriedInfo(error, 'uncertain'));
    throw error;
  }
}

const documentFile = requiredFlag('Read the task document from a file or stdin (-).', 'path|-');
const authorityFlags = {
  repo: stringFlag("Git repository the worker starts in, when it is not the epic's.", 'path'),
  reviewPlan: stringFlag('Lead-selected reviewer, scopes, round limit and focus (JSON).', 'path'),
  delivery: { kind: 'enum', values: deliveries, optional: true, brief: 'Finish line. Defaults to local for dispatch, pr-ready for watch and released for auto.' },
  mode: { kind: 'enum', values: [...dispatchModes, 'manual'], optional: true, brief: "The task's own mode, overriding the epic default at intake." },
  independentReview: { kind: 'boolean', default: false, withNegated: false, brief: 'Record that the task requires an independent review (watch or auto).' },
  noCi: { kind: 'boolean', default: false, withNegated: false, brief: 'Record that the repository has no CI.' },
} as const;
const authorityUsage = '[--repo <path>] [--mode <dispatch|watch|auto|manual>] [--delivery <local|local-squash|pushed|pr-open|pr-ready|merged|released|none|pr>] [--independent-review] [--review-plan <path>] [--no-ci]';

const importCommand = buildCommand({
  func: importTicket,
  parameters: {
    positional: { kind: 'tuple', parameters: [{ placeholder: 'tracker-url', brief: 'Tracker ticket URL.', parse: String }] },
    flags: {
      key: requiredFlag('Dispatch key for the task.', 'slug'),
      ...outputFlags,
      blocker: { kind: 'boolean', default: false, brief: 'Import the ticket as a blocker.' },
      adopt: stringFlag('Epic ID authorizing adoption from another session.', 'epic'),
      ...authorityFlags,
    },
  },
  docs: { brief: 'Import a ticket from Linear, Jira or GitHub.', ...usageLine(`<tracker-url> --key <slug> [--blocker] [--adopt <epic>] ${authorityUsage} [--json | --text]`) },
});

const addCommand = buildCommand({
  func: addFromFile,
  parameters: { flags: { ...outputFlags,
    file: requiredFlag('Read a task definition from a file or stdin (-).', 'path|-'),
    key: stringFlag('Dispatch key for the task.', 'slug'), ...authorityFlags } },
  docs: { brief: 'Add or reconcile a task from a Markdown document.', ...usageLine(`--file <path|-> [--key <slug>] ${authorityUsage} [--json | --text]`) },
});

const taskMode = buildCommand({
  func: async (flags: { readonly file: string; readonly json: boolean }, id: string, mode: Permission) => {
    const owner = await requireOrchestrator();
    if (!isBeadId(id) || !permissions.includes(mode)) taskUsage('orch task mode <task> <manual|watch|auto> --file <words>');
    const words = (await readInput(flags.file)).trim();
    if (!words) taskUsage('provide the User’s words in --file');
    const epic = await sessionId();
    await withLocks({ session: owner, group: { kind: 'epic', id: epic }, repo: await databaseLock() }, async () => {
      const root = await openEpic(epic, owner);
      const task = await show(id);
      const [parent] = task.parents;
      if (!isSessionTask(task, epic, parent && parent !== epic ? await show(parent) : undefined)) {
        throw new CommandError(id + ' is not an open task of ' + epic, 1, '', { error: 'task_not_in_session' });
      }
      const repo = field(task.metadata, 'repo') || field(root.metadata, 'repo') || process.cwd();
      await requirePrHost({ mode, repo });
      const entries = [...(modeWords(task) ?? []), words];
      await update(id, { actor: 'o-' + owner, set: { mode, mode_words: JSON.stringify(entries) }, unset: ['delivery'] });
      emit(flags.json, { bead: id, mode, mode_words: entries }, [id + ' ' + mode, ...entries].join('\n'));
    });
  },
  parameters: {
    positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String },
      { placeholder: 'mode', brief: 'Permission.', parse: (value: string) => value as Permission }] },
    flags: { ...outputFlags, file: requiredFlag('User words authorizing the change or limit.', 'words') },
  },
  docs: { brief: 'Set task permission and append the User’s words.', ...usageLine('<task> <manual|watch|auto> --file <words> [--json | --text]') },
});

const amendReviewCommand = buildCommand({
  func: async (flags: { readonly reviewPlan: string; readonly file: string; readonly json: boolean }, id: string) => {
    const owner = await requireOrchestrator();
    if (!isBeadId(id)) taskUsage('expected a task bead ID');
    const reason = (await readInput(flags.file)).trim();
    if (!reason) taskUsage('provide a reason in --file');
    const after = await pinPlan(await readInput(flags.reviewPlan));
    const epic = await sessionId();
    const actor = `o-${owner}`;
    await withLocks({ session: owner, group: { kind: 'epic', id: epic } }, async () => {
      await openEpic(epic, owner);
      const task = await show(id);
      const [parent] = task.parents;
      const batch = parent && parent !== epic ? await show(parent) : undefined;
      if (!isSessionTask(task, epic, batch)) {
        throw new CommandError(`${id} is not an open task of ${epic}`, 1, '', { error: 'task_not_in_session' });
      }
      const before = reviewPlan(task);
      if (!before) throw new CommandError(`${id} has no recorded review plan`, 1, '', { error: 'review_plan_missing' });
      const open = (await plannedReviews(task)).find(review => review.status !== 'closed');
      if (open) throw new CommandError(`review ${open.id} is still open`, 1, '', { error: 'review_open' });
      checkReviewPlanAuthor(after, recordedReviewAuthor(task));
      await update(id, { actor, set: { review_plan: JSON.stringify(after) } });
      const comment = await addComment(id, actor, `event=review-plan-amended\n\n${JSON.stringify({ reason, before, after })}`);
      emit(flags.json, { bead: id, comment }, `bead=${id} comment=${comment}`);
    });
  },
  parameters: {
    positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] },
    flags: { ...outputFlags, reviewPlan: requiredFlag('Replacement review plan (JSON).', 'path'), file: requiredFlag('Reason for the amendment.', 'reason') },
  },
  docs: { brief: 'Amend the review plan as the owning lead.', ...usageLine('<task> --review-plan <path> --file <reason> [--json | --text]') },
});

const showCommand = buildCommand<{ readonly json: boolean }, readonly [string]>({
  async func(flags: { readonly json: boolean }, id: string) {
    if (!isBeadId(id)) taskUsage('orch task show <task>');
    const bead = await show(id);
    const history = await comments(id);
    if (bead.metadata['review_head'] || history.some(c => parseEvent(c)?.name === 'report')) {
      const owner = (await workRoot(bead)).session;
      if (!owner || owner !== callerId()) {
        const denied = new CommandError('reports belong to the owning orchestration session', 1, '', { error: 'task_not_in_session' });
        const actor = process.env['BEADS_ACTOR'];
        const address = process.env['HC_TERMINAL_ID'];
        if (!owner || bead.status !== 'in_progress' || !actor || actor !== bead.assignee || !assignedAgent.test(actor)
          || !isTerminalId(address) || !executable('hc')) throw denied;
        const term = await maybeTerminal(address);
        if (term?.address !== address || term.state !== 'live' || term.name !== actor || term.labels['orch'] !== owner
          || term.labels['orch-consult']) throw denied;
        const expectedRole = actor.startsWith('w-') ? 'worker' : 'reviewer';
        const role = term.labels['orch-role'];
        if (role !== undefined && role !== expectedRole) throw denied;
        const assignment = await requireLiveAssignment(actor).catch((error: unknown) => {
          if (error instanceof CommandError && error.info.error === 'not_assigned') throw denied;
          throw error;
        });
        if (assignment.bead !== bead.id) throw denied;
      }
    }
    const words = modeWords(bead);
    const parsed = parseHistory(history);
    const facts = words && recordedFacts(bead, parsed, taskPullRequests(bead, parsed).urls);
    if (!flags.json) {
      const lines = [`${bead.id}  ${bead.title}`, `Status  ${bead.status}    Assignee  ${bead.assignee || 'unassigned'}`];
      for (const [label, value] of [['Mode', bead.metadata['mode']], ['User words', words?.join('\n')], ['Recorded facts', facts && JSON.stringify(facts)], ['Delivery', bead.metadata['delivery']],
        ['Branch', bead.metadata['branch']], ['Target', bead.metadata['target']], ['Worktree', bead.metadata['worktree']],
        ['Model', bead.metadata['model_id']], ['Parent', bead.parent], ['Source', bead.ref],
        ['Description', bead.description], ['Acceptance', bead.acceptance], ['Design', bead.design], ['Notes', bead.notes]]) {
        if (value) lines.push(`\n${label}\n${value}`);
      }
      if (history.length) lines.push('\nHistory', ...history.map(c => `${c.created_at}  ${c.author}  ${c.id}\n${c.text}`));
      return emit(false, null, lines.join('\n'));
    }
    const events = history.flatMap((comment) => {
      const event = parseEvent(comment);
      return event ? [{ ...Object.fromEntries(event.fields), id: comment.id, event: event.name,
        author: comment.author, created_at: comment.created_at, body: event.body }] : [];
    });
    const mode = bead.metadata['mode'];
    emit(true, { id: bead.id, title: bead.title, status: bead.status, mode: isTaskMode(mode) ? mode : null, ...(words && { mode_words: words, facts }), issue_type: bead.issueType, assignee: bead.assignee || null,
      external_ref: bead.ref || null, parent: bead.parent ?? null, parents: bead.parents, labels: bead.labels,
      dependencies: bead.deps, created_at: bead.created_at, updated_at: bead.updated, closed_at: bead.closedAt || null,
      description: bead.description, acceptance: bead.acceptance, design: bead.design, notes: bead.notes,
      metadata: bead.metadata, events });
  },
  parameters: { flags: { ...outputFlags }, positional: { kind: 'tuple', parameters: [{ placeholder: 'task', brief: 'Task bead ID.', parse: String }] } },
  docs: { brief: 'Show the task bead and its recorded events.', ...usageLine('<task> [--json | --text]') },
});

const lsCommand = buildCommand({
  func: async ({ ready, epic, json }: { readonly ready: boolean; readonly epic?: string; readonly json: boolean }) => {
    const epicId = epic === undefined ? await sessionId() : isBeadId(epic) ? epic : taskUsage(`expected a bead id for --epic, got ${epic}`);
    if (ready) {
      const tasks = await readyTasks(epicId);
      emit(json, tasks, tasks.map(({ id }) => `${id}\n`).join(''));
      return;
    }
    const tasks = await listTasks(epicId);
    emit(json, tasks, tasks.map(({ id, status }) => `${id} ${status}\n`).join(''));
  },
  parameters: { flags: {
    ready: { kind: 'boolean', default: false, brief: 'List only first-dispatchable tasks.' },
    epic: stringFlag('Epic to inspect (default = current epic).', 'id'), ...outputFlags,
  } },
  docs: { brief: 'List the epic\'s tasks and their status, or only the dispatchable ones.', ...usageLine('[--ready] [--epic <id>] [--json | --text]') },
});

const followUpCommand = buildCommand({
  func: followUpFromFile,
  parameters: { flags: { file: documentFile, ...outputFlags } },
  docs: { brief: 'File a deferred follow-up discovered from the caller’s unique live assignment.', ...usageLine('--file <path|-> [--json | --text]') },
});

const handoffCommand = buildCommand({
  func: handoffFromFile,
  parameters: { flags: {
    file: documentFile,
    task: { ...stringFlag('Source task bead ID; repeat for each task.', 'task'), variadic: true },
    ...outputFlags, harness: stringFlag('Agent harness for the handoff peer.', 'harness'),
    ...modeFlags(handoffModes, 'plain', 'plain (default): a plain peer agent; dispatch, watch or auto: a peer orchestrator in that mode.'),
  } },
  docs: { brief: 'Hand work off to a verified peer agent.', ...usageLine('--file <path|-> [--task <task>]… [--harness <harness>] [--mode <plain|dispatch|watch|auto>] [--max <n>] [--track] [--json | --text]') },
});

export const routes = buildRouteMap({
  docs: { brief: 'Manage orchestration tasks.' },
  routes: {
    import: importCommand, add: addCommand, mode: taskMode, amendReview: amendReviewCommand, show: showCommand, ls: lsCommand,
    log, ack, ask, answer, finding, gate, settle, reap: reapCommand, followUp: followUpCommand, handoff: handoffCommand,
  },
});
