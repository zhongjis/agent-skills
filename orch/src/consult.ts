import { mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { effectiveStatus, encode, fleet, maybeTerminal, screenActivity, snapshot } from './activity.ts';
import type { Terminal } from './activity.ts';
import { object } from './bd.ts';
import { CommandError, exit, hostTerminal, requireOrchestrator, sha256, stateDir, uncertain, usage, withLocks } from './exec.ts';
import { emit, jsonFlag, readTextFlag, requiredFlag, stringFlag, usageLine } from './flags.ts';
import { git, present, sourceCheckout } from './git-repo.ts';
import { hc } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { confirm, familyOf, refused, requireAgyExclusive, slot } from './launch.ts';
import { fixedFamily, isFamily, isKind } from './models.ts';
import type { Family, Kind } from './models.ts';
import { launchReviewer, pick } from './reviewer.ts';
import { closeBrowser, removeTerm } from './resources.ts';
import { bounded, duration, follow } from './watch.ts';

const consultName = /^c-(claude|codex|pi|agy)(?:-[1-9]\d*)?$/;
const consultRoot = () => resolve(stateDir(), 'consults');
const dirOf = (owner: TerminalId, name: string) => join(consultRoot(), name, sha256(owner));
const answerPath = (dir: string, question: number) => join(dir, `answer-${question}.md`);
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

type Consult = {
  readonly kind: Kind;
  readonly family: Family | '';
  readonly model: string;
  readonly head: string;
  readonly checkout: string;
  readonly repo: string;
  readonly question: number;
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
  const { kind, family, model, head, checkout, repo, question } = row;
  if (!isKind(kind) || !(family === '' || isFamily(family)) || typeof model !== 'string'
    || typeof head !== 'string' || typeof checkout !== 'string' || typeof repo !== 'string'
    || typeof question !== 'number' || !Number.isSafeInteger(question) || question < 1) refused(`invalid consult state in ${dir}`, { error: 'invalid_consult_state' });
  return { kind, family, model, head, checkout, repo, question };
}

async function saveConsult(dir: string, record: Consult): Promise<void> {
  const pending = join(dir, 'consult.json.tmp');
  await writeFile(pending, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await rename(pending, join(dir, 'consult.json'));
}

async function removeCheckout(dir: string, record: Consult): Promise<void> {
  const path = join(await realpath(dir), 'checkout');
  if (record.checkout !== path) refused(`shared_checkout: ${record.checkout} is not this consult's checkout`);
  const entries = (await git(['worktree', 'list', '--porcelain', '-z'], { cwd: record.repo })).split('\0\0');
  const entry = entries.map(value => value.split('\0')).find(([line]) => line === `worktree ${path}`);
  if (!entry) return;
  if (!entry.includes('detached') || (await present(path))?.isSymbolicLink()) refused(`shared_checkout: ${path} is not a detached consult checkout`);
  try { await git(['worktree', 'remove', '--force', '--', path], { cwd: record.repo }); }
  catch (error) { if (error instanceof CommandError) refused(error.message, error.info); throw error; }
}

async function consultant(name: string, owner: TerminalId, signal?: AbortSignal): Promise<Terminal | undefined> {
  const term = await maybeTerminal(name, { signal });
  if (term && (term.labels['orch'] !== owner || !term.labels['orch-consult'])) refused(`consultant ${name} does not belong to ${owner}`, { error: 'consult_owner_mismatch' });
  return term;
}

const frame = (record: Consult, answer: string, brief: string) =>
  `Consult on pinned commit ${record.head} in ${record.checkout}. Uncommitted caller work is not visible. Change no tracked files and post nothing. Use only read-only orch commands. Write the whole answer to ${answer}, then end your turn.\n\n${brief}`;

type StartFlags = { readonly json: boolean; readonly briefFile: string; readonly not?: string; readonly kind?: string; readonly model?: string; readonly at?: string };

async function start(flags: StartFlags): Promise<void> {
  const owner = await requireOrchestrator();
  const brief = (await readTextFlag('brief', undefined, flags.briefFile))?.trim() || usage('consult start requires a non-empty --brief-file');
  if (flags.not !== undefined && !isFamily(flags.not)) usage('--not takes claude, gpt or gemini');
  const excluded = flags.not ?? await familyOf(await snapshot(owner));
  if (!isFamily(excluded)) refused('cannot read the caller family; pass --not <family>', { error: 'model_family_unknown' });
  const cwd = process.cwd(), ref = flags.at ?? 'HEAD';
  let repo: string, head: string;
  try {
    repo = await sourceCheckout(cwd);
    head = (await git(['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd })).trim();
  } catch (error) {
    if (error instanceof CommandError) refused(`consult needs a Git repository and a valid commit (${ref}): ${error.message}`, { error: 'invalid_consult_checkout' });
    throw error;
  }
  await withLocks({ session: owner, ...(flags.kind === undefined || flags.kind === 'agy' ? { exclusive: 'agy' } : {}) }, async () => {
    const chosen = await pick({ ...flags, excluded, visual: false, role: 'consultant' });
    await requireAgyExclusive(chosen.kind);
    await slot(owner, undefined, { max: process.env['ORCH_MAX'] });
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
    const record: Consult = { kind: chosen.kind, family: fixedFamily(chosen.kind) ?? '', model: chosen.model ?? '', head, checkout, repo, question: 1 };
    const answer = answerPath(state, record.question);
    await saveConsult(dir, record);
    try {
      await git(['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', '--', checkout, head], { cwd: repo });
      await launchReviewer({ name, cwd: checkout, kind: chosen.kind }, owner, {
        prompt: frame(record, answer, brief), excluded, max: process.env['ORCH_MAX'],
        ...(chosen.model === undefined ? {} : { model: chosen.model }),
        saveModel: actual => saveConsult(dir, { ...record, model: actual.id, family: actual.family }),
      });
    } catch (error) {
      if (error instanceof SyntaxError) uncertain(`cannot confirm launch of ${name}: ${error.message}`);
      if (!(error instanceof CommandError) || error.code === exit.uncertain) throw error;
      if ((await maybeTerminal(name))?.state === 'live') uncertain(`consultant ${name} is live after failure: ${error.message}`);
      const saved = await readConsult(dir) ?? refused(`missing consult state in ${dir}`, { error: 'consult_state_missing' });
      await removeCheckout(dir, saved);
      await rm(join(dir, 'consult.json'));
      await rmdir(dir);
      await rmdir(join(root, name));
      throw error;
    }
    emit(flags.json, { name, answer, head }, `name=${name} answer=${encode(answer)} head=${head}`);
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
  const next = `orch agent ${name} read`;
  const error = status === 'gone' ? 'gone'
    : status === 'blocked' || status === 'error' ? 'dialog'
    : status === 'idle without an answer' ? 'no_answer'
    : status === 'working' ? 'consultant_working' : 'consultant_not_idle';
  return refused(`${name}: ${status}; inspect with ${next}`, { error, next });
}

async function wait({ timeout, json }: { readonly timeout?: string; readonly json: boolean }, name: string): Promise<void> {
  const owner = hostTerminal();
  const dir = dirOf(owner, checkedName(name));
  const ms = timeout === undefined ? undefined : duration(timeout);
  const observe = async (signal?: AbortSignal) => {
    const term = await consultant(name, owner, signal);
    const status = await statusOf(term, signal);
    if (status === 'working') return;
    if (status !== 'idle') stateRefusal(name, status);
    const record = await readConsult(dir) ?? stateRefusal(name, 'gone');
    const answer = answerPath(dir, record.question);
    if (!await answerExists(answer)) stateRefusal(name, 'idle without an answer');
    return answer;
  };
  const print = (answer: string) => emit(json, { name, status: 'answered', answer }, answer);
  const initial = await observe();
  if (initial !== undefined) { print(initial); return; }
  const pending = new CommandError(`${name}: answer pending after ${timeout}`, exit.pending, '',
    { error: 'pending', next: `orch consult wait ${name}` });
  try {
    const answer = await bounded(ms, pending, async deadline => {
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
  } catch (error) {
    if (error !== pending) throw error;
    const answer = await observe();
    if (answer === undefined) throw error;
    print(answer);
  }
}

function checkedName(name: string): string {
  return consultName.test(name) ? name : usage(`invalid consultant name: ${name}`);
}

const consultLocks = (owner: TerminalId, name: string) => ({ session: owner, ...(consultName.exec(name)?.[1] === 'agy' ? { exclusive: 'agy' as const } : {}) });

async function ask({ file, json }: { readonly file: string; readonly json: boolean }, name: string): Promise<void> {
  const owner = await requireOrchestrator();
  const dir = dirOf(owner, checkedName(name));
  const brief = (await readTextFlag('question', undefined, file))?.trim() || usage('consult ask requires a non-empty --file');
  await withLocks(consultLocks(owner, name), async () => {
    const term = await consultant(name, owner);
    if (!term || term.state !== 'live') stateRefusal(name, 'gone');
    const status = await statusOf(term);
    if (status !== 'idle') stateRefusal(name, status);
    const record = await readConsult(dir) ?? stateRefusal(name, 'gone');
    if (!await answerExists(answerPath(dir, record.question))) stateRefusal(name, 'idle without an answer');
    await slot(owner, undefined, { max: process.env['ORCH_MAX'] });
    const next = { ...record, question: record.question + 1 };
    const answer = answerPath(dir, next.question);
    await saveConsult(dir, next);
    try {
      await hc(['label', term.address, `orch-consult=${next.question}`]);
      await hc(['send', term.address, frame(next, answer, brief)]);
    } catch (error) {
      if (error instanceof CommandError) uncertain(`delivery to ${name} not confirmed: ${error.message}`);
      throw error;
    }
    const result = await confirm(term.address, { name, kind: next.kind, cwd: next.checkout }, term);
    if (result !== 'working') uncertain(`delivery to ${name} not confirmed: ${result}`);
    emit(json, { name, question: next.question, answer }, answer);
  });
}

async function list({ json }: { readonly json: boolean }): Promise<void> {
  const owner = hostTerminal();
  const names = await readdir(consultRoot()).catch((error: unknown) => { if (missing(error)) return []; throw error; });
  const terms = new Map((await fleet(`orch=${owner}`)).filter(term => term.labels['orch-consult']).map(term => [term.name, term]));
  const rows = (await Promise.all(names.filter(name => consultName.test(name)).sort().map(async name => {
    const dir = dirOf(owner, name);
    const record = await readConsult(dir);
    if (record === undefined) return undefined;
    return { name, kind: record.kind, family: record.family || 'unknown', status: await statusOf(terms.get(name)),
      head: record.head, answer: answerPath(dir, record.question) };
  }))).filter(row => row !== undefined);
  if (json) console.log(JSON.stringify(rows));
  else for (const row of rows) console.log(Object.entries(row).map(([key, value]) => `${key}=${encode(value)}`).join(' '));
}

async function close({ json }: { readonly json: boolean }, name: string): Promise<void> {
  const owner = await requireOrchestrator();
  const dir = dirOf(owner, checkedName(name));
  await withLocks(consultLocks(owner, name), async () => {
    const term = await consultant(name, owner);
    const record = await readConsult(dir) ?? refused(`no consult ${name} of ${owner}`, { error: 'consult_state_missing' });
    if (term) await removeTerm(term);
    await closeBrowser(name);
    await removeCheckout(dir, record);
    if (json) {
      const files = await readdir(dir, { withFileTypes: true });
      emit(json, { name, stopped: term !== undefined,
        answers_kept: files.filter(file => file.isFile() && /^answer-.*\.md$/.test(file.name)).length });
    }
  });
}

const subject = { kind: 'tuple', parameters: [{ placeholder: 'name', brief: 'Consultant name.', parse: String }] } as const;
export const routes = buildRouteMap({
  docs: { brief: 'Consult a second model without a bead.' },
  routes: {
    start: buildCommand({ func: start, parameters: { flags: {
      briefFile: requiredFlag('Read the brief from a file or stdin (-).', 'path|-'),
      not: stringFlag('Exclude this model family (default: caller family).', 'family'),
      kind: stringFlag('Select an agent kind.', 'kind'), model: stringFlag('Select a model for the given kind.', 'id'),
      at: stringFlag('Pin this commit (default: caller HEAD).', 'commit-ish'), json: jsonFlag,
    } }, docs: { brief: 'Pin a checkout and launch a consultant.', ...usageLine('--brief-file <path|-> [--not <family>] [--kind <kind>] [--model <id>] [--at <commit-ish>] [--json]') } }),
    wait: buildCommand({ func: wait, parameters: { positional: subject, flags: { timeout: stringFlag('Return pending after this duration.', 'dur'), json: jsonFlag } },
      docs: { brief: 'Wait for the current answer.', ...usageLine('<name> [--timeout <dur>] [--json]') } }),
    ask: buildCommand({ func: ask, parameters: { positional: subject, flags: {
      file: requiredFlag('Read the follow-up from a file or stdin (-).', 'path|-'), json: jsonFlag,
    } }, docs: { brief: 'Ask a follow-up in the same terminal.', ...usageLine('<name> --file <path|-> [--json]') } }),
    list: buildCommand({ func: list, parameters: { flags: { json: { kind: 'boolean', default: false, brief: 'Print consultations as JSON.' } } },
      docs: { brief: 'Recover your consultations and answer paths.', ...usageLine('[--json]') } }),
    close: buildCommand({ func: close, parameters: { positional: subject, flags: { json: jsonFlag } },
      docs: { brief: 'Close a consultant, keeping the answers.', ...usageLine('<name> [--json]') } }),
  },
});
