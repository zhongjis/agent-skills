import { randomUUID } from 'node:crypto';
import { buildCommand } from '@stricli/core';
import { addComment, comments, create, databaseLock, field, isBeadId, readBeads, show, update } from './bd.ts';
import { CommandError, hostTerminal, readInput, requireOrchestrator, usage } from './exec.ts';
import { encode } from './activity.ts';
import { hasReport, parseEvent } from './events.ts';
import { withLocks } from './exec.ts';
import { callerTerminal } from './hc.ts';
import { readTextFlag, stringFlag, textFlags } from './flags.ts';

export async function followUp(title: string, body: string): Promise<void> {
  const terminal = hostTerminal();
  if (!(await callerTerminal(terminal)).isWorker) throw new CommandError('role_denied: follow-up requires a worker terminal');
  const actor = process.env['BEADS_ACTOR'];
  if (!actor) throw new CommandError('follow-up requires BEADS_ACTOR');
  const assigned = (await readBeads(['list', '--status', 'in_progress', '--assignee', actor, '--limit', '0']))
    .toSorted((a, b) => a.updated.localeCompare(b.updated)).at(-1);
  const id = assigned?.id ?? process.env['ORCH_BEAD'];
  if (!isBeadId(id) || (await show(id)).assignee !== actor) throw new CommandError('follow-up requires an assigned bead');
  console.log(await create({ title, type: 'task', status: 'deferred', labels: 'follow-up',
    deps: `discovered-from:${id}`, actor, body })); return;
}

type RecordFlags = {
  readonly file?: string;
  readonly body?: string;
  readonly bodyFile?: string;
  readonly question?: string;
  readonly by?: string;
};

async function taskRecord(verb: 'note' | 'ask' | 'answer', flags: RecordFlags, [id, name, ...inputs]: readonly string[]): Promise<void> {
  if (!isBeadId(id)) usage(`orch task ${verb} <task>`);
  const file = flags.file;
  const text = await readTextFlag('body', flags.body, flags.bodyFile);
  if (file && text !== undefined) usage('give --file or --body/--body-file, not both');
  const body = file ? await readInput(file) : text ?? '';
  const terminal = await requireOrchestrator();
  const actor = `o-${terminal}`;
  const fields = new Map<string, string>();
  if (verb === 'note') {
    if (!name || !['note', 'queued', 'blocked', 'ready', 'claims', 'decided', 'acked'].includes(name)) throw new CommandError('invalid event name');
    for (const input of inputs) {
      const match = /^([a-z][a-z0-9_-]*)=(.*)$/s.exec(input);
      const key = match?.[1], value = match?.[2];
      if (!key || value === undefined || key === 'event' || fields.has(key)) throw new CommandError('invalid event field');
      if (/[\r\n]/.test(value) || value.length > 200) usage(`refused: ${key}= must be one line of at most 200 characters; put long text in the body with --file`);
      fields.set(key, value);
    }
    if (name === 'blocked' && fields.get('reason') === 'needs-user') throw new CommandError('needs-user requires orch task ask');
    if (name === 'ready' || name === 'claims') {
      if (!/^[a-f0-9]{7,40}$/.test(fields.get('head') ?? '')) throw new CommandError(`${name} requires head=<sha>`);
      if (name === 'claims' && !['clear', 'open'].includes(fields.get('result') ?? '')) throw new CommandError('claims requires result=clear|open');
      if (fields.has('fallback') && fields.get('fallback') !== 'local') throw new CommandError('ready fallback must be local');
    }
    if (name === 'decided' && (fields.get('by') !== 'orchestrator' || !fields.get('q')?.trim() || !fields.get('a')?.trim() || fields.has('question'))) {
      throw new CommandError('decided requires by=orchestrator q= a=; questions use task answer');
    }
  } else if (name !== undefined || !file || !body.trim()) usage(`orch task ${verb} <task> --file <path|->`);
  let owner = await show(id);
  while (owner.parents[0]) owner = await show(owner.parents[0]);
  const group = { kind: 'epic', id: owner.id } as const;
  await withLocks({ group, repo: await databaseLock() }, async () => {
    const current = await show(id);
    if (field(owner.metadata, 'session') && field(owner.metadata, 'session') !== terminal) throw new CommandError('task must belong to the owning orchestration session');
    const history = await comments(id);
    if (name === 'acked' && (fields.size !== 1 || !hasReport(history, fields.get('report')))) {
      throw new CommandError('acked requires report=<comment-id> for a report on this bead');
    }
    const latest = history.findLast((comment) => comment.author === actor && parseEvent(comment)?.name === 'blocked' && parseEvent(comment)?.fields.get('reason') === 'needs-user');
    const question = latest && parseEvent(latest)?.fields.get('question');
    const open = current.metadata['blocked_reason'] === 'needs-user' && question === current.metadata['blocked_question'];
    let event = name ?? '';
    if (verb === 'ask') {
      if (open || current.metadata['blocked_reason'] === 'needs-user') throw new CommandError('one open question per task');
      event = 'blocked'; fields.set('reason', 'needs-user'); fields.set('question', randomUUID());
    }
    if (verb === 'answer') {
      const requested = flags.question;
      if (!requested || !open || requested !== question) throw new CommandError('stale answer: question is not open');
      const by = flags.by ?? 'user';
      if (by !== 'user' && by !== 'orchestrator') usage('--by user|orchestrator');
      event = 'decided'; fields.set('question', requested); fields.set('by', by);
      fields.set('q', latest ? parseEvent(latest)?.body ?? '' : ''); fields.set('a', body);
      if (history.some((comment) => comment.author === actor && parseEvent(comment)?.name === 'decided' && parseEvent(comment)?.fields.get('question') === question)) throw new CommandError('stale answer: already answered');
    }
    await addComment(id, actor, [`event=${event}`, ...[...fields].map(([key, value]) => `${key}=${encode(value)}`)].join(' ') + (body ? `\n\n${body}` : ''));
    if (verb === 'ask') {
      await update(id, { actor, set: { blocked_reason: 'needs-user', blocked_question: String(fields.get('question')) } });
      console.log(`question=${fields.get('question')}`);
    }
    if (verb === 'answer') await update(id, { actor, unset: ['blocked_reason', 'blocked_question'] });
    if (name === 'ready') await update(id, { actor, set: { head_sha: String(fields.get('head')) } });
  });
}

const bodyText = textFlags('body', 'Short event body.');
const recordFlags = {
  file: stringFlag('Read the body from a file or stdin (-).', 'path|-'),
  body: bodyText.inline,
  bodyFile: bodyText.file,
  question: stringFlag('ID of the question to answer.', 'id'),
  by: stringFlag('Answer author: user or orchestrator (default = user).', 'author'),
} as const;

const taskArgument = { placeholder: 'task', brief: 'Task bead ID.', parse: String } as const;

export const note = buildCommand({
  func: (flags: RecordFlags, ...args: readonly string[]) => taskRecord('note', flags, args),
  parameters: {
    flags: recordFlags,
    positional: { kind: 'array', minimum: 2, parameter: { placeholder: 'task/event/k=v', brief: 'Task bead ID, event name, then optional key=value fields.', parse: String } },
  },
  docs: { brief: 'Record an event on a task.' },
});

export const ask = buildCommand({
  func: (flags: RecordFlags, task: string) => taskRecord('ask', flags, [task]),
  parameters: { flags: recordFlags, positional: { kind: 'tuple', parameters: [taskArgument] } },
  docs: { brief: 'Block a task on a question for the user.' },
});

export const answer = buildCommand({
  func: (flags: RecordFlags, task: string) => taskRecord('answer', flags, [task]),
  parameters: { flags: recordFlags, positional: { kind: 'tuple', parameters: [taskArgument] } },
  docs: { brief: 'Record an answer to a task’s open question.' },
});
