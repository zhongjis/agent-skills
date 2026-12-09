import { mkdir, readFile, rename, rm, writeFile, access, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { isBeadId, activeEpics, addComment, bd, beads, children, close, create, dep, field, json, object, readBeads, show, comments, isBatchOf, isFirstDispatchReady, metadataField, update } from './bd.ts';
import type { BeadId, Bead, BeadComment } from './bd.ts';
import { CommandError, sha256, stateDir, executable, run, withLocks, hostTerminal, requireOrchestrator, usage } from './exec.ts';
import { hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { constants, existsSync } from 'node:fs';
import { git, githubRepoOf, sourceOrigins } from './git-repo.ts';
import { encode, effectiveStatus, maybeTerminal } from './activity.ts';
import { byCommentId, byCommentCreation, commentStamp, eventField, parseEvent } from './events.ts';
import { watch } from './watch.ts';
import { readTextFlag, stringFlag, textFlags } from './flags.ts';

export type ActiveSession = { readonly epic: BeadId; readonly mode: string };

export function isActiveMode(line: unknown): line is string {
  if (typeof line !== 'string' || !/^event=mode [^\r\n]+$/.test(line)) return false;
  const flags = eventField(line, 'flags');
  return !!flags && flags !== '--off';
}

function sessionGroup(terminal: TerminalId) {
  return { group: { kind: 'epic', id: `session:${terminal}` } } as const;
}

export function offFence(terminal: TerminalId): string {
  return join(stateDir(), 'sessions', `off-${sha256(terminal)}`);
}

function activePath(terminal: TerminalId): string {
  return join(stateDir(), 'sessions', `active-${sha256(terminal)}.json`);
}

export async function readActiveSession(terminal: TerminalId): Promise<ActiveSession | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(activePath(terminal), 'utf8'));
    if (typeof value === 'object' && value !== null && 'epic' in value && isBeadId(value.epic)
      && 'mode' in value && isActiveMode(value.mode)) {
      return { epic: value.epic, mode: value.mode };
    }
    throw new CommandError('Invalid local orch session state');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function saveActiveSession(terminal: TerminalId, session: ActiveSession, signal: AbortSignal): Promise<void> {
  const file = activePath(terminal);
  const pending = `${file}.${process.pid}.tmp`;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(pending, JSON.stringify(session), { mode: 0o600, signal });
    signal.throwIfAborted();
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}

export function clearActiveSession(terminal: TerminalId): Promise<void> {
  return rm(activePath(terminal), { force: true });
}

const executableHelpers = ['ORCH_REVIEW_DIFF'] as const;
const readableHelpers = ['ORCH_WORKER_SKILL'] as const;
const initUsage = 'usage: orch session init <slug> (--mode <flags> | --scoped) [--from <handoff>]';

async function doctor(): Promise<void> {
  for (const tool of ['bd', 'hc']) {
    if (!executable(tool)) throw new CommandError(`${tool} not found on PATH`);
  }
  const version = (await bd(['--version'])).trim();
  const [, major = '0', minor = '0', patch = '0', prerelease] = /^bd version (\d+)\.(\d+)\.(\d+)(-[\w.-]+)?\b/.exec(version) ?? [];
  if (+major < 1 || (+major === 1 && (+minor < 3 || (+minor === 3 && (+patch < 4 || (+patch === 4 && prerelease)))))) {
    throw new CommandError(`bd >= 1.3.4 required; found ${version || 'unknown version'}`);
  }
  for (const key of [...executableHelpers, ...readableHelpers, 'ORCH_MODE_SKILL_DIR']) {
    const path = process.env[key];
    if (!path) throw new CommandError(`${key} is not configured`);
    try {
      const modeSkill = key === 'ORCH_MODE_SKILL_DIR';
      const file = await stat(path);
      if (modeSkill ? !file.isDirectory() : !file.isFile()) throw new CommandError(`${key} has an invalid path: ${path}`);
      await access(modeSkill ? join(path, 'SKILL.md') : path, executableHelpers.some((name) => name === key) ? constants.X_OK : constants.R_OK);
    } catch (error) {
      if (error instanceof Error) throw new CommandError(`${key}: ${error.message}`);
      throw error;
    }
  }
  console.log(`orch session doctor: ${version}; hc and helper paths available`);
}

type InitFlags = {
  readonly scoped: boolean;
  readonly mode?: string;
  readonly modeFile?: string;
  readonly from?: string;
};

async function initOptions(flags: InitFlags, slug: string) {
  const { scoped, mode: rawMode, modeFile, from } = flags;
  if (rawMode !== undefined && modeFile !== undefined) usage('give --mode or --mode-file, not both');
  if (modeFile === '') usage('--mode-file requires a path');
  if (!scoped && rawMode === undefined && modeFile === undefined) usage('orch session init <slug> (--mode <flags> | --scoped)');
  if (!slug || slug.startsWith('-') || (from !== undefined && !isBeadId(from))) usage(initUsage);
  if (scoped && (rawMode !== undefined || modeFile !== undefined)) usage(initUsage);
  const mode = (await readTextFlag('mode', rawMode, modeFile))?.trim() || 'none';
  const words = mode.split(/\s+/);
  if (words.includes('--off')) throw new CommandError('Use orch session off to end orchestration');
  let max = 'none';
  for (const [i, word] of words.entries()) {
    if (word !== '--max') continue;
    const value = words[i + 1] ?? '';
    if (!/^[1-9][0-9]*$/.test(value)) throw new CommandError(`--max needs a positive integer, got ${value || 'nothing'}`);
    if (!words.includes('--watch') && !words.includes('--auto')) {
      throw new CommandError('--max needs --watch or --auto: without supervision nothing frees a slot');
    }
    max = value;
  }
  return { slug, mode, scoped, max, from };
}

async function pingBeads(): Promise<void> {
  try {
    await bd(['ping']);
  } catch (error) {
    if (error instanceof CommandError) throw new CommandError('shared blocker: bd ping failed; restore the beads service before dispatch');
    throw error;
  }
}

async function setContextLabel(terminal: TerminalId, label: string, signal: AbortSignal): Promise<void> {
  try {
    await hc(['label', terminal, `orch-context=${label}`]);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof CommandError)) throw error;
    console.error(`warning: could not update orch-context label: ${error.message}`);
  }
}

function findPane(raw: string, terminal: TerminalId): string | undefined {
  const data = json(raw, 'herdr-app ls');
  if (!object(data) || !Array.isArray(data['spaces'])) return undefined;
  for (const space of data['spaces']) {
    if (!object(space) || !Array.isArray(space['tabs'])) continue;
    for (const tab of space['tabs']) {
      if (!object(tab) || !Array.isArray(tab['terminals'])) continue;
      for (const entry of tab['terminals']) {
        if (object(entry) && entry['terminal'] === terminal && typeof entry['pane'] === 'string') return entry['pane'];
      }
    }
  }
  return undefined;
}

function findPaneTitle(value: unknown, pane: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPaneTitle(item, pane);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (rec['id'] === pane) return typeof rec['title'] === 'string' ? rec['title'] : '';
  for (const child of Object.values(rec)) {
    const found = findPaneTitle(child, pane);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function markPane(terminal: TerminalId, slug: string | undefined): Promise<void> {
  if (!executable('herdr-app')) return;
  try {
    const pane = findPane(await run('herdr-app', ['ls']), terminal);
    if (!pane) return;
    const document = json(await hc(['connect'], { input: '{"jsonrpc":"2.0","id":1,"method":"doc.get","params":{"name":"herdr-app"}}\n' }), 'hc connect');
    const result = object(document) ? document['result'] : undefined;
    const name = object(result) ? findPaneTitle(result['value'], pane) ?? '' : '';
    const marked = name.startsWith('[o] ');
    if (slug === undefined ? !marked : marked) return;
    const title = slug === undefined ? '' : `[o] ${slug.replace(/[-_]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 4).join(' ')}`;
    await run('herdr-app', ['do', 'pane.rename', JSON.stringify({ pane, name: title })]);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
  }
}

async function repoRoot(): Promise<string> {
  try {
    return (await git(['rev-parse', '--show-toplevel'])).trimEnd();
  } catch (error) {
    if (error instanceof CommandError) return process.cwd();
    throw error;
  }
}

function shellWord(value: string): string {
  return /^[a-zA-Z0-9_.-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function handoffActor(bead: Bead): string | undefined {
  return bead.issueType === 'task' && bead.parent === undefined && bead.assignee?.startsWith('h-') ? bead.assignee : undefined;
}

async function init(flags: InitFlags, slug: string): Promise<void> {
  const terminal = await requireOrchestrator();
  const options = await initOptions(flags, slug);
  const actor = `o-${terminal}`;
  await pingBeads();
  const [pinned] = await activeEpics(terminal);
  await withLocks({ session: terminal, ...(pinned ? { group: { kind: 'epic', id: pinned.id } } : {}) }, async (signal) => {
    if (options.from) {
      const handoff = await show(options.from, 'optional');
      if (!handoff || handoff.status !== 'in_progress' || !handoffActor(handoff)) {
        throw new CommandError(`${options.from} is not an active handoff task`);
      }
    }
    const [existing] = await activeEpics(terminal);
    if (existing?.id !== pinned?.id) throw new CommandError('session epic changed before init; retry');
    if (options.scoped && existing && !existsSync(offFence(terminal)) && isActiveMode(latestMode(await comments(existing.id)))) {
      console.log(`epic=${shellWord(existing.id)}\nexport ORCH_EPIC=${shellWord(existing.id)}`);
      return;
    }
    const modeFlags = options.mode.split(/\s+/);
    const repo = await repoRoot();
    if (modeFlags.includes('--watch') || modeFlags.includes('--auto')) {
      const source = (existing && field(existing.metadata, 'repo')) || repo;
      const origins = await sourceOrigins(source);
      if (!githubRepoOf(origins)) {
        throw new CommandError(`no_pr_host: ${source} origin ${origins.join(', ') || 'none'} is not a supported PR host; --watch/--auto need GitHub PRs`);
      }
    }
    const epic = existing?.id ?? await create({ type: 'epic', actor, title: options.slug, metadata: {
      repo, session: terminal, source: process.env['ORCH_SOURCE'] ?? '', ...(options.scoped ? { scoped: true } : {}),
    } });
    if (existing) {
      const scoped = existing.metadata['scoped'] === true;
      if (options.scoped && !scoped) await update(epic, { actor, set: { scoped: 'true' } });
      if (!options.scoped && scoped) await update(epic, { actor, unset: ['scoped'] });
    }
    if (options.from) await dep.add(epic, options.from, { actor, type: 'discovered-from' });
    const mode = `event=mode flags=${encode(options.mode)} max=${options.max}${options.scoped ? ' scope=scoped' : ''}`;
    await addComment(epic, actor, mode);
    signal.throwIfAborted();
    await saveActiveSession(terminal, { epic, mode }, signal);
    signal.throwIfAborted();
    await rm(offFence(terminal), { force: true });
    await setContextLabel(terminal, 'orch:orchestrator', signal);
    await markPane(terminal, options.slug);
    signal.throwIfAborted();
    console.log(`epic=${shellWord(epic)}\nexport ORCH_EPIC=${shellWord(epic)}\n${options.max === 'none' ? 'unset ORCH_MAX' : `export ORCH_MAX=${options.max}`}`);
  });
}

async function closeHandoffs(epics: readonly BeadId[]): Promise<void> {
  if (epics.length === 0) return;
  const sources = await dep.list(epics, 'discovered-from');
  for (const { id, status } of sources) {
    if (status === 'closed') continue;
    const handoff = await show(id, 'optional');
    const actor = handoff && handoffActor(handoff);
    if (actor && handoff?.status === 'in_progress') await close(id, { actor });
  }
}

async function clearSession(terminal: TerminalId, signal: AbortSignal): Promise<void> {
  const fence = offFence(terminal);
  await mkdir(dirname(fence), { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  await writeFile(fence, '', { mode: 0o600, signal });
  signal.throwIfAborted();
  await clearActiveSession(terminal);
  await setContextLabel(terminal, '', signal);
  await markPane(terminal, undefined);
}

function scopedReviews(epic: BeadId) {
  return readBeads(['list', '--status', 'open,in_progress,blocked', '--limit', '0', ...metadataField('scoped_epic', epic)]);
}

export async function closeScopedSessionUnlocked(terminal: TerminalId, epic: BeadId, signal: AbortSignal): Promise<void> {
  const session = await show(epic);
  if (session.metadata['scoped'] !== true || session.metadata['session'] !== terminal || session.status === 'closed') return;
  if ((await scopedReviews(epic)).length) return;
  await clearSession(terminal, signal);
  const actor = `o-${terminal}`;
  await addComment(epic, actor, 'event=mode flags=--off max=none');
  if ((await children(epic)).every((child) => child.status === 'closed')) await close(epic, { actor });
  await rm(offFence(terminal), { force: true });
}

async function off(): Promise<void> {
  const terminal = await requireOrchestrator();
  const actor = `o-${terminal}`;
  const known = await activeEpics(terminal).catch((error: unknown) => {
    if (!(error instanceof CommandError)) throw error;
    return undefined;
  });
  const pinned = known?.[0];
  await withLocks({ session: terminal, ...(pinned ? { group: { kind: 'epic', id: pinned.id } } : {}) }, async (signal) => {
    const current = await activeEpics(terminal).catch(async (error: unknown) => {
      if (!(error instanceof CommandError)) throw error;
      await clearSession(terminal, signal);
      await pingBeads();
      throw error;
    });
    const epic = current[0];
    if (epic && epic.id !== pinned?.id) throw new CommandError('session epic changed before off; retry');
    await clearSession(terminal, signal);
    await pingBeads();
    if (epic) {
      await addComment(epic.id, actor, 'event=mode flags=--off max=none');
      if ((await children(epic.id)).every((child) => child.status === 'closed')) await close(epic.id, { actor });
    }
    const closed = await beads(['list', '--type', 'epic', ...metadataField('session', terminal), '--status', 'closed', '--limit', '0', '--brief', '--json']);
    await closeHandoffs(closed.map(({ id }) => id));
    signal.throwIfAborted();
    await rm(offFence(terminal), { force: true });
    signal.throwIfAborted();
    console.log('unset ORCH_EPIC\nunset ORCH_MAX');
  });
}

const statusUsage = 'usage: orch session status [<epic>] [--live | --summary | --ready] | orch session status --all-sessions';
const eventPattern = /^event=[a-z-]+( |$)/;
const skillsDir = resolve(import.meta.dirname, '../../skills/productivity');

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? '';
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byCreation(a: Bead, b: Bead): number {
  return compareText(a.created_at, b.created_at) || compareText(a.id, b.id);
}

async function sessionEpic(explicit?: BeadId): Promise<BeadId | undefined> {
  const epic = explicit || process.env['ORCH_EPIC'];
  if (epic) {
    if (!isBeadId(epic)) throw new CommandError('invalid session epic ID');
    return epic;
  }
  const terminal = process.env['HC_TERMINAL_ID'];
  if (isTerminalId(terminal)) return (await activeEpics(terminal))[0]?.id;
}

async function terminalState(address: TerminalId): Promise<string> {
  const term = await maybeTerminal(address);
  if (!term) return 'gone';
  const { status, bg } = await effectiveStatus(term);
  return bg > 0 ? `working (bg=${bg})` : status || term.state;
}

async function* table(epic: BeadId, live: boolean, options: { readonly history?: readonly BeadComment[]; readonly attention?: boolean } = {}): AsyncGenerator<string> {
  const tasks = (await children(epic)).toSorted(byCreation);
  const notes = (options.history ?? await comments(epic)).filter(({ text }) => /^event=note( |$)/.test(text)).length;
  yield `| Task | Worker | Event | Result | Evidence | Since |${live ? ' Live |' : ''}\n`;
  yield `| --- | --- | --- | --- | --- | --- |${live ? ' --- |' : ''}\n`;
  const attention: string[] = [];
  const targets = options.attention ? (await Promise.all(tasks.map(({ id }) => children(id)))).flat() : [];
  const all = [...tasks, ...targets];
  const histories = await Promise.all(all.map((task) => comments(task.id)));
  for (const [index, task] of all.entries()) {
    const events = (histories[index] ?? []).filter(({ text }) => eventPattern.test(text)).toSorted(byCommentCreation);
    const latest = events.at(-1);
    let worker: string | undefined;
    let terminal: TerminalId | undefined;
    for (const { text } of events.toReversed()) {
      const dispatch = firstLine(text);
      if (!dispatch.startsWith('event=dispatched ')) continue;
      const agent = /(?:^| )agent=([^ ]+)/.exec(dispatch)?.[1];
      if (!agent?.startsWith('w-')) continue;
      worker = agent;
      const address = /(?:^| )terminal=([^ ]+)/.exec(dispatch)?.[1];
      if (isTerminalId(address)) terminal = address;
      break;
    }
    const line = firstLine(latest?.text ?? '');
    const evidence = [line.replace(/^event=[^ ]+ ?/, ''), ...task.evidence];
    const cells = [task.key ?? task.id, (worker ?? '') + (terminal ? ` (${terminal})` : ''),
      /(?:^| )event=([^ ]+)/.exec(line)?.[1] ?? '', task.status,
      evidence.filter(Boolean).join(' '), latest?.created_at ?? task.created_at];
    const activity = live && terminal ? await terminalState(terminal) : '';
    if (options.attention && task.status !== 'closed') {
      const parsed = events.map(parseEvent).filter((event) => event !== undefined);
      const dispatch = parsed.findLast((event) => event.name === 'dispatched');
      const last = parsed.at(-1);
      if (activity && !parsed.some((event) => event.name === 'report')) {
        if (activity === 'idle' || activity === 'done') attention.push(`${task.id}: agent idle with no report`);
        if (activity === 'gone') attention.push(`${task.id}: agent unavailable with no report`);
      }
      if (parsed.findLastIndex(({ name }) => name === 'merged') > parsed.findLastIndex(({ name }) => name === 'settled')) attention.push(`${task.id}: merged but unsettled`);
      if (last?.name === 'report') attention.push(`${task.id}: report waiting`);
      if (task.blockedReason === 'needs-user') attention.push(`${task.id}: open question`);
      else if (task.status === 'blocked' || task.blockedReason) attention.push(`${task.id}: blocked`);
      if (last?.fields.get('result') === 'uncertain' || dispatch && dispatch.fields.get('result') !== 'working') attention.push(`${task.id}: uncertain effect`);
    }
    if (index >= tasks.length) continue;
    if (live) cells.push(activity);
    yield `| ${cells.map((cell) => cell.replace(/[\r\n\t]/g, ' ').replaceAll('|', '&#124;')).join(' | ')} |\n`;
  }
  yield `\n${notes} notes (all).\n`;
  if (attention.length) yield `\nNeeds attention:\n${attention.map((line) => `- ${line}`).join('\n')}\n`;
}

function summaryEvents(history: readonly BeadComment[]) {
  return history.flatMap(({ author, text, created_at, id }) => {
    const line = firstLine(text);
    const name = /^event=([a-z-]+)( |$)/.exec(line)?.[1];
    if (!name || !author.startsWith('o-')) return [];
    return [{ name, line, stamp: commentStamp(created_at), id }];
  }).toSorted((a, b) => compareText(a.stamp, b.stamp) || byCommentId(a.id, b.id));
}

async function summary(epic: BeadId): Promise<string> {
  const tasks = (await children(epic)).toSorted(byCreation);
  const epicEvents = summaryEvents(await comments(epic));
  const taskEvents: ReturnType<typeof summaryEvents> = [];
  const results: string[] = [];
  for (const task of tasks) {
    const parentEvents = summaryEvents(await comments(task.id));
    const targets = (await children(task.id)).filter(({ key }) => key !== undefined).toSorted(byCreation);
    const units = targets.length > 0 ? [] : [parentEvents];
    for (const event of parentEvents) taskEvents.push(event);
    for (const target of targets) {
      const events = summaryEvents(await comments(target.id));
      for (const event of events) taskEvents.push(event);
      units.push(events);
    }
    for (const events of units) {
      const settled = events.findLast(({ name }) => name === 'settled');
      results.push((settled && eventField(settled.line, 'result')) ?? 'unsettled');
    }
  }
  const modes = epicEvents.filter(({ name }) => name === 'mode');
  const firstMode = modes[0];
  if (!firstMode) throw new CommandError('no event=mode comment on the epic');
  const max = eventField(modes.at(-1)?.line ?? '', 'max');
  const agreed = epicEvents.filter(({ name }) => name === 'note')
    .map(({ line }) => eventField(line, 'prs_agreed')).findLast((value) => value !== undefined);
  let end = epicEvents.at(-1)?.stamp ?? firstMode.stamp;
  const merged = new Set<string>();
  for (const { name, line, stamp } of taskEvents) {
    if (stamp > end) end = stamp;
    if (name === 'merged' && stamp >= firstMode.stamp) {
      const pr = eventField(line, 'pr');
      if (pr !== undefined) merged.add(pr);
    }
  }
  const duration = (Date.parse(`${end.split('.')[0]}Z`) - Date.parse(`${firstMode.stamp.split('.')[0]}Z`)) / 1_000;
  const hours = Math.floor(duration / 3_600);
  const minutes = String(Math.floor((duration % 3_600) / 60)).padStart(2, '0');
  const count = (result: string) => results.filter((value) => value === result).length;
  return [
    `${results.length} tasks`, `${hours}h${minutes}m`,
    ...['succeeded', 'failed', 'blocked'].map((result) => `${count(result)} ${result}`),
    ...['abandoned', 'uncertain', 'unsettled'].filter((result) => count(result) > 0)
      .map((result) => `${count(result)} ${result}`),
    `PRs merged ${merged.size}${agreed === undefined ? ' (no agreed count)' : ` of ${agreed} agreed`}`,
    ...(max === undefined || max === 'none' ? [] : [`max ${max} working`]),
  ].join(', ');
}

function latestMode(history: readonly BeadComment[]): string | undefined {
  return summaryEvents(history).findLast(({ name }) => name === 'mode')?.line;
}

async function ready(epic: BeadId): Promise<void> {
  const list = (parent: BeadId) => readBeads(['list', '--parent', parent, '--all', '--limit', '0']);
  const rows = await list(epic);
  const tasks = rows.map((bead) => ({ bead, batch: undefined }));
  const candidates = [...tasks, ...(await Promise.all(rows.filter((batch) => isBatchOf(batch, epic)).map(async (batch) =>
    (await list(batch.id)).map((bead) => ({ bead, batch }))))).flat()];
  for (const task of candidates.toSorted((a, b) => compareText(a.bead.created_at, b.bead.created_at) || compareText(a.bead.id, b.bead.id))) {
    if (await isFirstDispatchReady(task.bead, epic, task.batch)) process.stdout.write(`${task.bead.id}\n`);
  }
}

const statusModes = ['--live', '--summary', '--ready', '--all-sessions'] as const;
type StatusMode = typeof statusModes[number];

export async function showStatus(mode: StatusMode | undefined, explicit: BeadId | undefined): Promise<void> {
  if (mode === '--all-sessions') {
    let shown = false;
    for (const epic of (await activeEpics()).toSorted(byCreation)) {
      if (!epic.session || existsSync(offFence(epic.session))) continue;
      const history = await comments(epic.id);
      if (!isActiveMode(latestMode(history))) continue;
      process.stdout.write(`${shown ? '\n' : ''}Epic: ${epic.id}\n`);
      for await (const chunk of table(epic.id, false, { history, attention: true })) process.stdout.write(chunk);
      shown = true;
    }
    if (!shown) process.stdout.write('No active sessions.\n');
    return;
  }
  const epic = await sessionEpic(explicit);
  if (!epic) {
    throw new CommandError(process.env['HC_TERMINAL_ID'] ? 'no session epic' : 'no session epic: set ORCH_EPIC or HC_TERMINAL_ID');
  }
  await show(epic, 'exists');
  if (mode === '--summary') process.stdout.write(`${await summary(epic)}\n`);
  else if (mode === '--ready') await ready(epic);
  else for await (const chunk of table(epic, mode === '--live', { attention: true })) process.stdout.write(chunk);
}

async function contextTable(epic: BeadId, history: readonly BeadComment[]): Promise<string> {
  let view = '';
  try {
    for await (const chunk of table(epic, true, { history })) view += chunk;
  } catch (error) {
    if (!(error instanceof CommandError || error instanceof SyntaxError)) throw error;
    view = '';
    for await (const chunk of table(epic, false, { history })) view += chunk;
  }
  return view;
}

function renderContext(epic: BeadId, line: string, view?: { readonly scoped: boolean; readonly table: string; readonly reviews: readonly Bead[] }): string {
  const root = process.env['ORCH_MODE_SKILL_DIR'] || join(skillsDir, 'orchestrate-mode');
  const scoped = view?.scoped ?? eventField(line, 'scope') === 'scoped';
  const mode = scoped ? 'Scoped orchestrator session (swarm-mind)' : 'Orchestrator mode ON (orchestrate-mode)';
  const skill = scoped ? 'the swarm-mind skill' : join(root, 'SKILL.md');
  const reviews = !scoped || !view ? '' : 'Active reviews: '
    + (view.reviews.map(({ id, assignee, status }) => `${id} (${assignee || 'unassigned'}, ${status})`).join(', ') || 'none') + '\n\n';
  return `${mode}. Latest mode event: ${line}\n`
    + `Read ${skill} and run orch --skill. Epic: ${epic}\n\n${reviews}`
    + (view === undefined
      ? 'Warning: bd is unavailable; showing locally saved mode only. Restore bd and run orch session context orchestrator before acting.\n'
      : `Use this live session table, not the compaction summary.\n\n${view.table}`);
}

async function invalidateInactiveSession(terminal: TerminalId, epic?: BeadId): Promise<void> {
  if (!(await readActiveSession(terminal))) return;
  await withLocks(sessionGroup(terminal), async (signal) => {
    const cached = await readActiveSession(terminal);
    if (!cached || (epic && cached.epic !== epic)) return;
    const inactive = epic
      ? eventField(latestMode(await comments(epic)) ?? '', 'flags') === '--off'
      : (await activeEpics(terminal)).length === 0;
    signal.throwIfAborted();
    if (inactive) await clearActiveSession(terminal);
  });
}

async function orchestratorContext(): Promise<string> {
  const address = process.env['HC_TERMINAL_ID'];
  const terminal = isTerminalId(address) ? address : undefined;
  if (terminal && existsSync(offFence(terminal))) return '';
  let epic: BeadId | undefined;
  let observedInactive = false;
  try {
    epic = await sessionEpic();
    if (!epic) {
      observedInactive = true;
      if (terminal) await invalidateInactiveSession(terminal);
      return '';
    }
    const session = await show(epic, 'optional');
    if (!session) return '';
    const owner = session.session;
    if (owner && existsSync(offFence(owner))) return '';
    const history = await comments(epic);
    const line = latestMode(history);
    if (owner && line && eventField(line, 'flags') === '--off') {
      observedInactive = true;
      await invalidateInactiveSession(owner, epic);
    }
    if (session.status === 'closed' || !isActiveMode(line)) return '';
    const scoped = session.metadata['scoped'] === true;
    return renderContext(epic, line, { scoped, table: await contextTable(epic, history), reviews: scoped ? await scopedReviews(epic) : [] });
  } catch (error) {
    if (!(error instanceof CommandError) || !terminal) throw error;
    if (observedInactive) return '';
    const local = await readActiveSession(terminal);
    const requested = epic ?? process.env['ORCH_EPIC'];
    if (!local || (requested && local.epic !== requested)) return '';
    try {
      await bd(['ping']);
    } catch (pingError) {
      if (!(pingError instanceof CommandError)) throw pingError;
      if (!existsSync(offFence(terminal))) return renderContext(local.epic, local.mode);
    }
    return '';
  }
}

async function workerContext(): Promise<string> {
  const actor = process.env['BEADS_ACTOR'] ?? '';
  let assigned: BeadId | undefined;
  if (actor) {
    try {
      assigned = (await beads(['list', '--assignee', actor, '--status', 'in_progress', '--sort', 'updated', '--brief', '--limit', '1', '--json']))[0]?.id;
    } catch (error) {
      if (!(error instanceof CommandError || error instanceof SyntaxError)) throw error;
      assigned = undefined; // An unavailable assignee query does not invalidate the launch bead.
    }
  }
  const bead = assigned || process.env['ORCH_BEAD'];
  if (!isBeadId(bead)) return '';
  const skill = await readFile(process.env['ORCH_WORKER_SKILL'] || join(skillsDir, 'orchestrate-worker/SKILL.md'), 'utf8');
  // Fields only: the comment history is the event log, and the latest re-instruction is appended below.
  const shown = await show(bead);
  const task = [`${shown.id}: ${shown.title} [${shown.status}]`, ...(['worktree', 'branch', 'base'] as const).flatMap(key => typeof shown.metadata[key] === 'string' ? [`${key}: ${String(shown.metadata[key])}`] : []),
    `\nDESCRIPTION\n${shown.description}`, `\nACCEPTANCE CRITERIA\n${shown.acceptance}`, `\nDESIGN\n${shown.design}`, `\nNOTES\n${shown.notes}`].join('\n');
  const latest = (await comments(bead)).filter(({ text }) => {
    const fields = firstLine(text).split(' ');
    return fields[0] === 'event=re-instructed' && fields.includes(`agent=${actor}`);
  }).toSorted((a, b) => byCommentCreation(a, b) || compareText(a.id, b.id)).at(-1)?.text;
  return `${skill}\n\n${task.replace(/\n+$/, '')}\n${latest ? `\n${latest.replace(/\n+$/, '')}\n` : ''}`;
}

async function context(_flags: Record<never, never>, role: string): Promise<void> {
  if (role !== 'orchestrator' && role !== 'worker') usage('usage: orch session context orchestrator|worker');
  if (!executable('hc')) throw new CommandError('hc is not on PATH');
  try {
    const text = await (role === 'orchestrator' ? orchestratorContext() : workerContext());
    if (text) process.stdout.write(text);
  } catch (error) {
    // Session startup/compaction must still succeed when context is unavailable.
    if (error instanceof CommandError || error instanceof SyntaxError
      || (error instanceof Error && 'syscall' in error)) return;
    throw error;
  }
}

const modeText = textFlags('mode', 'Orchestration mode flags.');

export const routes = buildRouteMap({
  docs: { brief: 'Manage orchestration sessions.' },
  routes: {
    init: buildCommand({
      func: init,
      parameters: {
        positional: { kind: 'tuple', parameters: [{ placeholder: 'slug', brief: 'Name for the session epic.', parse: String }] },
        flags: {
          scoped: { kind: 'boolean', default: false, brief: 'Start a temporary scoped session instead of setting a mode.' },
          mode: { ...modeText.inline, placeholder: 'flags' },
          modeFile: modeText.file,
          from: stringFlag('Link an active handoff task.', 'handoff'),
        },
      },
      docs: { brief: 'Activate an orchestration session.' },
    }),
    off: buildCommand({ func: off, parameters: {}, docs: { brief: 'End the active orchestration session.' } }),
    status: buildCommand<{
      readonly live: boolean; readonly summary: boolean; readonly ready: boolean; readonly allSessions: boolean;
    }, readonly [string?]>({
      async func({ live, summary, ready, allSessions }, epic) {
        const enabled = { '--live': live, '--summary': summary, '--ready': ready, '--all-sessions': allSessions };
        const modes = statusModes.filter(mode => enabled[mode]);
        const [mode] = modes;
        if (modes.length > 1 || (epic !== undefined && (!isBeadId(epic) || mode === '--all-sessions'))) usage(statusUsage);
        await showStatus(mode, epic);
      },
      parameters: {
        positional: { kind: 'tuple', parameters: [{ placeholder: 'epic', brief: 'Epic to inspect instead of the active one.', parse: String, optional: true }] },
        flags: {
          live: { kind: 'boolean', default: false, brief: 'Include live terminal state.' },
          summary: { kind: 'boolean', default: false, brief: 'Summarize progress and outcomes.' },
          ready: { kind: 'boolean', default: false, brief: 'List dispatchable tasks.' },
          allSessions: { kind: 'boolean', default: false, brief: 'Show all active sessions; do not specify an epic.' },
        },
      },
      docs: { brief: 'Inspect session progress and attention items.' },
    }),
    watch: buildCommand({
      func: watch,
      parameters: {
        flags: {
          terminal: { kind: 'parsed', variadic: true, default: [], placeholder: 'name', parse: String, brief: 'Watch this terminal.' },
          bead: { kind: 'parsed', variadic: true, default: [], placeholder: 'id', parse: String, brief: 'Watch this bead and its assigned terminal.' },
          timeout: stringFlag('Stop waiting after this duration (default unit: seconds).', 'duration'),
          after: { kind: 'parsed', variadic: true, default: [], placeholder: 'comment-id', parse: String, brief: 'Defer this report comment for this invocation.' },
          once: { kind: 'boolean', default: false, brief: 'Check once without waiting.' },
        },
      },
      docs: { brief: 'Wait for session, terminal or bead activity.' },
    }),
    context: buildCommand({
      func: context,
      parameters: { positional: { kind: 'tuple', parameters: [{ placeholder: 'orchestrator|worker', brief: 'Role whose context to restore.', parse: String }] } },
      docs: { brief: 'Restore context for an orchestrator or worker.' },
    }),
    doctor: buildCommand({ func: doctor, parameters: {}, docs: { brief: 'Check required tools and helper paths.' } }),
  },
});
