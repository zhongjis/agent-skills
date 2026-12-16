import { children, comments, isBeadId, json, metadataField, object, readBeads } from './bd.ts';
import type { Bead, BeadId } from './bd.ts';
import { activeFake, CommandError, setExitCode, sha256, usage } from './exec.ts';
import { hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, effectiveStatus, screenActivity, str, maybeTerminal } from './activity.ts';
import { parseEvent, owningSession } from './events.ts';
import type { Session } from './events.ts';
import { byCommentCreation } from './events.ts';
import { spawn } from 'node:child_process';
import timers from 'node:timers/promises';
import { emit } from './flags.ts';

type BeadFact = { readonly id: BeadId; readonly updated_at: string; readonly status: string; readonly comments: number };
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
  const term = await maybeTerminal(target, { signal });
  if (!term) return { target, screen: '' };
  const { address, status, turn, createdMs } = term;
  const state = Object.hasOwn(term.labels, 'hibernated') ? 'hibernated' : term.state;
  try {
    const screen = state === 'live' ? await hc(['read', address], { signal }) : '';
    const { bg } = await effectiveStatus(term, screen);
    const settled = state === 'live' && (status === 'idle' || status === 'done') && !screenActivity(screen).compacting && bg === 0;
    return { target, fact: { address, created_ms: createdMs, state, status, turn, settled, bg, fingerprint: fingerprint(turn, screen) }, screen };
  } catch (error) {
    if (error instanceof CommandError && error.code === 3) return { target, screen: '' };
    throw error;
  }
}

export async function observeTerminals(session: TerminalId | undefined, targets: readonly TerminalId[], signal?: AbortSignal) {
  if (session === undefined) return Promise.all(targets.map((target) => observe(target, signal)));
  const listing = json(await hc(['ls', '--all', '--label', `orch=${session}`, '--json'], signal ? { signal } : undefined), 'hc ls');
  if (!object(listing) || !Array.isArray(listing['terminals'])) throw new CommandError('Invalid hc terminal list', 1, '', { error: 'hc_invalid_output' });
  return Promise.all(listing['terminals'].map((terminal: unknown) => {
    if (!object(terminal) || !isTerminalId(terminal['address'])) throw new CommandError('Invalid hc terminal address', 1, '', { error: 'hc_invalid_output' });
    return observe(terminal['address'], signal);
  }));
}

const listing = ['list', '--all', '--brief', '--limit', '0'] as const;

export async function assignedBead(target: TerminalId, signal: AbortSignal): Promise<BeadId | undefined> {
  let raw: unknown;
  try {
    raw = json(await hc(['get', target, '--json'], { signal }), 'hc get');
  } catch (error) {
    if (error instanceof CommandError && error.code === 3 && !signal.aborted) return;
    throw error;
  }
  if (!object(raw)) throw new CommandError('Invalid hc terminal snapshot', 1, '', { error: 'hc_invalid_output' });
  const argv = Array.isArray(raw['argv']) ? raw['argv'].filter((arg: unknown): arg is string => typeof arg === 'string') : [];
  const prefix = 'ORCH_BEAD=';
  const launchedFor = argvParts(argv).env.find(arg => arg.startsWith(prefix))?.slice(prefix.length);
  const name = str(raw['name']);
  if (/^[wr]-/.test(name)) {
    const assigned = await readBeads(['list', '--assignee', name, '--status', 'in_progress', '--sort', 'updated', '--brief', '--limit', '1'], { signal });
    const bead = assigned.find(row => row.assignee === name && row.status === 'in_progress');
    if (bead) return bead.id;
  }
  return isBeadId(launchedFor) ? launchedFor : undefined;
}

export async function observeBeads(ids: readonly BeadId[], options: {
  readonly session: TerminalId | undefined;
  readonly caller: TerminalId | undefined;
  readonly after: ReadonlySet<string>;
  readonly signal: AbortSignal;
}) {
  const { session, caller, after, signal } = options;
  const runOptions = { signal };
  const found = new Map<BeadId, Bead>();
  const byIds = async (requested: readonly BeadId[]) => {
    const rows = await readBeads([...listing, '--id', requested.join(',')], runOptions);
    const extra = rows.filter(({ id }) => !requested.includes(id)).map(({ id }) => id);
    if (extra.length) throw new CommandError(`bd returned unrequested watch bead(s): ${extra.join(', ')}`, 1, '', { error: 'bd_invalid_output' });
    return rows;
  };
  const take = (beads: readonly Bead[]) => {
    const added: BeadId[] = [];
    for (const bead of beads) {
      if (!found.has(bead.id)) added.push(bead.id);
      found.set(bead.id, bead);
    }
    return added;
  };
  if (ids.length) take(await byIds(ids));
  if (session !== undefined) {
    const parentless = await readBeads([...listing, '--no-parent', ...metadataField('session', session)], runOptions);
    take(parentless.filter((row) => row.status !== 'closed' && /^r-/.test(row.assignee)));
    // Only tasks/batches with actual descendants need expansion, not unrelated parentless tickets.
    let parents = ids;
    while (parents.length) {
      const descendants = await Promise.all(parents.map((id) => children(id, runOptions)));
      parents = take(descendants.flat());
    }
  }
  const ownerOf = async (bead: Bead): Promise<TerminalId | undefined> => {
    if (session) return session;
    let row: Bead | undefined = bead;
    while (row) {
      if (row.session) return row.session;
      const parent: BeadId | undefined = row.parent ?? row.parents[0];
      if (!parent) break;
      row = found.get(parent) ?? (await byIds([parent]))[0];
    }
    return caller;
  };
  return Promise.all([...found.values()].map(async (row) => {
    const { id, status, assignee } = row;
    const epic = row.issueType === 'epic';
    // Only epic snapshots are sensitive to notes/comments; other beads wake on status or unread reports.
    const fact: BeadFact = { id, updated_at: epic ? row.updated : '', status, comments: epic ? row.commentCount : 0 };
    if (epic || status === 'closed' || !assignee) return { fact, assignee };
    const history = (await comments(id, runOptions)).toSorted(byCommentCreation);
    const events = history.map(comment => ({ comment, event: parseEvent(comment) }));
    const owner = events.some(({ event }) => event?.name === 'acked') ? await ownerOf(row) : undefined;
    const suppressed = new Set(after);
    // Walk newest to oldest so an acknowledgement can suppress only an earlier report.
    let report;
    for (const { comment, event } of events.toReversed()) {
      if (owner && comment.author === `o-${owner}` && event?.name === 'acked') {
        const acknowledged = event.fields.get('report');
        if (acknowledged !== undefined) suppressed.add(acknowledged);
      } else if (event?.name === 'report' && comment.author === assignee && !suppressed.has(comment.id)) {
        report = { id: comment.id, kind: event.fields.get('kind') ?? '', head: event.fields.get('head') ?? '', pr: event.fields.get('pr') };
      }
    }
    return { fact, assignee, report };
  }));
}

const beadInterval = 10_000;
const quietInterval = 120_000;
const settleInterval = 5_000;
const hour = 3_600_000;
const timerLimit = 2_147_483_647;

type Wake = {
  readonly reason: string;
  readonly target: string;
  readonly detail?: string;
  readonly screen?: readonly string[];
  readonly report?: { readonly id: string; readonly kind: string; readonly head: string; readonly pr: string | undefined };
};

export function duration(input: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(input);
  const unit = match?.[2] ?? 's';
  const scale = unit === 'ms' ? 1 : unit === 'm' ? 60_000 : unit === 'h' ? hour : 1_000;
  const ms = Number(match?.[1]) * scale;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > timerLimit) usage(`Invalid duration: ${input}`);
  return ms;
}

const termination = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 } as const;

export async function bounded<T>(timeout: number | undefined, timeoutError: CommandError, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = timeout === undefined ? undefined : setTimeout(() => controller.abort(timeoutError), timeout);
  const signals = Object.entries(termination).map(([signal, code]) => {
    const stop = () => controller.abort(new CommandError(`interrupted by ${signal}`, code, '', { error: 'watch_interrupted' }));
    process.on(signal, stop);
    return { signal, stop };
  });
  try {
    const result = await run(controller.signal);
    controller.signal.throwIfAborted();
    return result;
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    for (const { signal, stop } of signals) process.off(signal, stop);
  }
}

export async function follow(args: readonly string[], notify: () => void, signal: AbortSignal): Promise<never> {
  let backoff = 250;
  for (;;) {
    signal.throwIfAborted();
    const started = performance.now();
    const fake = activeFake('hc');
    if (fake) {
      const result = await fake(['events', ...args, '--json'], { cwd: process.cwd(), env: { ...process.env }, input: undefined, signal });
      if (!signal.aborted && result.stdout) notify();
    } else {
      await new Promise<{ readonly code: number | null; readonly termination: NodeJS.Signals | null; readonly stderr: string }>((resolve, reject) => {
        const child = spawn('hc', ['events', ...args, '--json'], { stdio: ['ignore', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL' });
        let stderr = '';
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
        // Events are hints, not facts. A fresh snapshot handles both missed events and EOF.
        child.stdout.on('data', notify);
        child.once('error', (error) => { if (!signal.aborted) reject(new CommandError(`hc events: ${error.message}`, 1, '', { error: 'hc_events_spawn_error' })); });
        child.once('close', (code, termination) => resolve({ code, termination, stderr }));
      });
    }
    signal.throwIfAborted();
    if (performance.now() - started > 10_000) backoff = 250;
    await timers.setTimeout(backoff, undefined, { signal });
    notify();
    backoff = Math.min(backoff * 2, 10_000);
  }
}

function changed<T>(before: readonly T[], after: readonly T[], key: (item: T) => string): string | undefined {
  const current = new Map(after.map((item) => [key(item), item]));
  for (const item of before) {
    const id = key(item);
    if (JSON.stringify(item) !== JSON.stringify(current.get(id))) return id;
    current.delete(id);
  }
  return current.keys().next().value;
}

type Episode = { readonly kind: 'settle' | 'quiet'; readonly key: string; readonly start: number };

export class TerminalWatch {
  readonly #episodes = new Map<string, Episode>();
  readonly #baseline: ReadonlyMap<TerminalFact['address'], TerminalFact>;
  readonly #standalone: boolean;

  constructor(baseline: readonly TerminalFact[] | undefined) {
    this.#baseline = new Map(baseline?.map((fact) => [fact.address, fact]));
    this.#standalone = baseline === undefined;
  }

  check(observed: readonly TerminalObservation[], now: number, immediate = false): Wake | number {
    const seen = new Set(observed.map(({ target }) => target));
    for (const target of this.#baseline.keys()) {
      if (!seen.has(target)) return { reason: 'gone', target };
    }
    let next = quietInterval;
    for (const entry of observed) {
      const result = this.#checkTerminal(entry, now, immediate);
      if (typeof result !== 'number') return result;
      next = Math.min(next, result);
    }
    return next;
  }

  #checkTerminal({ target, fact, screen }: TerminalObservation, now: number, immediate: boolean): Wake | number {
    const old = this.#baseline.get(target);
    const diff = JSON.stringify(fact) !== JSON.stringify(old);
    const anchor = { target };
    if (!fact) return this.#standalone || old ? { reason: 'gone', ...anchor } : quietInterval;
    if (fact.state !== 'live') {
      return this.#standalone || diff ? { reason: fact.state, ...anchor } : quietInterval;
    }
    const lines = screenLines(screen);
    const tail = lines.slice(-15).join('\n');
    const activity = screenActivity(tail);
    const idle = fact.status === 'idle' || fact.status === 'done';
    const blocked = fact.status === 'blocked' || fact.status === 'error';
    if (idle && activity.compacting) {
      this.#episodes.delete(target);
      return settleInterval;
    }
    const bg = (fact.bg ?? activity.bg) > 0;
    const alreadySettled = !this.#standalone && old?.settled === true
      && old.created_ms === fact.created_ms && old.turn === fact.turn && old.status === fact.status;
    if ((idle && !bg) || blocked) {
      if (idle && !blocked && alreadySettled) return quietInterval;
      if (!immediate) {
        const elapsed = this.#elapsed(target, { kind: 'settle', key: `${fact.address}/${fact.created_ms}/${fact.turn}/${idle}`, start: now });
        const remaining = (idle ? 30_000 : settleInterval) - elapsed;
        if (remaining > 0) return Math.min(remaining, settleInterval);
      }
      const status = /exiting due to|uncaughtException/.test(lines.slice(-40).filter(line => !line.includes('hibernated')).join('\n')) ? 'exited' : fact.status;
      const excerpt = lines.filter((line) => line.trim()).slice(status === 'idle' || status === 'done' ? -8 : -20).map((line) => line.slice(0, 200));
      return { reason: 'settled', ...anchor, detail: `status=${status} turn=${fact.turn}`, screen: excerpt };
    }
    if (!['working', ''].includes(fact.status) && !bg) throw new CommandError(`Unexpected terminal status ${fact.status} on ${target}`, 1, '', { error: 'terminal_status_unexpected' });
    const elapsed = this.#elapsed(target, { kind: 'quiet', key: `${fact.address}/${fact.created_ms}/${fact.fingerprint}`, start: now });
    const remaining = 15 * 60_000 - elapsed;
    if (remaining > 0) return Math.min(remaining, quietInterval);
    const hint = lines.slice(-15).find((line) => /Goal blocked|❯ *\d+\./.test(line))?.trim();
    return { reason: 'quiet', ...anchor, detail: `${Math.floor(elapsed / 60_000)}m${hint ? `: ${hint}` : ''}` };
  }

  #elapsed(target: string, next: Episode): number {
    const old = this.#episodes.get(target);
    if (old?.kind === next.kind && old.key === next.key) return next.start - old.start;
    this.#episodes.set(target, next);
    return 0;
  }
}

function reportWake(beads: Awaited<ReturnType<typeof observeBeads>>): Wake | undefined {
  const entry = beads.find(({ report }) => report);
  if (!entry?.report) return;
  return { reason: 'report', target: entry.fact.id, report: entry.report };
}

async function watchFacts(options: {
  readonly caller: ReturnType<typeof terminalArg> | undefined;
  readonly session: Session | undefined;
  readonly terminals: readonly ReturnType<typeof terminalArg>[];
  readonly beads: readonly ReturnType<typeof beadArg>[];
  readonly after: ReadonlySet<string>;
  readonly once: boolean;
}, deadline: AbortSignal): Promise<Wake | undefined> {
  const { session, caller, after } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, deadline]);
  const assigned = await Promise.all(options.terminals.map(target => assignedBead(target, signal)));
  const beads = session ? [session.epic.id] : [...new Set([...options.beads, ...assigned.filter(id => id !== undefined)])];
  const read = () => observeBeads(beads, { session: session?.owner, caller, after, signal });
  const initial = await read();
  const report = reportWake(initial);
  if (report) return report;

  let terminals = options.terminals;
  if (!session && beads.length && terminals.length === 0) {
    // A standalone bead watch also watches its assigned worker's terminal, if one exists.
    const names = new Set(initial.map(({ assignee }) => assignee).filter(name => /^[wr]-/.test(name)));
    const found = await Promise.all([...names].map(name => maybeTerminal(name)));
    terminals = [...new Set(found.flatMap(term => term ? [term.address] : []))];
  }
  const prior = initial.map(({ fact }) => fact);
  if (options.once) {
    const observed = await observeTerminals(session?.owner, terminals, signal);
    const baseline = session ? observed.flatMap(entry => entry.fact ? [entry.fact] : []) : undefined;
    const result = new TerminalWatch(baseline).check(observed, performance.now(), true);
    return typeof result === 'number' ? undefined : result;
  }
  const baseline = session ? (await observeTerminals(session.owner, [], signal)).flatMap(entry => entry.fact ? [entry.fact] : []) : undefined;
  const checker = new TerminalWatch(baseline);
  let event = new AbortController();
  const notify = () => {
    event.abort();
    event = new AbortController();
  };
  const single = terminals.length === 1 ? terminals[0] : undefined;
  const streams = caller ? ['--label', `orch=${caller}`] : single ? ['--terminal', single] : [];
  const lanes: Promise<Wake>[] = [];
  if (baseline || terminals.length) {
    lanes.push(follow(streams, notify, signal));
    lanes.push((async () => {
      for (;;) {
        const wakeEvent = event.signal;
        const result = checker.check(await observeTerminals(baseline ? caller : undefined, terminals, signal), performance.now());
        if (typeof result !== 'number') return result;
        // Coalesce bursts; screen-only changes are sampled by the quiet/settle clock.
        await timers.setTimeout(Math.min(250, result), undefined, { signal });
        try {
          await timers.setTimeout(Math.max(0, result - 250), undefined, { signal: AbortSignal.any([wakeEvent, signal]) });
        } catch (error) {
          if (!(error instanceof Error && wakeEvent.aborted && !signal.aborted)) throw error;
        }
      }
    })());
  }
  if (baseline || beads.length) {
    lanes.push((async () => {
      // Recheck after taking the terminal baseline; a report may have arrived while sampling it.
      if (!baseline) await timers.setTimeout(beadInterval, undefined, { signal });
      for (;;) {
        const current = await read();
        const report = reportWake(current);
        if (report) return report;
        const id = changed(prior, current.map(({ fact }) => fact), (fact) => fact.id);
        if (id) return { reason: 'bead', target: id };
        await timers.setTimeout(beadInterval, undefined, { signal });
      }
    })());

  }
  try {
    return await Promise.race(lanes);
  } finally {
    controller.abort();
    await Promise.allSettled(lanes);
  }
}

function terminalArg(value: string) {
  if (!isTerminalId(value)) usage(`Invalid terminal: ${value}`);
  return value;
}

function beadArg(value: string) {
  if (!isBeadId(value)) usage(`Invalid bead: ${value}`);
  return value;
}

type WatchFlags = {
  readonly agent: readonly string[];
  readonly terminal: readonly string[];
  readonly bead: readonly string[];
  readonly timeout?: string;
  readonly after: readonly string[];
  readonly once: boolean;
  readonly json: boolean;
};

export async function watch(flags: WatchFlags): Promise<void> {
  const terminals = [...new Set([...flags.terminal, ...flags.agent].map(terminalArg))];
  const beads = [...new Set(flags.bead.map(beadArg))];
  const after = new Set(flags.after);
  for (const id of after) if (!/^\S+$/.test(id)) usage('Invalid --after comment ID');
  const standalone = terminals.length > 0 || beads.length > 0;
  const rawTimeout = flags.timeout;
  const timeout = rawTimeout === undefined ? undefined : duration(rawTimeout);
  const raw = process.env['HC_TERMINAL_ID'];
  const caller = isTerminalId(raw) ? raw : undefined;
  if (!standalone && !caller) throw new CommandError('orch session watch needs HC_TERMINAL_ID or --terminal/--bead', 1, '', { error: 'watch_target_required' });
  const wake = await bounded(timeout, new CommandError(`watch timeout after ${rawTimeout}`, 3, '', { error: 'watch_timeout' }), async (signal) => {
    const session = !standalone && caller ? await owningSession(caller) : undefined;
    if (!standalone && !session) throw new CommandError('watch requires an active session or --terminal/--bead', 1, '', { error: 'session_not_active' });
    return watchFacts({ caller, session, terminals, beads, after, once: flags.once }, signal);
  });
  if (!wake) {
    setExitCode(4);
    emit(flags.json, { wake: null });
    return;
  }
  const { reason, target, report, detail, screen = [] } = wake;
  const suffix = report ? `comment=${report.id} kind=${report.kind} head=${report.head}${report.pr ? ` pr=${report.pr}` : ''}` : detail;
  emit(flags.json, { wake: reason, target, comment: report?.id ?? null, kind: report?.kind || null,
    head: report?.head || null, pr: report?.pr || null, detail: detail ?? null, screen },
    [`wake ${reason} ${target}${suffix ? ` ${suffix}` : ''}`, ...screen, ''].join('\n'));
}
