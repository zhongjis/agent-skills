import { randomUUID } from 'node:crypto';
import { buildCommand } from '@stricli/core';
import { addComment, comments, create, databaseLock, field, isBeadId, show, update } from './bd.ts';
import type { BeadId } from './bd.ts';
import { CommandError, hostTerminal, readInput, requireOrchestrator, sections, usage } from './exec.ts';
import { encode } from './activity.ts';
import { hasReport, history, parseEvent, requireUnpublished, taskPullRequests } from './events.ts';
import { withLocks } from './exec.ts';
import { requireAssignmentActor, requireLiveAssignment, withAssignmentLock } from './launch.ts';
import { callerTerminal } from './hc.ts';
import { emit, jsonFlag, requiredFlag, stringFlag, usageLine } from './flags.ts';

export async function followUp(title: string, body: string): Promise<BeadId> {
  const caller = await callerTerminal(hostTerminal());
  if (!caller.isWorker || caller.labels['orch-consult']) throw new CommandError('role_denied: follow-up requires a dispatched agent');
  const actor = process.env['BEADS_ACTOR'];
  if (!actor) throw new CommandError('follow-up requires BEADS_ACTOR', 1, '', { error: 'missing_beads_actor' });
  requireAssignmentActor(actor, caller.snapshot['name']);
  return withAssignmentLock(await requireLiveAssignment(actor), ({ id }) => create({ title, type: 'task', status: 'deferred', labels: 'follow-up',
    deps: `discovered-from:${id}`, actor, body }));
}

type JsonFlags = { readonly json: boolean };
type LogFlags = JsonFlags & { readonly file?: string };
type AskFlags = JsonFlags & { readonly file: string };
const answerAuthors = ['user', 'orchestrator'] as const;
const logEvents: readonly string[] = ['note', 'queued', 'blocked', 'ready', 'claims', 'landed'];
type AnswerFlags = AskFlags & { readonly question?: string; readonly by: typeof answerAuthors[number] };
type RecordRequest =
  | ({ readonly verb: 'log'; readonly name: string | undefined; readonly inputs: readonly string[] } & LogFlags)
  | ({ readonly verb: 'ack'; readonly report: string } & JsonFlags)
  | ({ readonly verb: 'ask' } & AskFlags)
  | ({ readonly verb: 'answer' } & AnswerFlags);

async function taskRecord(id: string | undefined, request: RecordRequest): Promise<void> {
  const { verb, json } = request;
  if (!isBeadId(id)) usage(`orch task ${verb} <task>`);
  const body = 'file' in request && request.file ? await readInput(request.file) : '';
  const terminal = await requireOrchestrator();
  const actor = `o-${terminal}`;
  const fields = new Map<string, string>();
  if (verb === 'log') {
    const { name, inputs } = request;
    if (name === 'acked') {
      throw new CommandError('acknowledge a report with orch task ack', 1, '', { error: 'use_task_ack', next: `orch task ack ${id} --report <report-id>` });
    }
    if (!name || !logEvents.includes(name)) {
      throw new CommandError('invalid event name', 1, '', { error: 'invalid_event_name', next: name === 'decided'
        ? `orch task answer ${id} --by orchestrator --file <path|->`
        : `orch task log ${id} --event <${logEvents.join('|')}> [--field key=value]…; free text goes in --file <path|->` });
    }
    for (const input of inputs) {
      const match = /^([a-z][a-z0-9_-]*)=(.*)$/s.exec(input);
      const key = match?.[1], value = match?.[2];
      if (!key || value === undefined || key === 'event' || fields.has(key)) throw new CommandError('invalid event field', 1, '', { error: 'invalid_event_field', next: `orch task log ${id} --event ${name} --field <key>=<value> … (one k=v per argument; free text goes in --file <path|->)` });
      if (/[\r\n]/.test(value) || value.length > 200) usage(`refused: ${key}= must be one line of at most 200 characters; put long text in the body with --file`);
      fields.set(key, value);
    }
    if (name === 'blocked' && fields.get('reason') === 'needs-user') throw new CommandError('needs-user requires orch task ask', 1, '', { error: 'use_task_ask', next: `orch task ask ${id} --file <path|->` });
    if (name === 'ready' || name === 'claims') {
      if (!/^[a-f0-9]{7,40}$/.test(fields.get('head') ?? '')) throw new CommandError(`${name} requires head=<sha>`, 1, '', { error: 'invalid_event_head' });
      if (name === 'ready' && (!/^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\/pull\/[1-9]\d*\/?$/i.test(fields.get('pr') ?? '') || !fields.get('target'))) {
        throw new CommandError('ready requires pr=<GitHub PR URL> and target=<landing branch>', 1, '', { error: 'ready_scope_missing' });
      }
      if (name === 'claims' && !['clear', 'open'].includes(fields.get('result') ?? '')) throw new CommandError('claims requires result=clear|open', 1, '', { error: 'invalid_claims_result' });
      if (fields.has('fallback') && fields.get('fallback') !== 'local') throw new CommandError('ready fallback must be local', 1, '', { error: 'invalid_ready_fallback' });
    }
  } else if (verb !== 'ack' && !body.trim()) usage(`orch task ${verb} <task> --file <path|->`);
  const decision = request.verb === 'answer' && request.question === undefined ? orchestratorDecision(request.by, body) : undefined;
  let owner = await show(id);
  while (owner.parents[0]) owner = await show(owner.parents[0]);
  const group = { kind: 'epic', id: owner.id } as const;
  await withLocks({ group, repo: await databaseLock() }, async () => {
    const current = await show(id);
    if (field(owner.metadata, 'session') && field(owner.metadata, 'session') !== terminal) throw new CommandError('task must belong to the owning orchestration session', 1, '', { error: 'task_not_in_session' });
    switch (request.verb) {
      case 'log': {
        const { name } = request;
        if (name === 'claims' && current.metadata['delivery'] === 'local-squash' && fields.get('head')?.length !== 40) {
          throw new CommandError('local claims require a full 40-hex head', 1, '', { error: 'local_head_invalid' });
        }
        if (name === 'landed') {
          requireUnpublished(current, await history(id));
          const invalid = ['head', 'parent', 'sha'].find(key => !/^[a-f0-9]{40}$/.test(fields.get(key) ?? ''));
          if (invalid) throw new CommandError('landed requires a full 40-hex ' + invalid, 1, '', { error: 'local_receipt_invalid' });
          if (current.metadata['delivery'] !== 'local-squash' || (current.metadata['mode'] !== 'watch' && current.metadata['mode'] !== 'auto')
            || !fields.get('target') || fields.get('target') !== current.metadata['target']) {
            throw new CommandError('landed requires the local target and full head, parent and sha', 1, '', { error: 'local_receipt_invalid' });
          }
        }
        if (name === 'ready') {
          const { urls } = taskPullRequests(current, await history(id));
          const target = field(current.metadata, 'target');
          if (!urls.includes(fields.get('pr') ?? '') || fields.get('target') !== target) {
            throw new CommandError(`ready requires an active PR of ${id} (${urls.join(', ') || 'none'}) and its recorded target (${target || 'missing'})`, 1, '', { error: 'ready_scope_mismatch' });
          }
        }
        const comment = await addComment(id, actor, [`event=${name}`, ...[...fields].map(([key, value]) => `${key}=${encode(value)}`)].join(' ') + (body ? `\n\n${body}` : ''));
        if (name === 'ready') await update(id, { actor, set: { head_sha: String(fields.get('head')) } });
        emit(json, { comment, event: name });
        return;
      }
      case 'ack': {
        if (!hasReport(await comments(id), request.report)) {
          throw new CommandError('ack requires the ID of a report comment on this bead', 1, '', { error: 'not_a_report' });
        }
        await addComment(id, actor, `event=acked report=${request.report}`);
        emit(json, { task: id, acked: request.report });
        return;
      }
      case 'ask': {
        if (current.metadata['blocked_reason'] === 'needs-user') throw new CommandError('one open question per task', 1, '', { error: 'question_already_open' });
        const question = randomUUID();
        await addComment(id, actor, `event=blocked reason=needs-user question=${question}\n\n${body}`);
        await update(id, { actor, set: { blocked_reason: 'needs-user', blocked_question: question } });
        emit(json, { task: id, question, held: true }, `question=${question}`);
        return;
      }
      case 'answer': {
        const { by } = request;
        if (decision) {
          await addComment(id, actor, `event=decided by=orchestrator q=${encode(decision.question)} a=${encode(decision.answer)}`);
          emit(json, { task: id, question: null, by, released: false });
          return;
        }
        const history = await comments(id);
        const latest = history.findLast((comment) => comment.author === actor && parseEvent(comment)?.name === 'blocked' && parseEvent(comment)?.fields.get('reason') === 'needs-user');
        const open = latest && parseEvent(latest);
        const question = open?.fields.get('question');
        if (!open || !question || current.metadata['blocked_reason'] !== 'needs-user' || question !== current.metadata['blocked_question']
          || (request.question !== question && request.question !== latest?.id)) {
          throw new CommandError('stale answer: question is not open', 1, '', { error: 'stale_question' });
        }
        if (history.some((comment) => comment.author === actor && parseEvent(comment)?.name === 'decided' && parseEvent(comment)?.fields.get('question') === question)) {
          throw new CommandError('stale answer: already answered', 1, '', { error: 'stale_question' });
        }
        await addComment(id, actor, `event=decided question=${encode(question)} by=${by} q=${encode(open.body)} a=${encode(body)}\n\n${body}`);
        await update(id, { actor, unset: ['blocked_reason', 'blocked_question'] });
        emit(json, { task: id, question, by, released: true });
        return;
      }
      default: {
        const exhaustive: never = request;
        return exhaustive;
      }
    }
  });
}

/** An orchestrator decision without an open question: the file holds `## Question` and `## Answer`. */
function orchestratorDecision(by: typeof answerAuthors[number], body: string) {
  if (by !== 'orchestrator') usage('--by user answers an open question; give --question <id>');
  const found = sections(body).sections;
  const question = found.get('question'), answer = found.get('answer');
  if (!question || !answer) usage('without --question, --file needs ## Question and ## Answer sections');
  return { question, answer };
}

const bodyFile = requiredFlag('Read the body from a file or stdin (-).', 'path|-');

const taskArgument = { placeholder: 'task', brief: 'Task bead ID.', parse: String } as const;

export const log = buildCommand({
  func: ({ event, field, ...flags }: LogFlags & { event: string; field: readonly string[] }, task: string) =>
    taskRecord(task, { verb: 'log', name: event, inputs: field, ...flags }),
  parameters: {
    flags: {
      event: requiredFlag('Event kind: note, queued, blocked, ready, claims or landed.', 'event'),
      field: { kind: 'parsed', variadic: true, default: [], placeholder: 'key=value', parse: String, brief: 'Event field. Repeat for each field.' },
      file: stringFlag(bodyFile.brief, bodyFile.placeholder), json: jsonFlag,
    },
    positional: { kind: 'tuple', parameters: [taskArgument] },
  },
  docs: { brief: 'Record an event on a task.', ...usageLine('<task> --event <event> [--field <key=value>]… [--file <path|->] [--json]') },
});

export const ack = buildCommand({
  func: (flags: JsonFlags & { report: string }, task: string) => taskRecord(task, { verb: 'ack', ...flags }),
  parameters: { flags: { json: jsonFlag, report: requiredFlag('Report comment ID.', 'report-id') },
    positional: { kind: 'tuple', parameters: [taskArgument] } },
  docs: { brief: 'Acknowledge a report on the task.', ...usageLine('<task> --report <report-id> [--json]') },
});

export const ask = buildCommand({
  func: (flags: AskFlags, task: string) => taskRecord(task, { verb: 'ask', ...flags }),
  parameters: { flags: { file: bodyFile, json: jsonFlag }, positional: { kind: 'tuple', parameters: [taskArgument] } },
  docs: { brief: 'Block a task on a question for the user.', ...usageLine('<task> --file <path|-> [--json]') },
});

export const answer = buildCommand({
  func: (flags: AnswerFlags, task: string) => taskRecord(task, { verb: 'answer', ...flags }),
  parameters: {
    flags: {
      file: { ...bodyFile, brief: 'Read the answer from a file or stdin (-); without --question, a file with ## Question and ## Answer sections.' },
      question: stringFlag('Open question ID or its panel comment ID. Omit to record an orchestrator decision.', 'id'),
      by: { kind: 'enum', values: answerAuthors, brief: 'Answer author: user or orchestrator.' },
      json: jsonFlag,
    },
    positional: { kind: 'tuple', parameters: [taskArgument] },
  },
  docs: { brief: 'Answer a task’s open question, or record an orchestrator decision.', ...usageLine('<task> --by <user|orchestrator> [--question <id>] --file <path|-> [--json]') },
});
