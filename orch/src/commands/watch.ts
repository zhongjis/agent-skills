import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { isBeadId } from '../adapters/bd.ts';
import { CommandError } from '../adapters/exec.ts';
import { isTerminalId } from '../adapters/hc.ts';
import { observeBeads, observePrs, observeTerminals, prTargets, readCursor, screenLines } from './watch-cursor.ts';
import type { TerminalFact, TerminalObservation, WatchCursor } from './watch-cursor.ts';

const watchUsage = 'usage: orch watch [--terminal <name>…] [--bead <id>…] [--since <token>] [--quiet <minutes>] [--foreground] [--timeout <dur>]';
const waitUsage = 'usage: orch wait-until [--deadline <dur>] -- <check> [args…]';
const beadInterval = 10_000;
const prInterval = 60_000;
const quietInterval = 120_000;
const settleInterval = 5_000;
const hour = 3_600_000;
const timerLimit = 2_147_483_647;

type Wake = { readonly reason: string; readonly target: string; readonly detail?: string; readonly screen?: readonly string[]; readonly token?: string };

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
  let failures = 0;
  for (;;) {
    signal.throwIfAborted();
    const started = performance.now();
    const exit = await new Promise<{ readonly code: number | null; readonly termination: NodeJS.Signals | null; readonly stderr: string }>((resolve, reject) => {
      const child = spawn('hc', ['events', ...args, '--json'], { stdio: ['ignore', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL' });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
      // Events are hints, not facts. A fresh snapshot handles both missed events and EOF.
      child.stdout.on('data', notify);
      child.once('error', (error) => { if (!signal.aborted) reject(new CommandError(`hc events: ${error.message}`)); });
      child.once('close', (code, termination) => resolve({ code, termination, stderr }));
    });
    signal.throwIfAborted();
    failures = exit.code === 0 ? 0 : failures + 1;
    if (failures === 3) {
      const diagnostic = exit.stderr.trim();
      throw new CommandError(`hc events failed after ${failures} subscriptions (exit ${exit.termination ?? exit.code})${diagnostic ? `: ${diagnostic}` : ''}`, exit.code ?? 1);
    }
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

class TerminalWatch {
  readonly #episodes = new Map<string, Episode>();
  readonly #baseline: ReadonlyMap<TerminalFact['address'], TerminalFact>;
  readonly #standalone: boolean;
  readonly #since: string | undefined;
  readonly #quiet: number;

  constructor(baseline: WatchCursor | undefined, options: { readonly since: string | undefined; readonly quiet: number }) {
    this.#baseline = new Map(baseline?.terminals.map((fact) => [fact.address, fact]));
    this.#standalone = baseline === undefined;
    this.#since = options.since;
    this.#quiet = options.quiet;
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
    const token = this.#standalone ? fact?.fingerprint ?? this.#since : undefined;
    const anchor = { target, ...(token === undefined ? {} : { token }) };
    if (!fact) return this.#standalone || old ? { reason: 'gone', ...anchor } : quietInterval;
    if (fact.state !== 'live') {
      return this.#standalone || diff ? { reason: fact.state, ...anchor } : quietInterval;
    }
    const lines = screenLines(screen);
    const tail = lines.slice(-15).join('\n');
    const idle = fact.status === 'idle' || fact.status === 'done';
    const blocked = fact.status === 'blocked' || fact.status === 'error';
    if (idle && tail.includes('Compacting')) {
      this.#episodes.delete(target);
      return settleInterval;
    }
    const bg = /◉ \d+ bg tasks?/.test(tail);
    if ((idle && !bg) || blocked) {
      if (!this.#standalone && !diff) {
        this.#episodes.delete(target);
        return quietInterval;
      }
      const elapsed = this.#elapsed(target, { kind: 'settle', key: `${fact.address}/${fact.created_ms}/${fact.turn}/${idle}`, start: now });
      const remaining = (idle ? 30_000 : settleInterval) - elapsed;
      if (remaining > 0) return Math.min(remaining, settleInterval);
      const status = /exiting due to|uncaughtException/.test(lines.slice(-40).join('\n')) ? 'exited' : fact.status;
      const excerpt = lines.filter((line) => line.trim()).slice(status === 'idle' || status === 'done' ? -8 : -20).map((line) => line.slice(0, 200));
      return { reason: 'settled', ...anchor, detail: `status=${status} turn=${fact.turn}`, screen: excerpt };
    }
    if (!['working', ''].includes(fact.status) && !bg) throw new CommandError(`Unexpected terminal status ${fact.status} on ${target}`);
    if (!this.#standalone && diff && !bg) return { reason: 'terminal', ...anchor };
    const elapsed = this.#elapsed(target, { kind: 'quiet', key: `${fact.address}/${fact.created_ms}/${fact.fingerprint}`, start: now });
    const remaining = this.#quiet * (fact.fingerprint === this.#since ? 2 : 1) - elapsed;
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
  readonly baseline: WatchCursor | undefined;
  readonly terminals: readonly ReturnType<typeof terminalArg>[];
  readonly beads: readonly ReturnType<typeof beadArg>[];
  readonly since: string | undefined;
  readonly quiet: number;
}, deadline: AbortSignal): Promise<Wake> {
  const { baseline, caller, terminals, beads, since, quiet } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, deadline]);
  const checker = new TerminalWatch(baseline, { since, quiet });
  let event = new AbortController();
  const notify = () => {
    event.abort();
    event = new AbortController();
  };
  const single = terminals.length === 1 ? terminals[0] : undefined;
  const streams = baseline && caller ? ['--label', `orch=${caller}`] : single ? ['--terminal', single] : [];
  const lanes: Promise<Wake>[] = [];
  const checkAt = baseline?.nextBotCheck;
  if (checkAt) lanes.push(sleep(Math.max(0, checkAt.at - Date.now()), { reason: 'pr', target: checkAt.bead }, { signal }));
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
    const read = () => observeBeads(baseline ? [baseline.epic] : beads, { session: baseline ? caller : undefined, signal });
    const first = read();
    lanes.push((async () => {
      const initial = await first;
      const prior = baseline?.beads ?? initial.map(({ fact }) => fact);
      let current = initial;
      for (;;) {
        const id = changed(prior, current.map(({ fact }) => fact), (fact) => fact.id);
        if (id) return { reason: 'bead', target: id, ...(since === undefined ? {} : { token: since }) };
        await sleep(beadInterval, undefined, { signal });
        current = await read();
      }
    })());
    if (baseline) lanes.push((async () => {
      const targets = await prTargets(baseline.epic, await first, signal);
      for (;;) {
        const facts = await observePrs(targets, { signal });
        const id = facts && changed(baseline.prs, facts, (fact) => `${fact.bead} ${fact.url}`);
        const bead = id?.split(' ', 1)[0];
        if (bead) return { reason: 'pr', target: bead };
        await sleep(prInterval, undefined, { signal });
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
    since: { type: 'string' }, quiet: { type: 'string' }, foreground: { type: 'boolean' }, timeout: { type: 'string' },
  } });
  if (values.help) { console.log(watchUsage); return; }
  const terminals = [...new Set(values.terminal?.map(terminalArg))];
  const beads = [...new Set(values.bead?.map(beadArg))];
  const standalone = terminals.length > 0 || beads.length > 0;
  const since = values.since;
  if (since !== undefined && (!standalone || !/^\S+$/.test(since))) throw new CommandError(watchUsage);
  const quiet = values.quiet === undefined ? 15 * 60_000 : Number(values.quiet) * 60_000;
  if (!Number.isSafeInteger(quiet) || quiet < 0 || !/^(?:\d+)(?:\.\d+)?$/.test(values.quiet ?? '15')) throw new CommandError(watchUsage);
  const timeout = values.timeout === undefined ? undefined : duration(values.timeout);
  const raw = process.env['HC_TERMINAL_ID'];
  const caller = isTerminalId(raw) ? raw : undefined;
  if (!standalone && !caller) throw new CommandError('orch watch needs HC_TERMINAL_ID or --terminal/--bead');
  const wake = await bounded(timeout, `watch timeout after ${values.timeout}`, async (signal) => {
    const baseline = !standalone && caller ? await readCursor(caller, signal) : undefined;
    if (!standalone && caller && !baseline) return { reason: 'cursor', target: caller };
    return watchFacts({ caller, baseline, terminals, beads, since, quiet }, signal);
  });
  console.log(`wake ${wake.reason} ${wake.target}${wake.detail ? ` ${wake.detail}` : ''}${wake.token ? ` since=${wake.token}` : ''}`);
  for (const line of wake.screen ?? []) console.log(line);
}

function runCheck(command: string, args: readonly string[], signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise((done, fail) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    const stop = () => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    };
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', (error) => fail(new CommandError(`${command}: ${error.message}`)));
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) fail(signal.reason);
      else done(code === 0);
    });
  });
}

export async function waitUntil(args: readonly string[]): Promise<void> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(waitUsage); return; }
  const separator = args.indexOf('--');
  if (separator < 0) throw new CommandError(waitUsage);
  const { values } = parseArgs({ args: args.slice(0, separator), options: { deadline: { type: 'string' } } });
  const [command, ...check] = args.slice(separator + 1);
  if (!command) throw new CommandError(waitUsage);
  const timeout = values.deadline === undefined ? hour : duration(values.deadline);
  if (timeout > hour) throw new CommandError('wait-until deadline cannot exceed 1h');
  try {
    await bounded(timeout, `timeout after ${values.deadline ?? '60m'}: ${[command, ...check].join(' ')}`, async (signal) => {
      while (!(await runCheck(command, check, signal))) await sleep(30_000, undefined, { signal });
    });
  } catch (error) {
    if (!(error instanceof CommandError) || error.code !== 3) throw error;
    console.log(error.message);
    process.exitCode = error.code;
  }
}
