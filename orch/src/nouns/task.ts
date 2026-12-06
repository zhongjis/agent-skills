import { settle } from './settle.ts';
import { encode } from '../commands/agent-data.ts';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { addComment, bd, comments, isBeadId } from '../adapters/bd.ts';
import { CommandError, withLocks } from '../adapters/exec.ts';
import { isWorkerTerminal } from '../adapters/hc.ts';
import { task as addTask } from '../commands/intake-task.ts';
import { importTicket } from '../commands/intake-import.ts';
import { handoff } from '../commands/intake-handoff.ts';
import { createBead, databaseLock, dispatchKeyLimit, field, isDispatchKey, readBeads, sessionId, show } from '../commands/intake-data.ts';
import { parseEvent } from '../commands/event-parser.ts';
import { status } from '../commands/session-view.ts';
import { hostTerminal, readInput, requireOrchestrator, sections, textOption, uncertain, usage } from './common.ts';

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export async function task(args: readonly string[]): Promise<void> {
  const [verb, ...rest] = args;
  if (verb === 'settle') return settle(rest);
  if (verb === 'show') {
    if (rest.length !== 1 || !isBeadId(rest[0])) usage('orch task show <task>');
    console.log(await bd(['show', rest[0], '--json'])); return;
  }
  if (verb === 'ready') {
    const { values } = parseArgs({ args: rest, options: { epic: { type: 'string' } } });
    return status([values.epic ?? sessionId(), '--ready']);
  }
  if (verb === 'import') {
    await requireOrchestrator();
    const [url, ...flags] = rest;
    if (!url || !flags.includes('--key')) usage('orch task import <tracker-url> --key <key>');
    const tracker = url.startsWith('https://linear.app/') ? 'linear' : url.startsWith('https://github.com/') ? 'github' : 'jira';
    return importTicket([tracker, url, ...flags]);
  }
  if (verb === 'add' || verb === 'follow-up' || verb === 'handoff') {
    if (verb === 'handoff') await requireOrchestrator();
    const normalized: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] ?? '';
      if (arg === '--flags' && rest[i + 1] !== undefined) normalized.push(`--flags=${rest[++i]}`);
      else normalized.push(arg);
    }
    const { values } = parseArgs({ args: normalized, options: {
      ...(verb === 'add' ? { key: { type: 'string' } } as const : {}),
      file: { type: 'string' }, task: { type: 'string', multiple: true }, kind: { type: 'string' },
      flags: { type: 'string' }, 'flags-file': { type: 'string' },
    } });
    if (!values.file) usage(`orch task ${verb} --file <path|->${verb === 'add' ? ' [--key <slug>]' : ''}${verb === 'follow-up' ? '  (file: "# Title" line, then the gap, its size and area)' : ''}`);
    const body = await readInput(values.file);
    const doc = sections(body);
    const key = slug(doc.title);
    if (!doc.title || (verb !== 'add' && !key)) usage(verb === 'follow-up'
      ? 'file needs a "# Title" first line, then the gap, its size and area (for example under "## Description")'
      : 'file needs a "# Title" first line, then ## Description, ## Acceptance and ## Design sections');
    if (verb === 'follow-up') {
      const terminal = hostTerminal();
      if (!await isWorkerTerminal(terminal)) throw new CommandError('role_denied: follow-up requires a worker terminal');
      const actor = process.env['BEADS_ACTOR'];
      if (!actor) throw new CommandError('follow-up requires BEADS_ACTOR');
      const assigned = (await readBeads(['list', '--status', 'in_progress', '--assignee', actor, '--limit', '0']))
        .toSorted((a, b) => a.updated.localeCompare(b.updated)).at(-1);
      const id = assigned?.id ?? process.env['ORCH_BEAD'];
      if (!isBeadId(id) || (await show(id)).assignee !== actor) throw new CommandError('follow-up requires an assigned bead');
      console.log(await createBead(['--title', doc.title, '--type', 'task', '--status', 'deferred', '--labels', 'follow-up',
        '--deps', `discovered-from:${id}`, '--actor', actor], body)); return;
    }
    await requireOrchestrator();
    if (verb === 'add') {
      const explicitKey = typeof values['key'] === 'string' ? values['key'] : undefined;
      if (explicitKey !== undefined && !isDispatchKey(explicitKey)) usage(`--key must be a lowercase slug (a-z, 0-9, - and _) of at most ${dispatchKeyLimit} characters, e.g. a2a-885`);
      if (explicitKey === undefined && !key) usage('file needs # Title');
      const boundary = key.lastIndexOf('-', dispatchKeyLimit);
      const dispatchKey = explicitKey ?? (key.length <= dispatchKeyLimit ? key : key.slice(0, boundary > 0 ? boundary : dispatchKeyLimit));
      const targets = (doc.sections.get('targets') ?? '').split('\n').filter((line) => line.trim()).map((line) => {
        const name = /^-\s+(.+)$/.exec(line)?.[1];
        if (!name || !slug(name)) usage('## Targets needs one - <target> per line');
        return { key: slug(name), title: `${doc.title}: ${name}` };
      });
      return addTask(['add', '--json', JSON.stringify({ title: doc.title, key: dispatchKey, description: doc.sections.get('description') ?? '',
        acceptance: doc.sections.get('acceptance') ?? '', design: doc.sections.get('design') ?? '', targets })]);
    }
    const flags = await textOption(values, 'flags');
    try {
      return await handoff(['--json', JSON.stringify({ slug: key, title: doc.title, description: body,
        tasks: values.task ?? [], ...(values.kind ? { kind: values.kind } : {}), flags: flags ?? '' })]);
    } catch (error) {
      if (error instanceof CommandError && /unknown-state|peer.*(verified|top-level|start)|ambiguous handoff|launch connection lost|cannot open tab/.test(error.message)) uncertain(error.message);
      throw error;
    }
  }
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
    if (!name || !['note', 'queued', 'blocked', 'ready', 'claims', 'decided'].includes(name)) throw new CommandError('invalid event name');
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
