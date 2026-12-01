import assert from 'node:assert/strict';
import { test } from 'node:test';
import { intakeFixture, records } from '../fixtures/intake.ts';
import { isBeadId } from '../../src/adapters/bd.ts';
import { object } from '../../src/commands/intake-data.ts';

const handoff = (input: Record<string, unknown>) => ['handoff', '--json', JSON.stringify(input)];
const sideIssue = { slug: 'follow-up', title: 'Follow up separately', description: 'Keep branch feat/peer in /tmp/peer; user question remains unresolved.' };

for (const role of ['w', 'r']) {
  test(`handoff refuses overlap with a live ${role === 'w' ? 'worker' : 'reviewer'} before creating or launching`, (t) => {
    const f = intakeFixture(t);
    const id = f.create('Assigned work', '--parent', f.epic, '--metadata', '{"key":"assigned"}');
    f.write('fleet', JSON.stringify([{ name: `${role}-assigned-cache`, state: 'live' }]));
    const result = f.run(handoff({ ...sideIssue, tasks: [id] }));
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, new RegExp(`handoff overlap.*${role}-assigned-cache`));
    assert.equal(f.read('launches'), '');
    assert.equal(records(f.beads('list', '--all', '--limit', '0', '--json')).length, 2);
    assert.equal(f.show(id)['status'], 'open');
  });
}

test('handoff refuses a foreign session epic before creating or launching its peer', (t) => {
  const f = intakeFixture(t);
  const foreign = f.create('Foreign session', '--type', 'epic', '--metadata', '{"session":"t-other"}');
  const source = f.create('Foreign task', '--parent', foreign, '--metadata', '{"key":"foreign"}');
  const result = f.run(handoff({ ...sideIssue, tasks: [source] }), { ORCH_EPIC: foreign });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /not owned by calling terminal/);
  assert.equal(f.read('launches'), '');
  assert.equal(f.show(source)['status'], 'open');
});

test('handoff launches one top-level flagged peer and supersedes only its named source after confirmation', (t) => {
  const f = intakeFixture(t);
  const source = f.create('Settled work', '--parent', f.epic, '--metadata', '{"key":"settled"}');
  const kept = f.create('Unrelated work', '--parent', f.epic, '--metadata', '{"key":"kept"}');
  f.write('fleet', JSON.stringify([{ name: 'r-settled-review', state: 'live' }]));
  f.beads('comments', 'add', source, 'event=dispatched agent=r-settled-review', '--actor', 'o-t-orch');
  f.beads('comments', 'add', source, 'event=settled result=succeeded', '--actor', 'o-t-orch');
  const args = handoff({ ...sideIssue, tasks: [source], flags: '--auto --max 3 --track' });
  const output = f.ok(f.run(args, { ORCH_SOURCE: 'https://linear.app/team/project/source' }));
  const receipt: unknown = JSON.parse(output);
  assert.ok(object(receipt));
  const id = receipt['bead'];
  assert.ok(isBeadId(id));
  assert.deepEqual(receipt, { bead: id, tab: 'tab-peer', terminal: 't-peer' });
  const launch: unknown = JSON.parse(f.read('launch'));
  assert.ok(object(launch));
  assert.deepEqual([launch['space'], launch['folder'], launch['argv']], ['space-a', f.cwd, ['pi']]);
  assert.equal(Object.hasOwn(launch, 'parent'), false);
  assert.ok(typeof launch['task'] === 'string');
  assert.match(launch['task'], /^\$skill:orchestrate-mode --auto --max 3 --track\n/);
  assert.match(launch['task'], new RegExp(`--from ${id}.* ulw$`));
  assert.ok(!launch['task'].includes(sideIssue.description));
  const bead = f.show(id);
  assert.equal(bead['parent'] ?? null, null);
  assert.equal(bead['assignee'], 'h-follow-up');
  assert.equal(bead['description'], sideIssue.description);
  assert.ok(Array.isArray(bead['dependencies']) && bead['dependencies'].some((dep: unknown) => object(dep) && dep['id'] === source && dep['dependency_type'] === 'discovered-from'));
  assert.equal(f.show(source)['status'], 'closed');
  assert.equal(f.show(kept)['status'], 'open');
  assert.equal(f.ok(f.run(args)), output);
  assert.equal(f.read('launches'), 'tab.new');
  assert.equal(records(f.beads('comments', source, '--json')).filter((comment) => comment['text'] === `event=handed-off handoff=${id} tab=tab-peer terminal=t-peer`).length, 1);
});

for (const [mode, error] of [['launch-fail', /cannot open tab/], ['child', /not top-level/], ['blocked', /did not start \(blocked\)/]] as const) {
  test(`handoff preserves task ownership on ${mode} and does not launch twice`, (t) => {
    const f = intakeFixture(t);
    const id = f.create('Open work', '--parent', f.epic, '--metadata', '{"key":"open-work"}');
    const args = handoff({ ...sideIssue, tasks: [id] });
    const first = f.run(args, { INTAKE_MODE: mode });
    assert.equal(first.status, 1, first.stdout);
    assert.match(first.stderr, error);
    assert.equal(f.show(id)['status'], 'open');
    assert.ok(records(f.beads('comments', id, '--json')).every((comment) => !String(comment['text']).startsWith('event=handed-off')));
    const retry = f.run(args, { INTAKE_MODE: mode });
    assert.equal(retry.status, 1, retry.stdout);
    assert.match(retry.stderr, mode === 'launch-fail' ? /unknown-state/ : error);
    assert.equal(f.read('launches'), 'tab.new');
  });
}

test('handoff recovers a plain peer after the tab launch reply is lost', (t) => {
  const f = intakeFixture(t);
  const source = f.create('Open work', '--parent', f.epic, '--metadata', '{"key":"open-work"}');
  const args = handoff({ ...sideIssue, tasks: [source] });
  const lost = f.run(args, { INTAKE_MODE: 'lost-ack' });
  assert.equal(lost.status, 1, lost.stdout);
  assert.match(lost.stderr, /launch connection lost/);
  assert.equal(f.show(source)['status'], 'open');
  const receipt: unknown = JSON.parse(f.ok(f.run(args)));
  assert.ok(object(receipt) && isBeadId(receipt['bead']));
  const launched: unknown = JSON.parse(f.read('launch'));
  assert.ok(object(launched) && typeof launched['task'] === 'string');
  assert.doesNotMatch(launched['task'], /orchestrate-mode|--from/);
  assert.match(launched['task'], new RegExp(`bd close ${receipt['bead']} --actor h-follow-up.* ulw$`));
  assert.equal(f.show(source)['status'], 'closed');
  assert.equal(f.read('launches'), 'tab.new');
});

for (const change of ['reparented', 'live worker'] as const) {
  test(`handoff recovery refuses a ${change} pending source after an earlier cut`, (t) => {
    const f = intakeFixture(t);
    const completed = f.create('Completed cut', '--parent', f.epic, '--metadata', '{"key":"completed"}');
    const pending = f.create('Pending cut', '--parent', f.epic, '--metadata', '{"key":"pending"}');
    const args = handoff({ ...sideIssue, tasks: [completed, pending] });
    const lost = f.run(args, { INTAKE_MODE: 'lost-ack' });
    assert.match(lost.stderr, /launch connection lost/);
    const [peer] = records(f.beads('list', '--assignee', 'h-follow-up', '--json'));
    const id = peer?.['id'];
    assert.ok(isBeadId(id));
    // Simulate interruption after peer proof and the first supersede, before its event.
    f.beads('update', id, '--set-metadata', 'handoff_tab=tab-peer', '--set-metadata', 'handoff_terminal=t-peer');
    f.beads('supersede', completed, '--with', id, '--actor', 'o-t-orch');
    if (change === 'reparented') {
      const foreign = f.create('Foreign session', '--type', 'epic', '--metadata', '{"session":"t-other"}');
      f.beads('update', pending, '--parent', foreign);
    } else {
      f.write('fleet', JSON.stringify([{ name: 'w-pending-late', state: 'live' }]));
    }

    const retry = f.run(args);

    assert.equal(retry.status, 1, retry.stdout);
    assert.match(retry.stderr, change === 'reparented'
      ? new RegExp(`${pending} is not an open task under ${f.epic}`)
      : /handoff overlap.*w-pending-late/);
    assert.equal(f.show(pending)['status'], 'open');
    const cut = `event=handed-off handoff=${id} tab=tab-peer terminal=t-peer`;
    assert.ok(records(f.beads('comments', completed, '--json')).some((comment) => comment['text'] === cut));
    assert.ok(records(f.beads('comments', pending, '--json')).every((comment) => comment['text'] !== cut));
    assert.equal(f.read('launches'), 'tab.new');
  });
}

test('a plain terminal can hand off without starting a session epic', (t) => {
  const f = intakeFixture(t);
  f.beads('close', f.epic);
  const receipt: unknown = JSON.parse(f.ok(f.run(handoff(sideIssue), { ORCH_EPIC: undefined })));
  assert.ok(object(receipt) && isBeadId(receipt['bead']));
  const bead = f.show(receipt['bead']);
  assert.equal(bead['parent'] ?? null, null);
  assert.equal(bead['assignee'], 'h-follow-up');
  assert.deepEqual(bead['dependencies'] ?? [], []);
});
