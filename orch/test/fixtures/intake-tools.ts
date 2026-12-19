import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolFake, ToolResult } from '../../src/exec.ts';
import { object } from '../../src/bd.ts';

export function records(text: string) {
  const value: unknown = JSON.parse(text);
  assert.ok(Array.isArray(value));
  return value.map((row: unknown) => {
    assert.ok(object(row));
    return row;
  });
}

const ok = (text: string): ToolResult => ({ code: 0, stdout: `${text}\n`, stderr: '' });
const output = (value: unknown): ToolResult => ok(JSON.stringify(value));
const failure = (code: number, message: string): ToolResult => ({ code, stdout: '', stderr: `${message}\n` });
const loads = (path: string, fallback: unknown): unknown => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;

const hc: ToolFake = ([verb, terminal, flag], { env }) => {
  const dir = env['INTAKE_FIXTURE'];
  assert.ok(dir);
  const mode = env['INTAKE_MODE'];
  if (verb === 'ls') return output({ terminals: loads(join(dir, 'fleet'), []) });
  assert.equal(verb, 'get');
  assert.equal(flag, '--json');
  if (terminal === 't-orch') {
    return output({ address: terminal, name: mode === 'worker' ? 'w-assigned' : 'controller', state: 'live', labels: mode === 'worker' ? { orch: 'controller' } : {}, status: { app: 'pi', state: 'working' }, parent: null });
  }
  if (terminal === 't-peer') {
    return output({ address: terminal, state: 'live', labels: {}, status: { app: 'pi', state: mode === 'blocked' ? 'blocked' : 'working' }, parent: mode === 'child' ? 't-orch' : null });
  }
  assert.equal(terminal, 't-other');
  if (mode === 'malformed') return ok('oops');
  if (mode === 'auth') return failure(5, 'unauthorized');
  if (mode === 'live' || mode === 'finished') return output({ state: mode });
  return failure(3, 'terminal not found');
};

const herdrApp: ToolFake = ([verb, command, payload], { env }) => {
  const dir = env['INTAKE_FIXTURE'];
  assert.ok(dir);
  const launchPath = join(dir, 'launch');
  if (verb === 'ls') {
    const launch = loads(launchPath, null);
    assert.ok(launch === null || (typeof launch === 'object' && 'name' in launch && typeof launch.name === 'string'));
    return output({ spaces: [{ id: 'space-a', tabs: [{ id: 'tab-orch', name: 'controller', terminals: [{ terminal: 't-orch' }] },
      ...(launch ? [{ id: 'tab-peer', name: launch.name, terminals: [{ terminal: 't-peer' }] }] : [])] }] });
  }
  assert.equal(verb, 'do');
  assert.equal(command, 'tab.new');
  assert.ok(payload !== undefined);
  appendFileSync(join(dir, 'launches'), 'tab.new\n');
  if (env['INTAKE_MODE'] === 'launch-fail') return failure(1, 'cannot open tab');
  writeFileSync(launchPath, payload);
  if (env['INTAKE_MODE'] === 'lost-ack') return failure(1, 'launch connection lost');
  return output({ tab: 'tab-peer', terminal: 't-peer' });
};

const gh: ToolFake = (args) => {
  assert.deepEqual(args, ['auth', 'token']);
  return ok('fixture-token');
};

const prefixes = { linear: 'https://linear.app/team/issue', jira: 'https://jira.example.invalid/browse', github: 'https://github.com/owner/repo/issues' } as const;

export function intakeTools(bd: ToolFake, advanceClock: () => void): ReadonlyMap<string, ToolFake> {
  const beads: ToolFake = async (args, call) => {
    const [verb, command, identifier] = args;
    const { env } = call;
    const next = (argv: readonly string[] = args) => bd(argv, call);
    if (verb === 'update' && env['INTAKE_RACE']) {
      assert.ok(command !== undefined);
      if (env['INTAKE_RACE'] === 'prep' && args.includes('--if-status')) {
        const race = await next(['update', command, '--assignee', 'racer']);
        if (race.code !== 0) return race;
      }
      if (env['INTAKE_RACE'] === 'claim' && args.includes('--claim')) {
        const race = await next(['update', command, '--claim', '--actor', 'w-racer']);
        if (race.code !== 0) return race;
      }
      return next();
    }
    if (command !== 'pull' || (verb !== 'linear' && verb !== 'jira' && verb !== 'github')) return next();
    assert.deepEqual(args.slice(3), verb === 'linear' ? ['--json', '--relations'] : ['--json']);
    assert.ok(identifier !== undefined);
    if (verb === 'github') {
      assert.equal(env['GITHUB_TOKEN'], 'fixture-token');
      assert.equal(env['GITHUB_OWNER'], 'owner');
      assert.equal(env['GITHUB_REPO'], 'repo');
      assert.match(identifier, /^\d+$/);
    } else {
      assert.match(identifier, /^[A-Z0-9]+-\d+$/);
    }
    const ref = `${prefixes[verb]}/${identifier}`;
    const dir = env['INTAKE_FIXTURE'];
    assert.ok(dir);
    const pulls = join(dir, 'pulls');
    appendFileSync(pulls, `${args.join(' ')}\n`);
    const count = readFileSync(pulls, 'utf8').trim().split('\n').length;
    const last_sync = env['INTAKE_LAST_SYNC'] ?? '2099-01-01T00:00:00Z';
    const mode = env['INTAKE_MODE'];
    const skipped = () => output({ stats: { skipped: 1 }, last_sync });
    if (mode === 'fail') return failure(1, 'tracker unavailable');
    if (mode === 'errors') return output({ stats: { skipped: 0, errors: 1 } });
    if (mode === 'garbage') return ok('not json');
    const lookup = await next(['list', '--all', '--limit', '0', '--external-ref', ref, '--json']);
    if (lookup.code !== 0) return lookup;
    const [existing] = records(lookup.stdout);
    const existingId = existing?.['id'];
    if (mode === 'claim-between' && count === 1) {
      assert.ok(typeof existingId === 'string');
      const update = await next(['update', existingId, '--claim', '--actor', 'w-racer']);
      return update.code === 0 ? skipped() : update;
    }
    if (mode === 'not-found') return output({ stats: { skipped: 1 }, last_sync, warnings: [`Issue ${identifier} not found in ${verb}`] });
    if (mode === 'write-between' && count === 2) {
      assert.ok(typeof existingId === 'string');
      // bd timestamps have second precision. Advance the fake clock so the local write is visible.
      advanceClock();
      const update = await next(['update', existingId, '--notes', 'written between pulls']);
      return update.code === 0 ? skipped() : update;
    }
    // bd's conflict guard skips the first pull if a local edit is newer than last_sync.
    if (mode === 'write-between' || (mode === 'skip-apply' && count === 1)) return skipped();
    let id = existingId;
    if (id === undefined) {
      const create = await next(['create', 'Remote title', '--external-ref', ref, '--silent']);
      if (create.code !== 0) return create;
      id = create.stdout.trim();
    }
    assert.ok(typeof id === 'string');
    const show = await next(['show', id, '--json']);
    if (show.code !== 0) return show;
    const [old] = records(show.stdout);
    assert.ok(old);
    const dependencies: unknown = old['dependencies'] ?? [];
    assert.ok(Array.isArray(dependencies));
    const parent = env['INTAKE_PARENT'];
    const assignee = env['INTAKE_ASSIGNEE'];
    const title = env['INTAKE_TITLE'] ?? 'Remote title';
    const body = env['INTAKE_BODY'] ?? 'Remote body';
    const status = env['INTAKE_STATUS'] ?? 'open';
    const hasParent = parent === old['parent'] || dependencies.some((dep: unknown) => typeof dep === 'object' && dep !== null &&
      (('dependency_type' in dep && dep.dependency_type === 'parent-child') || ('type' in dep && dep.type === 'parent-child')) &&
      (('id' in dep && dep.id === parent) || ('depends_on_id' in dep && dep.depends_on_id === parent)));
    if (existing && old['title'] === title && (old['description'] ?? '') === body && old['status'] === status
      && (!assignee || old['assignee'] === assignee) && (!parent || hasParent)) return skipped();
    const update = await next(['update', id, '--title', title, '--description', body, '--status', status,
      ...Object.keys(old['metadata'] ?? {}).flatMap((key) => ['--unset-metadata', key]), ...(assignee ? ['--assignee', assignee] : [])]);
    if (update.code !== 0) return update;
    if (parent) {
      const attach = await next(['dep', 'add', id, parent, '--type', 'parent-child']);
      if (attach.code !== 0) return attach;
    }
    return output({ stats: { skipped: 0, updated: 1 }, last_sync });
  };
  return new Map([['bd', beads], ['hc', hc], ['gh', gh], ['herdr-app', herdrApp]]);
}
