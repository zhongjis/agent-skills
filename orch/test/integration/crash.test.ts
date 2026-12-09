import assert from 'node:assert/strict';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { bead, comment, sessionFixture, terminal } from '../fixtures/session.ts';

test('session off recovery finishes bead writes after a beads outage without restoring mode', async () => {
  const ctx = testContext();
  const epic = bead('recover', { issue_type: 'epic', metadata: { session: terminal } });
  const f = sessionFixture(ctx, { beads: [epic], comments: { recover: [comment('mode', 'event=mode flags=--watch max=none')] }, outage: true });
  assert.equal((await f.run(['session', 'off'])).status, 1);
  assert.equal((await f.run(['session', 'context', 'orchestrator'])).stdout, '');
  f.save({ ...f.read(), outage: false });
  assert.equal((await f.run(['session', 'off'])).status, 0);
  assert.equal(f.read().beads[0]?.status, 'closed');
  assert.equal((await f.run(['session', 'context', 'orchestrator'])).stdout, '');
});
