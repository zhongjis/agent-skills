import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'bun:test';
import { fleet } from '../../src/activity.ts';
import { show } from '../../src/bd.ts';
import type { BeadId } from '../../src/bd.ts';
import { envelope, formatEnvelope, withToolFakes } from '../../src/exec.ts';
import { assertValidRef, provision } from '../../src/git-repo.ts';
import { callerTerminal } from '../../src/hc.ts';
import { testContext } from '../fixtures/context.ts';
import { bead, comment, sessionFixture, terminal } from '../fixtures/session.ts';

const epic = bead('test-epic', { issue_type: 'epic', metadata: { session: terminal } });

const refusals = [
  { code: 'bd_invalid_output', args: ['session', 'watch'], seed: { beads: [{ ...epic, comment_count: 'many' }] } },
  { code: 'invalid_session_epic', args: ['task', 'import', 'https://github.com/acme/demo/issues/42', '--key', 'gh-42'], env: { ORCH_EPIC: '--invalid' } },
  { code: 'no_host', args: ['agent', 'status', 'self'], env: { HC_TERMINAL_ID: undefined } },
  { code: 'caller_labels_unverified', args: ['agent', 'interrupt', 'w-gone'], seed: { terminalSnapshots: { [terminal]: { labels: [] } } } },
  { code: 'hc_invalid_snapshot', args: ['agent', 'status', 'self'], seed: { terminalSnapshots: { [terminal]: { state: 'unknown' } } } },
  { code: 'session_epic_not_owned', args: ['session', 'watch'], seed: { beads: [{ ...epic, metadata: { session: 't-other' } }] }, env: { ORCH_EPIC: epic.id } },
  { code: 'invalid_session_max', args: ['session', 'watch'], seed: { beads: [epic], comments: { [epic.id]: [comment('1', 'event=mode flags=--watch max=NaN')] } } },
  { code: 'agent_not_found', args: ['agent', 'interrupt', 'w-gone'] },
  { code: 'agent_owner_mismatch', args: ['agent', 'interrupt', 'w-other'], seed: { terminals: [{ address: 't-other-worker', name: 'w-other', state: 'live', labels: { orch: 't-other' } }] } },
] as const;

for (const refusal of refusals) {
  test(`orch reports ${refusal.code} on stderr`, async () => {
    const f = sessionFixture(testContext(), 'seed' in refusal ? refusal.seed : {});
    const result = await f.run(refusal.args, 'env' in refusal ? refusal.env : {});
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`^error=${refusal.code} `));
    assert.equal(result.stdout, '');
  });
}

const hasRefusal = (code: string) => (error: unknown) => {
  const value = envelope(error);
  assert.equal(value.exit, 1);
  assert.match(formatEnvelope(value, false), new RegExp(`^error=${code} `));
  return true;
};

test('terminal identity guard reports terminal_id_required before calling hc', async () => {
  await assert.rejects(() => callerTerminal(''), hasRefusal('terminal_id_required'));
});

test('fleet reports hc_invalid_list for an invalid list response', async () => {
  const f = sessionFixture(testContext());
  f.fakes.set('hc', (args) => {
    assert.deepEqual(args, ['ls', '--all', '--json']);
    return { code: 0, stdout: '{}', stderr: '' };
  });
  await assert.rejects(() => withToolFakes(f.fakes, () => fleet()), hasRefusal('hc_invalid_list'));
});

test('bead lookups refuse a missing bead as bead_not_found and keep other bd failures as failed', async () => {
  const id = 'gone-1' as BeadId;
  const bdFails = (stderr: string, code = 1) => new Map([['bd', () => ({ code, stdout: '', stderr: `${stderr}\n` })]]);
  const missing = bdFails(`Issue ${id} not found\nHint: this ID may have never existed — try 'bd history ${id}'`);
  for (const lookup of [() => show(id), () => show(id, 'raw'), () => show(id, 'exists')]) {
    await assert.rejects(() => withToolFakes<unknown>(missing, lookup), (error: unknown) => {
      assert.deepEqual(envelope(error), { code: 'bead_not_found', exit: 1, message: `Issue ${id} not found`, next: `bd history ${id}`, retry: false });
      return true;
    });
  }
  assert.equal(await withToolFakes(missing, () => show(id, 'optional')), undefined);
  // Only exit 1 with a first line exactly `Issue <id> not found` is missing; every other failure stays failed in every mode.
  for (const crash of [bdFails('panic: database is locked'), bdFails(`Issue ${id} not found`, 125), bdFails(`Issue ${id} not found: database is locked`)]) {
    for (const lookup of [() => show(id), () => show(id, 'raw'), () => show(id, 'exists'), () => show(id, 'optional')]) {
      await assert.rejects(() => withToolFakes<unknown>(crash, lookup), (error: unknown) => envelope(error).code === 'failed');
    }
  }
});

test('git ref guard reports invalid_git_ref for an invalid branch ref', () => {
  assert.throws(() => assertValidRef('refs/heads/topic..branch'), hasRefusal('invalid_git_ref'));
});

test('worktree provision reports worktree_path_occupied for an existing unregistered checkout path', async () => {
  const f = sessionFixture(testContext());
  await assert.rejects(() => provision(f.repo, join(f.dir, 'bin'), { branch: 'topic', base: 'HEAD' }), hasRefusal('worktree_path_occupied'));
});
