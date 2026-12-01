import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actor, agentFixture } from '../fixtures/agent.ts';

test('next retries a persisted decision request without emitting another request event', (t) => {
  const f = agentFixture(t);
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--watch max=none', '--actor', actor]);
  const bead = f.create('w-definition');
  f.bd(['update', bead, '--set-metadata', 'key=definition']);
  const env = { ORCH_EPIC: f.epic };
  const first = JSON.parse(f.run(['next', '--json'], env).stdout);
  assert.equal(first.kind, 'define-task');
  f.run(['decide', first.id, '--answer-file', f.input('not a valid definition')], env, 1);
  const retry = JSON.parse(f.run(['next', '--json'], env).stdout);
  assert.equal(retry.id, first.id);
  assert.equal(f.history(bead).filter(({ text }) => text.includes(`request=${first.id}`)).length, 1);
});
