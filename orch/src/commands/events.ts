import { existsSync } from 'node:fs';
import { activeEpics, comments, isBeadId } from '../adapters/bd.ts';
import type { BeadComment, BeadId } from '../adapters/bd.ts';
import { CommandError } from '../adapters/exec.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { parseEvent } from './event-parser.ts';
import { show } from './intake-data.ts';
import { isActiveMode, offFence } from './session-fence.ts';
import { byCommentCreation } from './session-view.ts';

export async function history(bead: BeadId) {
  return (await comments(bead)).toSorted(byCommentCreation).flatMap((comment) => {
    const event = parseEvent(comment);
    return event ? [{ ...event, comment }] : [];
  });
}
export type History = Awaited<ReturnType<typeof history>>;

export function orchestrator(event: { readonly comment: BeadComment }): boolean {
  return event.comment.author.startsWith('o-');
}

export async function owningSession(owner: TerminalId) {
  if (existsSync(offFence(owner))) return;
  const actor = `o-${owner}`;
  const explicit = process.env['ORCH_EPIC'];
  if (explicit !== undefined && !isBeadId(explicit)) throw new CommandError('invalid ORCH_EPIC');
  const candidates = explicit ? [await show(explicit)] : await Promise.all((await activeEpics(owner)).map(({ id }) => show(id)));
  if (candidates.some((candidate) => candidate.issueType !== 'epic' || candidate.metadata['session'] !== owner)) {
    throw new CommandError('orch requires an epic owned by the calling terminal');
  }
  const active = (await Promise.all(candidates.map(async (epic) => {
    if (epic.status !== 'open') return;
    const mode = (await history(epic.id)).findLast((event) => event.name === 'mode' && event.comment.author === actor);
    const flags = mode?.fields.get('flags');
    if (!mode || !flags || !isActiveMode(mode.comment.text.split('\n')[0])) return;
    const rawMax = mode.fields.get('max') ?? 'none';
    const max = rawMax === 'none' ? Infinity : Number(rawMax);
    if (rawMax !== 'none' && (!/^[1-9]\d*$/.test(rawMax) || !Number.isSafeInteger(max))) throw new CommandError(`invalid max on ${epic.id}`);
    return { epic, owner, actor, flags, max };
  }))).filter((session) => session !== undefined);
  if (active.length > 1) throw new CommandError(`multiple active orchestration epics for ${owner}`);
  return active[0];
}
export type Session = NonNullable<Awaited<ReturnType<typeof owningSession>>>;
