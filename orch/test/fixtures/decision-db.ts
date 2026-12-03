import { commandTimeout } from './timeout.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
export const caller = 't-decisions';
export const actor = `o-${caller}`;

export function decisionDb(t: TestContext, options?: { readonly commandTimeout?: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-decisions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const home = join(dir, 'home');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    HOME: home, PATH: `${bin}:${process.env['PATH'] ?? ''}`, TMPDIR: dir, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    BEADS_DIR: join(dir, '.beads'), BEADS_ACTOR: 'fixture', BEADS_DOLT_AUTO_COMMIT: 'off',
    HC_TERMINAL_ID: caller, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ORCH_STATE_DIR: join(dir, 'state'),
  };
  writeFileSync(join(bin, 'hc'), `#!${process.execPath}\nconst [cmd, id] = process.argv.slice(2);\nif (cmd !== 'get') process.exit(4);\nconsole.log(JSON.stringify({labels: id === 't-worker' ? {orch: '${caller}'} : {}, status: {state: 'working'}}));\n`, { mode: 0o755 });
  const sync = (cmd: string, args: readonly string[], extra: NodeJS.ProcessEnv = {}, input?: string) => {
    const out = spawnSync(cmd, args, { cwd: dir, env: { ...env, ...extra }, input, encoding: 'utf8', timeout: cmd === process.execPath ? options?.commandTimeout ?? commandTimeout : commandTimeout });
    assert.ifError(out.error);
    return out;
  };
  const bd = (args: readonly string[]) => {
    const out = sync('bd', args);
    assert.equal(out.status, 0, out.stderr || out.stdout);
    return out.stdout.trim();
  };
  bd(['init', '--prefix', 'decision', '--skip-hooks', '--skip-agents', '--non-interactive']);
  const run = (args: readonly string[], extra?: NodeJS.ProcessEnv, input?: string) => sync(process.execPath, [cli, ...args], extra, input);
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
    dir, bin, bd, run, create, history, metadata, interposeBd,
    concurrent: (args: readonly string[], extra: NodeJS.ProcessEnv) => new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env: { ...env, ...extra }, stdio: 'ignore', signal: t.signal });
      child.once('error', reject).once('close', resolve);
    }),
  };
}
