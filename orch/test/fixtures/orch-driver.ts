import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import timers from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';
import { runOrch } from '../../src/app.ts';
import { normalizeArgv } from '../../src/cli.ts';
import { setToolFakes } from '../../src/exec.ts';
import type { ToolFake } from '../../src/exec.ts';

export type OrchResult = { readonly status: number; readonly stdout: string; readonly stderr: string };
export type Invocation = {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly input?: string | undefined;
  readonly fakes?: ReadonlyMap<string, ToolFake>;
};

// One CLI invocation owns the process globals (env, cwd, stdio, exit code, tool fakes) at a time.
let queue: Promise<unknown> = Promise.resolve();

/** Runs `orch <args>` in this process like `src/cli.ts`, with the invocation's environment, cwd and stdin. */
export function runInProcess(args: readonly string[], invocation: Invocation): Promise<OrchResult> {
  const result = queue.then(() => invoke(args, invocation));
  queue = result.catch(() => undefined);
  return result;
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

function replaceEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) delete process.env[key];
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value;
  }
}

async function invoke(args: readonly string[], { cwd, env, input, fakes }: Invocation): Promise<OrchResult> {
  const home = env['HOME'];
  if (!home || resolve(home) === realHome) throw new Error(`in-process orch needs an isolated HOME, not ${home || 'an unset HOME'}`);
  let stdout = '';
  let stderr = '';
  const text = (chunk: string | Uint8Array) => typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  const out = (chunk: string | Uint8Array): boolean => { stdout += text(chunk); return true; };
  const err = (chunk: string | Uint8Array): boolean => { stderr += text(chunk); return true; };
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
  const saved = {
    env: { ...process.env }, cwd: process.cwd(), exitCode: process.exitCode, log: console.log, error: console.error,
    stdout: process.stdout.write, stderr: process.stderr.write, stdin: Object.getOwnPropertyDescriptor(process, 'stdin'),
  };
  replaceEnv(env);
  process.chdir(cwd);
  // Bun 1.4 ignores `process.exitCode = undefined`, so a refused run would leak its code into the next one.
  process.exitCode = 0;
  console.log = (...values: unknown[]) => { stdout += `${format(...values)}\n`; };
  console.error = (...values: unknown[]) => { stderr += `${format(...values)}\n`; };
  process.stdout.write = out;
  process.stderr.write = err;
  Object.defineProperty(process, 'stdin', { value: Readable.from(input ? [Buffer.from(input)] : []), configurable: true });
  setToolFakes(guarded);
  let status: number;
  let unpatch = () => {};
  try {
    unpatch = await preload(env);
    const code = await runOrch(normalizeArgv(args), { stdout: { write: out }, stderr: { write: err } });
    // Same mapping as src/cli.ts: the PR watcher can set its own result on success.
    status = code === 0 ? Number(process.exitCode ?? 0) : code;
  } finally {
    unpatch();
    setToolFakes(undefined);
    if (saved.stdin) Object.defineProperty(process, 'stdin', saved.stdin);
    process.stdout.write = saved.stdout;
    process.stderr.write = saved.stderr;
    console.log = saved.log;
    console.error = saved.error;
    process.exitCode = saved.exitCode ?? 0;
    process.chdir(saved.cwd);
    replaceEnv(saved.env);
  }
  if (unmodeled.length) throw unmodeled[0];
  return { status, stdout, stderr };
}
