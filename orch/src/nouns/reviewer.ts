import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bd, comments, type BeadId } from '../adapters/bd.ts';
import { CommandError, executable, run, withLocks } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { hc, isTerminalId, type TerminalId } from '../adapters/hc.ts';
import { fleet, kindOf, maybeTerminal, object, snapshot, str } from '../commands/agent-data.ts';
import { closeBrowser, inside, removeTerm } from '../commands/agent-resources.ts';
import { createBead, field, json, readBeads, show, type IntakeBead } from '../commands/intake-data.ts';
import { eventField } from '../commands/session-fence.ts';
import { exit, readInput, requireOrchestrator, uncertain, usage } from './common.ts';
import {
  agyActive, beadId, bootstrap, confirm, familyOf, familyOfModel, isFamily, isKind, launch, launchGuards, parse, record, refused, requireAgyExclusive, resumeOf, slot, stamp,
  switchModel, AgentNotInstalled, type Family, type Launch, type Terminal,
} from './agents.ts';
import { prepareDirenv, sourceCheckout, worktreeRoot } from './worker.ts';

// orch reviewer start|round|findings|close (docs/specs/orch-cli.md). Review beads are parentless with
// `session=<caller>`; the reviewer works in its own detached checkout pinned at the reviewed head.

const sha = /^[0-9a-f]{40}$/;
const fixedFamily: Readonly<Record<string, Family>> = { claude: 'claude', codex: 'gpt', agy: 'gemini' };

async function commit(cwd: string, ref: string): Promise<string> {
  if (!ref || ref.startsWith('-')) usage(`not a commit: ${ref}`);
  try { return (await git(['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd })).trim(); }
  catch (error) { if (error instanceof CommandError) refused(`not a commit: ${ref}`); throw error; }
}

/** orch regenerates the pinned-range and report-footer lines each round; stored briefs never carry them. */
const withoutGenerated = (text: string): string => text.split('\n').filter((line) => !/^(Pinned range: |Report done at )/.test(line)).join('\n').replace(/\n{3,}/g, '\n\n').trim();

type Review = {
  readonly bead: IntakeBead; readonly name: string; readonly head: string; readonly from: string; readonly round: number;
  readonly worktree: string; readonly repo: string; readonly task: string; readonly brief: string;
};

/** A review bead of this caller: parentless, `session=<owner>`, pinned head, own worktree. */
async function review(id: BeadId, owner?: TerminalId): Promise<Review> {
  const bead = await show(id);
  const m = bead.metadata;
  const head = field(m, 'review_head'), from = field(m, 'review_from'), worktree = field(m, 'worktree'), repo = field(m, 'repo');
  const name = /^r-/.test(bead.assignee) ? bead.assignee : field(m, 'review_agent');
  if (!head || !sha.test(head) || !worktree || !repo || !/^r-/.test(name)) refused(`${id} is not a review bead`);
  if (owner && m['session'] !== owner) refused(`review ${id} belongs to session ${String(m['session'])}`);
  return { bead, name, head, from, worktree, repo, round: Number(m['round'] ?? 1), task: field(m, 'review_task'), brief: withoutGenerated(field(m, 'review_brief') || bead.design) };
}

/** The checkout must be a detached worktree of the repo that no task records: never a worker's checkout or branch. */
async function detachedCheckout(repo: string, path: string): Promise<boolean> {
  const entries = (await git(['worktree', 'list', '--porcelain', '-z'], { cwd: repo })).split('\0\0').map((entry) => entry.split('\0'));
  const canonical = await realpath(path).catch(() => path);
  const entry = entries.find(([line]) => line === `worktree ${path}` || line === `worktree ${canonical}`);
  if (!entry) return false;
  if (!entry.includes('detached') || entry.some((line) => line.startsWith('branch '))) refused(`shared_checkout: ${path} is on a branch, not a detached review checkout`);
  const recorded = await Promise.all([...new Set([path, canonical])].map((value) => readBeads(['list', '--all', '--limit', '0', '--brief', '--metadata-field', `worktree=${value}`])));
  const owners = recorded.flat().filter((b) => !b.metadata['review_head']);
  if (owners.length) refused(`shared_checkout: ${path} is the worktree of ${owners.map((b) => b.id).join(', ')}`);
  return true;
}

async function reviewers(excluded: Family, visual: boolean): Promise<readonly { readonly kind: string; readonly family: string }[]> {
  const helper = process.env['ORCH_REVIEWERS'] ?? 'reviewers.sh';
  const lines = await run(helper, ['--not', excluded, ...(visual ? ['--visual'] : []), '--refresh']);
  return lines.trim().split('\n').flatMap((line) => {
    const [kind, family] = line.trim().split(/\s+/);
    return kind && family ? [{ kind, family }] : [];
  });
}

/** Picks the kind: an explicit `--kind`, else the first chain entry whose family differs from the author's. */
async function pick(input: { readonly kind?: string; readonly model?: string; readonly excluded: Family; readonly visual: boolean }): Promise<{ readonly kind: string; readonly family: Family; readonly model?: string }> {
  const { excluded, model } = input;
  const choose = (kind: string): { readonly kind: string; readonly family: Family; readonly model?: string } | undefined => {
    const fixed = fixedFamily[kind];
    if (fixed) return fixed === excluded ? undefined : { kind, family: fixed };
    // An `any` kind is eligible only with an explicit model of another family.
    return model && familyOfModel(model) !== excluded ? { kind, family: familyOfModel(model), model } : undefined;
  };
  if (input.kind !== undefined) {
    if (!isKind(input.kind)) usage(`unknown agent kind ${input.kind}`);
    if (model && fixedFamily[input.kind]) usage(`--model applies only to an any-family kind (pi, copilot)`);
    await requireAgyExclusive(input.kind);
    return choose(input.kind) ?? refused(model || fixedFamily[input.kind]
      ? `same_family: ${input.kind}${model ? ` with ${model}` : ''} is the author's family ${excluded}`
      : `${input.kind} runs any family: pass --model <id> of a family other than ${excluded}`);
  }
  for (const option of await reviewers(input.excluded, input.visual)) {
    if (option.kind === 'agy' && await agyActive()) continue;
    const chosen = executable(option.kind) ? choose(option.kind) : undefined;
    if (chosen) return chosen;
  }
  return refused(`no installed reviewer kind with a family other than ${excluded}; a same-family review is the user's decision`);
}

async function nextName(owner: TerminalId, slot: { readonly kind: string; readonly stem: string; readonly root: string }): Promise<string> {
  const { kind, stem, root } = slot;
  const used = new Set([
    ...(await readBeads(['list', '--all', '--limit', '0', '--brief', '--metadata-field', `session=${owner}`])).map((b) => b.assignee || field(b.metadata, 'review_agent')),
    ...(await fleet()).map((t) => t.name),
  ]);
  for (let n = 1; n < 1000; n++) {
    const prefix = `r-${kind}-`, suffix = `-${n}`;
    const name = `${prefix}${stem.slice(0, 32 - prefix.length - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!used.has(name) && !existsSync(join(root, name))) return name;
  }
  return refused('no free reviewer name');
}

/** Interrupts an any-kind reviewer on its default model, switches it, and resends its first prompt. */
async function retarget(address: TerminalId, l: Launch, input: { readonly model: string; readonly prompt: string }): Promise<void> {
  const launched = str((await snapshot(address)).labels['model']);
  if (launched === input.model || launched.endsWith(`/${input.model}`)) return;
  await hc(['interrupt', address]);
  await switchModel(await snapshot(address), input.model);
  const before = await snapshot(address);
  await hc(['send', address, input.prompt]);
  if (await confirm(address, l, before.turn) !== 'working') uncertain(`${l.name} switched to ${input.model} but did not restart its review`);
}

async function confirmReviewLaunch(address: TerminalId, l: Launch) {
  try { return await confirm(address, l); }
  catch (error) {
    if (error instanceof AgentNotInstalled) {
      await bd(['update', l.bead, '--status', 'closed', '--assignee', '', '--if-status', 'in_progress', '--if-assignee', l.name, '--actor', l.name]);
    }
    throw error;
  }
}

async function launchReviewer(r: { readonly name: string; readonly worktree: string; readonly kind: string; readonly bead: BeadId; readonly design: string; readonly model?: string }, owner: TerminalId): Promise<{ readonly address: TerminalId; readonly prompt: string }> {
  const l: Launch = { name: r.name, cwd: r.worktree, kind: r.kind, bead: r.bead };
  await launchGuards(l, owner);
  const prompt = bootstrap(`Load the orchestrate-worker skill, run bd prime, run bd show ${r.bead}, and review per its design. Read its latest event=re-instructed comment with agent=${r.name} in bd comments ${r.bead}, if any. Later instructions arrive as new messages; never poll the bead for them.`, r.design, l);
  const address = await launch(l, owner, prompt);
  const result = await confirmReviewLaunch(address, l);
  await record(r.bead, owner, `event=dispatched agent=${r.name} terminal=${address} worktree=${r.worktree} kind=${r.kind} result=${result}`);
  if (result !== 'working') uncertain(`reviewer ${r.name} launched as ${address} but its first turn is ${result}; read it with orch agent ${r.name} read`);
  if (r.model) await retarget(address, l, { model: r.model, prompt });
  await stamp(address, 'dispatched');
  return { address, prompt };
}

const rangeLine = (range: string, worktree: string, size: unknown) => `Pinned range: ${range} in ${worktree}; size ${JSON.stringify(size)}.`;

function taskBrief(task: IntakeBead): string {
  return [
    `Review ${task.id} (${task.ref || 'the task bead is the authority'}), author ${task.assignee}. Read the task definition and acceptance criteria with bd show ${task.id} --json | jq '.[0] | {title, description, acceptance_criteria, design}' (never the human bd show, which dumps every comment).`,
    'Load $skill:axis-review. Review only: no edits, commits or remote comments. Record findings under Findings in this bead’s notes; tag pre-existing issues fix-here, widen, or ticket.',
  ].join('\n');
}

/** Creates a review bead with its design passed by file, never as a long argument. */
async function createReview(input: { readonly title: string; readonly design: string; readonly owner: TerminalId; readonly metadata: object }): Promise<BeadId> {
  const dir = await mkdtemp(join(tmpdir(), 'orch-review-'));
  try {
    const file = join(dir, 'design');
    await writeFile(file, input.design, { mode: 0o600 });
    return await createBead(['--title', input.title, '--design-file', file, '--actor', `o-${input.owner}`, '--metadata', JSON.stringify(input.metadata)], input.title);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const footer = (head: string) => `Report done at ${head} with orch worker report --kind done --head ${head} (blocked only if the review cannot proceed), then end your turn.`;

async function start(args: readonly string[]): Promise<void> {
  const { values: v } = parse(args, { task: { type: 'string' }, target: { type: 'string' }, 'brief-file': { type: 'string' }, kind: { type: 'string' },
    not: { type: 'string' }, visual: { type: 'boolean' }, model: { type: 'string' } });
  const shape = 'usage: orch reviewer start (--task <task> | --target <commit> --brief-file <b.md>) [--kind <kind>] [--not <family>] [--model <id>] [--visual]';
  if ((v.task === undefined) === (v.target === undefined) || (v.target !== undefined && !v['brief-file'])) usage(shape);
  if (v.not !== undefined && !isFamily(v.not)) usage('--not takes claude, gpt or gemini');
  const owner = await requireOrchestrator();
  const brief = v['brief-file'] ? (await readInput(v['brief-file'])).trim() : '';
  const task = v.task === undefined ? undefined : await show(beadId(v.task));
  const source = task ? field(task.metadata, 'worktree') || refused(`${task.id} records no worktree`) : process.cwd();
  const repo = await sourceCheckout(source);
  const head = await commit(source, task ? 'HEAD' : v.target ?? '');
  let excluded = v.not;
  if (!excluded && task) {
    const author = await maybeTerminal(task.assignee);
    excluded = author && author.labels['orch'] === owner ? await familyOf(author) : undefined;
  } else if (!excluded) excluded = await familyOf(await snapshot(owner));
  if (!isFamily(excluded)) refused('cannot read the author family; pass --not <family>');
  await slot(owner);
  const chosen = await pick({ ...(v.kind === undefined ? {} : { kind: v.kind }), ...(v.model === undefined ? {} : { model: v.model }), excluded, visual: Boolean(v.visual) });
  const provisionAndLaunch = async () => {
    if (chosen.kind === 'agy') await requireAgyExclusive('agy');
    const root = await worktreeRoot(repo);
    const stem = (task ? field(task.metadata, 'key') || task.assignee.replace(/^w-/, '') : owner).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+/, '') || 'review';
    const name = await nextName(owner, { kind: chosen.kind, stem, root });
    const worktree = join(root, name);
    await git(['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', '--', worktree, head], { cwd: repo });
    try {
      await detachedCheckout(repo, worktree);
      await prepareDirenv(repo, worktree);
    } catch (error) {
      await git(['worktree', 'remove', '--force', '--', worktree], { cwd: repo }).catch(() => undefined);
      throw error;
    }
    let from = '', size: unknown = undefined, body = withoutGenerated(brief);
    if (task) {
      const base = field(task.metadata, 'base').replace(/@[0-9a-f]{40}$/, '') || refused(`${task.id} records no base`);
      const out = await mkdtemp(join(tmpdir(), 'orch-review-'));
      try {
        const scope = json(await run(process.env['ORCH_REVIEW_DIFF'] ?? 'review-diff.sh', [worktree, '--base', base, '--head', head, '--out', out]), 'review-diff');
        if (!object(scope) || typeof scope['from'] !== 'string' || !sha.test(scope['from']) || !object(scope['size'])) refused('review-diff returned no range');
        from = scope['from'];
        size = scope['size'];
        body = [taskBrief(task), body].filter(Boolean).join('\n\n');
      } finally { await rm(out, { recursive: true, force: true }); }
    }
    const design = [body, task ? rangeLine(`${from}..${head}`, worktree, size) : '', footer(head)].filter(Boolean).join('\n\n');
    const bead = await createReview({ title: `Review ${task?.id ?? head.slice(0, 12)} round 1`, design, owner, metadata: {
      session: owner, review_head: head, review_from: from, round: 1, review_base: from, worktree, repo, reviewer: chosen.kind, model: chosen.family, review_agent: name,
      review_brief: body, ...(task ? { review_task: task.id } : {}), ...(chosen.model ? { model_id: chosen.model } : {}) } });
    await bd(['update', bead, '--claim', '--actor', name]);
    if (task) await bd(['update', task.id, '--actor', `o-${owner}`, '--set-metadata', `review_round=${Number(task.metadata['review_round'] ?? 0) + 1}`]);
    const { address } = await launchReviewer({ name, worktree, kind: chosen.kind, bead, design, ...(chosen.model ? { model: chosen.model } : {}) }, owner);
    console.log(JSON.stringify({ review: bead, name, address, worktree, head, kind: chosen.kind, family: chosen.family }));
  };
  if (chosen.kind === 'agy') await withLocks({ exclusive: 'agy' }, provisionAndLaunch);
  else await provisionAndLaunch();
}

const roundPointer = (bead: BeadId, name: string) => `Review bead ${bead} is your current bead for all reads, notes and reports; ignore any older ORCH_BEAD. Read its design with bd show ${bead}, then read the latest event=re-instructed comment with agent=${name} in bd comments ${bead}. Follow it, report on that bead, then end your turn; never hc send to the orchestrator.`;

async function round(args: readonly string[]): Promise<void> {
  const { values, positionals } = parse(args, { target: { type: 'string' }, repin: { type: 'boolean' } }, 1);
  if (!positionals[0] || !values.target) usage('usage: orch reviewer round <review> --target <commit> [--repin]');
  const owner = await requireOrchestrator();
  const prev = await review(beadId(positionals[0]), owner);
  if (!await detachedCheckout(prev.repo, prev.worktree)) refused(`review checkout ${prev.worktree} is gone; start a new review`);
  const head = await commit(prev.worktree, values.target);
  let rewritten = false;
  try { await git(['--no-replace-objects', 'merge-base', '--is-ancestor', prev.head, head], { cwd: prev.worktree }); }
  catch (error) {
    if (!(error instanceof CommandError && error.code === 1)) throw error;
    if (!values.repin) refused(`not_ancestor: ${prev.head} is not an ancestor of ${head}; if the branch was rebased, rerun with --repin to review the full range`);
    rewritten = true;
  }
  // A rewritten branch re-pins the full base..head range; the round number (the cap) continues.
  const base = rewritten ? (await git(['--no-replace-objects', 'merge-base', field(prev.bead.metadata, 'review_base') || (prev.round === 1 ? prev.from : '') || refused(`${prev.bead.id} records no review base; start a new review`), head], { cwd: prev.worktree })).trim() : prev.head;
  const term = await maybeTerminal(prev.name);
  if (term && (term.labels['orch'] !== owner || !inside(prev.worktree, term.cwd))) refused(`${prev.name} belongs to another session or checkout`);
  if (term?.state === 'live' && term.status === 'working') refused(`${prev.name} is still working on ${prev.bead.id}`);
  if (term?.state === 'live' && (term.status === 'blocked' || term.status === 'error')) refused(`blocked: ${prev.name} is ${term.status} on a dialog`);
  await slot(owner);
  if (prev.bead.status !== 'closed') await bd(['close', prev.bead.id, '--actor', prev.name]);
  const n = prev.round + 1;
  const lead = rewritten
    ? `Review round ${n}: the branch was rewritten since ${prev.head}. Review the full range again and compare with git range-diff ${prev.head}...${head}.`
    : `Incremental review round ${n}: review only ${base}..${head}; earlier rounds covered up to ${prev.head}.`;
  const design = [lead, prev.brief, `Pinned range: ${base}..${head} in ${prev.worktree}.`, footer(head)].filter(Boolean).join('\n\n');
  const bead = await createReview({ title: `Review ${prev.task || head.slice(0, 12)} round ${n}`, design, owner,
    metadata: { ...prev.bead.metadata, review_head: head, review_from: base, round: n, review_previous: prev.bead.id } });
  await bd(['update', bead, '--claim', '--actor', prev.name]);
  await git(['-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '--detach', head], { cwd: prev.worktree });
  await prepareDirenv(prev.repo, prev.worktree);
  if (prev.task) {
    const task = await show(beadId(prev.task));
    await bd(['update', task.id, '--actor', `o-${owner}`, '--set-metadata', `review_round=${Number(task.metadata['review_round'] ?? 0) + 1}`]);
  }
  const scope = `Review scope for this round (supersedes any scope in the following instructions): ${base}..${head}`;
  let address: TerminalId;
  if (term?.state === 'live') {
    await record(bead, owner, `event=re-instructed agent=${prev.name} terminal=${term.address} bead=${bead} last-reviewed=${prev.head}`, `${scope}\n\n${design}`);
    try { await hc(['send', term.address, roundPointer(bead, prev.name)]); }
    catch (error) { if (error instanceof CommandError) uncertain(`round delivery to ${prev.name} failed: ${error.message}`); throw error; }
    const l: Launch = { name: prev.name, cwd: prev.worktree, kind: kindOf(term), bead };
    if (await confirm(term.address, l, term.turn) !== 'working') uncertain(`round delivery to ${prev.name} not confirmed`);
    address = term.address;
  } else {
    let resumed: ReturnType<typeof resumeOf> | undefined;
    try { resumed = term ? resumeOf(term) : undefined; }
    catch (error) { if (!(error instanceof CommandError)) throw error; }
    if (term) await hc(['rm', term.address]);
    if (resumed) {
      // Same session: resume it with the round pointer.
      const l: Launch = { name: prev.name, cwd: prev.worktree, kind: resumed.kind, bead, session: resumed.session };
      await launchGuards(l, owner);
      await record(bead, owner, `event=re-instructed agent=${prev.name} session=${resumed.session} bead=${bead} last-reviewed=${prev.head}`, `${scope}\n\n${design}`);
      address = await launch(l, owner, bootstrap(roundPointer(bead, prev.name), design, l));
      const result = await confirmReviewLaunch(address, l);
      await record(bead, owner, `event=dispatched agent=${prev.name} terminal=${address} worktree=${prev.worktree} kind=${resumed.kind} result=${result}`);
      if (result !== 'working') uncertain(`resumed reviewer ${prev.name} did not start round ${n}: ${result}`);
    } else {
      // Fresh reviewer when the session cannot resume (Codex, no resume label, or no terminal).
      const kind = str(prev.bead.metadata['reviewer']);
      const model = str(prev.bead.metadata['model_id']);
      ({ address } = await launchReviewer({ name: prev.name, worktree: prev.worktree, kind, bead, design, ...(model ? { model } : {}) }, owner));
    }
  }
  await stamp(address, 're-instructed');
  console.log(JSON.stringify({ review: bead, name: prev.name, address, head, from: base }));
}

/** The Findings section ends at the next heading of the same or higher level; a plain `Findings:` line ends at any heading. */
function findingsOf(notes: string): string {
  const lines = notes.split('\n');
  const at = lines.findIndex((line) => /^(#{1,6})?\s*Findings:?\s*$/i.test(line));
  if (at < 0) return notes.trim();
  const level = /^#*/.exec(lines[at] ?? '')?.[0].length || 7;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => { const h = /^(#{1,6})\s/.exec(line); return h !== null && (h[1] ?? '').length <= level; });
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

async function findings(args: readonly string[]): Promise<void> {
  const { positionals } = parse(args, {}, 1);
  const r = await review(beadId(positionals[0] ?? usage('usage: orch reviewer findings <review>')));
  const reports = (await comments(r.bead.id)).flatMap((c) => {
    const header = c.text.split('\n')[0] ?? '';
    const head = eventField(header, 'head') ?? '';
    return c.author === r.name && header.startsWith('event=report ') && head.length >= 7 && r.head.startsWith(head)
      ? [eventField(header, 'kind')] : [];
  });
  if (!reports.includes('done')) {
    const term = await maybeTerminal(r.name);
    const session = r.bead.metadata['session'];
    if (reports.at(-1) !== 'blocked' && r.bead.status === 'in_progress' && r.bead.assignee === r.name && term?.state === 'live'
      && ['', 'working'].includes(term.status) && isTerminalId(session) && term.labels['orch'] === session && inside(r.worktree, term.cwd)) {
      throw new CommandError(`pending: ${r.name} has not reported at ${r.head} on ${r.bead.id}`, exit.pending);
    }
    refused(`review_incomplete: ${r.name} cannot report at ${r.head} on ${r.bead.id}`);
  }
  const rows: unknown = JSON.parse(await bd(['show', '--json', '--', r.bead.id]));
  const row: unknown = Array.isArray(rows) ? rows[0] : undefined;
  const notes = object(row) ? str(row['notes']).trim() : '';
  if (!notes) { console.log(`no notes recorded on ${r.bead.id}; read its done report with bd comments ${r.bead.id}`); return; }
  console.log(findingsOf(notes) || 'No findings.');
}

async function close(args: readonly string[]): Promise<void> {
  const { positionals } = parse(args, {}, 1);
  const owner = await requireOrchestrator();
  const r = await review(beadId(positionals[0] ?? usage('usage: orch reviewer close <review>')), owner);
  const serving = (await readBeads(['list', '--assignee', r.name, '--status', 'in_progress', '--limit', '0', '--brief'])).find((b) => b.id !== r.bead.id);
  if (serving) refused(`reviewer_serving: ${r.name} is on newer round ${serving.id}`);
  const present = await detachedCheckout(r.repo, r.worktree);
  const terms = (await fleet()).filter((t: Terminal) => t.name === r.name);
  for (const t of terms) if (t.labels['orch'] !== owner || !inside(r.worktree, t.cwd)) refused(`${t.address} named ${r.name} is not this reviewer`);
  if (r.bead.status !== 'closed') await bd(['close', r.bead.id, '--actor', r.name]);
  const stopped = await closeBrowser(r.name);
  for (const t of terms) { await removeTerm(t); stopped.push('reviewer'); }
  if (present) {
    await git(['worktree', 'remove', '--force', '--', r.worktree], { cwd: r.repo });
    stopped.push('worktree');
  }
  await record(r.bead.id, owner, `event=reaped stopped=${stopped.join(',') || 'none'}`);
  console.log(`review ${r.bead.id} closed: ${stopped.join(', ') || 'nothing to stop'}`);
}

export async function reviewer(args: readonly string[]): Promise<void> {
  const [verb, ...rest] = args;
  switch (verb) {
    case 'start': return start(rest);
    case 'round': return round(rest);
    case 'findings': return findings(rest);
    case 'close': return close(rest);
    default: usage(`usage: orch reviewer start|round|findings|close (got ${verb ?? 'nothing'})`);
  }
}
