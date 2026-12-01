import { addComment, bd } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import type { JudgmentRequest } from '../state/types.ts';
import { CommandError, withLocks } from '../adapters/exec.ts';
import { encode } from './agent-data.ts';
import { databaseLock, show } from './intake-data.ts';
import type { IntakeBead } from './intake-data.ts';
import { generation, history, owningSession } from './next-data.ts';
import type { History, NextSession, NextTask } from './next-data.ts';

export async function inSession<T>(session: NextSession, action: () => Promise<T>): Promise<T> {
  return withLocks({ session: session.owner, group: { kind: 'epic', id: session.epic.id }, repo: await databaseLock() }, async () => {
    const current = await owningSession(session.owner);
    if (current?.epic.id !== session.epic.id) throw new CommandError('orchestration session is no longer active', 2);
    return action();
  });
}

export async function currentTask(session: NextSession, planned: NextTask): Promise<NextTask> {
  const bead = await show(planned.bead.id);
  const direct = bead.parents.includes(session.epic.id);
  const nested = !direct && (await Promise.all(bead.parents.map(show))).some((parent) =>
    parent.metadata['batch'] === true && parent.parents.includes(session.epic.id));
  if ((!direct && !nested) || generation(bead) !== generation(planned.bead) || bead.assignee !== planned.bead.assignee) {
    throw new CommandError(`task moved or changed generation: ${bead.id}`, 2);
  }
  return { ...planned, bead, events: await history(bead.id) };
}

type Event = { readonly name: string; readonly fields?: Readonly<Record<string, string>>; readonly body?: string };
export async function record(session: NextSession, task: NextTask, event: Event): Promise<void> {
  const fields = { gen: String(generation(task.bead)), ...event.fields };
  if (task.events.some(({ comment, name, fields: saved }) => comment.author === session.actor && name === event.name &&
    Object.entries(fields).every(([key, value]) => saved.get(key) === value))) return;
  const header = [ `event=${event.name}`, ...Object.entries(fields).map(([key, value]) => `${key}=${encode(value)}`) ].join(' ');
  await addComment(task.bead.id, session.actor, event.body ? `${header}\n\n${event.body}` : header);
}

export async function setMetadata(session: NextSession, bead: BeadId, fields: Readonly<Record<string, string>>): Promise<void> {
  if (Object.keys(fields).length) await bd(['update', '--actor', session.actor,
    ...Object.entries(fields).flatMap(([key, value]) => ['--set-metadata', `${key}=${value}`]), '--', bead]);
}

export async function recordRequest(session: NextSession, task: NextTask, request: JudgmentRequest): Promise<void> {
  if (request.answerSchema === null) return;
  const user = request.kind === 'abandon' || (request.kind === 'cap-decision' && request.facts.mode !== 'auto');
  if (user && task.bead.metadata['blocked_reason'] === 'needs-user') return;
  await record(session, task, {
    name: user ? 'blocked' : 'note', fields: { request: request.id, q: request.kind, format: 'orch-judgment',
      ...(user ? { reason: 'needs-user' } : {}) }, body: JSON.stringify(request),
  });
  if (user) {
    const latest = (await history(task.bead.id)).findLast((event) => event.comment.author === session.actor && event.name === 'blocked' && event.fields.get('request') === request.id);
    if (!latest) throw new CommandError(`could not bind question ${request.id}`);
    await setMetadata(session, task.bead.id, { blocked_reason: 'needs-user', blocked_question: latest.comment.id });
  }
}

export function decisionFor(events: History, request: string) {
  const open = events.findLast((event) => event.comment.author.startsWith('o-') &&
    (event.name === 'note' || event.name === 'blocked') && event.fields.get('request') === request);
  if (!open) return;
  return events.slice(events.indexOf(open) + 1).find((event) => event.comment.author.startsWith('o-') &&
    event.name === 'decided' && event.fields.get('request') === request && event.fields.get('a')?.trim());
}

export function taskHeadFields(bead: IntakeBead, rawHead: string) {
  const head = /^[a-f0-9]{40}$/.test(rawHead) ? rawHead : undefined;
  if (!head) throw new CommandError(`missing verified head on ${bead.id}`, 2);
  return { head };
}
