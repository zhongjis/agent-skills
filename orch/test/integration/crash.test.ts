import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bead, comment, fixture, terminal } from '../fixtures/session.ts';

test('session off recovery finishes bead writes after a beads outage without restoring mode', (t) => {
  const epic = bead('recover', { issue_type: 'epic', metadata: { session: terminal } });
  const f = fixture(t, { beads: [epic], comments: { recover: [comment('mode', 'event=mode flags=--watch max=none')] }, outage: true });
  assert.equal(f.run(['session', 'off']).status, 1);
  assert.equal(f.run(['session', 'context', 'orchestrator']).stdout, '');
  f.save({ ...f.read(), outage: false });
  assert.equal(f.run(['session', 'off']).status, 0);
  assert.equal(f.read().beads[0]?.status, 'closed');
  assert.equal(f.run(['session', 'context', 'orchestrator']).stdout, '');
});
