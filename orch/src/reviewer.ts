import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { emit, jsonFlag, requiredFlag, stringFlag, usageLine } from './flags.ts';
import { fixedFamily, piModels } from './models.ts';
import type { Kind } from './models.ts';
import { closeScopedSessionUnlocked } from './session.ts';
import { activeEpics, close as closeBead, comments, create, field, isBeadId, json, metadataField, object, readBeads, show, update } from './bd.ts';
import type { BeadId, Bead, BeadComment, MetaKey } from './bd.ts';
import { CommandError, executable, run, withLocks, exit, readInput, requireOrchestrator, uncertain, usage } from './exec.ts';
import { assertValidRef, git, prepareDirenv, sourceCheckout, worktreeRoot } from './git-repo.ts';
import { hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { encode, fleet, maybeTerminal, snapshot, str } from './activity.ts';
import { closeBrowser, inside, removeTerm } from './resources.ts';
import { byCommentCreation, parseEvent } from './events.ts';
import { agyActive, beadId, bootstrap, confirm, familyOf, familyOfModel, isFamily, isKind, launch, launchGuards, modeOfEpic, record, refused, requireAgyExclusive, resumeOf, sessionMode, slot, stamp, effectiveStatus, refuseMissingProgram } from './launch.ts';
import type { Family, Launch, Terminal } from './launch.ts';

// orch reviewer start|round|findings|close (docs/specs/orch-cli.md). Review beads are parentless with
// `session=<caller>`; the reviewer works in its own detached checkout pinned at the reviewed head.

const sha = /^[0-9a-f]{40}$/;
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
  if (owner && m['session'] !== owner) refused(`review ${id} belongs to session ${String(m['session'])}`, { error: 'review_owner_mismatch' });
  return { bead, name, head, worktree, repo, round: Number(m['round'] ?? 1), task: field(m, 'review_task'), brief: withoutGenerated(field(m, 'review_brief') || bead.design) };
}

/** The checkout must be a detached worktree of the repo that no task records: never a worker's checkout or branch. */
async function detachedCheckout(repo: string, path: string): Promise<boolean> {
  const entries = (await git(['worktree', 'list', '--porcelain', '-z'], { cwd: repo })).split('\0\0').map((entry) => entry.split('\0'));
  const canonical = await realpath(path).catch(() => path);
  const entry = entries.find(([line]) => line === `worktree ${path}` || line === `worktree ${canonical}`);
  if (!entry) return false;
  if (!entry.includes('detached') || entry.some((line) => line.startsWith('branch '))) refused(`shared_checkout: ${path} is on a branch, not a detached review checkout`);
  const recorded = await Promise.all([...new Set([path, canonical])].map((value) => readBeads(['list', '--all', '--limit', '0', '--brief', ...metadataField('worktree', value)])));
  const owners = recorded.flat().filter((b) => !b.metadata['review_head']);
  if (owners.length) refused(`shared_checkout: ${path} is the worktree of ${owners.map((b) => b.id).join(', ')}`);
  return true;
}

type Picked = { readonly kind: Kind; readonly excluded: Family; readonly model?: string };

export async function pick(input: { readonly kind?: string; readonly model?: string; readonly excluded: Family; readonly visual: boolean; readonly role?: 'consultant' }): Promise<Picked> {
  const { excluded, model } = input;
  if (input.kind !== undefined) {
    const kind = input.kind;
    if (!isKind(kind)) usage(`unknown agent kind ${kind}`);
    if (kind === 'copilot') refused('model_unverified: copilot hook does not emit model label');
    if (fixedFamily(kind) === excluded) refused(`same_family: ${kind} is the author's family ${excluded}`);
    if (kind === 'pi' && model !== undefined && !(await piModels()).some((candidate) => candidate.id === model && candidate.family !== excluded)) {
      refused(`invalid or same_family Pi model ${model}`, { error: 'ineligible_pi_model' });
    }
    return { kind, excluded, ...(model === undefined ? {} : { model }) };
  }
  if (model !== undefined) usage('--model requires --kind');
  const chain = input.visual ? ['agy', 'claude', 'codex', 'pi'] as const : ['claude', 'codex', 'pi', 'agy'] as const;
  for (const kind of chain) {
    if (!executable(kind) || fixedFamily(kind) === excluded || (kind === 'agy' && await agyActive())) continue;
    return { kind, excluded };
  }
  return refused(`no installed ${input.role ?? 'reviewer'} kind with a family other than ${excluded}`, { error: 'no_eligible_agent' });
}

async function nextName(owner: TerminalId, slot: { readonly kind: string; readonly stem: string; readonly root: string }): Promise<string> {
  const { kind, stem, root } = slot;
  const used = new Set([
    ...(await readBeads(['list', '--all', '--limit', '0', '--brief', ...metadataField('session', owner)])).map((b) => b.assignee || field(b.metadata, 'review_agent')),
    ...(await fleet()).map((t) => t.name),
  ]);
  for (let n = 1; n < 1000; n++) {
    const prefix = `r-${kind}-`, suffix = `-${n}`;
    const name = `${prefix}${stem.slice(0, 32 - prefix.length - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!used.has(name) && !existsSync(join(root, name))) return name;
  }
  return refused('no free reviewer name', { error: 'reviewer_names_exhausted' });
}

function liveModel(term: Terminal) {
  const id = str(term.labels['model']);
  return term.state === 'live' && /^[\w.-]+\/[^\s]+$/.test(id) ? { id, family: familyOfModel(id) } : undefined;
}

async function verifiedModel(bead: BeadId, owner: TerminalId, model: NonNullable<ReturnType<typeof liveModel>>): Promise<void> {
  await update(bead, { actor: `o-${owner}`, set: { model: model.family, model_id: model.id, model_verified: 'true' } });
}

async function removeUnbriefed(term: Terminal, role = 'reviewer'): Promise<void> {
  try {
    if (term.state === 'live') {
      await hc(['kill', term.address]);
      const stopped = await maybeTerminal(term.address);
      if (!stopped) return;
      if (stopped.state === 'live') uncertain(`model probe terminal ${term.address} is still live`);
    }
    await hc(['rm', term.address]);
  } catch (error) {
    if (error instanceof CommandError) uncertain(`cannot stop unbriefed ${role} ${term.address}: ${error.message}`);
    throw error;
  }
}

export async function launchReviewer(l: Launch, owner: TerminalId, input: {
  readonly prompt: string; readonly excluded: Family; readonly model?: string; readonly max?: string | undefined;
  readonly saveModel?: (model: NonNullable<ReturnType<typeof liveModel>>) => Promise<void>;
}) {
  await launchGuards(l, owner, 'max' in input ? { max: input.max } : undefined);
  const role = l.bead === undefined ? 'consultant' : 'reviewer';
  let model = input.model;
  for (;;) {
    const flags = model ? [l.kind === 'codex' ? '-m' : '--model', model] : [];
    const pi = l.kind === 'pi';
    const address = await launch(l, owner, {
      ...(l.bead === undefined ? { labels: ['orch-consult=1'] } : { context: 'orch:worker' }),
      prompt: pi ? undefined : input.prompt, args: flags,
    });
    let family = fixedFamily(l.kind);
    let previous: Terminal | undefined;
    if (pi) {
      let term = await maybeTerminal(address) ?? uncertain(`${role} ${address} disappeared before model verification`);
      for (let n = 0; n < 120 && term.state === 'live' && !liveModel(term) && !['blocked', 'error'].includes(term.status); n++) {
        await timers.setTimeout(250);
        term = await maybeTerminal(address) ?? uncertain(`${role} ${address} disappeared before model verification`);
      }
      await refuseMissingProgram(term, l.kind);
      const actual = liveModel(term);
      if (!actual || actual.family === input.excluded || (model && actual.id !== model)) {
        await removeUnbriefed(term, role);
        if (actual?.family === input.excluded && !model && !l.session) {
          model = (await piModels()).find((candidate) => candidate.family !== input.excluded)?.id;
          if (model) continue;
        }
        refused(actual ? 'model_family_mismatch: Pi did not start with an eligible requested model' : 'model_unverified: Pi did not emit a model label');
      }
      if (l.bead !== undefined) await verifiedModel(l.bead, owner, actual);
      await input.saveModel?.(actual);
      family = actual.family;
      previous = term;
      try { await hc(['send', address, input.prompt]); }
      catch (error) { if (error instanceof CommandError) uncertain(`${role === 'reviewer' ? 'review brief' : 'consult brief'} delivery to ${address} failed: ${error.message}`); throw error; }
    }
    const result = await confirm(address, l, previous);
    if (l.bead !== undefined) await record(l.bead, owner, `event=dispatched agent=${l.name} terminal=${address} worktree=${l.cwd} kind=${l.kind} result=${result}`);
    if (result !== 'working') uncertain(`${role} ${l.name} launched as ${address} but its first turn is ${result}`);
    if (l.bead !== undefined) await stamp(address, 'dispatched');
    return { address, family };
  }
}

const rangeLine = (range: string, worktree: string, size: unknown) => `Pinned range: ${range} in ${worktree}; size ${JSON.stringify(size)}.`;

function taskBrief(task: Bead): string {
  return [
    `Review ${task.id} (${task.ref || 'the task bead is the authority'}), author ${task.assignee}. Read the task definition and acceptance criteria with bd show ${task.id} --json | jq '.[0] | {title, description, acceptance_criteria, design}' (never the human bd show, which dumps every comment).`,
    'Load $skill:axis-review. Review only: no edits, commits or remote comments. Record findings under Findings in this bead’s notes; tag pre-existing issues fix-here, widen, or ticket.',
  ].join('\n');
}

/** Creates a review bead with its design passed by file, never as a long argument. */
async function createReview(input: { readonly title: string; readonly design: string; readonly owner: TerminalId; readonly scoped?: BeadId; readonly metadata: Readonly<Partial<Record<MetaKey, unknown>>> }): Promise<BeadId> {
  const dir = await mkdtemp(join(tmpdir(), 'orch-review-'));
  try {
    const file = join(dir, 'design');
    await writeFile(file, input.design, { mode: 0o600 });
    return await create({ title: input.title, designFile: file, actor: `o-${input.owner}`, metadata: input.metadata,
      ...(input.scoped ? { deps: `discovered-from:${input.scoped}` } : {}), body: input.title });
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
  readonly scoped?: BeadId;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { error, owner, name, bead, checkout, scoped, signal } = input;
  if (name && (await maybeTerminal(name))?.state === 'live') {
    uncertain(`reviewer ${name} is live after failure: ${error.message}`);
  }
  if (bead) {
    const row = await show(bead);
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
  if (scoped) await closeScopedSessionUnlocked(owner, scoped, signal);
}

const footer = (head: string) => `Report done at ${head} with orch worker report --kind done --head ${head} (blocked only if the review cannot proceed), then end your turn.`;

type StartFlags = {
  readonly task?: string; readonly target?: string; readonly briefFile?: string;
  readonly kind?: string; readonly not?: string; readonly visual: boolean;
  readonly model?: string; readonly base?: string;
};

const startUsage = '(--task <task> [--brief-file <path|->] | --target <commit> --brief-file <path|-> [--base <ref>]) [--kind <kind>] [--not <family>] [--model <id>] [--visual]';

async function start(v: StartFlags): Promise<void> {
  const shape = `usage: orch reviewer start ${startUsage}`;
  if ((v.task === undefined) === (v.target === undefined) || (v.target !== undefined && !v.briefFile) || (v.task !== undefined && v.base !== undefined)) usage(shape);
  if (v.not !== undefined && !isFamily(v.not)) usage('--not takes claude, gpt or gemini');
  const owner = await requireOrchestrator();
  const [active] = await activeEpics(owner);
  await withLocks({ session: owner, ...(active ? { group: { kind: 'epic', id: active.id } } : {}),
    ...(v.kind === undefined || v.kind === 'agy' ? { exclusive: 'agy' } : {}) }, async (signal) => {
    const [current] = await activeEpics(owner);
    const [scopedEpic, mode] = current ? await Promise.all([show(current.id), modeOfEpic(current.id, owner)]) : [undefined, undefined];
    const scoped = scopedEpic?.metadata['scoped'] === true ? current?.id : undefined;
    const max = mode?.max;
    let name: string | undefined;
    let bead: BeadId | undefined;
    let checkout: { readonly repo: string; readonly worktree: string } | undefined;
    try {
      const brief = v.briefFile ? (await readInput(v.briefFile)).trim() : '';
      const task = v.task === undefined ? undefined : await show(beadId(v.task));
      const source = task ? field(task.metadata, 'worktree') || refused(`${task.id} records no worktree`, { error: 'task_worktree_missing' }) : process.cwd();
      const repo = await sourceCheckout(source);
      const head = await commit(source, task ? 'HEAD' : v.target ?? '');
      let excluded = v.not;
      if (!excluded && task) {
        const author = await maybeTerminal(task.assignee);
        excluded = author && author.labels['orch'] === owner ? await familyOf(author) : undefined;
      } else if (!excluded) excluded = await familyOf(await snapshot(owner));
      if (!isFamily(excluded)) refused('cannot read the author family; pass --not <family>', { error: 'model_family_unknown' });
      await slot(owner, undefined, { max });
      const chosen = await pick({ ...(v.kind === undefined ? {} : { kind: v.kind }), ...(v.model === undefined ? {} : { model: v.model }), excluded, visual: v.visual });
      let baseRef = v.base;
      const standaloneFrom = baseRef === undefined ? '' : await reviewBase(repo, await sourceRef(repo, baseRef), head);
      if (chosen.kind === 'agy') await requireAgyExclusive('agy');
      const root = await worktreeRoot(repo);
      const stem = (task ? field(task.metadata, 'key') || task.assignee.replace(/^w-/, '') : owner).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+/, '') || 'review';
      name = await nextName(owner, { kind: chosen.kind, stem, root });
      const worktree = join(root, name);
      await git(['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', '--', worktree, head], { cwd: repo });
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
      const design = [body, range, footer(head)].filter(Boolean).join('\n\n');
      bead = await createReview({ title: `Review ${task?.id ?? head.slice(0, 12)} round 1`, design, owner, ...(scoped ? { scoped } : {}), metadata: {
        session: owner, review_head: head, review_from: from, round: 1, worktree, repo, reviewer: chosen.kind, model: fixedFamily(chosen.kind) ?? 'unknown', review_agent: name, review_excluded: excluded, model_verified: false,
        ...(scoped === undefined ? {} : { scoped_epic: scoped }),
        ...(baseRef === undefined ? {} : { review_base_ref: baseRef }), review_brief: body,
        ...(task ? { review_task: task.id } : {}), ...(chosen.model ? { model_id: chosen.model } : {}) } });
      await update(bead, { claim: true, actor: name });
      if (task) await bumpReviewRound(task, owner);
      const l: Launch = { name, cwd: worktree, kind: chosen.kind, bead };
      const prompt = bootstrap(
        `Load the orchestrate-worker skill, run bd prime, run bd show ${bead}, and review per its design. `
        + `Read its latest event=re-instructed comment with agent=${name}, if any. Later instructions arrive as new messages; never poll the bead for them.`,
        design,
        l,
      );
      const { address, family } = await launchReviewer(l, owner, { prompt, excluded, max, ...(chosen.model ? { model: chosen.model } : {}) });
      console.log(JSON.stringify({ review: bead, name, address, worktree, head, kind: chosen.kind, family }));
    } catch (error) {
      if (error instanceof CommandError && error.code !== exit.uncertain) {
        await rollbackReview({
          error, owner, signal,
          ...(name === undefined ? {} : { name }),
          ...(bead === undefined ? {} : { bead }),
          ...(checkout === undefined ? {} : { checkout }),
          ...(scoped === undefined ? {} : { scoped }),
        });
      }
      throw error;
    }
  });
}

const roundPointer = (bead: BeadId, name: string) => `Review bead ${bead} is your current bead for all reads, notes and reports; ignore any older ORCH_BEAD. Read its design with bd show ${bead}, then read the latest event=re-instructed comment with agent=${name} in bd comments ${bead}. Follow it, report on that bead, then end your turn; never hc send to the orchestrator.`;

type RoundFlags = { readonly target: string; readonly repin: boolean; readonly base?: string };

async function round(flags: RoundFlags, subject: string): Promise<void> {
  const target = flags.target;
  if (flags.base !== undefined && !flags.repin) usage('--base requires --repin');
  const owner = await requireOrchestrator();
  const id = beadId(subject);
  const initial = await review(id, owner);
  const pinnedEpic = initial.bead.metadata['scoped_epic'];
  const group = isBeadId(pinnedEpic) ? pinnedEpic : (await activeEpics(owner))[0]?.id;
  const previousKind = initial.bead.metadata['reviewer'];
  await withLocks({ session: owner, ...(group ? { group: { kind: 'epic', id: group } } : {}),
    ...(previousKind === 'agy' ? { exclusive: 'agy' } : {}) }, async (signal) => {
    const prev = await review(id, owner);
    if (prev.bead.status === 'closed') refused('review round is already closed', { error: 'review_round_closed' });
    if (previousKind === 'agy') {
      const previous = await maybeTerminal(prev.name);
      if (previous?.state !== 'live') await requireAgyExclusive('agy');
    }
    const scoped = isBeadId(pinnedEpic) ? pinnedEpic : undefined;
    const kind = str(prev.bead.metadata['reviewer']);
    const excluded = prev.bead.metadata['review_excluded'];
    if (kind === 'copilot' || (kind === 'pi' && !isFamily(excluded))) refused('model_unverified: start a fresh review with an excluded family');
    if (!await detachedCheckout(prev.repo, prev.worktree)) refused(`review checkout ${prev.worktree} is gone; start a new review`, { error: 'review_checkout_missing' });
    const head = await commit(prev.worktree, target);
    const baseRef = flags.base ?? field(prev.bead.metadata, 'review_base_ref');
    let base = prev.head;
    if (flags.repin) {
      if (!baseRef) refused(`${prev.bead.id} records no review base ref; pass --base <ref>`, { error: 'review_base_missing' });
      base = await reviewBase(prev.repo, await sourceRef(prev.repo, baseRef), head);
    } else {
      try { await git(['--no-replace-objects', 'merge-base', '--is-ancestor', prev.head, head], { cwd: prev.worktree }); }
      catch (error) {
        if (error instanceof CommandError && error.code === 1) {
          refused(`not_ancestor: ${prev.head} is not an ancestor of ${head}; if the branch was rebased, rerun with --repin to review the full range`);
        }
        throw error;
      }
    }
    const term = await maybeTerminal(prev.name);
    if (term && (term.labels['orch'] !== owner || !inside(prev.worktree, term.cwd))) refused(`${prev.name} belongs to another session or checkout`, { error: 'reviewer_identity_mismatch' });
    if (term?.state === 'live' && (await effectiveStatus(term)).status === 'working') refused(`${prev.name} is still working on ${prev.bead.id}`, { error: 'reviewer_still_working' });
    if (term?.state === 'live' && (term.status === 'blocked' || term.status === 'error')) refused(`blocked: ${prev.name} is ${term.status} on a dialog`, { error: 'agent_blocked', next: `orch agent ${prev.name} read` });
    const max = (await sessionMode(owner))?.max;
    await slot(owner, undefined, { max });
    if (prev.bead.status !== 'closed') await closeBead(prev.bead.id, { actor: prev.name });
    const n = prev.round + 1;
    const lead = flags.repin
      ? `Review round ${n}: review the full range again. If the branch was rewritten, compare with git range-diff ${prev.head}...${head}.`
      : `Incremental review round ${n}: review only ${base}..${head}; earlier rounds covered up to ${prev.head}.`;
    const design = [lead, prev.brief, `Pinned range: ${base}..${head} in ${prev.worktree}.`, footer(head)].filter(Boolean).join('\n\n');
    const bead = await createReview({
      ...(scoped ? { scoped } : {}),
      title: `Review ${prev.task || head.slice(0, 12)} round ${n}`,
      design,
      owner,
      metadata: {
        ...prev.bead.metadata,
        review_head: head,
        review_from: base,
        round: n,
        review_previous: prev.bead.id,
        model_verified: false,
        ...(baseRef ? { review_base_ref: baseRef } : {}),
      },
    });
    await update(bead, { claim: true, actor: prev.name });
    try {
      await git(['-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '--detach', head], { cwd: prev.worktree });
      await prepareDirenv(prev.repo, prev.worktree);
      if (prev.task) await bumpReviewRound(beadId(prev.task), owner);
      const scope = `Commit range for this round (supersedes any commit range in the following instructions; any path or axis limit in them still applies): ${base}..${head}`;
      const l: Launch = { name: prev.name, cwd: prev.worktree, kind, bead };
      const prompt = bootstrap(roundPointer(bead, prev.name), design, l);
      const model = field(prev.bead.metadata, 'model_id');
      const deny = isFamily(excluded) ? excluded : 'claude';
      let address: TerminalId | undefined;
      if (term?.state === 'live') {
        const actual = liveModel(term);
        if (kind === 'pi' && (!actual || actual.family === deny)) await removeUnbriefed(term);
        else {
          if (kind === 'pi' && actual) await verifiedModel(bead, owner, actual);
          await record(bead, owner, `event=re-instructed agent=${prev.name} terminal=${term.address} bead=${bead} last-reviewed=${prev.head}`, `${scope}\n\n${design}`);
          try { await hc(['send', term.address, roundPointer(bead, prev.name)]); }
          catch (error) { if (error instanceof CommandError) uncertain(`round delivery to ${prev.name} failed: ${error.message}`); throw error; }
          if (await confirm(term.address, l, term) !== 'working') uncertain(`round delivery to ${prev.name} not confirmed`);
          address = term.address;
        }
      } else if (term) {
        let resumed: ReturnType<typeof resumeOf> | undefined;
        try { resumed = resumeOf(term); }
        catch (error) { if (!(error instanceof CommandError)) throw error; }
        await hc(['rm', term.address]);
        if (resumed) {
          await record(bead, owner, `event=re-instructed agent=${prev.name} session=${resumed.session} bead=${bead} last-reviewed=${prev.head}`, `${scope}\n\n${design}`);
          try {
            ({ address } = await launchReviewer({ ...l, session: resumed.session }, owner, { prompt, excluded: deny, max }));
          } catch (error) {
            if (!(error instanceof CommandError) || !/^model_(?:unverified|family_mismatch):/.test(error.message)) throw error;
          }
        }
      }
      if (address === undefined) ({ address } = await launchReviewer(l, owner, { prompt, excluded: deny, max, ...(model ? { model } : {}) }));
      await stamp(address, 're-instructed');
      console.log(JSON.stringify({ review: bead, name: prev.name, address, head, from: base }));
    } catch (error) {
      if (error instanceof CommandError && error.code !== exit.uncertain) {
        await rollbackReview({ error, owner, name: prev.name, bead, signal, ...(scoped === undefined ? {} : { scoped }) });
      }
      throw error;
    }
  });
}

async function findings({ json }: { readonly json: boolean }, subject: string): Promise<void> {
  const r = await review(beadId(subject));
  const history = await comments(r.bead.id);
  const reports = history.flatMap((c) => {
    if (c.author !== r.name) return [];
    const event = parseEvent(c);
    const head = event?.fields.get('head') ?? '';
    return event?.name === 'report' && head.length >= 7 && r.head.startsWith(head) ? [{ ...event, comment: c.id }] : [];
  });
  const done = reports.findLast((event) => event.fields.get('kind') === 'done');
  if (!done) {
    const term = await maybeTerminal(r.name);
    const session = r.bead.metadata['session'];
    if (reports.at(-1)?.fields.get('kind') !== 'blocked' && r.bead.status === 'in_progress' && r.bead.assignee === r.name && term?.state === 'live'
      && ['', 'working'].includes((await effectiveStatus(term)).status) && isTerminalId(session) && term.labels['orch'] === session && inside(r.worktree, term.cwd)) {
      throw new CommandError(`pending: ${r.name} has not reported at ${r.head} on ${r.bead.id}`, exit.pending, '',
        { error: 'pending', next: `orch session watch --bead ${r.bead.id}` });
    }
    refused(`review_incomplete: ${r.name} cannot report at ${r.head} on ${r.bead.id}`);
  }
  const kind = r.bead.metadata['reviewer'];
  if ((kind === 'pi' || kind === 'copilot') && r.bead.metadata['model_verified'] !== true) refused(`model_unverified: ${r.bead.id}`);
  const { notes } = r.bead;
  const text = notes.trim() ? notes : done.body;
  if (!text.trim()) refused(`review_incomplete: no findings recorded on ${r.bead.id}`);
  // Verbatim notes, without the newline emit() adds: text output stays byte-compatible.
  if (!json) process.stdout.write(text);
  const acked = await markDelivered(r, history);
  emit(json, { review: r.bead.id, head: r.head, findings: text, acked });
}

/** The review's own orchestrator has read the findings: mark every unacknowledged done report from this reviewer delivered (other kinds keep their own handling), so the watcher stops waking on any of them. An acknowledgement counts only when it follows its report, as in the watcher. */
async function markDelivered(r: Review, history: readonly BeadComment[]): Promise<readonly string[]> {
  const owner = await requireOrchestrator().catch(() => undefined);
  if (!owner || r.bead.metadata['session'] !== owner) return [];
  const ordered = history.toSorted(byCommentCreation);
  const pending = ordered.flatMap((c, index) => {
    const event = parseEvent(c);
    if (c.author !== r.name || event?.name !== 'report' || event.fields.get('kind') !== 'done') return [];
    const acked = ordered.slice(index + 1).some((later) => later.author === `o-${owner}` && parseEvent(later)?.name === 'acked' && parseEvent(later)?.fields.get('report') === c.id);
    return acked ? [] : [c.id];
  });
  const acked: string[] = [];
  for (const report of pending) {
    try {
      await record(r.bead.id, owner, `event=acked report=${encode(report)}`);
      acked.push(report);
    } catch (error) {
      process.stderr.write(`warning: findings printed but not marked delivered; run orch task ack ${r.bead.id} ${report}: ${error instanceof Error ? error.message : String(error)}\n`);
      break;
    }
  }
  return acked;
}

async function close({ json }: { readonly json: boolean }, subject: string): Promise<void> {
  const owner = await requireOrchestrator();
  const id = beadId(subject);
  const initial = await review(id, owner);
  const scoped = initial.bead.metadata['scoped_epic'];
  const group = isBeadId(scoped) ? scoped : (await activeEpics(owner))[0]?.id;
  await withLocks({ session: owner, ...(group ? { group: { kind: 'epic', id: group } } : {}) }, async (signal) => {
    await finishReview({ owner, id, json }, signal);
  });
}

type ReviewClose = { readonly owner: TerminalId; readonly id: BeadId; readonly dryRun?: boolean; readonly quiet?: boolean };

export function closeReviewUnlocked(input: ReviewClose, signal: AbortSignal) {
  return finishReview({ ...input, json: false }, signal);
}

/** The planned scoped-session close, for an open scoped epic only. */
async function endScoped(epic: unknown): Promise<readonly string[]> {
  if (!isBeadId(epic) || (await show(epic)).status === 'closed') return [];
  return [`end scoped session ${epic} if no other review remains (comment event=mode flags=--off, close the epic when its children are closed)`];
}

async function finishReview({ owner, id, json, dryRun = false, quiet = false }: ReviewClose & { readonly json: boolean }, signal: AbortSignal) {
  const r = await review(id, owner);
  const scoped = r.bead.metadata['scoped_epic'];
  const finish = async (stopped: readonly string[], text?: string) => {
    if (!json && !quiet) emit(false, undefined, text);
    const scopedEpicClosed = isBeadId(scoped) && await closeScopedSessionUnlocked(owner, scoped, signal);
    if (json) emit(true, { review: id, stopped, scoped_epic_closed: scopedEpicClosed });
  };
  if (r.bead.status === 'closed' && (await comments(id)).some((comment) =>
    comment.author === `o-${owner}` && parseEvent(comment)?.name === 'reaped')) {
    if (!dryRun) await finish([]);
    return { stopped: [], actions: dryRun ? await endScoped(scoped) : [], closed: false };
  }
  const serving = (await readBeads(['list', '--assignee', r.name, '--status', 'in_progress', '--limit', '0', '--brief'])).find((b) => b.id !== r.bead.id);
  if (serving) refused(`reviewer_serving: ${r.name} is on newer round ${serving.id}`);
  const present = await detachedCheckout(r.repo, r.worktree);
  const terms = (await fleet()).filter((t: Terminal) => t.name === r.name);
  for (const t of terms) if (t.labels['orch'] !== owner || !inside(r.worktree, t.cwd)) refused(`${t.address} named ${r.name} is not this reviewer`, { error: 'reviewer_identity_mismatch' });
  const actions: string[] = [];
  const stopped = dryRun ? (executable('agent-browser') ? ['browser'] : []) : await closeBrowser(r.name);
  if (dryRun && stopped.length) actions.push(`stop browser for ${r.name}`);
  for (const t of terms) {
    if (dryRun) actions.push(`stop and remove terminal ${t.name} (${t.address})`);
    else await removeTerm(t);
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
  if (dryRun) actions.push(...await endScoped(scoped));
  else await finish(stopped, `review ${r.bead.id} closed: ${stopped.join(', ') || 'nothing to stop'}`);
  return { stopped, actions, closed };
}

const reviewArgument = { placeholder: 'review', brief: 'Review bead ID.', parse: String } as const;
const reviewPositionals = { kind: 'tuple', parameters: [reviewArgument] } as const;

export const routes = buildRouteMap({
  docs: { brief: 'Dispatch and manage reviewers.' },
  routes: {
    start: buildCommand({
      func: start,
      parameters: {
        flags: {
          task: stringFlag('Review the head of this task checkout instead of --target.', 'task'),
          target: stringFlag('Review a commit directly; requires --brief-file.', 'commit'),
          briefFile: stringFlag('Read the review brief from a file or stdin (-).', 'path|-'),
          base: stringFlag('Base ref for a standalone review.', 'ref'),
          kind: stringFlag('Choose the reviewer agent kind.', 'kind'),
          not: stringFlag('Exclude the author family (claude, gpt or gemini).', 'family'),
          model: stringFlag('Choose a model for the selected agent kind.', 'id'),
          visual: { kind: 'boolean', default: false, brief: 'Prefer a reviewer suited to visual work.' },
        },
      },
      docs: { brief: 'Start a review in a detached checkout.', ...usageLine(startUsage) },
    }),
    round: buildCommand({
      func: round,
      parameters: {
        positional: reviewPositionals,
        flags: {
          target: requiredFlag('Commit to review next.', 'commit'),
          repin: { kind: 'boolean', default: false, brief: 'Review the full range again after a rewrite.' },
          base: stringFlag('Override the saved base ref when repinning.', 'ref'),
        },
      },
      docs: { brief: 'Review a new commit in the same checkout.', ...usageLine('<review> --target <commit> [--repin [--base <ref>]]') },
    }),
    findings: buildCommand({
      func: findings,
      parameters: { positional: reviewPositionals, flags: { json: jsonFlag } },
      docs: { brief: 'Print the completed review findings.', ...usageLine('<review> [--json]') },
    }),
    close: buildCommand({
      func: close,
      parameters: { positional: reviewPositionals, flags: { json: jsonFlag } },
      docs: { brief: 'Close the review and remove its detached checkout.', ...usageLine('<review> [--json]') },
    }),
  },
});
