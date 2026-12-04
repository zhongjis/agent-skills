import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const { INTAKE_FIXTURE: dir, INTAKE_REAL_BD: real, INTAKE_MODE: mode } = process.env;
const [entry, ...args] = process.argv.slice(1);
const [verb, command, identifier] = args;
const file = (name) => join(dir, name);
const output = (value) => console.log(JSON.stringify(value));
const failure = (status, message) => { console.error(message); process.exit(status); };
const bd = (...args) => {
  const call = spawnSync(real, args, { encoding: 'utf8' });
  if (call.error) throw call.error;
  if (call.status !== 0) failure(call.status ?? 1, call.stderr || call.stdout);
  return call.stdout.trim();
};
const loads = (name, fallback) => existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : fallback;

switch (basename(entry)) {
  case 'gh':
    assert.deepEqual(args, ['auth', 'token']);
    console.log('fixture-token');
    break;
  case 'hc': {
    if (verb === 'ls') { output({ terminals: loads('fleet', []) }); break; }
    assert.equal(verb, 'get');
    assert.equal(identifier, '--json');
    if (command === 't-orch') {
      output({ address: command, state: 'live', labels: mode === 'worker' ? { orch: 'controller' } : {}, status: { app: 'pi', state: 'working' }, parent: null });
    } else if (command === 't-peer') {
      output({ address: command, state: 'live', labels: {}, status: { app: 'pi', state: mode === 'blocked' ? 'blocked' : 'working' }, parent: mode === 'child' ? 't-orch' : null });
    } else {
      assert.equal(command, 't-other');
      if (mode === 'malformed') console.log('oops');
      else if (mode === 'auth') failure(5, 'unauthorized');
      else if (mode === 'live' || mode === 'finished') output({ state: mode });
      else failure(3, 'terminal not found');
    }
    break;
  }
  case 'herdr-app': {
    if (verb === 'ls') {
      const launch = loads('launch', null);
      output({ spaces: [{ id: 'space-a', tabs: [{ id: 'tab-orch', name: 'controller', terminals: [{ terminal: 't-orch' }] },
        ...(launch ? [{ id: 'tab-peer', name: launch.name, terminals: [{ terminal: 't-peer' }] }] : [])] }] });
      break;
    }
    assert.equal(verb, 'do');
    assert.equal(command, 'tab.new');
    appendFileSync(file('launches'), 'tab.new\n');
    if (mode === 'launch-fail') failure(1, 'cannot open tab');
    writeFileSync(file('launch'), identifier);
    if (mode === 'lost-ack') failure(1, 'launch connection lost');
    output({ tab: 'tab-peer', terminal: 't-peer' });
    break;
  }
  case 'bd': {
    if (verb === 'update') {
      if (process.env.INTAKE_RACE === 'prep' && args.includes('--if-status')) bd('update', command, '--assignee', 'racer');
      if (process.env.INTAKE_RACE === 'claim' && args.includes('--claim')) bd('update', command, '--claim', '--actor', 'w-racer');
      console.log(bd(...args));
      break;
    }
    assert.equal(command, 'pull');
    assert.deepEqual(args.slice(3), verb === 'linear' ? ['--json', '--relations'] : ['--json']);
    if (verb === 'github') {
      assert.equal(process.env.GITHUB_TOKEN, 'fixture-token');
      assert.equal(process.env.GITHUB_OWNER, 'owner');
      assert.equal(process.env.GITHUB_REPO, 'repo');
      assert.match(identifier, /^\d+$/);
    } else {
      assert.match(identifier, /^[A-Z0-9]+-\d+$/);
    }
    const prefix = { linear: 'https://linear.app/team/issue', jira: 'https://jira.example.invalid/browse', github: 'https://github.com/owner/repo/issues' }[verb];
    assert.ok(prefix);
    const ref = `${prefix}/${identifier}`;
    appendFileSync(file('pulls'), `${args.join(' ')}\n`);
    const count = readFileSync(file('pulls'), 'utf8').trim().split('\n').length;
    const last_sync = process.env.INTAKE_LAST_SYNC ?? '2099-01-01T00:00:00Z';
    if (mode === 'fail') failure(1, 'tracker unavailable');
    if (mode === 'errors') { output({ stats: { skipped: 0, errors: 1 } }); break; }
    if (mode === 'garbage') { console.log('not json'); break; }
    const [existing] = JSON.parse(bd('list', '--all', '--limit', '0', '--external-ref', ref, '--json'));
    if (mode === 'claim-between' && count === 1) {
      bd('update', existing.id, '--claim', '--actor', 'w-racer');
      output({ stats: { skipped: 1 }, last_sync });
      break;
    }
    if (mode === 'not-found') {
      output({ stats: { skipped: 1 }, last_sync, warnings: [`Issue ${identifier} not found in ${verb}`] });
      break;
    }
    if (mode === 'write-between' && count === 2) {
      // Cross a whole-second boundary so the write changes updated_at, as any write that trips bd's guard does.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1001 - (Date.now() % 1000));
      bd('update', existing.id, '--notes', 'written between pulls');
      output({ stats: { skipped: 1 }, last_sync });
      break;
    }
    // skip-apply models bd's conflict guard: a local edit after last_sync skips the first pull.
    if (mode === 'write-between' || (mode === 'skip-apply' && count === 1)) {
      output({ stats: { skipped: 1 }, last_sync });
      break;
    }
    const id = existing?.id ?? bd('create', 'Remote title', '--external-ref', ref, '--silent');
    const old = JSON.parse(bd('show', id, '--json'))[0];
    const parents = (old.dependencies ?? []).filter((dep) => (dep.dependency_type ?? dep.type) === 'parent-child').map((dep) => dep.id ?? dep.depends_on_id);
    if (old.parent) parents.push(old.parent);
    if (existing && old.title === (process.env.INTAKE_TITLE ?? 'Remote title') && (old.description ?? '') === (process.env.INTAKE_BODY ?? 'Remote body')
      && old.status === (process.env.INTAKE_STATUS ?? 'open') && (!process.env.INTAKE_ASSIGNEE || old.assignee === process.env.INTAKE_ASSIGNEE)
      && (!process.env.INTAKE_PARENT || parents.includes(process.env.INTAKE_PARENT))) {
      // Real bd skips a re-pull whose remote equals the local bead and leaves the bead untouched.
      output({ stats: { skipped: 1 }, last_sync });
      break;
    }
    bd('update', id, '--title', process.env.INTAKE_TITLE ?? 'Remote title', '--description', process.env.INTAKE_BODY ?? 'Remote body',
      '--status', process.env.INTAKE_STATUS ?? 'open', ...Object.keys(old.metadata ?? {}).flatMap((key) => ['--unset-metadata', key]),
      ...(process.env.INTAKE_ASSIGNEE ? ['--assignee', process.env.INTAKE_ASSIGNEE] : []));
    if (process.env.INTAKE_PARENT) bd('dep', 'add', id, process.env.INTAKE_PARENT, '--type', 'parent-child');
    output({ stats: { skipped: 0, updated: 1 }, last_sync });
    break;
  }
  default:
    failure(99, `unexpected intake fixture invocation ${entry}`);
}
