import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

export type ErrorInfo = { readonly error?: string; readonly next?: string };

export class CommandError extends Error {
  readonly code: number;
  readonly stdout: string;
  readonly info: ErrorInfo;

  constructor(message: string, code = 1, stdout = '', info: ErrorInfo = {}) {
    super(message);
    this.code = code;
    this.stdout = stdout;
    this.info = info;
  }
}

const exitCodes: Readonly<Record<number, string>> = {
  1: 'refused', 2: 'usage', 3: 'uncertain', 4: 'no_slot', 5: 'duplicate_ref', 6: 'pending', 7: 'not_installed', 13: 'race', 125: 'failed',
};
const classWords = new Set(Object.values(exitCodes));

// Single-word message prefixes that name a refusal; any `snake_case:` prefix does too.
export const refusalWords = new Set(['refused', 'uncertain', 'pending', 'held', 'race', 'claimed', 'working', 'orphan', 'conflict']);
export const codePrefix = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)*): ([\s\S]*)$/;

export type ErrorEnvelope = { readonly code: string; readonly exit: number; readonly message: string; readonly next: string | null; readonly retry: boolean };

/**
 * One stable shape for every refusal: an explicit code, else a leading `snake_code:` message prefix, else the exit class.
 * A usage error is always `usage`, a prefix that names another exit class yields to the actual one, and a crash is `internal`.
 */
export function envelope(error: unknown, usageNext?: string): ErrorEnvelope {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof CommandError)) return { code: 'internal', exit: 1, message, next: null, retry: false };
  const { code: exit, info } = error;
  const prefix = codePrefix.exec(message);
  const named = prefix?.[1]?.includes('_') || refusalWords.has(prefix?.[1] ?? '') ? prefix : undefined;
  const word = named?.[1];
  const own = word !== undefined && !(classWords.has(word) && exitCodes[exit] !== word) ? word : undefined;
  const fallback = exitCodes[exit] ?? (exit > 128 ? 'interrupted' : 'failed');
  const code = info.error ?? (exit === 2 ? 'usage' : own ?? fallback);
  const text = named ? named[2] ?? '' : message;
  const next = info.next ?? (code === 'usage' ? usageNext : undefined);
  return { code, exit, message: text, next: next ?? null, retry: exit === 4 || exit === 6 };
}

/**
 * Info to carry when a catch rethrows another error under a different exit or meaning: the inner `next`,
 * plus the inner code when it names the refusal itself or a tool failure (`failed`) rather than another exit class.
 */
export function carriedInfo(error: unknown, code?: string): ErrorInfo {
  if (!(error instanceof CommandError)) return code === undefined ? {} : { error: code };
  const { error: inner, next } = error.info;
  // A tool failure stays `failed`; other exit-class words describe the inner exit, not this refusal.
  const own = inner !== undefined && (inner === 'failed' || !classWords.has(inner)) ? inner : undefined;
  const chosen = code ?? own;
  return { ...next === undefined ? {} : { next }, ...chosen === undefined ? {} : { error: chosen } };
}

export function formatEnvelope(value: ErrorEnvelope, json: boolean): string {
  if (json) return JSON.stringify({ error: value });
  return [`error=${value.code}`, `message=${JSON.stringify(value.message)}`,
    ...value.next === null ? [] : [`next=${JSON.stringify(value.next)}`], ...value.exit === 3 ? ['retry=false'] : []].join(' ');
}

export type RunOptions = {
  readonly input?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
};

export const lockScope = new AsyncLocalStorage<{ readonly signal: AbortSignal; readonly children: Set<ChildProcess> }>();
const fakeScope = new AsyncLocalStorage<ReadonlyMap<string, ToolFake> | undefined>();
const exitScope = new AsyncLocalStorage<{ code: number }>();
const commandLimit = new AsyncLocalStorage<{ ms: number; signal: AbortSignal }>();

export function withCommandTimeout<T>(ms: number, signal: AbortSignal, action: () => Promise<T>) {
  return commandLimit.run({ ms, signal }, action);
}

export type ToolResult = { readonly code: number; readonly stdout: string; readonly stderr: string };
export type ToolFake = (args: readonly string[], options: {
  readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly input: string | undefined; readonly signal: AbortSignal | undefined;
}) => ToolResult | Promise<ToolResult>;

let toolFakes: ReadonlyMap<string, ToolFake> | undefined;

/** Test seam: route `run(command)` to an in-process fake by command name; `undefined` restores real processes. */
export function setToolFakes(fakes: ReadonlyMap<string, ToolFake> | undefined): void {
  toolFakes = fakes;
}

/** Async-scoped test seam so concurrent in-process CLI runs can hold isolated tool fakes. */
export function withToolFakes<T>(fakes: ReadonlyMap<string, ToolFake> | undefined, action: () => Promise<T>): Promise<T> {
  return fakeScope.run(fakes, action);
}

/** Async-scoped exit code capture for concurrent in-process CLI runs. */
export function withExitCode<T>(action: () => Promise<T>): Promise<{ readonly value: T; readonly code: number }> {
  const box = { code: 0 };
  return exitScope.run(box, async () => ({ value: await action(), code: box.code }));
}

export function setExitCode(code: number): void {
  const box = exitScope.getStore();
  if (box) box.code = code;
  else process.exitCode = code;
}

function activeFakes(): ReadonlyMap<string, ToolFake> | undefined {
  return fakeScope.getStore() ?? toolFakes;
}

export function activeFake(command: string): ToolFake | undefined {
  return activeFakes()?.get(command);
}

async function runFake(command: string, fake: ToolFake, args: readonly string[], options: RunOptions, signal: AbortSignal | undefined): Promise<string> {
  const { code, stdout, stderr } = await fake(args, { cwd: options.cwd ?? process.cwd(), env: options.env ?? { ...process.env }, input: options.input, signal });
  signal?.throwIfAborted();
  if (code === 0) return stdout;
  throw new CommandError(stderr.trim() || stdout.trim() || `${command} exited with ${code}`, code, stdout, { error: 'failed' });
}

export function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<string> {
  const scope = lockScope.getStore();
  const parent = scope && options.signal ? AbortSignal.any([scope.signal, options.signal]) : scope?.signal ?? options.signal;
  const limit = commandLimit.getStore();
  const signal = limit ? AbortSignal.any([parent ?? limit.signal, AbortSignal.timeout(limit.ms)]) : parent;
  signal?.throwIfAborted();
  const fake = activeFakes()?.get(command);
  if (fake) return runFake(command, fake, args, options, signal);
  return new Promise((done, fail) => {
    // A cancellable command leads its own process group, including foreground script children.
    const child = spawn(command, args, { cwd: options.cwd ?? process.cwd(), env: options.env ?? { ...process.env }, detached: signal !== undefined });
    const terminate = () => {
      if (child.pid === undefined || child.pid <= 1) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    };
    scope?.children.add(child);
    signal?.addEventListener('abort', terminate, { once: true });
    let output = '';
    let stderr = '';
    let failure: Error | undefined;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', (error) => { failure = new CommandError(`${command}: ${error.message}`, 125, '', { error: 'failed' }); });
    child.stdin.on('error', (error) => {
      if (!('code' in error && error.code === 'EPIPE')) failure ??= error;
    });
    child.once('close', (code, termination) => {
      signal?.removeEventListener('abort', terminate);
      scope?.children.delete(child);
      if (signal?.aborted) fail(signal.reason);
      else if (failure) fail(failure);
      else if (code === 0) done(output);
      else fail(new CommandError(stderr.trim() || output.trim() || `${command} exited with ${termination ?? code}`, code ?? 125, output, { error: 'failed' }));
    });
    child.stdin.end(options.input);
  });
}

export function executable(command: string): boolean {
  if (activeFakes()?.has(command)) return true;
  return (process.env['PATH'] ?? '/usr/bin:/bin').split(delimiter).some((dir) => {
    const path = resolve(process.cwd(), dir, command);
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch (error) {
      if (error instanceof Error && 'code' in error && ['ENOENT', 'EACCES', 'ENOTDIR', 'ELOOP'].some((code) => code === error.code)) return false;
      throw error;
    }
  });
}

/** `$HOME` when the call runs, as Node's `os.homedir()` reads it; Bun's `homedir()` keeps the value from startup. */
export function home(): string {
  return process.env['HOME'] || homedir();
}

export function stateDir(): string {
  return process.env['ORCH_STATE_DIR'] || join(home(), '.local', 'state', 'orch');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function git(args: readonly string[], options?: RunOptions): Promise<string> {
  return run('git', args, options);
}

export function gh(args: readonly string[], options?: RunOptions): Promise<string> {
  return run('gh', args, options);
}

// Shared by every noun: exit codes, the host check, role guards and the long-input convention.

export const exit = { refused: 1, usage: 2, uncertain: 3, noSlot: 4, pending: 6, notInstalled: 7 } as const;

export function usage(message: string): never {
  throw new CommandError(message, exit.usage);
}

export function uncertain(message: string, info: ErrorInfo = {}): never {
  throw new CommandError(`uncertain: ${message}`, exit.uncertain, '', info);
}

const inlineLimit = 200;

/** Reads a path, or stdin for `-`. */
export async function readInput(path: string): Promise<string> {
  if (path === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    return Buffer.concat(chunks).toString('utf8');
  }
  try {
    return await readFile(resolve(process.cwd(), path), 'utf8');
  } catch (error) {
    throw new CommandError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, exit.usage);
  }
}

/** A plain flag value must be one short line; longer text belongs in the `-file` twin. */
export function inline(name: string, value: string, fix = `write it to a file and use --${name}-file`): string {
  if (/[\r\n]/.test(value)) throw new CommandError(`refused: --${name} has a newline; ${fix}`, exit.usage);
  if (value.length > inlineLimit) {
    throw new CommandError(`refused: --${name} is longer than ${inlineLimit} characters; ${fix}`, exit.usage);
  }
  return value;
}

export type Sections = { readonly title: string; readonly sections: ReadonlyMap<string, string> };

/** Parses `# Title` plus `## Section` blocks, the shape bd already uses. Section names are lower-cased. */
export function sections(markdown: string): Sections {
  let title = '';
  let current: string | undefined;
  const found = new Map<string, string[]>();
  for (const line of markdown.split('\n')) {
    const heading = /^(#{1,2})\s+(.+?)\s*$/.exec(line);
    if (heading?.[1] === '#' && !title && current === undefined) { title = heading[2] ?? ''; continue; }
    if (heading?.[1] === '##') {
      current = (heading[2] ?? '').toLowerCase();
      if (found.has(current)) usage(`duplicate section: ## ${heading[2]}`);
      found.set(current, []);
      continue;
    }
    if (current !== undefined) found.get(current)?.push(line);
  }
  return { title, sections: new Map([...found].map(([key, lines]) => [key, lines.join('\n').trim()])) };
}
