import { randomUUID } from 'node:crypto';
import { buildCommand } from '@stricli/core';
import { addComment, comments, workRoot, create, databaseLock, field, isBeadId, show, update } from './bd.ts';
import type { Bead, BeadComment, BeadId } from './bd.ts';
import { currentOwner, hostTerminal, withLocks } from './conversation.ts';
import { finishLine } from './delivery.ts';
import { CommandError, readInput, sections, usage } from './exec.ts';
import { encode } from './activity.ts';
import { history, orchestrator, parseEvent, requireUnpublished, taskPullRequests } from './events.ts';
import { requireAssignmentActor, requireLiveAssignment, withAssignmentLock } from './launch.ts';
import { callerTerminal, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { emit, outputFlags, requiredFlag, stringFlag, usageLine } from './flags.ts';

export async function followUp(title: string, body: string): Promise<BeadId> {
  const caller = await callerTerminal(hostTerminal());
  if (!caller.isWorker || caller.labels['orch-consult']) throw new CommandError('role_denied: follow-up requires a dispatched agent');
  const actor = process.env['BEADS_ACTOR'];
  if (!actor) throw new CommandError('follow-up requires BEADS_ACTOR', 1, '', { error: 'missing_beads_actor' });
  requireAssignmentActor(actor, caller.snapshot['name']);
  return withAssignmentLock(await requireLiveAssignment(actor), ({ id }) => create({ title, type: 'task', status: 'deferred', labels: 'follow-up',
    deps: `discovered-from:${id}`, actor, body }));
}

export type LandingWorker = { readonly actor: string; readonly owner: TerminalId };

export function landingWorker(caller: Awaited<ReturnType<typeof callerTerminal>>): LandingWorker {
  const owner = caller.labels['orch'];
  const role = caller.labels['orch-role'];
  const actor = process.env['BEADS_ACTOR'];
  if (!isTerminalId(owner) || caller.snapshot['state'] !== 'live' || caller.labels['orch-consult'] || (role !== undefined && role !== 'worker')
    || !actor || !/^w-/.test(actor)) {
    throw new CommandError('role_denied: requires the assigned delivery worker', 1, '', { error: 'role_denied' });
  }
  requireAssignmentActor(actor, caller.snapshot['name']);
  return { actor, owner };
}

export async function assignedTask(worker: LandingWorker) {
  const task = await show((await requireLiveAssignment(worker.actor)).bead);
  if (task.assignee !== worker.actor || task.status !== 'in_progress' || (await workRoot(task)).session !== worker.owner) {
    throw new CommandError('requires a unique live assignment matching the caller', 1, '', { error: 'not_assigned' });
  }
  return task;
}

export async function requireReviewRecipient(review: Bead, worker: LandingWorker) {
  const task = await assignedTask(worker);
  if (!task.metadata['review_plan'] || !review.metadata['review_request'] || review.metadata['review_task'] !== task.id
    || review.metadata['scoped_epic'] !== (await workRoot(task)).id) {
    throw new CommandError('not a review of this assignment', 1, '', { error: 'role_denied' });
  }
}

export function mayWorkerLand(task: Bead): boolean {
  if (task.metadata['mode'] !== 'dispatch') return false;
  const line = finishLine(task);
  return line === 'merged' || line === 'released';
}

export async function requireLandingAssignment(task: Bead, worker: LandingWorker): Promise<void> {
  const assignment = await requireLiveAssignment(worker.actor);
  if (assignment.bead !== task.id || task.status !== 'in_progress' || task.assignee !== worker.actor) {
    throw new CommandError('requires a unique live assignment matching the caller', 1, '', { error: 'not_assigned' });
  }
  if (!mayWorkerLand(task)) throw new CommandError('worker landing requires a dispatch task with delivery merged or released', 1, '', { error: 'worker_landing_denied' });
}

/** Decisions every lead of this task made itself, in both answer forms. The User's answers do not count. */
const leadDecisions = (rows: readonly BeadComment[]) => rows.filter((comment) => {
  const event = parseEvent(comment);
  return event?.name === 'decided' && orchestrator({ comment }) && event.fields.get('by') === 'orchestrator';
}).length;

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

export async function assignedReport(bead: Bead, id: string) {
  if (!/^[wr]-/.test(bead.assignee)) return;
  const comment = (await comments(bead.id)).find(row => row.id === id && row.author === bead.assignee);
  const event = comment && parseEvent(comment);
  if (comment && event?.name === 'report') return { ...event, comment };
}

async function taskRecord(id: string | undefined, request: RecordRequest): Promise<void> {
  const { verb, json } = request;
  if (!isBeadId(id)) usage(`orch task ${verb} <task>`);
  const body = 'file' in request && request.file ? await readInput(request.file) : '';
  const caller = await callerTerminal(hostTerminal());
  if (caller.isWorker && verb !== 'ack' && !(request.verb === 'log' && request.name === 'ready')) {
    throw new CommandError('role_denied: a worker or reviewer cannot run this command');
  }
  const worker = caller.isWorker ? landingWorker(caller) : undefined;
  const terminal = worker?.owner ?? currentOwner() ?? caller.terminal;
  const actor = worker?.actor ?? `o-${terminal}`;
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
      if (worker && fields.has('fallback')) throw new CommandError('only the owning lead can record a local fallback', 1, '', { error: 'invalid_ready_fallback' });
      if (fields.has('fallback') && fields.get('fallback') !== 'local') throw new CommandError('ready fallback must be local', 1, '', { error: 'invalid_ready_fallback' });
      if (name === 'ready' && fields.has('full')) {
        if (fields.get('full') !== 'pass') throw new CommandError('ready full must be pass', 1, '', { error: 'invalid_ready_full' });
        if (fields.get('head')?.length !== 40) throw new CommandError('ready full=pass requires a full 40-hex head', 1, '', { error: 'invalid_event_head' });
      }
    }
  } else if (verb !== 'ack' && !body.trim()) usage(`orch task ${verb} <task> --file <path|->`);
  const decision = request.verb === 'answer' && request.question === undefined ? orchestratorDecision(request.by, body) : undefined;
  const pinned = await workRoot(await show(id));
  const group = { kind: 'epic', id: pinned.id } as const;
  await withLocks({ group, repo: await databaseLock(), ...(worker ? { session: terminal } : {}) }, async () => {
    const current = await show(id);
    const owner = await workRoot(current);
    if (owner.id !== pinned.id || ((verb === 'ack' || worker || owner.session) && owner.session !== terminal)) throw new CommandError('task must belong to the owning orchestration session', 1, '', { error: 'task_not_in_session' });
    if (worker && verb === 'ack') await requireReviewRecipient(current, worker);
    else if (worker) await requireLandingAssignment(current, worker);
    else if (verb === 'ack' && current.metadata['review_request']) throw new CommandError('review_ack_denied: only the requesting worker can acknowledge this review');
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
          if (current.metadata['review_plan']) {
            const proof = await assignedReport(current, fields.get('report') ?? '');
            if (proof?.fields.get('kind') !== 'done' || proof.fields.get('head') !== fields.get('head')) throw new CommandError('landing_report_mismatch: landed requires report=<done ID> at this head');
          }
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
        if (!await assignedReport(current, request.report)) {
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
          const decisions = leadDecisions(await comments(id)) + 1;
          await addComment(id, actor, `event=decided by=orchestrator q=${encode(decision.question)} a=${encode(decision.answer)}`);
          emit(json, { task: id, question: null, by, released: false, decisions }, `Recorded decision ${decisions} on ${id}`);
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
        emit(json, { task: id, question, by, released: true, ...(by === 'orchestrator' && { decisions: leadDecisions(history) + 1 }) });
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
      file: stringFlag(bodyFile.brief, bodyFile.placeholder), ...outputFlags,
    },
    positional: { kind: 'tuple', parameters: [taskArgument] },
  },
  docs: { brief: 'Record an event on a task.', ...usageLine('<task> --event <event> [--field <key=value>]… [--file <path|->] [--json | --text]') },
});

export const ack = buildCommand({
  func: (flags: JsonFlags & { report: string }, task: string) => taskRecord(task, { verb: 'ack', ...flags }),
  parameters: { flags: { ...outputFlags, report: requiredFlag('Report comment ID.', 'report-id') },
    positional: { kind: 'tuple', parameters: [taskArgument] } },
  docs: { brief: 'Acknowledge a report on the task.', ...usageLine('<task> --report <report-id> [--json | --text]') },
});

export const ask = buildCommand({
  func: (flags: AskFlags, task: string) => taskRecord(task, { verb: 'ask', ...flags }),
  parameters: { flags: { file: bodyFile, ...outputFlags }, positional: { kind: 'tuple', parameters: [taskArgument] } },
  docs: { brief: 'Block a task on a question for the user.', ...usageLine('<task> --file <path|-> [--json | --text]') },
});

export const answer = buildCommand({
  func: (flags: AnswerFlags, task: string) => taskRecord(task, { verb: 'answer', ...flags }),
  parameters: {
    flags: {
      file: { ...bodyFile, brief: 'Read the answer from a file or stdin (-); without --question, a file with ## Question and ## Answer sections.' },
      question: stringFlag('Open question ID or its panel comment ID. Omit to record an orchestrator decision.', 'id'),
      by: { kind: 'enum', values: answerAuthors, brief: 'Answer author: user or orchestrator.' },
      ...outputFlags,
    },
    positional: { kind: 'tuple', parameters: [taskArgument] },
  },
  docs: { brief: 'Answer a task’s open question, or record an orchestrator decision.', ...usageLine('<task> --by <user|orchestrator> [--question <id>] --file <path|-> [--json | --text]') },
});
