import { readFileSync } from 'node:fs';
import { addComment, bd, beads, comments, isBeadId } from '../adapters/bd.ts';
import type { Bead, BeadComment, BeadId } from '../adapters/bd.ts';
import { CommandError, executable, withLocks } from '../adapters/exec.ts';
import { isTerminalId, isWorkerTerminal } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { databaseLock } from './intake-data.ts';
import { validateIssuedAnswer } from './next-answer.ts';

const eventNames = ['mode', 'ticketed', 'dispatched', 'handed-off', 'queued', 're-instructed', 'ready', 'merged', 'released', 'settled', 'reaped', 'blocked', 'decided', 'note', 'adopted'] as const;
const stoppedItems = ['browser', 'compose', 'processes', 'worker', 'reviewer', 'worktree', 'branch', 'remote-branch', 'sibling-branches', 'none'];
const results = ['succeeded', 'abandoned', 'failed', 'blocked', 'uncertain'];
const eventUsage = 'usage: orch event <bead> <event> [k=v...] [--body-file <path|->]';
const decideUsage = 'usage: orch decide <request-id> --answer-file <path|-> [--by user --source chat] | orch decide --bead <bead> --question <id> --answer <text> --by user --source panel';
const http = /^https?:\/\/\S+$/;
const head = /^[0-9a-f]{7,40}$/;
const requestPattern = /^([^:]+):([a-z][a-z-]*):([1-9]\d*):([1-9]\d*|0)$/;

type Fields = ReadonlyMap<string, string>;
type EventName = typeof eventNames[number];
type Recorded = { readonly name: string; readonly fields: Fields; readonly body: string };
type Destination = { readonly id: BeadId; readonly actor: string };
type RecordEvent = { readonly name: EventName; readonly fields: Fields; readonly body: string };

export function parseEvent({ text }: BeadComment): Recorded | undefined {
  const newline = text.indexOf('\n');
  const line = newline < 0 ? text : text.slice(0, newline);
  const name = /^event=([a-z-]+)(?: |$)/.exec(line)?.[1];
  if (!name) return;
  const fields = new Map<string, string>();
  const parts = / ([a-z][a-z0-9_-]*)=("(?:[^"\\]|\\.)*"(?= |$)|.*?(?= [a-z][a-z0-9_-]*=|$))/g;
  for (const [, key, value] of line.matchAll(parts)) {
    if (key === undefined || value === undefined || fields.has(key)) continue;
    fields.set(key, value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1).replace(/\\([\\"nrt])/g, (_, char: string) => {
      if (char === 'n') return '\n';
      if (char === 'r') return '\r';
      if (char === 't') return '\t';
      return char;
    }) : value);
  }
  return { name, fields, body: newline < 0 ? '' : text.slice(newline + 1).replace(/^\n/, '') };
}

function encode(value: string): string {
  if (!/[\n\r\t]|^"| [a-z][a-z0-9_-]*=/.test(value)) return value;
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')}"`;
}

function bodyFile(path: string): string {
  return readFileSync(path === '-' ? 0 : path, 'utf8');
}

function isEventName(name: string | undefined): name is EventName {
  return eventNames.some((event) => event === name);
}

function validate({ name, fields }: RecordEvent): void {
  const pr = fields.get('pr');
  const sha = fields.get('head');
  if (name === 'merged') {
    if (!/^[0-9a-f]{40}$/.test(fields.get('merged_sha') ?? '')) throw new CommandError('merged needs merged_sha=<40-hex sha>');
    if (!http.test(pr ?? '')) throw new CommandError('merged needs pr=<PR URL>');
  }
  if (name === 'ready') {
    if (pr !== undefined && !http.test(pr)) throw new CommandError('ready pr= needs an http(s) URL');
    if (sha !== undefined && !head.test(sha)) throw new CommandError('ready head= needs 7-40 hex characters');
  }
  if (name === 'settled' && !results.includes(fields.get('result') ?? '')) throw new CommandError(`settled needs result=${results.join('|')}`);
  if (name === 'reaped' && !(fields.get('stopped') ?? '').split(',').every((item) => stoppedItems.includes(item))) {
    throw new CommandError(`reaped needs stopped=<comma list of ${stoppedItems.join(', ')}>`);
  }
  if (name !== 'decided') return;
  const by = fields.get('by');
  if (fields.get('question') === '') throw new CommandError('decided question= needs a comment id');
  if (by !== 'user' && by !== 'orchestrator') throw new CommandError('decided needs by=user|orchestrator');
  if (!fields.get('q')?.trim() || !fields.get('a')?.trim()) throw new CommandError('decided needs nonempty q= and a=');
}

async function terminalActor(): Promise<TerminalId> {
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal)) throw new CommandError('orch needs HC_TERMINAL_ID');
  if (await isWorkerTerminal(terminal)) throw new CommandError('orchestrated worker/reviewer terminals may only use orch report');
  return terminal;
}

async function show(id: BeadId): Promise<Bead> {
  const [entry] = await beads(['show', '--json', '--', id]);
  if (entry?.id !== id) throw new CommandError(`bead ${id} not found`);
  return entry;
}

async function lineage(entry: Bead) {
  const seen = new Set<BeadId>();
  let current = entry;
  while (current.parent && !(current.issueType === 'epic' && current.session)) {
    if (seen.has(current.id)) throw new CommandError(`parent cycle at ${current.id}`);
    seen.add(current.id);
    current = await show(current.parent);
  }
  return {
    group: { kind: current.issueType === 'epic' ? 'epic' : 'bead', id: current.id } as const,
    session: current.session,
  };
}

type Lineage = Awaited<ReturnType<typeof lineage>>;

async function withCurrentLineage(id: BeadId, action: (current: Bead, owner: Lineage) => Promise<void>): Promise<void> {
  const { group, session } = await lineage(await show(id));
  await withLocks({ group, repo: await databaseLock() }, async () => {
    const current = await show(id);
    const latest = await lineage(current);
    if (session !== latest.session || group.id !== latest.group.id || group.kind !== latest.group.kind) {
      throw new CommandError(`orchestration session changed for ${id}`);
    }
    await action(current, latest);
  });
}

function questionOf(task: Bead, history: readonly BeadComment[]): BeadComment | undefined {
  if (task.blockedReason !== 'needs-user') return;
  const latest = history.findLast((comment) => {
    if (!comment.author.startsWith('o-')) return false;
    const event = parseEvent(comment);
    return event?.name === 'blocked' && event.fields.get('reason') === 'needs-user';
  });
  return !task.blockedQuestion || latest?.id === task.blockedQuestion ? latest : undefined;
}

function stale(id: BeadId, question: string): CommandError {
  return new CommandError(`stale answer: question ${question} is not the open question on ${id}`);
}

function previousAnswer(history: readonly BeadComment[], fields: Fields): Fields | undefined {
  for (const comment of history.toReversed()) {
    if (!comment.author.startsWith('o-')) continue;
    const event = parseEvent(comment);
    if (event?.name === 'decided' && ['question', 'request'].some((key) => fields.has(key) && event.fields.get(key) === fields.get(key))) {
      return event.fields;
    }
  }
}

function sameAnswer(previous: Fields, next: Fields): boolean {
  return ['question', 'request', 'by', 'q', 'a'].every((key) => previous.get(key) === next.get(key));
}

async function release(destination: Destination, expected: string) {
  const { id, actor } = destination;
  if (questionOf(await show(id), await comments(id))?.id !== expected) {
    console.error(`decided recorded; the needs-user hold of a newer question on ${id} stays`);
    return;
  }
  await bd(['update', '--actor', actor, '--unset-metadata', 'blocked_reason', '--unset-metadata', 'blocked_question', '--', id]);
}

async function record(destination: Destination, event: RecordEvent, task: Bead): Promise<void> {
  const { id, actor } = destination;
  const { name, fields, body } = event;
  validate(event);
  const needsUser = name === 'blocked' && fields.get('reason') === 'needs-user';
  const deciding = name === 'decided';
  const userAnswer = deciding && fields.get('by') === 'user';
  const requested = deciding ? fields.get('question') : undefined;
  const history = deciding ? await comments(id) : [];
  const open = questionOf(task, history);
  const request = deciding ? fields.get('request') : undefined;
  if (userAnswer && requested === undefined && request === undefined) {
    throw new CommandError(`stale answer: specify the current question= or request= on ${id}`);
  }
  if (requested !== undefined && (!userAnswer || requested !== open?.id)) throw stale(id, requested);
  let question = requested;
  const openPrompt = open && parseEvent(open);
  const openRequest = openPrompt?.fields.get('request');
  const effective = new Map(fields);
  let prompt = requested !== undefined ? openPrompt : undefined;
  if (request !== undefined && request !== openRequest) {
    prompt = parseEvent(assertCurrentRequest(task, history, request));
  } else if (open && request !== undefined) {
    const match = requestPattern.exec(request);
    if (!userAnswer || match?.[1] !== id || Number(match[3]) !== (task.generation ?? 1)) throw stale(id, open.id);
    question = open.id;
    prompt = openPrompt;
  }
  if (prompt?.fields.get('format') === 'orch-judgment') {
    const issued = prompt.fields.get('request');
    const match = issued && requestPattern.exec(issued);
    if (!issued || !match || match[1] !== id || Number(match[3]) !== (task.generation ?? 1)) {
      throw new CommandError(`invalid judgment request on ${id}`);
    }
    validateIssuedAnswer({ id: issued, body: prompt.body }, fields.get('a') ?? '', userAnswer ? 'user' : 'orchestrator');
    effective.set('request', issued);
  }
  if (question && !requested) effective.set('question', question);
  const previous = deciding ? previousAnswer(history, effective) : undefined;
  if (previous) {
    if (question && sameAnswer(previous, effective)) {
      await release(destination, question);
      return;
    }
    if (question) throw stale(id, question);
    throw new CommandError(`stale answer: request ${fields.get('request')} has already been answered`);
  }
  const first = [`event=${name}`, ...Array.from(effective, ([key, value]) => `${key}=${encode(value)}`)].join(' ');
  const text = body ? `${first}\n\n${body}` : first;
  await addComment(id, actor, text);
  const updates = new Map<string, string>();
  if (name === 'ready' || name === 'merged') {
    const names = name === 'ready' ? [['pr', 'pr_url'], ['head', 'head_sha']] as const : [['merged_sha', 'merged_sha']] as const;
    for (const [key, metadata] of names) {
      const value = fields.get(key);
      if (value !== undefined) updates.set(metadata, value);
    }
  }
  if (needsUser) {
    const posted = (await comments(id)).findLast((comment) => comment.author === actor && comment.text === text);
    if (!posted) throw new CommandError(`could not locate new question on ${id}`);
    updates.set('blocked_reason', 'needs-user');
    updates.set('blocked_question', posted.id);
  }
  if (updates.size) await bd(['update', '--actor', actor, ...Array.from(updates, ([key, value]) => ['--set-metadata', `${key}=${value}`]).flat(), '--', id]);
  if (deciding && question) await release(destination, question);
}

export async function event(args: readonly string[]): Promise<void> {
  const [id, name, ...inputs] = args;
  if (!isBeadId(id) || !name) throw new CommandError(eventUsage);
  if (!isEventName(name)) throw new CommandError(`invalid event name: ${name}`);
  const fields = new Map<string, string>();
  let body = '';
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i] ?? '';
    if (input === '--body-file') {
      const path = inputs[++i];
      if (!path) throw new CommandError('--body-file requires a path');
      body = bodyFile(path);
      continue;
    }
    const key = /^([a-z][a-z0-9_-]*)=/.exec(input)?.[1];
    if (!key || key === 'event' || fields.has(key)) throw new CommandError(`invalid event field: expected unique k=v, got ${input}`);
    fields.set(key, input.slice(key.length + 1));
  }
  const value = { name, fields, body };
  validate(value);
  const terminal = await terminalActor();
  await withCurrentLineage(id, (current, { session }) => {
    if (session && session !== terminal) throw new CommandError(`event must come from the owning orchestration session for ${id}`);
    return record({ id, actor: `o-${terminal}` }, value, current);
  });
}

type DecisionInput =
  | { readonly source: 'panel'; readonly id: BeadId; readonly question: string; readonly answer: string }
  | { readonly source: 'chat'; readonly id: BeadId; readonly request: string; readonly file: string };

function parseDecision(args: readonly string[]): DecisionInput {
  const [first] = args;
  const panel = first?.startsWith('--') ?? false;
  const opts = new Map<string, string>();
  const keys = panel ? ['--bead', '--question', '--answer', '--by', '--source'] : ['--answer-file', '--by', '--source'];
  for (let i = panel ? 0 : 1; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (key === undefined || value === undefined || !keys.includes(key) || opts.has(key)) throw new CommandError(decideUsage);
    opts.set(key, value);
  }
  if (panel) {
    const id = opts.get('--bead');
    const question = opts.get('--question');
    const answer = opts.get('--answer');
    if (!isBeadId(id) || !question || /\s/.test(question) || !answer?.trim() || Buffer.byteLength(answer) > 32_768
      || opts.get('--by') !== 'user' || opts.get('--source') !== 'panel') throw new CommandError(decideUsage);
    return { source: 'panel', id, question, answer };
  }
  const match = first && requestPattern.exec(first);
  const id = match && match[1];
  const generation = Number(match && match[3]);
  const file = opts.get('--answer-file');
  if (!first || !isBeadId(id) || !file || !Number.isSafeInteger(generation) || (opts.get('--by') ?? 'user') !== 'user'
    || (opts.get('--source') ?? 'chat') !== 'chat') throw new CommandError(decideUsage);
  return { source: 'chat', id, request: first, file };
}

function assertCurrentRequest(task: Bead, history: readonly BeadComment[], request: string): BeadComment {
  const match = requestPattern.exec(request);
  const open = questionOf(task, history);
  const latest = history.findLast((comment) => {
    if (!comment.author.startsWith('o-')) return false;
    const event = parseEvent(comment);
    return (event?.name === 'blocked' || event?.name === 'note') && event.fields.has('request');
  });
  const prompt = latest && parseEvent(latest);
  if (!latest || !prompt || match?.[1] !== task.id || Number(match[3]) !== (task.generation ?? 1)
    || prompt.fields.get('request') !== request || (open && latest !== open)
    || (prompt.name === 'blocked' && prompt.fields.get('reason') === 'needs-user' && !open)) {
    throw new CommandError(`stale answer: request ${request} is not open on ${task.id}`);
  }
  return latest;
}

function decisionFields(input: DecisionInput, current: Bead, history: readonly BeadComment[]): Fields {
  const open = questionOf(current, history);
  const generation = current.generation ?? 1;
  if (input.source === 'panel' && open?.id !== input.question) throw stale(current.id, input.question);
  const matching = input.source === 'chat' ? assertCurrentRequest(current, history, input.request) : open;
  const prompt = matching && parseEvent(matching);
  const request = prompt?.fields.get('request');
  if (request && Number(requestPattern.exec(request)?.[3]) !== generation) throw stale(current.id, open?.id ?? request);
  const question = prompt?.fields.get('q') || prompt?.body || '';
  const answer = input.source === 'panel' ? input.answer : bodyFile(input.file);
  const fields = new Map<string, string>();
  if (request) fields.set('request', request);
  fields.set('source', input.source);
  fields.set('gen', String(generation));
  fields.set('by', 'user');
  if (open) fields.set('question', open.id);
  fields.set('q', question);
  fields.set('a', answer);
  return fields;
}

export async function decide(args: readonly string[]): Promise<void> {
  const input = parseDecision(args);
  const { id } = input;
  const caller = process.env['HC_TERMINAL_ID'];
  if (input.source === 'panel' && caller !== undefined) throw new CommandError('panel decisions require no HC_TERMINAL_ID');
  if (!executable('hc')) throw new CommandError('orch decide needs hc on PATH');
  const terminal = input.source === 'chat' ? await terminalActor() : undefined;
  await withCurrentLineage(id, async (current, { session }) => {
    if (!session || (terminal && terminal !== session)) throw new CommandError(`decision must come from the owning orchestration session for ${id}`);
    const fields = decisionFields(input, current, await comments(id));
    await record({ id, actor: `o-${session}` }, { name: 'decided', fields, body: '' }, current);
  });
}
