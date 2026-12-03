import assert from 'node:assert/strict';
import { test } from 'node:test';
import { intakeFixture, records } from '../fixtures/intake.ts';

for (const role of ['w', 'r']) {
  test(`task handoff refuses live ${role} overlap before launching`, (t) => {
    const f = intakeFixture(t), source = f.create('Source', '--parent', f.epic, '--metadata', '{"key":"source"}');
    f.write('handoff.md', '# Follow up\n## Description\nSeparate work');
    f.write('fleet', JSON.stringify([{ name: `${role}-source-cache`, state: 'live' }]));
    const out = f.run(['task', 'handoff', '--file', `${f.env['INTAKE_FIXTURE']}/handoff.md`, '--task', source]);
    assert.equal(out.status, 1); assert.match(out.stderr, /handoff overlap/); assert.equal(f.read('launches'), '');
    assert.equal(f.show(source)['status'], 'open');
  });
}

test('task handoff confirms a top-level working peer before superseding only named tasks', (t) => {
  const f = intakeFixture(t), source = f.create('Source', '--parent', f.epic, '--metadata', '{"key":"source"}');
  const kept = f.create('Keep', '--parent', f.epic);
  f.write('handoff.md', '# Follow up\n## Description\nSeparate work');
  const args = ['task', 'handoff', '--file', `${f.env['INTAKE_FIXTURE']}/handoff.md`, '--task', source, '--flags', '--auto --max 3'];
  const out = f.run(args); assert.equal(out.status, 0, out.stderr);
  assert.equal(f.show(source)['status'], 'closed'); assert.equal(f.show(kept)['status'], 'open');
  assert.equal(f.ok(f.run(args)), out.stdout.trim()); assert.equal(f.read('launches'), 'tab.new');
  assert.ok(records(f.beads('list', '--assignee', 'h-follow-up', '--json')).length === 1);
});

for (const mode of ['child', 'blocked', 'lost-ack']) {
  test(`task handoff returns uncertain for unconfirmed ${mode} and supersedes nothing`, (t) => {
    const f = intakeFixture(t), source = f.create('Source', '--parent', f.epic, '--metadata', '{"key":"source"}');
    f.write('handoff.md', '# Follow up\n## Description\nSeparate work');
    const out = f.run(['task', 'handoff', '--file', `${f.env['INTAKE_FIXTURE']}/handoff.md`, '--task', source], { INTAKE_MODE: mode });
    assert.equal(out.status, 3, out.stderr); assert.equal(f.show(source)['status'], 'open');
  });
}
