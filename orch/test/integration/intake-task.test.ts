import assert from 'node:assert/strict';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { intakeFixture, records } from '../fixtures/intake.ts';
import { object } from '../../src/bd.ts';

test('task add refuses empty or oversized acceptance and worker callers', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  for (const acceptance of ['', 'a'.repeat(32769)]) {
    f.write('task.md', `# Audit\n## Acceptance\n${acceptance}`);
    const out = await f.run(['task', 'add', '--file', `${f.env['INTAKE_FIXTURE']}/task.md`]);
    assert.equal(out.status, 1, out.stderr); assert.match(out.stderr, /acceptance/);
  }
  f.write('task.md', '# Audit\n## Acceptance\nWorks');
  const worker = await f.run(['task', 'add', '--file', `${f.env['INTAKE_FIXTURE']}/task.md`], { INTAKE_MODE: 'worker' });
  assert.equal(worker.status, 1); assert.match(worker.stderr, /role_denied/);
  assert.equal(records(f.beads('list', '--all', '--json')).length, 1);
});

test('task add files create idempotent batch children with inherited long fields; show and ready read them', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx), description = 'Body\n'.repeat(10000);
  f.write('task.md', `# Audit\n## Description\n${description}\n## Acceptance\nName owner\n## Design\nDo not deploy\n## Targets\n- eu\n- us`);
  const args = ['task', 'add', '--file', `${f.env['INTAKE_FIXTURE']}/task.md`];
  const first: unknown = JSON.parse(f.ok(await f.run(args))); assert.ok(object(first));
  assert.deepEqual(JSON.parse(f.ok(await f.run(args))), first);
  const targets = first['targets']; assert.ok(Array.isArray(targets)); assert.equal(targets.length, 2);
  for (const target of targets) {
    assert.equal(typeof target, 'string');
    const row = f.show(target); assert.equal(row['description'], description.trim());
    assert.equal(row['acceptance_criteria'], 'Name owner');
    assert.equal((await f.run(['task', 'show', target])).status, 0);
  }
  assert.equal((await f.run(['task', 'ls', '--ready', '--epic', f.epic])).status, 0);
  assert.equal(f.ok(await f.run(['task', 'ls', '--ready'])), f.ok(await f.run(['task', 'ls', '--ready', '--epic', f.epic])));
});

test('task show JSON projects task fields and only parsed events', async () => {
  const f = intakeFixture(testContext());
  const id = f.create('Audit', '--parent', f.epic, '--assignee', 'w-audit', '--status', 'in_progress', '--metadata', '{"key":"audit"}');
  f.beads('update', id, '--description', 'Inspect events', '--acceptance', 'Name owner', '--design', 'Read only', '--notes', 'Keep history');
  f.beads('comments', 'add', id, 'Freeform comment', '--actor', 'w-audit');
  f.beads('comments', 'add', id, 'event=report kind=ready-local head=abcdef0\n\nReady for review', '--actor', 'w-audit');
  const report = records(f.beads('comments', id, '--json')).find((row) => String(row['text']).startsWith('event=report'));
  assert.ok(report);
  const value: unknown = JSON.parse(f.ok(await f.run(['task', 'show', id, '--json'])));
  assert.ok(object(value));
  assert.deepEqual(Object.keys(value).toSorted(), ['acceptance', 'assignee', 'closed_at', 'created_at', 'dependencies', 'description', 'design', 'events',
    'external_ref', 'id', 'issue_type', 'labels', 'metadata', 'mode', 'notes', 'parent', 'parents', 'status', 'title', 'updated_at']);
  assert.equal(value['mode'], null);
  const { title, status, assignee, metadata, description, acceptance, design, notes, parent, parents, events } = value;
  assert.deepEqual({ id: value['id'], title, status, issue_type: value['issue_type'], closed_at: value['closed_at'], assignee, metadata, description, acceptance, design, notes, parent, parents, events }, {
    id, title: 'Audit', status: 'in_progress', issue_type: 'task', closed_at: null, assignee: 'w-audit', metadata: { key: 'audit' },
    description: 'Inspect events', acceptance: 'Name owner', design: 'Read only', notes: 'Keep history', parent: f.epic, parents: [f.epic],
    events: [{ id: String(report['id']), event: 'report', author: 'w-audit', created_at: report['created_at'], kind: 'ready-local', head: 'abcdef0', body: 'Ready for review' }],
  });
});

test('task add --mode stores the task override on the task and its targets for task show', async () => {
  const f = intakeFixture(testContext());
  f.write('task.md', '# Audit\n## Acceptance\nName owner\n## Targets\n- eu');
  const { bead, targets } = JSON.parse(f.ok(await f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--mode', 'auto'])));
  for (const id of [bead, ...targets]) assert.equal(JSON.parse(f.ok(await f.run(['task', 'show', id, '--json']))).mode, 'auto');
});

test('task add replaces explicit required skills and preserves them when a redefinition omits the section', async () => {
  const f = intakeFixture(testContext());
  const doc = '# Audit\n## Acceptance\nName owner\n## Design\nExample: $skill:sample';
  const args = addArgs(f.env['INTAKE_FIXTURE']);
  f.write('task.md', `${doc}\n## Required skills\nold-skill`);
  const { bead } = JSON.parse(f.ok(await f.run(args)));
  const readSkills = async () => JSON.parse(f.ok(await f.run(['task', 'show', bead, '--json']))).metadata.required_skills;
  f.write('task.md', `${doc}\n## Required skills\nz-skill\na-skill\nz-skill`);
  f.ok(await f.run(args));
  assert.deepEqual(await readSkills(), ['z-skill', 'a-skill']);
  f.write('task.md', doc);
  f.ok(await f.run(args));
  assert.deepEqual(await readSkills(), ['z-skill', 'a-skill']);
  f.write('task.md', `${doc}\n## Required skills`);
  f.ok(await f.run(args));
  assert.deepEqual(await readSkills(), []);
});

test('task add rejects non-name required skills before defining a task', async () => {
  const f = intakeFixture(testContext());
  for (const name of ['../unsafe', 'review_checks', 'Review']) {
    f.write('task.md', `# Audit\n## Acceptance\nName owner\n## Required skills\n${name}`);
    const result = await f.run(addArgs(f.env['INTAKE_FIXTURE']));
    assert.equal(result.status, 2, name);
    assert.match(result.stderr, /^error=usage .*one bare skill name per line/);
  }
  assert.equal(records(f.beads('list', '--all', '--json')).length, 1);
});

test('task show refuses a missing bead with the bead_not_found envelope', async () => {
  const f = intakeFixture(testContext());
  const out = await f.run(['task', 'show', 'not-a-bead', '--json']);
  assert.equal(out.status, 1, out.stderr);
  assert.equal(out.stdout, '');
  assert.deepEqual(JSON.parse(out.stderr), { error: { code: 'bead_not_found', exit: 1, message: 'Issue not-a-bead not found', next: 'bd history not-a-bead', retry: false } });
});

const addArgs = (dir: string | undefined) => ['task', 'add', '--file', `${dir}/task.md`];

for (const [title, key, override] of [
  ['Slugkit: strip diacritics in slugify', 'slugkit-strip-diacritics-in', []],
  ['abcdefghijklmnopqrstuvwxyzabcdefgh end', 'abcdefghijklmnopqrstuvwxyzabcd', []],
  ['Unrelated title', '012345678901234567890123456789', ['--key', '012345678901234567890123456789']],
] as const) {
  test(`task add stores dispatchable key ${key}`, async () => {
    const ctx = testContext();
    const f = intakeFixture(ctx);
    f.write('task.md', `# ${title}\n## Acceptance\nWorks`);
    const value: unknown = JSON.parse(f.ok(await f.run([...addArgs(f.env['INTAKE_FIXTURE']), ...override])));
    assert.ok(object(value) && typeof value['bead'] === 'string');
    assert.deepEqual(f.show(value['bead'])['metadata'], { key });
  });
}

test('task add normalizes a mixed-case dispatch key', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  f.write('task.md', '# Audit\n## Acceptance\nWorks');
  const { bead } = JSON.parse(f.ok(await f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--key', 'A2A-911'])));
  assert.deepEqual(f.show(bead)['metadata'], { key: 'a2a-911' });
});

test('task add rejects an invalid or oversized explicit key before creating a bead', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  f.write('task.md', '# Audit\n## Acceptance\nWorks');
  for (const key of ['Bad key', 'a'.repeat(31)]) {
    const out = await f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--key', key]);
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, /--key.*30/);
  }
  assert.equal(records(f.beads('list', '--all', '--json')).length, 1);
});

test('task add refuses a derived key collision without redefining the existing bead', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const title = 'Slugkit: strip diacritics in slugify';
  const conflicting = 'Slugkit: strip diacritics in normalization';
  const id = f.create(title, '--parent', f.epic, '--metadata', '{"key":"slugkit-strip-diacritics-in"}');
  f.write('task.md', `# ${conflicting}\n## Acceptance\nWorks`);
  const out = await f.run(addArgs(f.env['INTAKE_FIXTURE']));
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /^error=task_key_conflict /);
  for (const value of [id, title, conflicting]) assert.ok(out.stderr.includes(value), out.stderr);
  assert.equal(f.show(id)['title'], title);
});

test('task add rejects an oversized combined batch key before creating any beads', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  f.write('task.md', '# Audit\n## Acceptance\nWorks\n## Targets\n- production');
  const out = await f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--key', 'abcdefghijklmnopqrst']);
  assert.equal(out.status, 2, out.stderr);
  assert.match(out.stderr, /error=usage.*target \\"production\\".*30/);
  assert.equal(records(f.beads('list', '--all', '--json')).length, 1);
});

test('task follow-up JSON identifies the deferred bead', async () => {
  const f = intakeFixture(testContext());
  f.write('follow.md', '# New gap\n## Description\nInvestigate');
  const source = f.create('Assigned', '--assignee', 'w-assigned', '--status', 'in_progress');
  const out = await f.run(['task', 'follow-up', '--file', `${f.env['INTAKE_FIXTURE']}/follow.md`, '--json'],
    { INTAKE_MODE: 'worker', BEADS_ACTOR: 'w-assigned', ORCH_BEAD: source });
  const [deferred] = records(f.beads('list', '--status', 'deferred', '--json'));
  assert.ok(deferred);
  assert.deepEqual(JSON.parse(f.ok(out)), { bead: deferred['id'], status: 'deferred' });
});

test('task follow-up requires a worker and assigned actor then creates one deferred parentless bead', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx); f.write('follow.md', '# Discovered issue\n## Description\nInvestigate');
  const args = ['task', 'follow-up', '--file', `${f.env['INTAKE_FIXTURE']}/follow.md`];
  assert.equal((await f.run(args)).status, 1);
  const unassigned = await f.run(args, { INTAKE_MODE: 'worker', BEADS_ACTOR: undefined });
  assert.equal(unassigned.status, 1);
  assert.match(unassigned.stderr, /^error=missing_beads_actor /);
  const source = f.create('Assigned', '--assignee', 'w-assigned', '--status', 'in_progress');
  const id = f.ok(await f.run(args, { INTAKE_MODE: 'worker', BEADS_ACTOR: 'w-assigned', ORCH_BEAD: source }));
  const row = f.show(id); assert.equal(row['status'], 'deferred'); assert.equal(row['parent'] ?? null, null);
  assert.ok(Array.isArray(row['labels']) && row['labels'].includes('follow-up'));
  assert.ok(Array.isArray(row['dependencies']) && row['dependencies'].some((dep: unknown) => object(dep) && dep['id'] === source));
});
