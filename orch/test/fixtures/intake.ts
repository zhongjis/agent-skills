import { commandTimeout } from './timeout.ts';
import { copyBeadsTemplate } from './beads-template.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from './context.ts';
import { isBeadId } from '../../src/bd.ts';
import type { ToolResult } from '../../src/exec.ts';
import { FakeBd } from './fake-bd.ts';
import { intakeTools, records } from './intake-tools.ts';
import { runInProcess } from './orch-driver.ts';
import type { OrchResult } from './orch-driver.ts';

export { records } from './intake-tools.ts';

export function intakeFixture(ctx: Context, options?: { readonly real?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-intake-'));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const cwd = join(dir, 'project');
  mkdirSync(home);
  mkdirSync(cwd);
  const beadsDir = join(cwd, '.beads');
  // Inherit only PATH: real bd must not see the user's BEADS_DIR or shared Dolt server.
  const env: NodeJS.ProcessEnv = {
    HOME: home, TMPDIR: dir, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    BEADS_DIR: beadsDir, BEADS_ACTOR: 'fixture', BEADS_DOLT_AUTO_COMMIT: 'off', PATH: process.env['PATH'] ?? '',
    HC_TERMINAL_ID: 't-orch', ORCH_STATE_DIR: join(dir, 'state'), INTAKE_FIXTURE: dir,
  };
  const invoke = (program: string, args: readonly string[], input?: string): ToolResult => {
    const { error, status, signal, stdout, stderr } = spawnSync(program, args, { cwd, env, input, encoding: 'utf8', timeout: commandTimeout });
    if (error) throw error;
    assert.notEqual(status, null, `signal=${signal}`);
    return { code: status ?? 1, stdout, stderr };
  };
  const ok = (result: OrchResult) => {
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  let clock = Date.now();
  const store = options?.real ? undefined : new FakeBd('intake', beadsDir, () => new Date(clock));
  if (store) {
    const git = invoke('git', ['init', '-q']);
    assert.equal(git.code, 0, git.stderr);
    mkdirSync(beadsDir);
  } else {
    copyBeadsTemplate('intake', { bd: 'bd', cwd, env });
  }
  const execute = (args: readonly string[], call: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly input?: string | undefined }) =>
    store ? store.exec(args, call) : invoke('bd', args, call.input);
  const beads = (...args: readonly string[]) => {
    const result = execute(args, { cwd, env });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  const create = (title: string, ...args: readonly string[]) => {
    const id = beads('create', '--title', title, '--silent', ...args);
    assert.ok(isBeadId(id), id);
    return id;
  };
  const epic = create('Intake session', '--type', 'epic', '--metadata', '{"session":"t-orch"}');
  const fakes = intakeTools(execute, () => { clock += 1_000; });
  const run = (args: readonly string[], overrides?: NodeJS.ProcessEnv, input?: string) =>
    runInProcess(args, { cwd, env: { ...env, ...overrides }, fakes, ...(input !== undefined && { input }) });
  const file = (name: string) => join(dir, name);
  const read = (name: string) => existsSync(file(name)) ? readFileSync(file(name), 'utf8').trim() : '';
  const write = (name: string, data: string) => writeFileSync(file(name), data);
  const show = (id: string) => {
    const [row] = records(beads('show', id, '--json'));
    assert.ok(row, `expected ${id}`);
    return row;
  };
  const lookup = (ref: string) => records(beads('list', '--all', '--limit', '0', '--external-ref', ref, '--json'));
  return { cwd, epic, env, beads, create, run, ok, show, lookup, read, write };
}
