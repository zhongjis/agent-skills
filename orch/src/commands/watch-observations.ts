import { bd, comments, isBeadId } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, sha256 } from '../adapters/exec.ts';
import { hc, isTerminalId } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { labelBgCount, rows, screenActivity, str } from './agent-data.ts';
import { parseEvent } from './event-parser.ts';
import { json, object } from './intake-data.ts';

export type BeadFact = { readonly id: BeadId; readonly updated_at: string; readonly status: string; readonly comments: number };
export type TerminalFact = {
  readonly address: TerminalId;
  readonly created_ms: number | null;
  readonly status: string;
  readonly state: string;
  readonly turn: number;
  readonly settled?: boolean;
  readonly bg?: number;
  readonly fingerprint: string;
};
export type TerminalObservation = { readonly target: TerminalId; readonly fact?: TerminalFact; readonly screen: string };
export type WatchBaseline = {
  readonly epic: BeadId;
  readonly beads: readonly BeadFact[];
  readonly terminals: readonly TerminalFact[];
};

export function screenLines(screen: string): readonly string[] {
  return screen.trimEnd().split(/\r?\n/);
}

function fingerprint(turn: number, screen: string): string {
  return sha256(`${turn}\n${screen.replace(/\bin [\d.]+[kKmM]? · out [\d.]+[kKmM]? · cache \d+%/g, '').replace(/[\u2800-\u28ff·✢✳✶✻✽*]/g, '')
    .replace(/\b\d+(?:\.\d+)?\s?tok\/s\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '')
    .replace(/\b\d+h(?:\s?\d+m)?(?:\s?\d+s)?\b|\b\d+m(?:\s?\d+s)?\b|\b\d+(?:\.\d+)?s\b/g, '')
    .replace(/[ \t]+$/gm, '').trimEnd()}`).slice(0, 12);
}

async function observe(target: TerminalId, signal?: AbortSignal): Promise<TerminalObservation> {
  try {
    const raw = json(await hc(['get', target, '--json'], signal ? { signal } : undefined), 'hc get');
    if (!object(raw) || !isTerminalId(raw['address']) || typeof raw['state'] !== 'string') {
      throw new CommandError('Invalid hc terminal snapshot');
    }
    const address = raw['address'];
    const status = object(raw['status']) ? str(raw['status']['state']) : str(raw['status']);
    const turn = typeof raw['turn'] === 'number' ? raw['turn'] : 0;
    const labels = object(raw['labels']) ? raw['labels'] : undefined;
    const state = labels && Object.hasOwn(labels, 'hibernated') ? 'hibernated' : raw['state'];
    const screen = state === 'live' ? await hc(['read', address], signal ? { signal } : undefined) : '';
    const activity = screenActivity(screen);
    const bg = labelBgCount(labels) ?? activity.bg;
    const settled = state === 'live' && (status === 'idle' || status === 'done') && !activity.compacting && bg === 0;
    const fact = { address, created_ms: typeof raw['created_ms'] === 'number' ? raw['created_ms'] : null,
      state, status, turn, settled, bg, fingerprint: fingerprint(turn, screen) };
    return { target, fact, screen };
  } catch (error) {
    if (error instanceof CommandError && error.code === 3) return { target, screen: '' };
    throw error;
  }
}

export async function observeTerminals(session: TerminalId | undefined, targets: readonly TerminalId[], signal?: AbortSignal) {
  if (session === undefined) return Promise.all(targets.map((target) => observe(target, signal)));
  const listing = json(await hc(['ls', '--all', '--label', `orch=${session}`, '--json'], signal ? { signal } : undefined), 'hc ls');
  if (!object(listing) || !Array.isArray(listing['terminals'])) throw new CommandError('Invalid hc terminal list');
  return Promise.all(listing['terminals'].map((terminal: unknown) => {
    if (!object(terminal) || !isTerminalId(terminal['address'])) throw new CommandError('Invalid hc terminal address');
    return observe(terminal['address'], signal);
  }));
}

const listing = ['list', '--all', '--brief', '--limit', '0', '--json'] as const;

export async function observeBeads(ids: readonly BeadId[], options: { readonly session: TerminalId | undefined; readonly signal: AbortSignal | undefined }) {
  const { session, signal } = options;
  const runOptions = signal ? { signal } : undefined;
  const found = new Map<BeadId, Readonly<Record<string, unknown>>>();
  const take = (beads: readonly Readonly<Record<string, unknown>>[]) => {
    const added: BeadId[] = [];
    for (const row of beads) {
      const { id } = row;
      if (!isBeadId(id)) throw new CommandError('Invalid watch bead ID');
      if (!found.has(id)) added.push(id);
      found.set(id, row);
    }
    return added;
  };
  if (ids.length) take(rows(await bd([...listing, '--id', ids.join(',')], runOptions)));
  if (session !== undefined) {
    const parentless = rows(await bd([...listing, '--no-parent', '--metadata-field', `session=${session}`], runOptions));
    take(parentless.filter((row) => row['status'] !== 'closed' && /^r-/.test(str(row['assignee']))));
    // Only tasks/batches with actual descendants need expansion, not unrelated parentless tickets.
    let parents = ids;
    while (parents.length) {
      const children = await Promise.all(parents.map(async (id) => rows(await bd([...listing, '--parent', id], runOptions))));
      parents = take(children.flat());
    }
  }
  return Promise.all([...found].map(async ([id, row]) => {
    const meta = object(row['metadata']) ? row['metadata'] : {};
    // Notes and unrelated comments advance updated_at too. Only report comments and status count for every non-epic bead.
    const review = row['issue_type'] !== 'epic';
    const count = review ? (await comments(id, runOptions)).filter(comment => parseEvent(comment)?.name === 'report').length : row['comment_count'];
    const fact = { id, updated_at: review ? '' : str(row['updated_at']), status: str(row['status']), comments: typeof count === 'number' ? count : 0 };
    return { fact, meta, assignee: str(row['assignee']) };
  }));
}
