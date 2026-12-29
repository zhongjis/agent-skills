import { currentOwner, isConversation, hostTerminal, requireOrchestrator, withLocks } from './conversation.ts';
import { mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { assets } from './playbook.ts';
import { buildCommand } from '@stricli/core';
import { effectiveStatus, encode, fleet, maybeTerminal, namedAgent, screenActivity } from './activity.ts';
import type { Terminal } from './activity.ts';
import { object } from './bd.ts';
import { CommandError, exit, sha256, stateDir, uncertain, usage, git } from './exec.ts';
import { emit, outputFlags, modelFamilyFlags, readTextFlag, requiredFlag, stringFlag, usageLine } from './flags.ts';
import { present, sourceCheckout, worktrees, addDetachedCheckout } from './git-repo.ts';
import { hc } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { confirm, refused, requireAgyExclusive, savedSession, sessionOf, slot } from './launch.ts';
import { isFamily, isKind } from './models.ts';
import type { Family, Kind } from './models.ts';
import { launchReviewer } from './reviewer.ts';
import { resolveChoice } from './config.ts';
import { selectModel } from './model-selection.ts';
import { closeBrowser, removeTerm } from './resources.ts';
import { readActiveSession } from './session.ts';
import { eventField } from './events.ts';
import { bounded, duration, follow } from './watch.ts';

const consultName = /^c-(claude|codex|pi|agy|grok|copilot)(?:-[1-9]\d*)?$/;
const consultRoot = () => resolve(stateDir(), 'consults');
const dirOf = (owner: TerminalId, name: string) => join(consultRoot(), name, sha256(owner));
const answerPath = (dir: string, question: number) => join(dir, `answer-${question}.md`);
const questionPath = (dir: string, question: number) => join(dir, 'questions', `question-${question}.md`);
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

type Consult = {
  readonly kind: Kind;
  readonly family: Family | '';
  readonly excluded?: Family;
  readonly sameFamily?: boolean;
  readonly model: string;
  readonly effort?: string;
  readonly head: string;
  readonly checkout: string;
  readonly repo: string;
  readonly question: number;
  readonly resume_kind?: Kind;
  readonly resume_session?: string;
};

async function readConsult(dir: string): Promise<Consult | undefined> {
  let row: unknown;
  try { row = JSON.parse(await readFile(join(dir, 'consult.json'), 'utf8')); }
  catch (error) {
    if (missing(error)) return undefined;
    if (error instanceof SyntaxError) refused(`invalid consult state in ${dir}`, { error: 'invalid_consult_state' });
    throw error;
  }
  if (!object(row)) refused(`invalid consult state in ${dir}`, { error: 'invalid_consult_state' });
  const { kind, family, excluded, sameFamily, model, effort, head, checkout, repo, question } = row;
  if (!isKind(kind) || !(family === '' || isFamily(family)) || typeof model !== 'string' || (effort !== undefined && typeof effort !== 'string')
    || (excluded !== undefined && !isFamily(excluded)) || (sameFamily !== undefined && typeof sameFamily !== 'boolean')
    || typeof head !== 'string' || typeof checkout !== 'string' || typeof repo !== 'string'
    || typeof question !== 'number' || !Number.isSafeInteger(question) || question < 1) refused(`invalid consult state in ${dir}`, { error: 'invalid_consult_state' });
  const saved = savedSession(row);
  return { kind, family, model, ...(effort && { effort }), head, checkout, repo, question,
    ...(excluded === undefined ? {} : { excluded }), ...(sameFamily === undefined ? {} : { sameFamily }),
    ...(saved ? { resume_kind: saved.kind, resume_session: saved.session } : {}) };
}

async function saveConsult(dir: string, record: Consult): Promise<void> {
  const pending = join(dir, 'consult.json.tmp');
  await writeFile(pending, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await rename(pending, join(dir, 'consult.json'));
}

async function removeCheckout(dir: string, record: Consult): Promise<void> {
  const path = join(await realpath(dir), 'checkout');
  if (record.checkout !== path) refused(`shared_checkout: ${record.checkout} is not this consult's checkout`);
  const entry = (await worktrees(record.repo)).find(tree => tree.path === path);
  if (!entry) return;
  if (!entry.detached || (await present(path))?.isSymbolicLink()) refused(`shared_checkout: ${path} is not a detached consult checkout`);
  try { await git(['worktree', 'remove', '--force', '--', path], { cwd: record.repo }); }
  catch (error) { if (error instanceof CommandError) refused(error.message, error.info); throw error; }
}

async function councilTerminal(name: string, owner: TerminalId, signal?: AbortSignal): Promise<Terminal | undefined> {
  const term = await namedAgent(name, owner, { signal });
  if (term && (term.labels['orch'] !== owner || !term.labels['orch-consult'])) refused(`council ${name} does not belong to ${owner}`, { error: 'consult_owner_mismatch' });
  return term;
}

async function frame(record: Consult, paths: { readonly answer: string; readonly question: string }) {
  const contract = await readFile(join(assets(), 'contracts/council.md'), 'utf8');
  return `Consult on pinned commit ${record.head} in ${record.checkout}. ${contract.trim()} Read the current question from ${JSON.stringify(paths.question)} (including after compaction). Write the whole answer to ${paths.answer}, then end your turn.`;
}

/** A terminal-owned epic's max from the local session file: councils need no Beads service. Conversations keep theirs in the binding `slot` reads. */
async function sessionMax(owner: TerminalId): Promise<string | undefined> {
  if (isConversation(owner)) return;
  const session = await readActiveSession(owner);
  return session && eventField(session.mode, 'max');
}

type StartFlags = { readonly json: boolean; readonly file: string; readonly harness?: string; readonly effort?: string; readonly model: string; readonly author?: string; readonly confirmSameModelFamily: boolean; readonly target?: string };

async function start(flags: StartFlags): Promise<void> {
  const choice = await resolveChoice(flags, 'council');
  const selection = selectModel(choice);
  const owner = await requireOrchestrator();
  const brief = (await readTextFlag('brief', undefined, flags.file))?.trim() || usage('agent start council requires a non-empty --file');
  const chosen = await selection.reviewAgainst({ ...flags, role: 'council', owner });
  const cwd = process.cwd(), ref = flags.target ?? 'HEAD';
  let repo: string, head: string;
  try {
    repo = await sourceCheckout(cwd);
    head = (await git(['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd })).trim();
  } catch (error) {
    if (error instanceof CommandError) refused(`consult needs a Git repository and a valid commit (${ref}): ${error.message}`, { error: 'invalid_consult_checkout' });
    throw error;
  }
  await withLocks({ session: owner, ...(chosen.kind === 'agy' ? { exclusive: 'agy' } : {}) }, async () => {
    await requireAgyExclusive(chosen.kind);
    const max = await sessionMax(owner);
    await slot(owner, undefined, { max });
    const names = new Set((await fleet()).map(term => term.name));
    const root = consultRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stem = `c-${chosen.kind}`;
    let name = stem;
    // Names also identify browser namespaces. Reserve across owners, including gone consults
    // that still have state, without blocking concurrent launches of unrelated consults.
    for (let n = 2; ; name = `${stem}-${n++}`) {
      if (names.has(name)) continue;
      try { await mkdir(join(root, name), { mode: 0o700 }); break; }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      }
    }
    const state = dirOf(owner, name);
    await mkdir(state, { mode: 0o700 });
    const dir = await realpath(state);
    const checkout = join(dir, 'checkout');
    const record: Consult = { kind: chosen.kind, family: chosen.family, model: chosen.model, ...(choice.effort && { effort: choice.effort }), head, checkout, repo, question: 1, excluded: chosen.excluded, sameFamily: chosen.sameFamily };
    const answer = answerPath(state, record.question);
    const question = questionPath(dir, record.question);
    await mkdir(join(dir, 'questions'), { mode: 0o700 });
    await writeFile(question, brief, { mode: 0o600 });
    await saveConsult(dir, record);
    let address: TerminalId;
    try {
      await addDetachedCheckout(repo, checkout, head);
      const launched = await launchReviewer({ name, cwd: checkout, kind: chosen.kind }, owner, {
        role: 'council', prompt: await frame(record, { answer, question }), model: chosen.model, effort: choice.effort, max,
      });
      address = launched;
    } catch (error) {
      if (error instanceof SyntaxError) uncertain(`cannot confirm launch of ${name}: ${error.message}`);
      if (!(error instanceof CommandError) || error.code === exit.uncertain) throw error;
      if ((await maybeTerminal(name))?.state === 'live') uncertain(`council ${name} is live after failure: ${error.message}`);
      const saved = await readConsult(dir) ?? refused(`missing consult state in ${dir}`, { error: 'consult_state_missing' });
      await removeCheckout(dir, saved);
      await rm(join(dir, 'questions'), { recursive: true, force: true });
      await rm(join(dir, 'consult.json'));
      await rmdir(dir);
      await rmdir(join(root, name));
      throw error;
    }
    if (chosen.warning) console.error(chosen.warning);
    emit(flags.json, { role: 'council', address, name, answer, head, question: 1 }, `name=${name} answer=${encode(answer)} head=${head}`);
  });
}

async function statusOf(term: Terminal | undefined, signal?: AbortSignal): Promise<string> {
  if (!term || term.state !== 'live') return 'gone';
  if (term.status === 'idle' || term.status === 'done') {
    let screen: string;
    try { screen = await hc(['read', term.address, '--lines', '15'], { signal }); }
    catch (error) {
      if (error instanceof CommandError && error.code === 3 && !signal?.aborted) return 'gone';
      throw error;
    }
    const { status } = await effectiveStatus(term, screen);
    return status === 'working' || screenActivity(screen).compacting ? 'working' : 'idle';
  }
  return term.status || 'unknown';
}

async function answerExists(answer: string): Promise<boolean> {
  try { const info = await stat(answer); return info.isFile() && info.size > 0; }
  catch (error) { if (missing(error)) return false; throw error; }
}

function stateRefusal(name: string, status: string): never {
  const next = `orch agent screen ${name}`;
  const error = status === 'gone' ? 'gone'
    : status === 'blocked' || status === 'error' ? 'dialog'
    : status === 'idle without an answer' ? 'no_answer'
    : status === 'working' ? 'consultant_working' : 'consultant_not_idle';
  return refused(`${name}: ${status}; inspect with ${next}`, { error, next });
}

export async function watch({ timeout, json }: { readonly timeout?: string; readonly json: boolean }, name: string): Promise<void> {
  const owner = currentOwner() ?? hostTerminal();
  const dir = dirOf(owner, checkedName(name));
  const ms = timeout === undefined ? undefined : duration(timeout);
  const question = (await readConsult(dir))?.question ?? stateRefusal(name, 'gone');
  const observe = async (signal?: AbortSignal) => {
    const term = await councilTerminal(name, owner, signal);
    const status = await statusOf(term, signal);
    if (status === 'working') return;
    const record = await readConsult(dir) ?? stateRefusal(name, 'gone');
    if (record.question !== question) refused('question changed while waiting', { error: 'stale_question' });
    const answer = answerPath(dir, record.question);
    if (!await answerExists(answer)) {
      if (status === 'unknown') return;
      stateRefusal(name, status === 'idle' ? 'idle without an answer' : status);
    }
    return answer;
  };
  const print = (answer: string) => emit(json, { name, status: 'answered', question, answer }, answer);
  const pending = new CommandError(`${name}: answer pending after ${timeout}`, exit.pending, '',
    { error: 'timeout', next: `orch agent watch ${name}` });
  const answer = await bounded(ms, pending, async deadline => {
    const initial = await observe(deadline);
    if (initial !== undefined) return initial;
    const controller = new AbortController();
    const signal = AbortSignal.any([deadline, controller.signal]);
    let event = Promise.withResolvers<void>();
    const notify = () => event.resolve();
    const stream = follow(['--label', `orch=${owner}`], notify, signal).finally(notify);
    const read = async () => {
      for (;;) {
        signal.throwIfAborted();
        const answer = await observe(signal);
        if (answer !== undefined) return answer;
        await event.promise;
        event = Promise.withResolvers<void>();
      }
    };
    const reading = read();
    try { return await Promise.race([stream, reading]); }
    finally { controller.abort(); await Promise.allSettled([stream, reading]); }
  });
  print(answer);
}

function checkedName(name: string): string {
  return consultName.test(name) ? name : usage(`invalid council name: ${name}`);
}

const consultLocks = (owner: TerminalId, name: string) => ({ session: owner, ...(consultName.exec(name)?.[1] === 'agy' ? { exclusive: 'agy' as const } : {}) });

export async function ask({ file, json }: { readonly file: string; readonly json: boolean }, name: string): Promise<void> {
  const owner = await requireOrchestrator();
  const dir = dirOf(owner, checkedName(name));
  const brief = (await readTextFlag('question', undefined, file))?.trim() || usage('agent send requires a non-empty --file');
  await withLocks(consultLocks(owner, name), async () => {
    const term = await councilTerminal(name, owner);
    const record = await readConsult(dir) ?? stateRefusal(name, 'gone');
    // A closed or finished council resumes its harness session in a recreated checkout.
    const resume = term?.state === 'live' ? undefined : (term && sessionOf(term)) || savedSession(record) || stateRefusal(name, 'gone');
    if (term?.state === 'live') {
      const status = await statusOf(term);
      if (status !== 'idle') stateRefusal(name, status);
    }
    if (!await answerExists(answerPath(dir, record.question))) stateRefusal(name, 'idle without an answer');
    await slot(owner, undefined, { max: await sessionMax(owner) });
    const next = { ...record, question: record.question + 1 };
    const answer = answerPath(dir, next.question);
    const question = questionPath(dir, next.question);
    await mkdir(join(dir, 'questions'), { recursive: true, mode: 0o700 });
    await writeFile(question, brief, { mode: 0o600 });
    await saveConsult(dir, next);
    await rm(questionPath(dir, record.question), { force: true });
    if (resume) {
      const created = !await present(next.checkout);
      try {
        if (created) await addDetachedCheckout(next.repo, next.checkout, next.head);
        await launchReviewer({ name, cwd: next.checkout, kind: resume.kind, session: resume.session }, owner, {
          role: 'council', prompt: await frame(next, { answer, question }), model: next.model, effort: next.effort, max: await sessionMax(owner), question: next.question,
        });
      } catch (error) {
        if (!(error instanceof CommandError) || error.code === exit.uncertain) throw error;
        if ((await maybeTerminal(name))?.state === 'live') uncertain(`council ${name} is live after failure: ${error.message}`);
        if (created) await removeCheckout(dir, next);
        await rm(question, { force: true });
        await saveConsult(dir, record);
        throw error;
      }
      if (term) await hc(['rm', term.address]);
      emit(json, { name, question: next.question, answer }, answer);
      return;
    }
    if (!term) stateRefusal(name, 'gone');
    try {
      await hc(['label', term.address, `orch-consult=${next.question}`]);
      await hc(['send', term.address, await frame(next, { answer, question })]);
    } catch (error) {
      if (error instanceof CommandError) uncertain(`delivery to ${name} not confirmed: ${error.message}`);
      throw error;
    }
    const result = await confirm(term.address, { name, kind: next.kind, cwd: next.checkout }, term);
    if (result !== 'working') uncertain(`delivery to ${name} not confirmed: ${result}`);
    emit(json, { name, question: next.question, answer }, answer);
  });
}

export async function councilList(owner: TerminalId, terminals: readonly Terminal[]) {
  const names = await readdir(consultRoot()).catch((error: unknown) => { if (missing(error)) return []; throw error; });
  const terms = new Map(terminals.filter(term => term.labels['orch-consult']).map(term => [term.name, term]));
  const rows = (await Promise.all(names.filter(name => consultName.test(name)).sort().map(async name => {
    const dir = dirOf(owner, name);
    const record = await readConsult(dir);
    if (record === undefined) return undefined;
    return { name, role: 'council' as const, question: record.question, address: terms.get(name)?.address ?? null, harness: record.kind, family: record.family || 'unknown', status: await statusOf(terms.get(name)),
      same_family: record.sameFamily ?? ('unknown' as const), head: record.head, answer: answerPath(dir, record.question) };
  }))).filter(row => row !== undefined);
  return rows;
}

export async function identity(name: string, term?: Terminal) {
  const record = await readConsult(dirOf(currentOwner() ?? hostTerminal(), checkedName(name)));
  if (!record) {
    if (!term) refused(`agent ${name} not found`, { error: 'agent_not_found' });
    return { result: 'pending' };
  }
  const answer = answerPath(dirOf(currentOwner() ?? hostTerminal(), name), record.question);
  const available = await statusOf(term) !== 'working' && await answerExists(answer);
  return { head: record.head, question: record.question, result: available ? 'available' : 'pending' };
}

export async function councilResult(name: string, json: boolean) {
  const dir = dirOf(currentOwner() ?? hostTerminal(), checkedName(name));
  const record = await readConsult(dir) ?? stateRefusal(name, 'gone');
  const answer = answerPath(dir, record.question);
  const status = await statusOf(await councilTerminal(name, currentOwner() ?? hostTerminal()));
  if (status === 'working') throw new CommandError('pending: council answer pending', exit.pending);
  if (!await answerExists(answer)) {
    stateRefusal(name, status === 'idle' ? 'idle without an answer' : status);
  }
  const text = await readFile(answer, 'utf8');
  if ((await readConsult(dir))?.question !== record.question) refused('question changed', { error: 'stale_question' });
  emit(json, { name, answer, head: record.head, question: record.question, text }, text);
}

export async function close({ json }: { readonly json: boolean }, name: string): Promise<void> {
  const owner = await requireOrchestrator();
  const dir = dirOf(owner, checkedName(name));
  await withLocks(consultLocks(owner, name), async () => {
    const term = await councilTerminal(name, owner);
    const record = await readConsult(dir) ?? refused(`no consult ${name} of ${owner}`, { error: 'consult_state_missing' });
    if (term) {
      const saved = sessionOf(term);
      const { resume_kind: _kind, resume_session: _session, ...rest } = record;
      await saveConsult(dir, saved ? { ...rest, resume_kind: saved.kind, resume_session: saved.session } : rest);
      if (!saved) console.error(`warning: ${name} has no resumable session; it cannot be resumed after close`);
      await removeTerm(term);
    }
    await closeBrowser(name);
    await removeCheckout(dir, record);
    await rm(join(dir, 'questions'), { recursive: true, force: true });
    if (json) {
      const files = await readdir(dir, { withFileTypes: true });
      emit(json, { name, stopped: term !== undefined,
        answers_kept: files.filter(file => file.isFile() && /^answer-.*\.md$/.test(file.name)).length });
    }
  });
}

export const startCouncil = buildCommand({ func: start, parameters: { flags: {
  file: requiredFlag('Read the brief from a file or stdin (-).', 'path|-'),
  effort: stringFlag('Override reasoning effort.', 'level'),
  harness: stringFlag('Agent harness.', 'harness'),
  model: requiredFlag('Model ID for that harness; list them with orch agent models --harness <harness>.', 'id'),
  ...modelFamilyFlags,
  target: stringFlag('Pin this commit (default: caller HEAD).', 'commit-ish'), ...outputFlags,
} }, docs: { brief: 'Pin a checkout and launch a council.', ...usageLine('--file <path|-> [--harness <harness>] --model <id> [--effort <level>] [--author <agent|family>] [--confirm-same-model-family] [--target <commit-ish>] [--json | --text]') } });
