import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { activeEpics, bd, beads, children, comments, isBeadId } from '../adapters/bd.ts';
import type { Bead, BeadComment, BeadId } from '../adapters/bd.ts';
import { CommandError, executable, withLocks } from '../adapters/exec.ts';
import { hc, isTerminalId } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { effectiveStatus } from './agent-data.ts';
import { clearActiveSession, eventField, isActiveMode, offFence, readActiveSession, sessionGroup } from './session-fence.ts';
import { show } from './intake-data.ts';

const statusUsage = 'usage: orch session status [<epic>] [--live | --summary | --ready] | orch session status --all-sessions';
const eventPattern = /^event=[a-z-]+( |$)/;
const skillsDir = resolve(import.meta.dirname, '../../../skills/productivity');

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? '';
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byCreation(a: Bead, b: Bead): number {
  return compareText(a.created_at, b.created_at) || compareText(a.id, b.id);
}

function commentStamp(timestamp: string): string {
  // Keep nanosecond precision and treat an omitted fractional part as zero.
  return timestamp.replace(/(?:\.(\d+))?Z$/, (_, fraction: string | undefined) =>
    `.${(fraction ?? '').padEnd(9, '0').slice(0, 9)}Z`);
}

function byCommentId(a: BeadComment['id'], b: BeadComment['id']): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  if (aNumeric) {
    const delta = BigInt(a) - BigInt(b);
    if (delta !== 0n) return delta < 0n ? -1 : 1;
  }
  return 0;
}

export function byCommentCreation(a: BeadComment, b: BeadComment): number {
  return compareText(commentStamp(a.created_at), commentStamp(b.created_at)) || byCommentId(a.id, b.id);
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

async function terminalState(terminal: TerminalId): Promise<string> {
  try {
    const snapshot: unknown = JSON.parse(await hc(['get', terminal, '--json']));
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new CommandError('hc get: expected a terminal object');
    }
    const status = 'status' in snapshot ? snapshot.status : undefined;
    const nested = status && typeof status === 'object' && 'state' in status ? status.state : undefined;
    const state = (nested === false ? undefined : nested) ?? ('state' in snapshot ? snapshot.state : null);
    const liveState = 'state' in snapshot && typeof snapshot.state === 'string' ? snapshot.state : '';
    const labels = 'labels' in snapshot && snapshot.labels !== null && typeof snapshot.labels === 'object' && !Array.isArray(snapshot.labels)
      ? snapshot.labels as Readonly<Record<string, unknown>> : undefined;
    if (liveState === 'live' && (state === 'idle' || state === 'done')) {
      const eff = await effectiveStatus({ address: terminal, state: liveState, status: state, ...(labels ? { labels } : {}) });
      if (eff.bg > 0) return `working (bg=${eff.bg})`;
    }
    return typeof state === 'string' ? state : JSON.stringify(state ?? null);
  } catch (error) {
    if (error instanceof CommandError && error.code === 3) return 'gone';
    throw error;
  }
}

async function* table(epic: BeadId, live: boolean, history?: readonly BeadComment[]): AsyncGenerator<string> {
  const tasks = (await children(epic)).toSorted(byCreation);
  const notes = (history ?? await comments(epic)).filter(({ text }) => /^event=note( |$)/.test(text)).length;
  yield `| Task | Worker | Event | Result | Evidence | Since |${live ? ' Live |' : ''}\n`;
  yield `| --- | --- | --- | --- | --- | --- |${live ? ' --- |' : ''}\n`;
  for (const task of tasks) {
    const events = (await comments(task.id)).filter(({ text }) => eventPattern.test(text)).toSorted(byCommentCreation);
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
    if (live) cells.push(terminal ? await terminalState(terminal) : '');
    yield `| ${cells.map((cell) => cell.replace(/[\r\n\t]/g, ' ').replaceAll('|', '&#124;')).join(' | ')} |\n`;
  }
  yield `\n${notes} notes (all).\n`;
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
  const tasks = await children(epic);
  const statuses = new Map(tasks.map(({ id, status }) => [id, status]));
  const pending = tasks.filter(({ status }) => status !== 'closed');
  const external = new Set(pending.flatMap(({ blockers }) => blockers).filter((id) => !statuses.has(id)));
  for (const id of external) {
    const [dependency] = await beads(['show', '--json', '--', id]);
    if (dependency) statuses.set(id, dependency.status);
  }
  for (const task of pending.toSorted(byCreation)) {
    if (task.blockers.every((id) => statuses.get(id) === 'closed')) process.stdout.write(`${task.id}\n`);
  }
}

export async function status(args: readonly string[]): Promise<void> {
  let explicit: BeadId | undefined;
  let mode: '--live' | '--summary' | '--ready' | '--all-sessions' | undefined;
  for (const arg of args) {
    if (arg === '--live' || arg === '--summary' || arg === '--ready' || arg === '--all-sessions') {
      if (mode && mode !== arg) throw new CommandError(statusUsage);
      mode = arg;
    } else if (!isBeadId(arg) || explicit) {
      throw new CommandError(statusUsage);
    } else {
      explicit = arg;
    }
  }
  if (mode === '--all-sessions') {
    if (explicit) throw new CommandError(statusUsage);
    let shown = false;
    for (const epic of (await activeEpics()).toSorted(byCreation)) {
      if (!epic.session || existsSync(offFence(epic.session))) continue;
      const history = await comments(epic.id);
      if (!isActiveMode(latestMode(history))) continue;
      process.stdout.write(`${shown ? '\n' : ''}Epic: ${epic.id}\n`);
      for await (const chunk of table(epic.id, false, history)) process.stdout.write(chunk);
      shown = true;
    }
    if (!shown) process.stdout.write('No active sessions.\n');
    return;
  }
  const epic = await sessionEpic(explicit);
  if (!epic) {
    throw new CommandError(process.env['HC_TERMINAL_ID'] ? 'no session epic' : 'no session epic: set ORCH_EPIC or HC_TERMINAL_ID');
  }
  await bd(['show', '--json', '--', epic]);
  if (mode === '--summary') process.stdout.write(`${await summary(epic)}\n`);
  else if (mode === '--ready') await ready(epic);
  else for await (const chunk of table(epic, mode === '--live')) process.stdout.write(chunk);
}

async function contextTable(epic: BeadId, history: readonly BeadComment[]): Promise<string> {
  let view = '';
  try {
    for await (const chunk of table(epic, true, history)) view += chunk;
  } catch (error) {
    if (!(error instanceof CommandError || error instanceof SyntaxError)) throw error;
    view = '';
    for await (const chunk of table(epic, false, history)) view += chunk;
  }
  return view;
}

function renderContext(epic: BeadId, line: string, view?: string): string {
  const root = process.env['ORCH_MODE_SKILL_DIR'] || join(skillsDir, 'orchestrate-mode');
  const quirks = process.env['ORCH_QUIRKS'] || join(skillsDir, 'orchestrate-host/references/agent-quirks.md');
  const flags = ` ${line.replaceAll('=', ' ')} `;
  const auto = flags.includes(' --auto ');
  const references = ['import', 'delegation-contract', 'preflight', 'worker-context'];
  if (auto || flags.includes(' --watch ')) references.push('supervise', 'reap', 'events');
  if (auto) references.push('auto-merge');
  const files = [join(root, 'SKILL.md'), ...references.map((ref) => join(root, `references/${ref}.md`)),
    join(dirname(dirname(quirks)), 'SKILL.md'), quirks];
  const instruction = view === undefined ? '' : ', then act from this table, not from the compaction summary';
  return `Orchestrator mode ON (orchestrate-mode). Latest mode event: ${line}\n`
    + `Read these files in full before any other action${instruction}: ${files.join(', ')}. Epic: ${epic}\n\n`
    + (view ?? 'Warning: bd is unavailable; showing locally saved mode only. Restore bd and run orch session status --live before acting.\n');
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
    const [session] = await beads(['show', '--json', '--', epic]);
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
    return renderContext(epic, line, await contextTable(epic, history));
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
  const [raw] = JSON.parse(await bd(['show', bead, '--json'])) as readonly { readonly notes?: unknown }[];
  const notes = typeof raw?.notes === 'string' ? raw.notes : '';
  const task = [`${shown.id}: ${shown.title} [${shown.status}]`, ...(['worktree', 'branch', 'base'] as const).flatMap(key => typeof shown.metadata[key] === 'string' ? [`${key}: ${String(shown.metadata[key])}`] : []),
    `\nDESCRIPTION\n${shown.description}`, `\nACCEPTANCE CRITERIA\n${shown.acceptance}`, `\nDESIGN\n${shown.design}`, `\nNOTES\n${notes}`].join('\n');
  const latest = (await comments(bead)).filter(({ text }) => {
    const fields = firstLine(text).split(' ');
    return fields[0] === 'event=re-instructed' && fields.includes(`agent=${actor}`);
  }).toSorted((a, b) => byCommentCreation(a, b) || compareText(a.id, b.id)).at(-1)?.text;
  return `${skill}\n\n${task.replace(/\n+$/, '')}\n${latest ? `\n${latest.replace(/\n+$/, '')}\n` : ''}`;
}

export async function context(args: readonly string[]): Promise<void> {
  const role = args[0];
  if (args.length !== 1 || (role !== 'orchestrator' && role !== 'worker')) {
    throw new CommandError('usage: orch session context orchestrator|worker');
  }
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
