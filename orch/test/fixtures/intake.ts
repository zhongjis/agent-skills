import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isBeadId } from '../../src/adapters/bd.ts';
import { object } from '../../src/commands/intake-data.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const double = fileURLToPath(new URL('./intake-tool.mjs', import.meta.url));
const intake = new URL('../../src/commands/intake.ts', import.meta.url).href;
export type Output = { readonly status: number; readonly stdout: string; readonly stderr: string };

export function records(text: string) {
  const value: unknown = JSON.parse(text);
  assert.ok(Array.isArray(value));
  return value.map((row: unknown) => {
    assert.ok(object(row));
    return row;
  });
}

export function intakeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-intake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  const cwd = join(dir, 'project');
  for (const child of [home, bin, cwd]) mkdirSync(child);
  const path = process.env['PATH'] ?? '';
  const real = path.split(delimiter).map((entry) => resolve(entry, 'bd')).find(existsSync);
  assert.ok(real, 'bd is required for the embedded intake database');
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(BEADS|BD_|DOLT|ORCH_|HC_|XDG_|GIT_|HERDR_|T3_)/.test(name)));
  Object.assign(env, {
    HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    BEADS_DIR: join(cwd, '.beads'), BEADS_ACTOR: 'fixture', BEADS_DOLT_AUTO_COMMIT: 'off', PATH: `${bin}${delimiter}${path}`,
    HC_TERMINAL_ID: 't-orch', ORCH_STATE_DIR: join(dir, 'state'), INTAKE_FIXTURE: dir, INTAKE_REAL_BD: real,
  });
  const invoke = (program: string, args: readonly string[], overrides?: NodeJS.ProcessEnv): Output => {
    const result = spawnSync(program, args, { cwd, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 60_000 });
    if (result.error) throw result.error;
    assert.notEqual(result.status, null, `signal=${result.signal}`);
    return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  const ok = (result: Output) => {
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  ok(invoke('git', ['init', '-q']));
  ok(invoke(real, ['init', '--prefix', 'intake', '--skip-hooks', '--skip-agents', '--non-interactive']));
  for (const tool of ['hc', 'gh', 'herdr-app']) {
    writeFileSync(join(bin, tool), `#!${process.execPath}\nawait import(${JSON.stringify(double)});\n`, { mode: 0o755 });
  }
  writeFileSync(join(bin, 'bd'), `#!${process.execPath}
const [verb, command] = process.argv.slice(2);
if ((command === 'pull' && ['linear', 'jira', 'github'].includes(verb)) || (process.env.INTAKE_RACE && verb === 'update')) {
  await import(${JSON.stringify(double)});
} else {
  process.execve(process.env.INTAKE_REAL_BD, [process.env.INTAKE_REAL_BD, ...process.argv.slice(2)], process.env);
}
`, { mode: 0o755 });
  const native = (...args: readonly string[]) => invoke(real, args);
  const beads = (...args: readonly string[]) => ok(native(...args));
  const create = (title: string, ...args: readonly string[]) => {
    const id = beads('create', '--title', title, '--silent', ...args);
    assert.ok(isBeadId(id), id);
    return id;
  };
  const epic = create('Intake session', '--type', 'epic', '--metadata', '{"session":"t-orch"}');
  env['ORCH_EPIC'] = epic;
  const run = (args: readonly string[], overrides?: NodeJS.ProcessEnv) => invoke(process.execPath, [cli, ...args], overrides);
  const dispatchArgs = (args: readonly string[]) => ['--input-type=module', '--eval',
    `import { repullAndClaim } from ${JSON.stringify(intake)};
     const [tracker, url, worker] = process.argv.slice(1);
     try { console.log('bead=' + await repullAndClaim({tracker, url, worker, key: ''})); }
     catch (error) { console.error(error.message); process.exitCode = error.code ?? 1; }`,
    ...args.slice(1, 3), args.at(-1) ?? ''];
  const dispatch = (args: readonly string[], overrides?: NodeJS.ProcessEnv) => invoke(process.execPath, dispatchArgs(args), overrides);
  const concurrently = (args: readonly string[]) => new Promise<Output>((done, fail) => {
    execFile(process.execPath, dispatchArgs(args), { cwd, env, encoding: 'utf8', timeout: 60_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return fail(error);
      done({ status: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
    });
  });
  const file = (name: string) => join(dir, name);
  const read = (name: string) => existsSync(file(name)) ? readFileSync(file(name), 'utf8').trim() : '';
  const write = (name: string, data: string) => writeFileSync(file(name), data);
  const show = (id: string) => {
    const [row] = records(beads('show', id, '--json'));
    assert.ok(row, `expected ${id}`);
    return row;
  };
  const lookup = (ref: string) => records(beads('list', '--all', '--limit', '0', '--external-ref', ref, '--json'));
  return { cwd, epic, env, beads, native, create, run, dispatch, concurrently, ok, show, lookup, read, write };
}
