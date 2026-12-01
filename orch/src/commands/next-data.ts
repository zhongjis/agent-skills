import { existsSync } from 'node:fs';
import { activeEpics, comments, isBeadId } from '../adapters/bd.ts';
import type { BeadComment, BeadId } from '../adapters/bd.ts';
import { CommandError } from '../adapters/exec.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { fleet, object, str } from './agent-data.ts';
import { parseEvent } from './decide.ts';
import { batchRefresh, batchRefreshKey, batchRefreshPrefix, readBeads, show } from './intake-data.ts';
import type { IntakeBead } from './intake-data.ts';
import { isActiveMode, offFence } from './session-fence.ts';
import { byCommentCreation } from './session-view.ts';

export async function history(bead: BeadId) {
  return (await comments(bead)).toSorted(byCommentCreation).flatMap((comment) => {
    const event = parseEvent(comment);
    return event ? [{ ...event, comment }] : [];
  });
}
export type History = Awaited<ReturnType<typeof history>>;

export function generation(bead: IntakeBead): number {
  const raw = bead.metadata['gen'] ?? 1;
  const gen = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : raw;
  if (typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen < 1) throw new CommandError(`invalid generation on ${bead.id}`);
  return gen;
}

export function orchestrator(event: { readonly comment: BeadComment }): boolean {
  return event.comment.author.startsWith('o-');
}

export function forGeneration(events: History, gen: number): History {
  let implicit = '1';
  return events.filter((event) => {
    const explicit = event.fields.get('gen');
    if (explicit && event.name === 'note' && event.fields.get('phase') === 'generation' && orchestrator(event)) implicit = explicit;
    return (explicit ?? implicit) === String(gen);
  });
}

export function taskMode(mode: string): 'dispatch' | 'watch' | 'auto' {
  const flags = mode.split(/\s+/);
  return flags.includes('--auto') ? 'auto' : flags.includes('--watch') ? 'watch' : 'dispatch';
}

export async function owningSession(owner: TerminalId) {
  if (existsSync(offFence(owner))) return;
  const actor = `o-${owner}`;
  const explicit = process.env['ORCH_EPIC'];
  if (explicit !== undefined && !isBeadId(explicit)) throw new CommandError('invalid ORCH_EPIC');
  const candidates = explicit ? [await show(explicit)] : await Promise.all((await activeEpics(owner)).map(({ id }) => show(id)));
  if (candidates.some((candidate) => candidate.issueType !== 'epic' || candidate.metadata['session'] !== owner)) {
    throw new CommandError('orch next requires an epic owned by the calling terminal');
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
export type NextSession = NonNullable<Awaited<ReturnType<typeof owningSession>>>;

async function childBeads(parent: BeadId) {
  return readBeads(['list', '--parent', parent, '--all', '--limit', '0']);
}

export async function scanTasks(session: NextSession) {
  const primary = await childBeads(session.epic.id);
  const receipts = Object.keys(session.epic.metadata).filter((key) => key.startsWith(batchRefreshPrefix));
  const pending = receipts.map((key) => {
    const id = Buffer.from(key.slice(batchRefreshPrefix.length), 'hex').toString();
    if (!isBeadId(id) || batchRefreshKey(id) !== key) throw new CommandError(`invalid batch refresh receipt key: ${key}`);
    return id;
  });
  const detached = await Promise.all(pending.filter((id) => !primary.some((bead) => bead.id === id)).map(show));
  const batches = [...primary, ...detached].filter((parent) => parent.metadata['batch'] === true || batchRefresh(session.epic, parent));
  const groups = await Promise.all(batches.map(async (parent) => ({ parent, children: await childBeads(parent.id) })));
  const leaves = [...primary.filter((bead) => !batches.includes(bead)), ...groups.flatMap((group) => group.children)];
  const tasks = await Promise.all(leaves.filter(({ issueType, assignee, metadata }) =>
    issueType === 'task' && !/^[rh]-/.test(assignee) && typeof metadata['key'] === 'string').map(async ({ id }) => {
    const bead = await show(id);
    const events = await history(id);
    const queued = events.find((event) => event.name === 'queued' && orchestrator(event));
    return { bead, events, fifo: queued?.comment.created_at || bead.created };
  }));
  const closeCandidates = groups.filter(({ parent }) => primary.includes(parent) && parent.metadata['batch'] === true);
  return { closeCandidates, tasks: tasks.toSorted((a, b) => a.fifo.localeCompare(b.fifo) || a.bead.id.localeCompare(b.bead.id)) };
}
export type NextTask = Awaited<ReturnType<typeof scanTasks>>['tasks'][number];

export async function liveSlots(session: NextSession, tasks: readonly NextTask[]) {
  if (session.max === Infinity) return true;
  const terminals = await fleet(`orch=${session.owner}`);
  const active = new Set(terminals.filter((t) => t.state === 'live' && t.status === 'working' && /^[wr]-/.test(t.name)).map((t) => t.name));
  for (const { bead } of tasks) {
    const pending = /^(?:[^:]+):\d+:(?:start|send):([wr]-[^:]+):/.exec(str(bead.metadata['orch_intent']));
    if (pending?.[1]) active.add(pending[1]);
  }
  return active.size < session.max;
}

export async function prerequisites(bead: IntakeBead) {
  return Promise.all(bead.deps.filter((dep) => dep.type === 'blocks').map(async ({ id }) => {
    const dependency = await show(id);
    const settled = forGeneration(await history(id), generation(dependency)).findLast((event) => event.name === 'settled' && orchestrator(event));
    return { id, closed: dependency.status === 'closed', succeeded: settled?.fields.get('result') === 'succeeded',
      held: dependency.metadata['blocked_reason'] === 'shared' || dependency.metadata['orch_shared_release'] !== undefined };
  }));
}

type PrLineage = { readonly headGen?: number; readonly reviewBase?: string };
export type TrackedPr = PrLineage & { readonly url: string; readonly head: string; readonly number: number; readonly tracked: boolean; readonly replaces?: string };
export function reportPrs(bead: IntakeBead, events: History): readonly TrackedPr[] {
  const prs = new Map<string, TrackedPr>();
  const raw = bead.metadata['prs'];
  const entries: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw ?? [];
  if (!Array.isArray(entries)) throw new CommandError(`invalid prs on ${bead.id}`);
  const put = (url: string, head: string, info: PrLineage & { readonly tracked: boolean; readonly replaces?: string }) => {
    const number = Number(/\/pull\/([1-9]\d*)\/?$/.exec(url)?.[1]);
    if (!/^https:\/\/[^\s/?#]+\/[^\s/?#]+\/[^\s/?#]+\/pull\/[1-9]\d*\/?$/.test(url) || !Number.isSafeInteger(number)
      || !/^[a-f0-9]{7,40}$/.test(head)) throw new CommandError(`invalid PR evidence on ${bead.id}`);
    const { tracked, replaces, headGen, reviewBase } = info;
    prs.set(url, { url, head, number, tracked, ...(replaces ? { replaces } : {}), ...(headGen ? { headGen } : {}), ...(reviewBase ? { reviewBase } : {}) });
  };
  for (const entry of entries as readonly unknown[]) {
    if (!object(entry)) throw new CommandError(`invalid PR entry on ${bead.id}`);
    const { headGen, reviewBase } = entry;
    if ((headGen !== undefined && (typeof headGen !== 'number' || !Number.isSafeInteger(headGen) || headGen < 1)) ||
      (reviewBase !== undefined && (typeof reviewBase !== 'string' || !/^[a-f0-9]{40}$/.test(reviewBase)))) throw new CommandError(`invalid PR lineage on ${bead.id}`);
    put(str(entry['url'] ?? entry['pr']), str(entry['head']), { tracked: true, replaces: str(entry['replaces']),
      ...(headGen !== undefined ? { headGen } : {}), ...(reviewBase !== undefined ? { reviewBase } : {}) });
  }
  const legacyUrl = str(bead.metadata['pr_url']);
  const legacyHead = str(bead.metadata['head_sha']);
  if (legacyUrl && legacyHead && !prs.has(legacyUrl)) put(legacyUrl, legacyHead, { tracked: true });
  for (const result of events.filter(({ name, comment }) => name === 'report' && comment.author === bead.assignee)) {
    const url = result.fields.get('pr');
    const head = result.fields.get('head');
    if (!url || !head || !['pushed', 'pr-opened', 'done'].includes(result.fields.get('kind') ?? '')) continue;
    const replaced = result.fields.get('replaces');
    const prior = prs.get(url);
    // Keep the reviewed/tracked head until reconciliation sees and fences a changed head.
    if (!prior) put(url, head, { tracked: false, ...(replaced ? { replaces: replaced } : {}) });
    else if (replaced && !prior.replaces) put(url, prior.head, { ...prior, replaces: replaced });
  }
  return [...prs.values()];
}
