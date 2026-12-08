import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { addComment, bd, comments, createBead, databaseLock, field, isBeadId, readBeads, show } from './bd.ts';
import { CommandError, hostTerminal, readInput, requireOrchestrator, textOption, usage } from './exec.ts';
import { encode } from './activity.ts';
import { hasReport, parseEvent } from './events.ts';
import { withLocks } from './exec.ts';
import { isWorkerTerminal } from './hc.ts';

export async function followUp(title: string, body: string): Promise<void> {
  const terminal = hostTerminal();
  if (!await isWorkerTerminal(terminal)) throw new CommandError('role_denied: follow-up requires a worker terminal');
  const actor = process.env['BEADS_ACTOR'];
  if (!actor) throw new CommandError('follow-up requires BEADS_ACTOR');
  const assigned = (await readBeads(['list', '--status', 'in_progress', '--assignee', actor, '--limit', '0']))
    .toSorted((a, b) => a.updated.localeCompare(b.updated)).at(-1);
  const id = assigned?.id ?? process.env['ORCH_BEAD'];
  if (!isBeadId(id) || (await show(id)).assignee !== actor) throw new CommandError('follow-up requires an assigned bead');
  console.log(await createBead(['--title', title, '--type', 'task', '--status', 'deferred', '--labels', 'follow-up',
    '--deps', `discovered-from:${id}`, '--actor', actor], body)); return;
}

export async function taskRecord(verb: string | undefined, rest: readonly string[]): Promise<void> {
  if (verb !== 'note' && verb !== 'ask' && verb !== 'answer') usage('orch task import|add|show|ready|note|ask|answer|settle|follow-up|handoff');
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    file: { type: 'string' }, body: { type: 'string' }, 'body-file': { type: 'string' },
    question: { type: 'string' }, by: { type: 'string' },
  } });
  const [id, name, ...inputs] = positionals;
  if (!isBeadId(id)) usage(`orch task ${verb} <task>`);
  const text = await textOption(values, 'body');
  if (values.file && text !== undefined) usage('give --file or --body/--body-file, not both');
  const body = values.file ? await readInput(values.file) : text ?? '';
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
  } else if (positionals.length !== 1 || !values.file || !body.trim()) usage(`orch task ${verb} <task> --file <path|->`);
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
      if (!values.question || !open || values.question !== question) throw new CommandError('stale answer: question is not open');
      const by = values.by ?? 'user';
      if (by !== 'user' && by !== 'orchestrator') usage('--by user|orchestrator');
      event = 'decided'; fields.set('question', values.question); fields.set('by', by);
      fields.set('q', latest ? parseEvent(latest)?.body ?? '' : ''); fields.set('a', body);
      if (history.some((comment) => comment.author === actor && parseEvent(comment)?.name === 'decided' && parseEvent(comment)?.fields.get('question') === question)) throw new CommandError('stale answer: already answered');
    }
    await addComment(id, actor, [`event=${event}`, ...[...fields].map(([key, value]) => `${key}=${encode(value)}`)].join(' ') + (body ? `\n\n${body}` : ''));
    if (verb === 'ask') {
      await bd(['update', id, '--set-metadata', 'blocked_reason=needs-user', '--set-metadata', `blocked_question=${fields.get('question')}`, '--actor', actor]);
      console.log(`question=${fields.get('question')}`);
    }
    if (verb === 'answer') await bd(['update', id, '--unset-metadata', 'blocked_reason', '--unset-metadata', 'blocked_question', '--actor', actor]);
    if (name === 'ready') await bd(['update', id, '--set-metadata', `head_sha=${fields.get('head')}`, '--actor', actor]);
  });
}
