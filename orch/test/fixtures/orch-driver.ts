import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import timers from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';
import { runOrch } from '../../src/app.ts';
import { withExitCode, withToolFakes } from '../../src/exec.ts';
import type { ToolFake } from '../../src/exec.ts';

export type OrchResult = { readonly status: number; readonly stdout: string; readonly stderr: string };
export type Invocation = {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly input?: string | undefined;
  readonly fakes?: ReadonlyMap<string, ToolFake>;
};

type CallContext = {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly stdin: Readable;
  stdout: string;
  stderr: string;
};

const callScope = new AsyncLocalStorage<CallContext>();
let installed = false;

function installGlobalInterceptors(): void {
  if (installed) return;
  installed = true;
  const origEnv = process.env;
  const origCwd = process.cwd.bind(process);
  const origLog = console.log.bind(console);
  const origError = console.error.bind(console);
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  const origStdin = process.stdin;
  const text = (chunk: string | Uint8Array) => typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');

  const envProxy = new Proxy(origEnv, {
    get(_target, prop) { return Reflect.get(callScope.getStore()?.env ?? origEnv, prop); },
    set(_target, prop, value) { return Reflect.set(callScope.getStore()?.env ?? origEnv, prop, value); },
    has(_target, prop) { return Reflect.has(callScope.getStore()?.env ?? origEnv, prop); },
    ownKeys() { return Reflect.ownKeys(callScope.getStore()?.env ?? origEnv); },
    getOwnPropertyDescriptor(_target, prop) { return Reflect.getOwnPropertyDescriptor(callScope.getStore()?.env ?? origEnv, prop); },
    deleteProperty(_target, prop) { return Reflect.deleteProperty(callScope.getStore()?.env ?? origEnv, prop); },
  });
  Object.defineProperty(process, 'env', { get: () => envProxy, configurable: true });
  process.cwd = () => callScope.getStore()?.cwd ?? origCwd();
  Object.defineProperty(process, 'stdin', { get: () => callScope.getStore()?.stdin ?? origStdin, configurable: true });
  console.log = (...values: unknown[]) => {
    const store = callScope.getStore();
    if (store) store.stdout += `${format(...values)}\n`;
    else origLog(...values);
  };
  console.error = (...values: unknown[]) => {
    const store = callScope.getStore();
    if (store) store.stderr += `${format(...values)}\n`;
    else origError(...values);
  };
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const store = callScope.getStore();
    if (store) {
      store.stdout += text(chunk);
      const callback = rest.at(-1);
      if (typeof callback === 'function') callback();
      return true;
    }
    return (origStdoutWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const store = callScope.getStore();
    if (store) { store.stderr += text(chunk); return true; }
    return (origStderrWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
}

// Normal invocations run concurrently via AsyncLocalStorage; `--preload` invocations patch shared module exports and run exclusively.
let activeShared = 0;
let activeExclusive = false;
let exclusiveWaiting = 0;
const waiters: Array<() => void> = [];
const notifyWaiters = () => { const list = waiters.splice(0); for (const wake of list) wake(); };
const waitSlot = () => new Promise<void>((done) => { waiters.push(done); });

/** Runs `orch <args>` in this process like `src/cli.ts`, with isolated AsyncLocalStorage env, cwd, stdio and tool fakes. */
export async function runInProcess(args: readonly string[], invocation: Invocation): Promise<OrchResult> {
  installGlobalInterceptors();
  const hasPreload = /(?:^|\s)--preload(?:=|\s+)\S+/.test(invocation.env['BUN_OPTIONS'] ?? '');
  if (hasPreload) {
    exclusiveWaiting++;
    while (activeExclusive || activeShared > 0) await waitSlot();
    exclusiveWaiting--;
    activeExclusive = true;
    try { return await invoke(args, invocation); }
    finally { activeExclusive = false; notifyWaiters(); }
  }
  while (activeExclusive || exclusiveWaiting > 0) await waitSlot();
  activeShared++;
  try { return await invoke(args, invocation); }
  finally { activeShared--; if (activeShared === 0) notifyWaiters(); }
}

// A subprocess test patches module default exports (`timers.setTimeout`, `fs.lstat`) with BUN_OPTIONS=--preload=<file>.
// In process, each invocation imports the preload afresh and restores the patched exports afterwards.
const patchable: readonly object[] = [timers, fsPromises, fs];
let preloads = 0;

async function preload(env: NodeJS.ProcessEnv): Promise<() => void> {
  const files = [...(env['BUN_OPTIONS'] ?? '').matchAll(/--preload(?:=|\s+)(\S+)/g)].map((match) => match[1] ?? '');
  if (!files.length) return () => {};
  const exports = patchable.map((module) => [module, Object.entries(module)] as const);
  const restore = () => {
    for (const [module, entries] of exports) for (const [key, value] of entries) if (Reflect.get(module, key) !== value) Reflect.set(module, key, value);
  };
  try {
    for (const file of files) await import(`${pathToFileURL(file).href}?load=${++preloads}`);
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

// Bun's homedir() keeps the startup HOME of the test process: the developer's real home.
const realHome = resolve(homedir());

async function invoke(args: readonly string[], { cwd, env, input, fakes }: Invocation): Promise<OrchResult> {
  const home = env['HOME'];
  if (!home || resolve(home) === realHome) throw new Error(`in-process orch needs an isolated HOME, not ${home || 'an unset HOME'}`);
  const isolatedEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) isolatedEnv[key] = value;
  }
  const text = (chunk: string | Uint8Array) => typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  const context: CallContext = {
    env: isolatedEnv,
    cwd,
    stdin: Readable.from(input ? [Buffer.from(input)] : []),
    stdout: '',
    stderr: '',
  };
  const out = (chunk: string | Uint8Array): boolean => { context.stdout += text(chunk); return true; };
  const err = (chunk: string | Uint8Array): boolean => { context.stderr += text(chunk); return true; };
  // A fake throws only for input it does not model; surface that even when orch maps it to an exit code.
  const unmodeled: unknown[] = [];
  const guarded = fakes && new Map([...fakes].map(([name, fake]): [string, ToolFake] => [name, async (argv, options) => {
    try {
      return await fake(argv, options);
    } catch (error) {
      unmodeled.push(error);
      throw error;
    }
  }]));
  let status = 0;
  let unpatch = () => {};
  await callScope.run(context, () => withToolFakes(guarded, async () => {
    try {
      unpatch = await preload(isolatedEnv);
      const { value: code, code: exitCode } = await withExitCode(() => runOrch(args, { stdout: { write: out }, stderr: { write: err } }));
      // Same mapping as src/cli.ts: the PR watcher can set its own result on success.
      status = code === 0 ? exitCode : code;
    } finally {
      unpatch();
    }
  }));
  if (unmodeled.length) throw unmodeled[0];
  return { status, stdout: context.stdout, stderr: context.stderr };
}
