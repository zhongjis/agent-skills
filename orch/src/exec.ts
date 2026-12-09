import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { callerTerminal, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { spawnHoldHelper } from './lock.ts';

export class CommandError extends Error {
  readonly code: number;
  readonly stdout: string;

  constructor(message: string, code = 1, stdout = '') {
    super(message);
    this.code = code;
    this.stdout = stdout;
  }
}

export type RunOptions = {
  readonly input?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
};

const lockScope = new AsyncLocalStorage<{ readonly signal: AbortSignal; readonly children: Set<ChildProcess> }>();

export type ToolResult = { readonly code: number; readonly stdout: string; readonly stderr: string };
export type ToolFake = (args: readonly string[], options: {
  readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly input: string | undefined; readonly signal: AbortSignal | undefined;
}) => ToolResult | Promise<ToolResult>;

let toolFakes: ReadonlyMap<string, ToolFake> | undefined;

/** Test seam: route `run(command)` to an in-process fake by command name; `undefined` restores real processes. */
export function setToolFakes(fakes: ReadonlyMap<string, ToolFake> | undefined): void {
  toolFakes = fakes;
}

async function runFake(command: string, fake: ToolFake, args: readonly string[], options: RunOptions, signal: AbortSignal | undefined): Promise<string> {
  const { code, stdout, stderr } = await fake(args, { cwd: options.cwd ?? process.cwd(), env: options.env ?? process.env, input: options.input, signal });
  signal?.throwIfAborted();
  if (code === 0) return stdout;
  throw new CommandError(stderr.trim() || stdout.trim() || `${command} exited with ${code}`, code, stdout);
}

export function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<string> {
  const scope = lockScope.getStore();
  const signal = scope && options.signal ? AbortSignal.any([scope.signal, options.signal]) : scope?.signal ?? options.signal;
  signal?.throwIfAborted();
  const fake = toolFakes?.get(command);
  if (fake) return runFake(command, fake, args, options, signal);
  return new Promise((done, fail) => {
    // A cancellable command leads its own process group, including foreground script children.
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: signal !== undefined });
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
    child.once('error', (error) => { failure = new CommandError(`${command}: ${error.message}`, 125); });
    child.stdin.on('error', (error) => {
      if (!('code' in error && error.code === 'EPIPE')) failure ??= error;
    });
    child.once('close', (code, termination) => {
      signal?.removeEventListener('abort', terminate);
      scope?.children.delete(child);
      if (signal?.aborted) fail(signal.reason);
      else if (failure) fail(failure);
      else if (code === 0) done(output);
      else fail(new CommandError(stderr.trim() || output.trim() || `${command} exited with ${termination ?? code}`, code ?? 125, output));
    });
    child.stdin.end(options.input);
  });
}

export function executable(command: string): boolean {
  if (toolFakes?.has(command)) return true;
  return (process.env['PATH'] ?? '/usr/bin:/bin').split(delimiter).some((dir) => {
    const path = resolve(dir, command);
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

type LockScopes = {
  readonly session?: string;
  readonly target?: { readonly repo: string; readonly branch: string };
  readonly group?: { readonly kind: 'epic' | 'bead'; readonly id: string };
  readonly repo?: string;
  readonly exclusive?: string;
};

export async function withLocks<T>(scopes: LockScopes, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const { target, session, group, repo, exclusive } = scopes;
  const names = [
    ...(target ? [`target-${sha256(JSON.stringify([target.repo, target.branch]))}`] : []),
    ...(session ? [`epic-${sha256(`session:${session}`)}`] : []),
    ...(group ? [`${group.kind}-${sha256(group.id)}`] : []),
    ...(repo ? [`repo-${sha256(repo)}`] : []),
    ...(exclusive ? [`exclusive-${sha256(exclusive)}`] : []),
  ];
  if (names.length === 0 || lockScope.getStore()) throw new CommandError('Specify all lock scopes in a single acquisition');
  const dir = join(stateDir(), 'locks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Terminal signals target the CLI, not the helper: release only after cancellation drains.
  const helper = spawnHoldHelper(names.map((name) => join(dir, name)));
  const controller = new AbortController();
  const children = new Set<ChildProcess>();
  const terminationCodes = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 } as const;
  const signals = Object.keys(terminationCodes).filter((signal): signal is keyof typeof terminationCodes => Object.hasOwn(terminationCodes, signal));
  const onTermination = (signal: keyof typeof terminationCodes) => {
    controller.abort(new CommandError(`interrupted by ${signal}`, terminationCodes[signal]));
  };
  for (const signal of signals) process.on(signal, onTermination);
  let stderr = '';
  let releasing = false;
  helper.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  helper.stdin.on('error', (error) => {
    if (!releasing) controller.abort(new CommandError(`lock helper stdin: ${error.message}`));
  });
  helper.once('error', (error) => controller.abort(new CommandError(`lock helper: ${error.message}`)));
  helper.once('exit', (code, signal) => {
    if (!releasing || code !== 0) controller.abort(new CommandError(`lock helper exited (${signal ?? code})${stderr ? `: ${stderr.trim()}` : ''}`));
  });
  const closed = new Promise<void>((done) => helper.once('close', () => done()));
  const lost = new Promise<never>((_, fail) => {
    controller.signal.addEventListener('abort', () => fail(controller.signal.reason), { once: true });
  });
  const ready = new Promise<void>((done) => helper.stdout.once('data', () => done()));
  try {
    await Promise.race([ready, lost]);
    controller.signal.throwIfAborted();
    const result = await lockScope.run({ signal: controller.signal, children }, () => action(controller.signal));
    controller.signal.throwIfAborted();
    return result;
  } finally {
    await Promise.all(Array.from(children, (child) => new Promise<void>((done) => child.once('close', () => done()))));
    releasing = true;
    helper.stdin.end();
    await closed;
    for (const signal of signals) process.off(signal, onTermination);
    controller.signal.throwIfAborted();
  }
}

export function gh(args: readonly string[], options?: RunOptions): Promise<string> {
  return run('gh', args, options);
}

// Shared by every noun: exit codes, the host check, role guards and the long-input convention.

export const exit = { refused: 1, usage: 2, uncertain: 3, noSlot: 4, pending: 6, notInstalled: 7 } as const;

export function usage(message: string): never {
  throw new CommandError(message, exit.usage);
}

export function uncertain(message: string): never {
  throw new CommandError(`uncertain: ${message}`, exit.uncertain);
}

/** Ports detect-host.sh: refuse T3 Code first, then require a herdr-core terminal. */
export function hostTerminal(): TerminalId {
  if (process.env['T3_MCP_URL']) throw new CommandError('T3 Code detected: not supported yet (supported hosts: herdr)');
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal) || !executable('hc')) {
    throw new CommandError('no supported orchestration host (supported hosts: herdr, inside a herdr-core terminal)');
  }
  return terminal;
}

/** Orchestrator-only commands refuse worker and reviewer terminals (labelled `orch=<owner>`). */
export async function requireOrchestrator(): Promise<TerminalId> {
  const terminal = hostTerminal();
  if ((await callerTerminal(terminal)).isWorker) throw new CommandError('role_denied: a worker or reviewer terminal cannot run this command');
  return terminal;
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
    return await readFile(path, 'utf8');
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

/** `--<name> <text>` or `--<name>-file <path|->`, never both. */
export async function textOption(values: Readonly<Record<string, unknown>>, name: string): Promise<string | undefined> {
  const text = values[name];
  const file = values[`${name}-file`];
  if (text !== undefined && file !== undefined) usage(`give --${name} or --${name}-file, not both`);
  if (typeof text === 'string') return inline(name, text);
  if (typeof file === 'string') return readInput(file);
  return undefined;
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
