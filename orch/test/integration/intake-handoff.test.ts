import assert from 'node:assert/strict';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { intakeFixture, records } from '../fixtures/intake.ts';

for (const role of ['w', 'r']) {
  test(`task handoff refuses live ${role} overlap before launching`, async () => {
    const ctx = testContext();
    const f = intakeFixture(ctx), source = f.create('Source', '--parent', f.epic, '--metadata', '{"key":"source"}');
    f.write('handoff.md', '# Follow up\n## Description\nSeparate work');
    f.write('fleet', JSON.stringify([{ name: `${role}-source-cache`, state: 'live' }]));
    const out = await f.run(['task', 'handoff', '--file', `${f.env['INTAKE_FIXTURE']}/handoff.md`, '--task', source]);
    assert.equal(out.status, 1); assert.match(out.stderr, /^error=handoff_overlap message=.*handoff overlap/); assert.equal(f.read('launches'), '');
    assert.equal(f.show(source)['status'], 'open');
  });
}

test('task handoff refuses conflicting modes before launching', async () => {
  const f = intakeFixture(testContext());
  f.write('handoff.md', '# Follow up\n## Description\nSeparate work');
  const dir = f.env['INTAKE_FIXTURE'];
  for (const [flags, message] of [
    [['--track'], /error=usage.*--track requires --mode dispatch, watch or auto/],
    [['--mode', 'dispatch', '--max', '2'], /error=usage.*--max requires --mode watch or auto/],
  ] as const) {
    const out = await f.run(['task', 'handoff', '--file', `${dir}/handoff.md`, ...flags]);
    assert.equal(out.status, 2);
    assert.match(out.stderr, message);
  }
  assert.equal(f.read('launches'), '');
});

test('task handoff --mode launches a plain peer or a peer orchestrator with the mode flags', async () => {
  for (const [flags, prompt] of [
    [[], /^Run bd prime, then bd show \S+\. Do that work yourself/],
    [['--mode', 'dispatch'], /orchestrate-mode\nRun bd prime, then bd show \S+\. If you start an epic, pass --from \S+ to orch epic start\./],
    [['--mode', 'watch', '--track'], /orchestrate-mode --watch --track\nRun bd prime/],
  ] as const) {
    const f = intakeFixture(testContext());
    f.write('handoff.md', '# Follow up\n## Description\nSeparate work');
    const out = await f.run(['task', 'handoff', '--file', `${f.env['INTAKE_FIXTURE']}/handoff.md`, ...flags]);
    assert.equal(out.status, 0, out.stderr);
    const launch: unknown = JSON.parse(f.read('launch'));
    assert.ok(typeof launch === 'object' && launch !== null && 'task' in launch && typeof launch.task === 'string');
    assert.match(launch.task, prompt, flags.join(' '));
  }
});

test('task handoff confirms a top-level working peer before superseding only named tasks', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx), source = f.create('Source', '--parent', f.epic, '--metadata', '{"key":"source"}');
  const kept = f.create('Keep', '--parent', f.epic);
  f.write('handoff.md', '# Follow up\n## Description\nSeparate work');
  const args = ['task', 'handoff', '--file', `${f.env['INTAKE_FIXTURE']}/handoff.md`, '--task', source, '--mode', 'auto', '--max', '3'];
  const out = await f.run(args); assert.equal(out.status, 0, out.stderr);
  assert.equal(f.show(source)['status'], 'closed'); assert.equal(f.show(kept)['status'], 'open');
  assert.equal(f.ok(await f.run(args)), out.stdout.trim()); assert.equal(f.read('launches'), 'tab.new');
  assert.ok(records(f.beads('list', '--assignee', 'h-follow-up', '--json')).length === 1);
});

for (const mode of ['child', 'blocked', 'lost-ack']) {
  test(`task handoff returns uncertain for unconfirmed ${mode} and supersedes nothing`, async () => {
    const ctx = testContext();
    const f = intakeFixture(ctx), source = f.create('Source', '--parent', f.epic, '--metadata', '{"key":"source"}');
    f.write('handoff.md', '# Follow up\n## Description\nSeparate work');
    const out = await f.run(['task', 'handoff', '--file', `${f.env['INTAKE_FIXTURE']}/handoff.md`, '--task', source], { INTAKE_MODE: mode });
    assert.equal(out.status, 3, out.stderr); assert.equal(f.show(source)['status'], 'open');
  });
}

test('task handoff accepts an imported task that never had a worker', async () => {
  const f = intakeFixture(testContext());
  const id = f.ok(await f.run(['task', 'import', 'https://linear.app/team/issue/TEST-1', '--key', 'test-1'])).slice('bead='.length);
  f.write('handoff.md', '# Follow up\n## Description\nSeparate work');
  f.ok(await f.run(['task', 'handoff', '--file', `${f.env['INTAKE_FIXTURE']}/handoff.md`, '--task', id]));
  assert.equal(f.show(id)['status'], 'closed');
});
