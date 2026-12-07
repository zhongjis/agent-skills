import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { isBeadId } from '../adapters/bd.ts';
import { owningSession } from './events.ts';
import { taskFacts, observeTaskPr, releaseStatus } from './pr-facts.ts';
import { CommandError } from '../adapters/exec.ts';
import { isTerminalId } from '../adapters/hc.ts';
import { maybeTerminal, screenActivity } from './agent-data.ts';
import { observeBeads, observeTerminals, screenLines } from './watch-observations.ts';
import type { TerminalFact, TerminalObservation, WatchBaseline } from './watch-observations.ts';

const watchUsage = 'usage: orch session watch [--terminal <name>…] [--bead <id>…] [--timeout <dur>]';
const beadInterval = 10_000;
const prInterval = 60_000;
const quietInterval = 120_000;
const settleInterval = 5_000;
const hour = 3_600_000;
const timerLimit = 2_147_483_647;

type Wake = { readonly reason: string; readonly target: string; readonly detail?: string; readonly screen?: readonly string[] };

function duration(input: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(input);
  const unit = match?.[2] ?? 's';
  const scale = unit === 'ms' ? 1 : unit === 'm' ? 60_000 : unit === 'h' ? hour : 1_000;
  const ms = Number(match?.[1]) * scale;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > timerLimit) throw new CommandError(`Invalid duration: ${input}`);
  return ms;
}

const termination = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 } as const;

async function bounded<T>(timeout: number | undefined, timeoutText: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = timeout === undefined ? undefined : setTimeout(() => controller.abort(new CommandError(timeoutText, 3)), timeout);
  const signals = Object.entries(termination).map(([signal, code]) => {
    const stop = () => controller.abort(new CommandError(`interrupted by ${signal}`, code));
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

async function follow(args: readonly string[], notify: () => void, signal: AbortSignal): Promise<never> {
  let backoff = 250;
  for (;;) {
    signal.throwIfAborted();
    const started = performance.now();
    await new Promise<{ readonly code: number | null; readonly termination: NodeJS.Signals | null; readonly stderr: string }>((resolve, reject) => {
      const child = spawn('hc', ['events', ...args, '--json'], { stdio: ['ignore', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL' });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
      // Events are hints, not facts. A fresh snapshot handles both missed events and EOF.
      child.stdout.on('data', notify);
      child.once('error', (error) => { if (!signal.aborted) reject(new CommandError(`hc events: ${error.message}`)); });
      child.once('close', (code, termination) => resolve({ code, termination, stderr }));
    });
    signal.throwIfAborted();
    if (performance.now() - started > 10_000) backoff = 250;
    await sleep(backoff, undefined, { signal });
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

  constructor(baseline: WatchBaseline | undefined) {
    this.#baseline = new Map(baseline?.terminals.map((fact) => [fact.address, fact]));
    this.#standalone = baseline === undefined;
  }

  check(observed: readonly TerminalObservation[], now: number): Wake | number {
    const seen = new Set(observed.map(({ target }) => target));
    for (const target of this.#baseline.keys()) {
      if (!seen.has(target)) return { reason: 'gone', target };
    }
    let next = quietInterval;
    for (const entry of observed) {
      const result = this.#checkTerminal(entry, now);
      if (typeof result !== 'number') return result;
      next = Math.min(next, result);
    }
    return next;
  }

  #checkTerminal({ target, fact, screen }: TerminalObservation, now: number): Wake | number {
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
      const elapsed = this.#elapsed(target, { kind: 'settle', key: `${fact.address}/${fact.created_ms}/${fact.turn}/${idle}`, start: now });
      const remaining = (idle ? 30_000 : settleInterval) - elapsed;
      if (remaining > 0) return Math.min(remaining, settleInterval);
      const status = /exiting due to|uncaughtException/.test(lines.slice(-40).filter(line => !line.includes('hibernated')).join('\n')) ? 'exited' : fact.status;
      const excerpt = lines.filter((line) => line.trim()).slice(status === 'idle' || status === 'done' ? -8 : -20).map((line) => line.slice(0, 200));
      return { reason: 'settled', ...anchor, detail: `status=${status} turn=${fact.turn}`, screen: excerpt };
    }
    if (!['working', ''].includes(fact.status) && !bg) throw new CommandError(`Unexpected terminal status ${fact.status} on ${target}`);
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

async function watchFacts(options: {
  readonly caller: ReturnType<typeof terminalArg> | undefined;
  readonly baseline: WatchBaseline | undefined;
  readonly terminals: readonly ReturnType<typeof terminalArg>[];
  readonly beads: readonly ReturnType<typeof beadArg>[];
}, deadline: AbortSignal): Promise<Wake> {
  const { baseline, caller, beads } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, deadline]);
  const read = () => observeBeads(baseline ? [baseline.epic] : beads, { session: baseline ? caller : undefined, signal });
  const first = baseline || beads.length ? read() : undefined;
  let terminals = options.terminals;
  if (!baseline && first && terminals.length === 0) {
    // A standalone bead watch also watches its assigned worker's terminal, if one exists.
    const names = new Set((await first).map(({ assignee }) => assignee).filter(name => /^[wr]-/.test(name)));
    const found = await Promise.all([...names].map(name => maybeTerminal(name)));
    terminals = [...new Set([...terminals, ...found.flatMap(term => term ? [term.address] : [])])];
  }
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
        await sleep(Math.min(250, result), undefined, { signal });
        try {
          await sleep(Math.max(0, result - 250), undefined, { signal: AbortSignal.any([wakeEvent, signal]) });
        } catch (error) {
          if (!(error instanceof Error && wakeEvent.aborted && !signal.aborted)) throw error;
        }
      }
    })());
  }
  if (baseline || beads.length) {
    lanes.push((async () => {
      const initial = await first ?? [];
      const prior = baseline?.beads ?? initial.map(({ fact }) => fact);
      let current = initial;
      for (;;) {
        const id = changed(prior, current.map(({ fact }) => fact), (fact) => fact.id);
        if (id) return { reason: 'bead', target: id };
        await sleep(beadInterval, undefined, { signal });
        current = await read();
      }
    })());
    lanes.push((async () => {
      const initial = await first ?? [];
      const readPrs = async () => {
        const facts: { readonly id: string; readonly observation: unknown }[] = [];
        for (const { fact } of initial) {
          const task = await taskFacts(fact.id);
          for (const url of task.urls) {
            const observation = await observeTaskPr(task.task, url);
            if (observation.pr.state === 'CLOSED') continue;
            const release = observation.pr.state === 'MERGED' ? await releaseStatus(task.task, observation) : undefined;
            facts.push({ id: `${fact.id} ${url}`, observation: { pr: observation.pr, release } });
          }
        }
        return facts;
      };
      const prior = await readPrs();
      for (;;) {
        await sleep(prInterval, undefined, { signal });
        const id = changed(prior, await readPrs(), fact => fact.id);
        if (id) return { reason: 'pr', target: id.split(' ')[0] ?? id };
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
  if (!isTerminalId(value)) throw new CommandError(`Invalid terminal: ${value}`);
  return value;
}

function beadArg(value: string) {
  if (!isBeadId(value)) throw new CommandError(`Invalid bead: ${value}`);
  return value;
}

export async function watch(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: {
    help: { type: 'boolean', short: 'h' }, terminal: { type: 'string', multiple: true }, bead: { type: 'string', multiple: true },
    timeout: { type: 'string' },
  } });
  if (values.help) { console.log(watchUsage); return; }
  const terminals = [...new Set(values.terminal?.map(terminalArg))];
  const beads = [...new Set(values.bead?.map(beadArg))];
  const standalone = terminals.length > 0 || beads.length > 0;
  const timeout = values.timeout === undefined ? undefined : duration(values.timeout);
  const raw = process.env['HC_TERMINAL_ID'];
  const caller = isTerminalId(raw) ? raw : undefined;
  if (!standalone && !caller) throw new CommandError('orch session watch needs HC_TERMINAL_ID or --terminal/--bead');
  const wake = await bounded(timeout, `watch timeout after ${values.timeout}`, async (signal) => {
    const session = !standalone && caller ? await owningSession(caller) : undefined;
    if (!standalone && !session) throw new CommandError('watch requires an active session or --terminal/--bead');
    const baseline: WatchBaseline | undefined = session ? {
      epic: session.epic.id,
      beads: (await observeBeads([session.epic.id], { session: caller, signal })).map(entry => entry.fact),
      terminals: (await observeTerminals(caller, [], signal)).flatMap(entry => entry.fact ? [entry.fact] : []),
    } : undefined;
    return watchFacts({ caller, baseline, terminals, beads }, signal);
  });
  console.log(`wake ${wake.reason} ${wake.target}${wake.detail ? ` ${wake.detail}` : ''}`);
  for (const line of wake.screen ?? []) console.log(line);
}
