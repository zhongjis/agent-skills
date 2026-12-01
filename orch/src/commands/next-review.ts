import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bd } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, executable, run, sha256, stateDir, withLocks } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { isTerminalId } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import type { Report, ReviewFacts, ReviewFinding } from '../state/types.ts';
import { agent, available, caller, fleet, key, kindOf, maybeTerminal, metadata, object, repoOf, rows, sent, snapshot, str, task as agentTask } from './agent-data.ts';
import { inside } from './agent-resources.ts';
import { createBead, json, readBeads, show } from './intake-data.ts';
import type { IntakeBead } from './intake-data.ts';
import { generation, history, owningSession } from './next-data.ts';
import { currentTask } from './next-record.ts';
import { byCommentCreation } from './session-view.ts';

export type ReviewContext = { readonly epic: BeadId; readonly owner: TerminalId; readonly task: IntakeBead };
type Range = { readonly kind: 'full' | 'incremental'; readonly base: string };
export type ReviewRequest = {
  readonly gen: number; readonly round: number; readonly head: string; readonly range: Range;
  readonly worker: TerminalId; readonly visual?: boolean; readonly fallbackPr?: string; readonly reviewPr?: string;
};
type ReviewKey = Pick<ReviewRequest, 'gen' | 'round' | 'fallbackPr' | 'reviewPr'>;
type Model = 'claude' | 'gpt' | 'gemini';
type Launch = { readonly program: string; readonly family: Model } & (
  | { readonly kind: 'start' }
  | { readonly kind: 'send'; readonly terminal: TerminalId }
);
type Plan = ReviewKey & {
  readonly head: string; readonly range: Range; readonly from: string; readonly serial: number;
  readonly worktree: string; readonly reviewer: string; readonly launch: Launch;
};
type Status = {
  readonly bead: BeadId; readonly assignee: string; readonly serial: number; readonly fallbackPr?: string; readonly reviewPr?: string;
  readonly closed: boolean; readonly terminal?: TerminalId;
};
export type ReviewStatus = Status & (
  | { readonly kind: 'preparing' | 'running'; readonly facts: Extract<ReviewFacts, { status: 'running' }> }
  | { readonly kind: 'blocked'; readonly facts: Extract<ReviewFacts, { status: 'running' }>; readonly report: Report }
  | { readonly kind: 'done'; readonly facts: Extract<ReviewFacts, { status: 'done' }> }
);
export type ReviewHandoff = { readonly reap?: boolean } & (
  | { readonly kind: 'no-relay' }
  | { readonly kind: 'worker-send'; readonly op: string }
);

const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
const reviewOp = 'reconcile-review'; // The immutable review bead and generation are already part of the receipt.
const sha = /^[0-9a-f]{40}$/;
const pr = /^https:\/\/[^\s/?#]+\/[^\s/?#]+\/[^\s/?#]+\/pull\/[1-9]\d*\/?$/;
function hold(message: string): never { throw new CommandError(message, 2); }
function positive(n: unknown): n is number { return typeof n === 'number' && Number.isSafeInteger(n) && n > 0; }
function family(value: unknown): value is Model { return value === 'claude' || value === 'gpt' || value === 'gemini'; }
function reviewRef(ctx: ReviewContext, review: ReviewKey): string {
  return `orch-review:${ctx.task.id}:${review.gen}:${review.round}:${review.fallbackPr ?? (review.reviewPr ? `change:${review.reviewPr}` : 'local')}`;
}

function reviewPlan(ctx: ReviewContext, bead: IntakeBead): Plan {
  const plan = bead.metadata['orch_review'];
  if (!object(plan)) return hold(`missing review plan on ${bead.id}`);
  const { gen, round, serial, head, range, from, worktree, reviewer, launch, fallbackPr, reviewPr } = plan;
  if (!positive(gen) || !positive(round) || !positive(serial) || typeof head !== 'string' || !sha.test(head)
      || typeof from !== 'string' || !sha.test(from) || !object(range) || typeof range['base'] !== 'string'
      || (range['kind'] !== 'full' && range['kind'] !== 'incremental') || typeof worktree !== 'string'
      || typeof reviewer !== 'string' || !/^r-[a-z0-9][a-z0-9_-]{0,29}$/.test(reviewer) || !object(launch)
      || (launch['kind'] !== 'start' && launch['kind'] !== 'send') || typeof launch['program'] !== 'string'
      || !family(launch['family']) || (fallbackPr !== undefined && (typeof fallbackPr !== 'string' || !pr.test(fallbackPr)))
      || (reviewPr !== undefined && (typeof reviewPr !== 'string' || !pr.test(reviewPr) || fallbackPr !== undefined))) {
    return hold(`invalid review plan on ${bead.id}`);
  }
  const identity = { gen, round, ...(fallbackPr ? { fallbackPr } : {}), ...(reviewPr ? { reviewPr } : {}) };
  if (bead.ref !== reviewRef(ctx, identity) || bead.issueType !== 'task' || (bead.assignee && bead.assignee !== reviewer)
      || bead.parents.some((parent) => parent !== ctx.task.id)) return hold(`review identity mismatch on ${bead.id}`);
  const model = { program: launch['program'], family: launch['family'] };
  let delivery: Launch;
  if (launch['kind'] === 'start') delivery = { ...model, kind: 'start' };
  else if (isTerminalId(launch['terminal'])) delivery = { ...model, kind: 'send', terminal: launch['terminal'] };
  else return hold(`missing retained reviewer identity on ${bead.id}`);
  return { ...identity, serial, head, from, worktree, reviewer, range: { kind: range['kind'], base: range['base'] }, launch: delivery };
}

async function rounds(ctx: ReviewContext) {
  const beads = await readBeads(['list', '--all', '--limit', '0', '--metadata-field', `orch_review_task=${ctx.task.id}`]);
  const entries = beads.map((bead) => ({ bead, plan: reviewPlan(ctx, bead) }));
  if (new Set(beads.map(({ ref }) => ref)).size !== beads.length || new Set(entries.map(({ plan }) => plan.serial)).size !== beads.length) {
    return hold(`duplicate review rounds for ${ctx.task.id}`);
  }
  return entries.toSorted((a, b) => a.plan.serial - b.plan.serial);
}
type Round = Awaited<ReturnType<typeof rounds>>[number];

function findings(notes: string): readonly ReviewFinding[] {
  const section = /^#{0,6}\s*Findings:?\s*$/im.exec(notes);
  const body = (section ? notes.slice(section.index + section[0].length).split(/^#{1,6}\s/m)[0] ?? '' : notes).trim();
  if (!body || /^(?:[-*]\s+)?(?:none|no findings)[.!]?$/i.test(body)) return [];
  return body.split(/\n(?=(?:[-*]|\d+[.)])\s)/).map((evidence, i) => ({ id: `finding-${i + 1}`, evidence }));
}

async function readStatus(ctx: ReviewContext, { bead, plan }: Round): Promise<ReviewStatus> {
  const t = await agentTask(bead.id);
  const events = await history(bead.id);
  const receipt = key(t, plan.launch.kind, plan.reviewer, [reviewOp]);
  const binding = events.findLast(({ name, comment, fields }) => comment.author === `o-${ctx.owner}` && fields.get('receipt') === receipt &&
    fields.get('agent') === plan.reviewer && (plan.launch.kind === 'start' ? name === 'dispatched' && fields.get('result') === 'working'
      : (name === 're-instructed' || name === 're-instruction-completed') && sent(t, receipt)));
  const target = binding?.fields.get('terminal');
  const state = { bead: bead.id, assignee: plan.reviewer, serial: plan.serial, closed: t.status === 'closed',
    ...(plan.fallbackPr ? { fallbackPr: plan.fallbackPr } : {}), ...(plan.reviewPr ? { reviewPr: plan.reviewPr } : {}), ...(isTerminalId(target) ? { terminal: target } : {}) };
  const facts = { gen: plan.gen, round: plan.round, head: plan.head, base: plan.from, status: 'running' as const };
  if (!binding || !state.terminal || t.assignee !== plan.reviewer) return { ...state, kind: 'preparing', facts };
  const result = events.findLast(({ name, comment, fields }) => name === 'report' &&
    comment.author === t.assignee && fields.get('head') === plan.head && (fields.get('gen') ?? String(plan.gen)) === String(plan.gen)
    && ['done', 'blocked'].includes(fields.get('kind') ?? ''));
  if (!result) return { ...state, kind: 'running', facts };
  const report = { id: result.comment.id, gen: plan.gen, head: plan.head, actor: t.assignee, body: result.body };
  if (result.fields.get('kind') === 'blocked') return { ...state, kind: 'blocked', facts, report: { ...report, kind: 'blocked' } };
  const [raw] = rows(await bd(['show', '--json', '--', bead.id]));
  if (raw?.['id'] !== bead.id) return hold(`review notes not returned for ${bead.id}`);
  return { ...state, kind: 'done', facts: { ...facts, status: 'done', report: { ...report, kind: 'done' },
    assignee: t.assignee, findings: findings(str(raw['notes'])) } };
}

export async function listReviews(ctx: ReviewContext): Promise<readonly ReviewStatus[]> {
  return Promise.all((await rounds(ctx)).map((round) => readStatus(ctx, round)));
}

async function checkoutHead(worktree: string): Promise<string> {
  return (await git(['--no-replace-objects', 'rev-parse', '--verify', 'HEAD^{commit}'], { cwd: worktree })).trim();
}

async function fetchReviewHead(worktree: string, head: string, url: string): Promise<void> {
  const number = /\/pull\/(\d+)\/?$/.exec(url)?.[1];
  if (!number) return hold('invalid PR review reference');
  try { await git(['--no-replace-objects', 'cat-file', '-e', `${head}^{commit}`], { cwd: worktree }); }
  catch (error) {
    if (!(error instanceof CommandError)) throw error;
    await git(['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', `refs/pull/${number}/head`], { cwd: worktree });
    await git(['--no-replace-objects', 'cat-file', '-e', `${head}^{commit}`], { cwd: worktree });
  }
}

async function scratchPath(ctx: ReviewContext, review: ReviewKey): Promise<string> {
  const root = join(stateDir(), 'review-worktrees');
  await mkdir(root, { recursive: true, mode: 0o700 });
  return join(await realpath(root), sha256(reviewRef(ctx, review)));
}

async function verifyScratch(source: string, worktree: string): Promise<void> {
  const options = { cwd: worktree };
  if (await realpath(worktree) !== worktree || await repoOf(worktree) !== await repoOf(source)
      || (await git(['rev-parse', '--show-toplevel'], options)).trim() !== worktree
      || (await git(['rev-parse', '--abbrev-ref', 'HEAD'], options)).trim() !== 'HEAD') {
    return hold(`not a detached review worktree: ${worktree}`);
  }
}

async function removeScratch(source: string, worktree: string): Promise<void> {
  if ((await fleet()).some(({ cwd }) => inside(worktree, cwd))) return hold(`review checkout is still in use: ${worktree}`);
  // Git worktree remove also discards ignored files unless we check them separately.
  if (await git(['status', '--porcelain', '-z', '--untracked-files=all', '--ignored'], { cwd: worktree })) {
    return hold(`review checkout contains changes or untracked files: ${worktree}`);
  }
  await git(['worktree', 'remove', '--', worktree], { cwd: source });
}

async function reviewRange(req: ReviewRequest, task: IntakeBead, source: string): Promise<Range> {
  if (!req.range.base || req.range.base.startsWith('-')) return hold('review base must name a commit');
  if (req.range.kind === 'full') return req.range;
  const prior = (await git(['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${req.range.base}^{commit}`], { cwd: source })).trim();
  try {
    await git(['--no-replace-objects', 'merge-base', '--is-ancestor', prior, req.head], { cwd: source });
    return { kind: 'incremental', base: prior };
  } catch (error) {
    if (!(error instanceof CommandError) || error.code !== 1) throw error;
    const base = str(task.metadata['base']);
    if (!base) return hold(`full review requires the task base on ${task.id}`);
    return { kind: 'full', base: /@([a-f0-9]{40})$/.exec(base)?.[1] ?? base };
  }
}

async function scopeReview(req: Pick<ReviewRequest, 'head' | 'range'>, worktree: string, out: string) {
  const helper = process.env['ORCH_REVIEW_DIFF'] ?? 'review-diff.sh';
  const { range, head } = req;
  if (range.base.startsWith('-') || !range.base) return hold('review base must name a commit');
  const scope = json(await run(helper, [worktree, range.kind === 'full' ? '--base' : '--last-reviewed', range.base,
    '--head', head, '--out', out], { signal: AbortSignal.timeout(30_000), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' } }), 'review-diff');
  if (!object(scope) || scope['head'] !== head || scope['mode'] !== range.kind || typeof scope['from'] !== 'string'
      || !sha.test(scope['from']) || scope['range'] !== `${scope['from']}..${head}` || !object(scope['size'])
      || !['low', 'high'].includes(str(scope['size']['level']))) return hold('invalid review range from review-diff');
  return { from: scope['from'], size: scope['size'] };
}

async function terminalFamily(id: TerminalId): Promise<Model> {
  const value = (await run(process.execPath, [cli, 'model-family', id])).trim();
  if (!family(value)) return hold(`unknown model family for ${id}`);
  return value;
}

async function workerFamily(ctx: ReviewContext, workerId: TerminalId, worktree: string): Promise<Model> {
  const worker = await snapshot(workerId);
  if (worker.labels['orch'] !== ctx.owner || worker.name !== ctx.task.assignee || await realpath(worker.cwd) !== worktree) {
    return hold('worker terminal does not belong to the task');
  }
  if (worker.state === 'live' && worker.status === 'working') return hold('worker must yield before review');
  return terminalFamily(worker.address);
}

async function chooseLaunch(ctx: ReviewContext, input: { readonly excluded: Model; readonly reviewer: string;
  readonly worktree: string; readonly visual: boolean }, prior: Round | undefined): Promise<Launch> {
  const { excluded, reviewer, worktree, visual } = input;
  const terminal = await maybeTerminal(reviewer);
  if (terminal) {
    const status = prior && await readStatus(ctx, prior);
    if (!status?.closed || status.terminal !== terminal.address || terminal.labels['orch'] !== ctx.owner
        || await realpath(terminal.cwd) !== worktree) return hold(`reviewer ${reviewer} is not bound to a closed round for ${ctx.task.id}`);
    if (terminal.status === 'working' || terminal.state === 'finished' && kindOf(terminal) === 'codex') {
      return hold(`reviewer ${reviewer} is not reusable; wait or reap the closed round`);
    }
    const model = await terminalFamily(terminal.address);
    if (model === excluded) return hold(`reviewer ${reviewer} matches the worker family; reap the closed round before choosing another`);
    return { kind: 'send', program: kindOf(terminal), family: model, terminal: terminal.address };
  }
  const helper = process.env['ORCH_REVIEWERS'] ?? 'reviewers.sh';
  const options = await run(helper, ['--not', excluded, ...(visual ? ['--visual'] : []), '--refresh']);
  for (const option of options.trim().split('\n')) {
    const [program, model] = option.split(/\s+/);
    if (program && family(model) && model !== excluded && executable(program)) return { kind: 'start', program, family: model };
  }
  return hold(`no installed reviewer with a known model family different from ${excluded}`);
}

async function inReviewSession<T>(ctx: ReviewContext, action: (task: IntakeBead) => Promise<T>): Promise<T> {
  if (await caller() !== ctx.owner) return hold('review caller does not own the session');
  const source = str(ctx.task.metadata['worktree']);
  if (!source) return hold(`missing review worktree on ${ctx.task.id}`);
  return withLocks({ group: { kind: 'epic', id: ctx.epic }, repo: await repoOf(source) }, async () => {
    const session = await owningSession(ctx.owner);
    if (session?.epic.id !== ctx.epic) return hold('review session is no longer active');
    const current = await currentTask(session, { bead: ctx.task, events: [], fifo: '' });
    if (current.bead.metadata['worktree'] !== source) return hold(`review worktree changed on ${ctx.task.id}`);
    return action(current.bead);
  });
}

async function prepare(ctx: ReviewContext, req: ReviewRequest): Promise<Round> {
  return inReviewSession(ctx, async (task) => {
    if (!positive(req.round) || req.gen !== generation(task) || task.status !== 'in_progress' || !/^w-/.test(task.assignee)
        || (req.fallbackPr !== undefined && !pr.test(req.fallbackPr)) || (req.reviewPr !== undefined && (!pr.test(req.reviewPr) || req.fallbackPr !== undefined))) return hold(`invalid review request for ${task.id}`);
    const path = str(task.metadata['worktree']);
    if (!path) return hold(`missing review worktree on ${task.id}`);
    const source = await realpath(path);
    const url = req.reviewPr ?? req.fallbackPr;
    if (!sha.test(req.head)) return hold('invalid pinned review head');
    const entries = await rounds(ctx);
    const ref = reviewRef(ctx, req);
    let round = entries.find(({ bead }) => bead.ref === ref);
    const prior = entries.filter(({ bead }) => bead.ref !== ref).at(-1);
    if (round && (round.plan.head !== req.head || round.plan.range.kind !== req.range.kind
        || round.plan.range.base !== req.range.base)) return hold(`review inputs changed for ${round.bead.id}`);
    if (round?.bead.status === 'closed') return round;
    if (prior && prior.bead.status !== 'closed') return hold(`close review ${prior.bead.id} before starting another round`);
    if (!round) {
      const matchesSource = await checkoutHead(source) === req.head;
      if (!matchesSource && !url) return hold(`review head ${req.head} does not match HEAD in ${source}`);
      if (url) await fetchReviewHead(source, req.head, url);
      const range = await reviewRange(req, task, source);
      const worktree = matchesSource ? source : await scratchPath(ctx, req);
      const reviewer = agent(matchesSource ? `r-${task.assignee.slice(2)}` : `r-review-${sha256(ref).slice(0, 20)}`);
      await available(ctx.owner, reviewer);
      const excluded = await workerFamily(ctx, req.worker, source);
      const previous = entries.findLast((entry) => entry.plan.reviewer === reviewer);
      const launch = await chooseLaunch(ctx, { excluded, reviewer, worktree, visual: req.visual ?? false }, previous);
      const dir = await mkdtemp(join(tmpdir(), 'orch-review-'));
      let removeOnFailure = false;
      try {
        if (!matchesSource) {
          if (!existsSync(worktree)) await git(['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', '--', worktree, req.head], { cwd: source });
          await verifyScratch(source, worktree);
          if (await checkoutHead(worktree) !== req.head) return hold(`scratch checkout does not match pinned review head ${req.head}`);
          removeOnFailure = true;
        }
        const { from, size } = await scopeReview({ head: req.head, range }, worktree, dir);
        const serial = Math.max(prior?.plan.serial ?? 0, Number(task.metadata['review_round'] ?? 0)) + 1;
        if (!positive(serial)) return hold(`invalid review_round on ${task.id}`);
        const { gen, round: logical, head, fallbackPr, reviewPr } = req;
        const plan: Plan = { gen, round: logical, serial, head, from, range: req.range, reviewer, worktree, launch, ...(fallbackPr ? { fallbackPr } : {}), ...(reviewPr ? { reviewPr } : {}) };
        const design = join(dir, 'design');
        const args = [worktree, range.kind === 'full' ? '--base' : '--last-reviewed', from, '--head', head];
        await writeFile(design, [
          `Review ${task.id} (${task.ref || 'task bead is the authority'}), author ${task.assignee}.`,
          `Mode: ${fallbackPr ? `fallback for ${fallbackPr}` : reviewPr ? `change for ${reviewPr}` : 'local'}; ${range.kind}; size: ${JSON.stringify(size)}.`,
          `Pinned range: ${from}..${head}. Run review-diff.sh with argv ${JSON.stringify(args)}.`,
          'Load $skill:axis-review. Read the task definition and acceptance criteria. For visual work, read the worker screenshot index.',
          'Review only: no edits, commits or remote comments. Record findings under Findings in this bead’s notes; tag pre-existing issues fix-here, widen, or ticket.',
          `Report done at ${head} (blocked only if the review cannot proceed), then yield.`,
        ].join('\n'), { mode: 0o600 });
        // Preserve the deterministic checkout once creation may have persisted its path on a bead.
        removeOnFailure = false;
        const bead = await createBead(['--title', `Review ${task.id} round ${serial}`, '--external-ref', ref,
          '--design-file', design, '--actor', `o-${ctx.owner}`, '--metadata', JSON.stringify({ orch_review_task: task.id,
            orch_review: plan, gen, worktree, reviewer: launch.program, model: launch.family })], `Review ${task.id}`);
        round = { bead: await show(bead), plan };
      } finally {
        await rm(dir, { recursive: true, force: true });
        if (removeOnFailure) await removeScratch(source, worktree);
      }
    }
    const { bead, plan } = round;
    if (plan.worktree !== source && (!url || plan.worktree !== await scratchPath(ctx, req))) return hold(`invalid checkout for review ${bead.id}`);
    if (bead.status === 'open' && !bead.assignee) await bd(['update', bead.id, '--claim', '--actor', plan.reviewer]);
    else if (bead.status !== 'in_progress' || bead.assignee !== plan.reviewer) return hold(`review ${bead.id} is not assigned to ${plan.reviewer}`);
    if (!bead.parents.includes(task.id)) await bd(['dep', 'add', bead.id, task.id, '--type', 'parent-child', '--actor', `o-${ctx.owner}`]);
    if (Number(task.metadata['review_round'] ?? 0) < plan.serial) {
      await metadata(task.id, ['--actor', `o-${ctx.owner}`, '--set-metadata', `review_round=${plan.serial}`]);
    }
    return round;
  });
}

export async function reconcileReview(ctx: ReviewContext, req: ReviewRequest): Promise<ReviewStatus> {
  const round = await prepare(ctx, req);
  const { bead, plan } = round;
  const status = await readStatus(ctx, round);
  if (status.kind !== 'preparing' || status.closed) return status;
  // Start/send take the epic/repo locks themselves; never call them from prepare's lock.
  if (await checkoutHead(plan.worktree) !== plan.head) return hold(`review head ${plan.head} does not match HEAD in ${plan.worktree}`);
  const source = await realpath(str(ctx.task.metadata['worktree']));
  if (source !== plan.worktree) await verifyScratch(source, plan.worktree);
  const excluded = await workerFamily(ctx, req.worker, source);
  if (plan.launch.family === excluded) return hold('planned reviewer matches the worker family');
  if (plan.launch.kind === 'start') {
    await run(process.execPath, [cli, 'start', plan.reviewer, plan.worktree, bead.id, '--kind', plan.launch.program, '--op', reviewOp]);
  } else {
    const terminal = await snapshot(plan.reviewer);
    const receipt = key(await agentTask(bead.id), 'send', plan.reviewer, [reviewOp]);
    if ((terminal.address !== plan.launch.terminal && terminal.labels['orch.receipt'] !== receipt) || terminal.labels['orch'] !== ctx.owner) {
      return hold('retained reviewer identity changed before delivery');
    }
    if (await terminalFamily(terminal.address) !== plan.launch.family) return hold('reviewer family changed before delivery');
    await run(process.execPath, [cli, 'send', plan.reviewer, bead.id, '--worktree', plan.worktree, '--last-reviewed', plan.from,
      '--text-file', '-', '--op', reviewOp], { input: `Review bead ${bead.id}: follow its current design for the pinned ${plan.from}..${plan.head} range.` });
  }
  return readStatus(ctx, round);
}

export async function finishReview(ctx: ReviewContext, status: ReviewStatus, handoff: ReviewHandoff): Promise<void> {
  if (status.kind !== 'done') return hold(`review ${status.bead} is not complete`);
  const close = () => bd(['close', status.bead, '--actor', status.assignee]);
  const validate = async (task: IntakeBead) => {
    const entry = (await rounds(ctx)).find(({ bead }) => bead.id === status.bead);
    if (!entry) return hold(`unknown review ${status.bead}`);
    const latest = await readStatus(ctx, entry);
    if (latest.kind !== 'done' || latest.assignee !== status.assignee || latest.facts.report.id !== status.facts.report.id
        || latest.facts.gen !== generation(task) || JSON.stringify(latest.facts.findings) !== JSON.stringify(status.facts.findings)) {
      return hold(`review ${status.bead} changed before handoff`);
    }
    if (!latest.closed && handoff.kind === 'worker-send') {
      const target = await agentTask(task.id);
      const receipt = key(target, 'send', target.assignee, [handoff.op]);
      const reviewed = (await history(status.bead)).find(({ comment }) => comment.id === latest.facts.report.id);
      const relay = (await history(task.id)).find(({ name, comment, fields }) => name === 're-instructed'
        && comment.author === `o-${ctx.owner}` && fields.get('receipt') === receipt && fields.get('agent') === target.assignee);
      if (!sent(target, receipt) || !reviewed || !relay || byCommentCreation(relay.comment, reviewed.comment) < 0) {
        return hold(`worker handoff receipt is not complete for review ${status.bead}`);
      }
    }
    return { latest, plan: entry.plan };
  };
  const scratch = await inReviewSession(ctx, async (task) => {
    const { latest, plan } = await validate(task);
    if (latest.closed) return;
    const source = await realpath(str(task.metadata['worktree']));
    if (plan.worktree !== source) {
      if ((!plan.reviewPr && !plan.fallbackPr) || plan.worktree !== await scratchPath(ctx, plan)) {
        return hold(`invalid checkout for review ${status.bead}`);
      }
      return { worktree: plan.worktree, source, head: plan.head };
    }
    await close();
  });
  if ((scratch || handoff.reap) && !(await history(status.bead)).some(({ name, comment }) => name === 'reaped' && comment.author === `o-${ctx.owner}`)) {
    await run(process.execPath, [cli, 'reap', '--reviewer', status.assignee, '--bead', status.bead]);
  }
  if (scratch) {
    await inReviewSession(ctx, async (task) => {
      const { latest } = await validate(task);
      if (latest.closed) return;
      if (existsSync(scratch.worktree)) {
        await verifyScratch(scratch.source, scratch.worktree);
        if (await checkoutHead(scratch.worktree) !== scratch.head) return hold(`review checkout HEAD changed: ${scratch.worktree}`);
        await removeScratch(scratch.source, scratch.worktree);
      }
      await close();
    });
  }
}
