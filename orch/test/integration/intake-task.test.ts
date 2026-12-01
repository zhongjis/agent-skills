import assert from 'node:assert/strict';
import { test } from 'node:test';
import { intakeFixture, records } from '../fixtures/intake.ts';
import { isBeadId } from '../../src/adapters/bd.ts';
import { object } from '../../src/commands/intake-data.ts';

const entry = { key: 'audit', title: 'Audit deployment', description: 'Find the deployment owner.', acceptance: 'Name an owner.', design: 'No rollout.' };
const add = (input: Record<string, unknown>) => ['task', 'add', '--json', JSON.stringify(input)];
function ids(output: string) {
  const result: unknown = JSON.parse(output);
  assert.ok(object(result));
  const { bead, targets } = result;
  assert.ok(isBeadId(bead));
  assert.ok(Array.isArray(targets) && targets.every(isBeadId));
  return { bead, targets };
}

test('task add refuses empty acceptance before creating a bead and refuses worker-labelled callers', (t) => {
  const f = intakeFixture(t);
  assert.match(f.ok(f.run(['task', 'add', '--help'])), /usage: orch task add/);
  const rejected = f.run(add({ ...entry, acceptance: ' \n ' }));
  assert.equal(rejected.status, 1, rejected.stdout);
  assert.match(rejected.stderr, /acceptance criteria/);
  const worker = f.run(add(entry), { INTAKE_MODE: 'worker' });
  assert.equal(worker.status, 1, worker.stdout);
  assert.match(worker.stderr, /worker or reviewer/);
  assert.equal(records(f.beads('list', '--all', '--json')).length, 1);
});

test('task add reuses an ad-hoc task under its epic and updates its supplied fields', (t) => {
  const f = intakeFixture(t);
  const created = ids(f.ok(f.run(add(entry))));
  assert.equal(created.targets.length, 0);
  const updated = ids(f.ok(f.run(add({ ...entry, acceptance: 'Name both owners.' }))));
  assert.equal(updated.bead, created.bead);
  const bead = f.show(created.bead);
  assert.deepEqual([bead['parent'], bead['title'], bead['description'], bead['acceptance_criteria'], bead['design']],
    [f.epic, entry.title, entry.description, 'Name both owners.', entry.design]);
});

test('task add deduplicates exact Lark and spec references, creates unclaimed batch children with inherited fields', (t) => {
  const f = intakeFixture(t);
  const lark = 'https://workspace.larksuite.com/docx/fixture';
  const spec = 'https://git.example.invalid/owner/repo/blob/main/docs/specs/intake.md';
  const blocker = f.create('Pending research');
  const sourced = { ...entry, key: 'lark', external_ref: lark };
  const sourcedId = ids(f.ok(f.run(add(sourced)))).bead;
  assert.equal(ids(f.ok(f.run(add(sourced)))).bead, sourcedId);
  assert.equal(f.lookup(lark).length, 1);
  const definition = { ...entry, external_ref: spec, blockers: [blocker], targets: [{ key: 'eu', acceptance: 'Name the EU owner.' }, { key: 'us' }] };
  const batch = ids(f.ok(f.run(add(definition))));
  assert.deepEqual(ids(f.ok(f.run(add(definition)))), batch);
  const [eu, us] = batch.targets;
  assert.ok(eu && us);
  const euBead = f.show(eu);
  assert.deepEqual([euBead['parent'], euBead['metadata'], euBead['acceptance_criteria'], f.show(us)['acceptance_criteria']],
    [batch.bead, { key: 'audit-eu' }, 'Name the EU owner.', entry.acceptance]);
  assert.equal(f.lookup(spec).length, 1);
  assert.deepEqual([euBead['status'], f.show(batch.bead)['status'], f.show(us)['status']], ['open', 'open', 'open']);
});
