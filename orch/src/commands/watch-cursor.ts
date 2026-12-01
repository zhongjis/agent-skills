import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bd, isBeadId } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, sha256, stateDir } from '../adapters/exec.ts';
import { gh } from '../adapters/gh.ts';
import { hc, isTerminalId } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { rows, str } from './agent-data.ts';
import { json, object } from './intake-data.ts';
import { activeDeployment, authorizedTarget, inspectRelease, PrObservationMismatch, readAuthorizedPr, reservationOn, verifyOnTarget } from './next-pr.ts';
import type { TargetCache } from './next-pr.ts';
import { taskMode } from './next-data.ts';
import type { ReleaseCache } from './next-pr-actions.ts';
import { readPrSnapshot } from './pr-snapshot.ts';
import { eventField } from './session-fence.ts';

export type BeadFact = { readonly id: BeadId; readonly updated_at: string; readonly status: string; readonly comments: number };
export type TerminalFact = {
  readonly address: TerminalId;
  readonly created_ms: number | null;
  readonly status: string;
  readonly state: string;
  readonly turn: number;
  readonly fingerprint: string;
};
export type TerminalObservation = { readonly target: TerminalId; readonly fact?: TerminalFact; readonly screen: string };
type PrTarget = {
  readonly bead: BeadId;
  readonly url: string;
  readonly state: string;
  readonly cwd: string;
  readonly deployCheck: unknown;
  readonly tracked: boolean;
  readonly mode: ReturnType<typeof taskMode>;
  readonly head: string;
  readonly reviewed: boolean;
  readonly readyHash: string;
  readonly gen: string;
  readonly source: string;
  readonly branch: string;
  readonly epic: BeadId;
  readonly botRounds: ReadonlyMap<string, string>;
  readonly botRevalidations: ReadonlyMap<string, number>;
};
type PrFact = { readonly bead: BeadId; readonly url: string; readonly observation: Readonly<Record<string, unknown>>; readonly botCheckAt?: number };
export type WatchCursor = {
  readonly epic: BeadId;
  readonly beads: readonly BeadFact[];
  readonly terminals: readonly TerminalFact[];
  readonly prs: readonly PrFact[];
  readonly nextBotCheck?: { readonly bead: BeadId; readonly at: number };
};
type PrReadOptions = { readonly signal?: AbortSignal | undefined; readonly releaseCache?: ReleaseCache; readonly targetCache?: TargetCache };
type CaptureOptions = PrReadOptions & { readonly epic?: BeadId };

function location(caller: TerminalId): string {
  if (caller.split('/').some((part) => !part || part === '.' || part === '..')) throw new CommandError('Invalid cursor terminal address');
  return join(stateDir(), caller, 'cursor.json');
}

export async function writeCursor(caller: TerminalId, cursor: WatchCursor): Promise<void> {
  const file = location(caller);
  const pending = `${file}.${randomUUID()}.tmp`;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(pending, JSON.stringify(cursor), { mode: 0o600 });
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}

function beadFact(value: unknown): value is BeadFact {
  return object(value) && isBeadId(value['id']) && typeof value['updated_at'] === 'string' &&
    typeof value['status'] === 'string' && typeof value['comments'] === 'number';
}

function terminalFact(value: unknown): value is TerminalFact {
  return object(value) && isTerminalId(value['address']) && (value['created_ms'] === null || typeof value['created_ms'] === 'number') &&
    typeof value['state'] === 'string' && typeof value['status'] === 'string' && typeof value['turn'] === 'number' &&
    typeof value['fingerprint'] === 'string';
}

function prFact(value: unknown): value is PrFact {
  return object(value) && isBeadId(value['bead']) && typeof value['url'] === 'string' && object(value['observation']) &&
    (value['botCheckAt'] === undefined || typeof value['botCheckAt'] === 'number');
}

export async function readCursor(caller: TerminalId, signal: AbortSignal): Promise<WatchCursor | undefined> {
  const file = location(caller);
  try {
    const value = json(await readFile(file, { encoding: 'utf8', signal }), 'watch cursor');
    if (!object(value)) throw new CommandError('Invalid watch cursor; run orch next');
    const { epic, beads, terminals, prs, nextBotCheck } = value;
    if (!isBeadId(epic) || !Array.isArray(beads) || !beads.every(beadFact) || !Array.isArray(terminals) ||
      !terminals.every(terminalFact) || !Array.isArray(prs) || !prs.every(prFact)) {
      throw new CommandError('Invalid watch cursor; run orch next');
    }
    if (nextBotCheck === undefined) return { epic, beads, terminals, prs };
    if (!object(nextBotCheck) || !isBeadId(nextBotCheck['bead']) || typeof nextBotCheck['at'] !== 'number') {
      throw new CommandError('Invalid watch bot deadline; run orch next');
    }
    return { epic, beads, terminals, prs, nextBotCheck: { bead: nextBotCheck['bead'], at: nextBotCheck['at'] } };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export function screenLines(screen: string): readonly string[] {
  return screen.trimEnd().split(/\r?\n/);
}

function fingerprint(turn: number, screen: string): string {
  return sha256(`${turn}\n${screen.replace(/[\u2800-\u28ff·✢✳✶✻✽*]/g, '')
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
    const state = object(raw['labels']) && Object.hasOwn(raw['labels'], 'hibernated') ? 'hibernated' : raw['state'];
    const screen = state === 'live' ? await hc(['read', address], signal ? { signal } : undefined) : '';
    const fact = { address, created_ms: typeof raw['created_ms'] === 'number' ? raw['created_ms'] : null,
      state, status, turn, fingerprint: fingerprint(turn, screen) };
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
  return [...found].map(([id, row]) => {
    const count = row['comment_count'];
    const fact = { id, updated_at: str(row['updated_at']), status: str(row['status']), comments: typeof count === 'number' ? count : 0 };
    return { fact, meta: object(row['metadata']) ? row['metadata'] : {}, assignee: str(row['assignee']) };
  });
}
type BeadObservation = Awaited<ReturnType<typeof observeBeads>>[number];

export async function prTargets(epic: BeadId, beads: readonly BeadObservation[], signal?: AbortSignal): Promise<readonly PrTarget[]> {
  const epicMeta = beads.find(({ fact }) => fact.id === epic)?.meta;
  const repo = str(epicMeta?.['repo']);
  const actor = `o-${str(epicMeta?.['session'])}`;
  const byBead = await Promise.all(beads.map(async ({ fact, meta, assignee }) => {
    if (fact.status === 'closed' || fact.id === epic) return [];
    const value = meta['prs'];
    const entries = typeof value === 'string' ? json(value, `prs on ${fact.id}`) : value ?? [];
    if (!Array.isArray(entries)) throw new CommandError(`Invalid prs on ${fact.id}`);
    const targets = new Map<string, PrTarget>();
    const mode = taskMode(str(meta['mode']));
    const source = str(meta['repo']) || repo;
    const rawDefinition = meta['orch_definition'];
    const definition = typeof rawDefinition === 'string' ? json(rawDefinition, `definition on ${fact.id}`) : rawDefinition;
    const landing = object(definition) ? definition['landing'] : undefined;
    const branch = object(landing) ? landing['kind'] === 'merge' ? str(landing['target']) : '' : str(meta['target']) || str(epicMeta?.['target']);
    const gen = String(meta['gen'] ?? 1);
    const add = (url: string, state: string, tracking: { readonly tracked: boolean; readonly head: string; readonly gen?: string }) => {
      if (!/^https:\/\/github\.com\/[^\s/?#]+\/[^\s/?#]+\/pull\/[1-9]\d*\/?$/i.test(url) || targets.has(url)) return;
      targets.set(url, { bead: fact.id, url, state, ...tracking, cwd: str(meta['worktree']) || source,
        deployCheck: meta['deploy_check'], mode, source, branch, epic, reviewed: false, readyHash: '', gen: tracking.gen ?? gen,
        botRounds: new Map(), botRevalidations: new Map() });
    };
    for (const entry of entries as readonly unknown[]) {
      if (!object(entry)) throw new CommandError(`Invalid PR entry on ${fact.id}`);
      add(str(entry['url'] ?? entry['pr']), str(entry['state']), { tracked: true, head: str(entry['head']), gen: String(entry['headGen'] ?? gen) });
    }
    add(str(meta['pr_url']), meta['merged_sha'] ? 'releasing' : '', { tracked: true, head: str(meta['head_sha']) });
    // Counts drive bead wakes; histories are only needed once to discover live PRs and their rounds.
    const comments = fact.comments && (assignee.startsWith('w-') || targets.size)
      ? rows(await bd(['comments', '--json', '--', fact.id], { signal })) : [];
    for (const comment of comments) {
      const header = str(comment['text']).split('\n', 1)[0] ?? '';
      const event = eventField(header, 'event');
      const url = eventField(header, 'pr') ?? '';
      const head = eventField(header, 'head');
      if (event === 'report' && comment['author'] === assignee) add(url, '', { tracked: false, head: head ?? '' });
      if (comment['author'] !== actor) continue;
      const target = targets.get(url);
      if (!target) continue;
      const currentHead = head === target.head && (eventField(header, 'gen') ?? '1') === target.gen;
      if (event === 'ready' && currentHead && eventField(header, 'ready-proof') === 'converged') {
        targets.set(url, { ...target, readyHash: eventField(header, 'bot-hash') ?? '' });
      } else if (event === 'note' && currentHead && eventField(header, 'phase') === 'reviewed') {
        targets.set(url, { ...target, reviewed: true });
      } else if (event === 'note') {
        const status = eventField(header, 'bot');
        const hash = eventField(header, 'bot-hash');
        if (head && hash && eventField(header, 'phase') === 'bot-revalidation') {
          const recorded = Date.parse(str(comment['created_at']));
          if (Number.isFinite(recorded)) targets.set(url, { ...target, botRevalidations: new Map([...target.botRevalidations, [`${head} ${hash}`, recorded]]) });
        } else if (head && status) targets.set(url, { ...target, botRounds: new Map([...target.botRounds, [head, status]]) });
      } else if (event === 'released' || (event === 'merged' && (target.state === 'open' || target.state === ''))) {
        targets.set(url, { ...target, state: event === 'released' ? 'released' : 'releasing' });
      }
    }
    return [...targets.values()].filter(({ state }) => !['released', 'superseded', 'abandoned'].includes(state));
  }));
  return byBead.flat();
}

function dueBotCheck(target: PrTarget, facts: {
  readonly head: string; readonly hash: string; readonly open: boolean; readonly waiting: boolean;
  readonly window: number | null; readonly bots: readonly string[];
}): number | undefined {
  if (!target.tracked || target.mode === 'dispatch' || !facts.open || facts.head !== target.head) return;
  const revalidation = target.readyHash !== facts.hash && facts.bots.includes('pending') ? target.botRevalidations.get(`${facts.head} ${facts.hash}`) : undefined;
  if (revalidation !== undefined) return revalidation + 900_000;
  if (facts.waiting && facts.window && target.botRounds.get(facts.head) === 'pending' && !facts.bots.includes('done')) {
    return facts.window * 1000 + 180_000;
  }
}

export async function observePrs(targets: readonly PrTarget[], options: PrReadOptions = {}): Promise<readonly PrFact[] | undefined> {
  if (!targets.length) return [];
  const { signal, releaseCache, targetCache = new Map() } = options;
  const runOptions = signal ? { signal } : undefined;
  const budget = (await gh(['api', 'rate_limit', '--jq', '.resources.graphql.remaining'], runOptions)).trim();
  if (!/^\d+$/.test(budget)) throw new CommandError('Invalid GitHub GraphQL budget');
  if (Number(budget) < 100) return undefined;
  const facts: PrFact[] = [];
  for (const target of targets) {
    const { bead, url, cwd, deployCheck } = target;
    const releasing = target.state === 'releasing' || target.state === 'merged';
    const targetGates = target.mode !== 'dispatch' && target.tracked && target.readyHash && target.reviewed && target.source && target.branch;
    if (releasing || targetGates) {
      if (!target.source || !target.branch || !cwd) continue;
      const authority = await authorizedTarget(target.source, target.branch);
      const ctx = { ...authority, bead, url, cwd, head: target.head, epic: target.epic };
      let snapshot;
      try { snapshot = await readAuthorizedPr(ctx, runOptions); }
      catch (error) {
        if (!(error instanceof PrObservationMismatch)) throw error;
        // Wake on entry or recovery without re-waking on the same ongoing disagreement.
        facts.push({ bead, url, observation: { kind: 'unstable' } });
        continue;
      }
      if (releasing) {
        const release = snapshot.state === 'MERGED' && await verifyOnTarget({ ...runOptions, cwd }, snapshot)
          ? await inspectRelease({ ...runOptions, cwd, ...(releaseCache ? { cache: releaseCache } : {}) }, snapshot, deployCheck) : null;
        facts.push({ bead, url, observation: { ...snapshot, release } });
        continue;
      }
      const viable = snapshot.state === 'OPEN' && snapshot.head === target.head && !snapshot.draft && snapshot.mergeable &&
        snapshot.approvals && snapshot.threads === 0 && snapshot.checks === 'green' && snapshot.botHash === target.readyHash;
      const reservation = viable ? await reservationOn(authority, ctx) : undefined;
      const busy = reservation && !reservation.reserved ? await activeDeployment(authority, { ...runOptions, cwd, cache: targetCache }) : false;
      const gate = reservation ? { ...reservation, busy } : undefined;
      const botCheckAt = dueBotCheck(target, { head: snapshot.head, hash: snapshot.botHash, open: snapshot.state === 'OPEN',
        waiting: snapshot.status === 'waiting', window: snapshot.windowStarted, bots: Object.values(snapshot.bots) });
      facts.push({ bead, url, observation: { ...snapshot, ...(gate ? { gate } : {}) }, ...(botCheckAt === undefined ? {} : { botCheckAt }) });
    } else {
      const observation = await readPrSnapshot(url, signal);
      const { head_sha: head, bot_state_hash: hash, bot_window_started_at: window, status } = observation;
      const botCheckAt = dueBotCheck(target, { head, hash, window, open: observation.state === 'OPEN', waiting: status === 'waiting', bots: Object.values(observation.bots) });
      facts.push({ bead, url, observation, ...(botCheckAt === undefined ? {} : { botCheckAt }) });
    }
  }
  return facts;
}

export async function captureCursor(caller: TerminalId, options: CaptureOptions = {}): Promise<WatchCursor> {
  const { signal } = options;
  const explicit = options.epic ?? process.env['ORCH_EPIC'];
  if (explicit !== undefined && !isBeadId(explicit)) throw new CommandError('Invalid ORCH_EPIC');
  const candidates = explicit ? [] : rows(await bd([...listing, '--type', 'epic', '--status', 'open', '--metadata-field', `session=${caller}`], signal ? { signal } : undefined));
  const epic = explicit ?? candidates[0]?.['id'];
  if (!isBeadId(epic) || candidates.length > 1) throw new CommandError('Watch cursor requires one orchestration epic');
  const [beads, terminals] = await Promise.all([
    observeBeads([epic], { session: caller, signal }), observeTerminals(caller, [], signal),
  ]);
  const prs = await observePrs(await prTargets(epic, beads, signal), options) ?? [];
  const now = Date.now();
  const nextBotCheck = prs.flatMap(({ bead, botCheckAt }) => botCheckAt !== undefined && botCheckAt > now ? [{ bead, at: botCheckAt }] : [])
    .toSorted((left, right) => left.at - right.at)[0];
  return { epic, beads: beads.map(({ fact }) => fact), terminals: terminals.flatMap(({ fact }) => fact ? [fact] : []), prs,
    ...(nextBotCheck ? { nextBotCheck } : {}) };
}
