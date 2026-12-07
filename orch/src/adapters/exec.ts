import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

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

export function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<string> {
  const scope = lockScope.getStore();
  const signal = scope && options.signal ? AbortSignal.any([scope.signal, options.signal]) : scope?.signal ?? options.signal;
  signal?.throwIfAborted();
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

export function stateDir(): string {
  return process.env['ORCH_STATE_DIR'] || join(homedir(), '.local', 'state', 'orch');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// One helper owns the ordered file descriptors. Never unlink a lock file: another
// caller may already have opened the same inode and be waiting on it.
const flock = String.raw`
import fcntl, os, sys, threading

def watch_parent():
    while os.read(0, 4096):
        pass
    os._exit(0)

watcher = threading.Thread(target=watch_parent, daemon=True)
watcher.start()
locks = [os.open(path, os.O_CREAT | os.O_RDWR, 0o600) for path in sys.argv[1:]]
for lock in locks:
    fcntl.flock(lock, fcntl.LOCK_EX)
print('ready', flush=True)
watcher.join()
`;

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
  const helper = spawn('python3', ['-I', '-c', flock, ...names.map((name) => join(dir, name))], { detached: true });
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
