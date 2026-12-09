import { commandTimeout } from './timeout.ts';
import { copyBeadsTemplate } from './beads-template.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from './context.ts';
import { fileURLToPath } from 'node:url';
import type { ToolFake, ToolResult } from '../../src/exec.ts';
import { FakeBd } from './fake-bd.ts';
import { runInProcess } from './orch-driver.ts';
import type { OrchResult } from './orch-driver.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
// The Nix check points this at the compiled binary to prove reap does not depend on the Bun runtime.
const compiled = process.env['ORCH_TEST_BIN'];
export const caller = 't-decisions';
export const actor = `o-${caller}`;

// The fixture builds the whole environment: it inherits only PATH, never the caller's BEADS_DIR or shared Dolt server.
function workspace(ctx: Context) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-decisions-'));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const home = join(dir, 'home');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    HOME: home, PATH: `${bin}:${process.env['PATH'] ?? ''}`, TMPDIR: dir, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    BEADS_DIR: join(dir, '.beads'), BEADS_ACTOR: 'fixture', BEADS_DOLT_AUTO_COMMIT: 'off',
    HC_TERMINAL_ID: caller, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ORCH_STATE_DIR: join(dir, 'state'),
  };
  return { dir, bin, env };
}

function hcSnapshot(id: string | undefined): string {
  return JSON.stringify({ labels: id === 't-worker' ? { orch: caller } : {}, status: { state: 'working' } });
}

function writeHc(bin: string): void {
  writeFileSync(join(bin, 'hc'), `#!${process.execPath}\nconst [cmd, id] = process.argv.slice(2);\nif (cmd !== 'get') process.exit(4);\nconsole.log(JSON.stringify({labels: id === 't-worker' ? {orch: '${caller}'} : {}, status: {state: 'working'}}));\n`, { mode: 0o755 });
}

/** Tier 2: subprocess CLI over a real embedded bd (async run/runIn so concurrent tests run in parallel). */
export function decisionDb(ctx: Context, options?: { readonly commandTimeout?: number }) {
  const { dir, bin, env } = workspace(ctx);
  writeHc(bin);
  const timeout = options?.commandTimeout ?? commandTimeout;
  const sync = (cmd: string, args: readonly string[], extra: NodeJS.ProcessEnv = {}, input?: string) => {
    const out = spawnSync(cmd, args, { cwd: dir, env: { ...env, ...extra }, input, encoding: 'utf8', timeout: commandTimeout });
    assert.ifError(out.error);
    return out;
  };
  const bd = (args: readonly string[]) => {
    const out = sync('bd', args);
    assert.equal(out.status, 0, out.stderr || out.stdout);
    return out.stdout.trim();
  };
  copyBeadsTemplate('decision', { bd: 'bd', cwd: dir, env });
  const runIn = async (cwd: string, args: readonly string[], extra?: NodeJS.ProcessEnv, input?: string): Promise<OrchResult> => {
    const { code, stdout, stderr } = await spawnTool(compiled ?? process.execPath, compiled ? args : [cli, ...args],
      { cwd, env: { ...env, ...extra }, input }, timeout);
    return { status: code, stdout, stderr };
  };
  const run = (args: readonly string[], extra?: NodeJS.ProcessEnv, input?: string) => runIn(dir, args, extra, input);
  const create = (title: string, flags: readonly string[] = []) => bd(['create', title, '--silent', ...flags]);
  const interposeBd = (source: string) => writeFileSync(join(bin, 'bd'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const env = {...process.env, PATH: process.env.PATH.split(':').slice(1).join(':')};
const bd = (...argv) => {
  const out = spawnSync('bd', argv, {env, encoding: 'utf8'});
  if (out.status) { console.error(out.stderr); process.exit(out.status); }
  return out.stdout;
};
${source}
`, { mode: 0o755 });
  const history = (id: string): readonly { readonly id: string | number; readonly text: string; readonly author: string }[] => JSON.parse(bd(['comments', id, '--json']));
  const metadata = (id: string): Readonly<Record<string, unknown>> => JSON.parse(bd(['show', id, '--json']))[0].metadata ?? {};
  return {
    dir, bin, bd, run, runIn, create, history, metadata, interposeBd,
    concurrent: (args: readonly string[], extra: NodeJS.ProcessEnv) => new Promise<number | null>((resolve, reject) => {
      const child = spawn(compiled ?? process.execPath, compiled ? args : [cli, ...args], { cwd: dir, env: { ...env, ...extra }, stdio: 'ignore', signal: ctx.signal });
      child.once('error', reject).once('close', resolve);
    }),
  };
}

/** Rewrites a bd call; `next` runs it on the fixture's beads, optionally with different argv. */
export type BdInterceptor = (args: readonly string[], next: (args?: readonly string[]) => Promise<ToolResult>) => ToolResult | Promise<ToolResult>;

function spawnTool(command: string, args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly input?: string | undefined }, timeout = commandTimeout): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, timeout });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject).once('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 125), stdout, stderr }));
    child.stdin.end(options.input);
  });
}

/**
 * Tier 1 (default): orch runs in this process over an in-memory fake bd. `real: true` (tier 2) uses a real
 * embedded bd from the shared template; ORCH_TEST_BIN runs the compiled binary as a subprocess over real bd.
 */
export function decisionFixture(ctx: Context, options?: { readonly real?: boolean }) {
  const { dir, bin, env } = workspace(ctx);
  const real = options?.real === true || compiled !== undefined;
  const store = real ? undefined : new FakeBd('decision', join(dir, '.beads'));
  let intercept: BdInterceptor | undefined;
  if (real) {
    writeHc(bin);
    copyBeadsTemplate('decision', { bd: 'bd', cwd: dir, env });
  } else mkdirSync(join(dir, '.beads'));
  const base = (args: readonly string[], call: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly input?: string | undefined }): Promise<ToolResult> =>
    store ? Promise.resolve(store.exec(args, call)) : spawnTool('bd', args, call);
  const bdTool: ToolFake = (args, call) => intercept ? intercept(args, (rewritten = args) => base(rewritten, call)) : base(args, call);
  // In-process tools by command name; a later fixture layer may replace or delete entries (e.g. its own hc).
  const tools = new Map<string, ToolFake>([
    ['hc', ([cmd, id]) => cmd === 'get' ? { code: 0, stdout: `${hcSnapshot(id)}\n`, stderr: '' } : { code: 4, stdout: '', stderr: '' }],
  ]);
  if (store) tools.set('bd', bdTool);
  const sync = (args: readonly string[]): ToolResult => {
    if (store) return store.exec(args, { cwd: dir, env });
    const out = spawnSync('bd', args, { cwd: dir, env, encoding: 'utf8', timeout: commandTimeout });
    assert.ifError(out.error);
    return { code: out.status ?? 125, stdout: out.stdout, stderr: out.stderr };
  };
  const bd = (args: readonly string[]) => {
    const out = sync(args);
    assert.equal(out.code, 0, out.stderr || out.stdout);
    return out.stdout.trim();
  };
  const runIn = async (cwd: string, args: readonly string[], extra: NodeJS.ProcessEnv = {}, input?: string): Promise<OrchResult> => {
    if (compiled === undefined) return runInProcess(args, { cwd, env: { ...env, ...extra }, input, fakes: tools });
    if (intercept) throw new Error('interceptBd needs in-process orch; unset ORCH_TEST_BIN');
    const { code, stdout, stderr } = await spawnTool(compiled, args, { cwd, env: { ...env, ...extra }, input });
    return { status: code, stdout, stderr };
  };
  const run = (args: readonly string[], extra: NodeJS.ProcessEnv = {}, input?: string) => runIn(dir, args, extra, input);
  const create = (title: string, flags: readonly string[] = []) => bd(['create', title, '--silent', ...flags]);
  const history = (id: string): readonly { readonly id: string | number; readonly text: string; readonly author: string }[] => JSON.parse(bd(['comments', id, '--json']));
  const metadata = (id: string): Readonly<Record<string, unknown>> => JSON.parse(bd(['show', id, '--json']))[0].metadata ?? {};
  return {
    dir, bin, env, tools, bd, run, runIn, create, history, metadata,
    /** Fault injection for in-process runs; `undefined` removes it. */
    interceptBd(interceptor: BdInterceptor | undefined) {
      intercept = interceptor;
      if (real && interceptor) tools.set('bd', bdTool);
      else if (real) tools.delete('bd');
    },
    /** Process-level concurrency: separate CLI processes need the real database. */
    concurrent(args: readonly string[], extra: NodeJS.ProcessEnv) {
      if (!real) throw new Error('concurrent CLI processes need decisionFixture(ctx, { real: true })');
      return new Promise<number | null>((resolve, reject) => {
        const child = spawn(compiled ?? process.execPath, compiled ? args : [cli, ...args], { cwd: dir, env: { ...env, ...extra }, stdio: 'ignore', signal: ctx.signal });
        child.once('error', reject).once('close', resolve);
      });
    },
  };
}
