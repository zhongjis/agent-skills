import { mkdir, readFile, rename, rm, writeFile, access, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { isBeadId, activeEpics, addComment, bd, beads, children, close, create, dep, field, json, object, readBeads, show, comments, isBatchOf, isFirstDispatchReady, metadataField, update } from './bd.ts';
import type { BeadId, Bead, BeadComment } from './bd.ts';
import { CommandError, sha256, stateDir, executable, run, withLocks, requireOrchestrator, usage } from './exec.ts';
import { hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { constants, existsSync } from 'node:fs';
import { git, githubRepoOf, sourceOrigins } from './git-repo.ts';
import { encode, effectiveStatus, maybeTerminal } from './activity.ts';
import { byCommentId, byCommentCreation, commentStamp, eventField, parseEvent } from './events.ts';
import { watch } from './watch.ts';
import { emit, jsonFlag, requiredFlag, readTextFlag, stringFlag, textFlags, usageLine } from './flags.ts';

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
    throw new CommandError('Invalid local orch session state', 1, '', { error: 'invalid_session_state' });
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

const helperPaths = ['ORCH_REVIEW_DIFF', 'ORCH_WORKER_SKILL', 'ORCH_MODE_SKILL_DIR'] as const;
const initUsage = '--name <slug> (--mode <flags> | --mode-file <path|-> | --scoped) [--from <handoff>] [--json]';

type JsonFlags = { readonly json: boolean };

async function doctor({ json }: JsonFlags): Promise<void> {
  const hasBd = executable('bd');
  const hasHc = executable('hc');
  let rawVersion = '';
  let versionError: string | undefined;
  let versionExit = 1;
  if (hasBd) {
    try {
      rawVersion = (await bd(['--version'])).trim();
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      versionError = error.message;
      versionExit = error.code;
    }
    const [, major = '0', minor = '0', patch = '0', prerelease] = /^bd version (\d+)\.(\d+)\.(\d+)(-[\w.-]+)?\b/.exec(rawVersion) ?? [];
    if (+major < 1 || (+major === 1 && (+minor < 3 || (+minor === 3 && (+patch < 4 || (+patch === 4 && prerelease)))))) {
      versionError ??= `bd >= 1.3.4 required; found ${rawVersion || 'unknown version'}`;
    }
  }
  const bdMessage = hasBd ? versionError : 'bd not found on PATH';
  const hcMessage = hasHc ? undefined : 'hc not found on PATH';
  const helpers = await Promise.all(helperPaths.map(async (name) => {
    const path = process.env[name] || null;
    if (!path) return { name, path, ok: false, message: `${name} is not configured` };
    try {
      const modeSkill = name === 'ORCH_MODE_SKILL_DIR';
      const file = await stat(path);
      if (modeSkill ? !file.isDirectory() : !file.isFile()) throw new CommandError(`${name} has an invalid path: ${path}`, 1, '', { error: 'invalid_helper_path' });
      await access(modeSkill ? join(path, 'SKILL.md') : path, name === 'ORCH_REVIEW_DIFF' ? constants.X_OK : constants.R_OK);
      return { name, path, ok: true };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { name, path, ok: false, message: `${name}: ${error.message}` };
    }
  }));
  const checks = [
    { name: 'bd', version: /^bd version (\S+)/.exec(rawVersion)?.[1] ?? null, ok: bdMessage === undefined, ...(bdMessage ? { message: bdMessage } : {}) },
    { name: 'hc', ok: hasHc, ...(hcMessage ? { message: hcMessage } : {}) },
    ...helpers,
  ];
  const failure = (hasBd ? hcMessage ?? versionError : bdMessage) ?? helpers.find((check) => !check.ok)?.message;
  emit(json, { ok: failure === undefined, checks }, failure === undefined ? `orch session doctor: ${rawVersion}; hc and helper paths available` : undefined);
  // A failing `bd --version` keeps bd's own exit code, as before.
  const exit = hasBd && hasHc && failure === versionError ? versionExit : 1;
  if (failure !== undefined) throw new CommandError(failure, exit, '', { error: 'doctor_failed' });
}

type InitFlags = JsonFlags & {
  readonly scoped: boolean;
  readonly mode?: string;
  readonly modeFile?: string;
  readonly from?: string;
};

async function initOptions(flags: InitFlags, slug: string) {
  const { scoped, mode: rawMode, modeFile, from } = flags;
  if (rawMode !== undefined && modeFile !== undefined) usage('give --mode or --mode-file, not both');
  if (modeFile === '') usage('--mode-file requires a path');
  if (!scoped && rawMode === undefined && modeFile === undefined) usage('orch session init --name <slug> (--mode <flags> | --scoped)');
  if (!slug || slug.startsWith('-') || (from !== undefined && !isBeadId(from)) || (scoped && (rawMode !== undefined || modeFile !== undefined))) {
    usage(`usage: orch session init ${initUsage}`);
  }
  const mode = (await readTextFlag('mode', rawMode, modeFile))?.trim() || 'none';
  const words = mode.split(/\s+/);
  if (words.includes('--off')) throw new CommandError('Use orch session off to end orchestration', 1, '', { error: 'mode_requires_session_off', next: 'orch session off' });
  let max = 'none';
  for (const [i, word] of words.entries()) {
    if (word !== '--max') continue;
    const value = words[i + 1] ?? '';
    if (!/^[1-9][0-9]*$/.test(value)) throw new CommandError(`--max needs a positive integer, got ${value || 'nothing'}`, 1, '', { error: 'invalid_session_max' });
    if (!words.includes('--watch') && !words.includes('--auto')) {
      throw new CommandError('--max needs --watch or --auto: without supervision nothing frees a slot', 1, '', { error: 'max_requires_supervision' });
    }
    max = value;
  }
  return { slug, mode, scoped, max, from };
}

async function pingBeads(): Promise<void> {
  try {
    await bd(['ping']);
  } catch (error) {
    if (error instanceof CommandError) throw new CommandError('shared blocker: bd ping failed; restore the beads service before dispatch', 1, '', { error: 'bd_unreachable' });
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
        throw new CommandError(`${options.from} is not an active handoff task`, 1, '', { error: 'handoff_not_active' });
      }
    }
    const [existing] = await activeEpics(terminal);
    if (existing?.id !== pinned?.id) throw new CommandError('session epic changed before init; retry', 1, '', { error: 'session_epic_changed' });
    if (options.scoped && existing && !existsSync(offFence(terminal)) && isActiveMode(latestMode(await comments(existing.id)))) {
      emit(flags.json, { epic: existing.id, scoped: true, reused: true, env: { ORCH_EPIC: existing.id } },
        `epic=${shellWord(existing.id)}\nexport ORCH_EPIC=${shellWord(existing.id)}`);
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
    const max = options.max === 'none' ? null : options.max;
    emit(flags.json, { epic, scoped: options.scoped, reused: existing !== undefined, env: { ORCH_EPIC: epic, ORCH_MAX: max } },
      `epic=${shellWord(epic)}\nexport ORCH_EPIC=${shellWord(epic)}\n${max === null ? 'unset ORCH_MAX' : `export ORCH_MAX=${max}`}`);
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

/** Ends a scoped session once its last review is gone; returns whether this closed the epic. */
export async function closeScopedSessionUnlocked(terminal: TerminalId, epic: BeadId, signal: AbortSignal): Promise<boolean> {
  const session = await show(epic);
  if (session.metadata['scoped'] !== true || session.metadata['session'] !== terminal || session.status === 'closed') return false;
  if ((await scopedReviews(epic)).length) return false;
  await clearSession(terminal, signal);
  const actor = `o-${terminal}`;
  await addComment(epic, actor, 'event=mode flags=--off max=none');
  const closed = (await children(epic)).every((child) => child.status === 'closed');
  if (closed) await close(epic, { actor });
  await rm(offFence(terminal), { force: true });
  return closed;
}

async function off({ json }: JsonFlags): Promise<void> {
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
    if (epic && epic.id !== pinned?.id) throw new CommandError('session epic changed before off; retry', 1, '', { error: 'session_epic_changed' });
    await clearSession(terminal, signal);
    await pingBeads();
    let openChildren = 0;
    if (epic) {
      await addComment(epic.id, actor, 'event=mode flags=--off max=none');
      openChildren = (await children(epic.id)).filter((child) => child.status !== 'closed').length;
      if (openChildren === 0) await close(epic.id, { actor });
    }
    const closed = await beads(['list', '--type', 'epic', ...metadataField('session', terminal), '--status', 'closed', '--limit', '0', '--brief', '--json']);
    await closeHandoffs(closed.map(({ id }) => id));
    signal.throwIfAborted();
    await rm(offFence(terminal), { force: true });
    signal.throwIfAborted();
    emit(json, { epic: epic?.id ?? null, closed: epic !== undefined && openChildren === 0, open_children: openChildren,
      unset: ['ORCH_EPIC', 'ORCH_MAX'] }, 'unset ORCH_EPIC\nunset ORCH_MAX');
  });
}

const statusUsage = '[<epic>] [--live | --summary | --all-sessions] [--json]';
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
    if (!isBeadId(epic)) throw new CommandError('invalid session epic ID', 1, '', { error: 'invalid_session_epic' });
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

const attentionText = {
  agent_idle_no_report: 'agent idle with no report',
  agent_gone_no_report: 'agent unavailable with no report',
  merged_unsettled: 'merged but unsettled',
  report_waiting: 'report waiting',
  open_question: 'open question',
  blocked: 'blocked',
  uncertain_effect: 'uncertain effect',
} as const;

type Attention = { readonly task: BeadId; readonly reason: keyof typeof attentionText; readonly comment: string | null };

async function statusView(epic: BeadId, live: boolean, options: { readonly history?: readonly BeadComment[]; readonly attention?: boolean }) {
  const tasks = (await children(epic)).toSorted(byCreation);
  const notes = (options.history ?? await comments(epic)).filter(({ text }) => /^event=note( |$)/.test(text)).length;
  const attention: Attention[] = [];
  const rows = [];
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
    const row = { id: task.id, key: task.key ?? null, status: task.status, agent: worker ?? null,
      terminal: terminal ?? null, pr: field(task.metadata, 'pr_url') || null,
      latest: latest ? line.slice('event='.length) : null, since: latest?.created_at ?? task.created_at };
    const activity = live && terminal ? await terminalState(terminal) : '';
    if (options.attention && task.status !== 'closed') {
      const parsed = events.flatMap((comment) => {
        const event = parseEvent(comment);
        return event ? [{ ...event, comment: comment.id }] : [];
      });
      const dispatch = parsed.findLast((event) => event.name === 'dispatched');
      const last = parsed.at(-1);
      const flag = (reason: Attention['reason'], comment: string | null = null) => attention.push({ task: task.id, reason, comment });
      if (activity && !parsed.some((event) => event.name === 'report')) {
        if (activity === 'idle' || activity === 'done') flag('agent_idle_no_report');
        if (activity === 'gone') flag('agent_gone_no_report');
      }
      if (parsed.findLastIndex(({ name }) => name === 'merged') > parsed.findLastIndex(({ name }) => name === 'settled')) flag('merged_unsettled');
      if (last?.name === 'report') flag('report_waiting', last.comment);
      if (task.blockedReason === 'needs-user') flag('open_question');
      else if (task.status === 'blocked' || task.blockedReason) flag('blocked');
      if (last?.fields.get('result') === 'uncertain' || dispatch && dispatch.fields.get('result') !== 'working') flag('uncertain_effect');
    }
    if (index < tasks.length) rows.push({ task: { ...row, ...(live ? { live: activity } : {}) }, evidence: task.evidence });
  }
  return { epic, rows, notes, attention, live };
}

type StatusView = Awaited<ReturnType<typeof statusView>>;

function renderStatus({ rows, notes, attention, live }: StatusView): string {
  let text = `| Task | Worker | Event | Result | Evidence | Since |${live ? ' Live |' : ''}\n`
    + `| --- | --- | --- | --- | --- | --- |${live ? ' --- |' : ''}\n`;
  for (const { task, evidence } of rows) {
    const latest = task.latest ?? '';
    const cells = [task.key ?? task.id, (task.agent ?? '') + (task.terminal ? ` (${task.terminal})` : ''),
      latest.split(' ', 1)[0] ?? '', task.status, [latest.replace(/^[^ ]+ ?/, ''), ...evidence].filter(Boolean).join(' '), task.since];
    if (task.live !== undefined) cells.push(task.live);
    text += `| ${cells.map((cell) => cell.replace(/[\r\n\t]/g, ' ').replaceAll('|', '&#124;')).join(' | ')} |\n`;
  }
  text += `\n${notes} notes (all).\n`;
  if (attention.length) text += `\nNeeds attention:\n${attention.map(({ task, reason }) => `- ${task}: ${attentionText[reason]}`).join('\n')}\n`;
  return text;
}

function statusJson({ epic, rows, notes, attention }: StatusView) {
  return { epic, tasks: rows.map(({ task }) => task), notes, attention };
}

function summaryEvents(history: readonly BeadComment[]) {
  return history.flatMap(({ author, text, created_at, id }) => {
    const line = firstLine(text);
    const name = /^event=([a-z-]+)( |$)/.exec(line)?.[1];
    if (!name || !author.startsWith('o-')) return [];
    return [{ name, line, stamp: commentStamp(created_at), id }];
  }).toSorted((a, b) => compareText(a.stamp, b.stamp) || byCommentId(a.id, b.id));
}

async function summary(epic: BeadId) {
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
  if (!firstMode) throw new CommandError('no event=mode comment on the epic', 1, '', { error: 'session_mode_missing' });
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
  return { epic, tasks: results.length, duration: `${hours}h${minutes}m`,
    succeeded: count('succeeded'), failed: count('failed'), blocked: count('blocked'),
    abandoned: count('abandoned'), uncertain: count('uncertain'), unsettled: count('unsettled'),
    prs_merged: merged.size, prs_agreed: agreed === undefined ? null : Number(agreed), max: max === 'none' ? null : max ?? null,
    agreedText: agreed };
}

function latestMode(history: readonly BeadComment[]): string | undefined {
  return summaryEvents(history).findLast(({ name }) => name === 'mode')?.line;
}

export async function readyTasks(epic: BeadId) {
  await show(epic, 'exists');
  const ready: { readonly id: BeadId; readonly key: string | null; readonly title: string }[] = [];
  const list = (parent: BeadId) => readBeads(['list', '--parent', parent, '--all', '--limit', '0']);
  const rows = await list(epic);
  const tasks = rows.map((bead) => ({ bead, batch: undefined }));
  const candidates = [...tasks, ...(await Promise.all(rows.filter((batch) => isBatchOf(batch, epic)).map(async (batch) =>
    (await list(batch.id)).map((bead) => ({ bead, batch }))))).flat()];
  for (const task of candidates.toSorted((a, b) => compareText(a.bead.created_at, b.bead.created_at) || compareText(a.bead.id, b.bead.id))) {
    const { id, key, title } = task.bead;
    if (await isFirstDispatchReady(task.bead, epic, task.batch)) ready.push({ id, key: key ?? null, title });
  }
  return ready;
}

const statusModes = ['--live', '--summary', '--all-sessions'] as const;
type StatusMode = typeof statusModes[number];

async function showStatus(mode: StatusMode | undefined, explicit: BeadId | undefined, json: boolean): Promise<void> {
  if (mode === '--all-sessions') {
    const views: StatusView[] = [];
    for (const epic of (await activeEpics()).toSorted(byCreation)) {
      if (!epic.session || existsSync(offFence(epic.session))) continue;
      const history = await comments(epic.id);
      if (!isActiveMode(latestMode(history))) continue;
      views.push(await statusView(epic.id, false, { history, attention: true }));
    }
    emit(json, json ? views.map(statusJson) : undefined,
      json ? undefined : views.length ? views.map((view) => `Epic: ${view.epic}\n${renderStatus(view)}`).join('\n') : 'No active sessions.\n');
    return;
  }
  const epic = await sessionEpic(explicit);
  if (!epic) {
    throw new CommandError(process.env['HC_TERMINAL_ID'] ? 'no session epic' : 'no session epic: set ORCH_EPIC or HC_TERMINAL_ID', 1, '',
      { error: 'session_epic_missing' });
  }
  await show(epic, 'exists');
  if (mode === '--summary') {
    const { agreedText, ...data } = await summary(epic);
    emit(json, data, [
      `${data.tasks} tasks`, data.duration,
      ...(['succeeded', 'failed', 'blocked'] as const).map((result) => `${data[result]} ${result}`),
      ...(['abandoned', 'uncertain', 'unsettled'] as const).filter((result) => data[result] > 0).map((result) => `${data[result]} ${result}`),
      `PRs merged ${data.prs_merged}${agreedText === undefined ? ' (no agreed count)' : ` of ${agreedText} agreed`}`,
      ...(data.max === null ? [] : [`max ${data.max} working`]),
    ].join(', '));
  } else {
    const view = await statusView(epic, mode === '--live', { attention: true });
    emit(json, json ? statusJson(view) : undefined, json ? undefined : renderStatus(view));
  }
}

async function contextTable(epic: BeadId, history: readonly BeadComment[]): Promise<string> {
  try {
    return renderStatus(await statusView(epic, true, { history }));
  } catch (error) {
    if (!(error instanceof CommandError || error instanceof SyntaxError)) throw error;
    return renderStatus(await statusView(epic, false, { history }));
  }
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
      throw new CommandError(`worker assignment unavailable: ${error.message}`, 1, '', { error: 'worker_context_unavailable' });
    }
  }
  const bead = assigned || process.env['ORCH_BEAD'];
  if (!isBeadId(bead)) {
    throw new CommandError(`no in_progress bead assigned to ${actor || 'an unset BEADS_ACTOR'} and no valid ORCH_BEAD`, 1, '', { error: 'worker_bead_unresolved', next: 'report a blocker; do not invent work' });
  }
  const skill = await readFile(process.env['ORCH_WORKER_SKILL'] || join(skillsDir, 'orchestrate-worker/SKILL.md'), 'utf8');
  const shown = await show(bead);
  const history = (await comments(bead)).toSorted((a, b) => byCommentCreation(a, b) || compareText(a.id, b.id));
  const named = (name: string) => history.filter(({ text }) => firstLine(text).split(' ')[0] === `event=${name}`);
  const mine = (comment: BeadComment) => firstLine(comment.text).split(' ').includes(`agent=${actor}`);
  // Every instruction since this agent's latest dispatch; earlier ones belong to a previous run.
  const dispatched = history.findLastIndex(comment => firstLine(comment.text).startsWith('event=dispatched ') && mine(comment));
  const instructions = history.filter((comment, index) => index > dispatched && firstLine(comment.text).startsWith('event=re-instructed ') && mine(comment));
  const question = typeof shown.metadata['blocked_question'] === 'string' ? shown.metadata['blocked_question'] : undefined;
  const open = question === undefined ? [] : named('blocked').filter(({ text }) => eventField(firstLine(text), 'question') === question);
  const section = (title: string, rows: readonly BeadComment[]) => rows.length ? [`\n${title}`, ...rows.map(({ id, text }) => `[comment ${id}] ${text.replace(/\n+$/, '')}`)] : [];
  const dependencies = shown.deps.filter(({ type }) => type !== 'parent-child');
  const task = [`${shown.id}: ${shown.title} [${shown.status}]`, ...(['worktree', 'branch', 'base'] as const).flatMap(key => typeof shown.metadata[key] === 'string' ? [`${key}: ${String(shown.metadata[key])}`] : []),
    `\nDESCRIPTION\n${shown.description}`, `\nACCEPTANCE CRITERIA\n${shown.acceptance}`, `\nDESIGN\n${shown.design}`, `\nNOTES\n${shown.notes}`,
    ...(dependencies.length ? ['\nDEPENDENCIES AND LINKED INPUTS', ...dependencies.map(({ type, id, title, status }) => `${type} ${id}: ${title} [${status}]`)] : []),
    ...section('OPEN QUESTION', open), ...section('DECISIONS', named('decided')), ...section('RE-INSTRUCTIONS', instructions)].join('\n');
  return `${skill}\n\n${task.replace(/\n+$/, '')}\n`;
}

async function context({ json }: JsonFlags, role: string): Promise<void> {
  if (role !== 'orchestrator' && role !== 'agent') usage('usage: orch session context orchestrator|agent');
  if (!executable('hc')) throw new CommandError('hc is not on PATH', 1, '', { error: 'hc_missing' });
  if (role === 'agent') {
    // A worker acts on this text, so a failure refuses with the error envelope; the compaction hooks drop a non-zero result.
    try {
      const text = await workerContext();
      if (json) emit(true, { context: text });
      else process.stdout.write(text);
    } catch (error) {
      if (error instanceof SyntaxError || (error instanceof Error && 'syscall' in error)) {
        throw new CommandError(`worker context unavailable: ${error.message}`, 1, '', { error: 'worker_context_unavailable' });
      }
      throw error;
    }
    return;
  }
  try {
    const text = await orchestratorContext();
    if (json) emit(true, { context: text ?? null });
    else if (text) process.stdout.write(text);
  } catch (error) {
    // Session startup/compaction must still succeed when context is unavailable.
    if (error instanceof CommandError || error instanceof SyntaxError
      || (error instanceof Error && 'syscall' in error)) return emit(json, { context: null });
    throw error;
  }
}

const modeText = textFlags('mode', 'Orchestration mode flags.');

export const routes = buildRouteMap({
  docs: { brief: 'Manage orchestration sessions.' },
  routes: {
    init: buildCommand({
      func: (flags: InitFlags & { name: string }) => init(flags, flags.name),
      parameters: {
        flags: {
          name: requiredFlag('Name for the session epic.', 'slug'),
          scoped: { kind: 'boolean', default: false, brief: 'Start a temporary scoped session instead of setting a mode.' },
          mode: { ...modeText.inline, placeholder: 'flags' },
          modeFile: modeText.file,
          from: stringFlag('Link an active handoff task.', 'handoff'),
          json: jsonFlag,
        },
      },
      docs: { brief: 'Activate an orchestration session.', ...usageLine(initUsage) },
    }),
    off: buildCommand({ func: off, parameters: { flags: { json: jsonFlag } }, docs: { brief: 'End the active orchestration session.', ...usageLine('[--json]') } }),
    status: buildCommand<JsonFlags & {
      readonly live: boolean; readonly summary: boolean; readonly allSessions: boolean;
    }, readonly [string?]>({
      async func({ live, summary, allSessions, json }, epic) {
        const enabled = { '--live': live, '--summary': summary, '--all-sessions': allSessions };
        const modes = statusModes.filter(mode => enabled[mode]);
        const [mode] = modes;
        if (modes.length > 1 || (epic !== undefined && (!isBeadId(epic) || mode === '--all-sessions'))) usage(`usage: orch session status ${statusUsage}`);
        await showStatus(mode, epic, json);
      },
      parameters: {
        positional: { kind: 'tuple', parameters: [{ placeholder: 'epic', brief: 'Epic to inspect instead of the active one.', parse: String, optional: true }] },
        flags: {
          live: { kind: 'boolean', default: false, brief: 'Include live terminal state.' },
          summary: { kind: 'boolean', default: false, brief: 'Summarize progress and outcomes.' },
          json: jsonFlag,
          allSessions: { kind: 'boolean', default: false, brief: 'Show all active sessions; do not specify an epic.' },
        },
      },
      docs: { brief: 'Inspect session progress and attention items.', ...usageLine(statusUsage) },
    }),
    watch: buildCommand({
      func: watch,
      parameters: {
        flags: {
          agent: { kind: 'parsed', variadic: true, default: [], placeholder: 'name', parse: String, brief: 'Watch this agent.' },
          terminal: { kind: 'parsed', variadic: true, default: [], placeholder: 'name', parse: String, brief: 'Watch this terminal.' },
          bead: { kind: 'parsed', variadic: true, default: [], placeholder: 'id', parse: String, brief: 'Watch this bead and its assigned terminal.' },
          timeout: stringFlag('Stop waiting after this duration (default unit: seconds).', 'dur'),
          after: { kind: 'parsed', variadic: true, default: [], placeholder: 'comment-id', parse: String, brief: 'Defer this report comment for this invocation.' },
          once: { kind: 'boolean', default: false, brief: 'Check once without waiting.' },
          json: jsonFlag,
        },
      },
      docs: { brief: 'Wait for session, terminal or bead activity.', ...usageLine('[--agent <name>]… [--terminal <name>]… [--bead <id>]… [--timeout <dur>] [--after <comment-id>]… [--once] [--json]') },
    }),
    context: buildCommand({
      func: context,
      parameters: { flags: { json: jsonFlag }, positional: { kind: 'tuple', parameters: [{ placeholder: 'orchestrator|agent', brief: 'Role whose context to restore.', parse: String }] } },
      docs: { brief: 'Restore context for an orchestrator or worker.', ...usageLine('<orchestrator|agent> [--json]') },
    }),
    doctor: buildCommand({ func: doctor, parameters: { flags: { json: jsonFlag } }, docs: { brief: 'Check required tools and helper paths.', ...usageLine('[--json]') } }),
  },
});
