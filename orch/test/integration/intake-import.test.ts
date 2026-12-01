import assert from 'node:assert/strict';
import { test } from 'node:test';
import { intakeFixture, records } from '../fixtures/intake.ts';
import type { Output } from '../fixtures/intake.ts';
import { isBeadId } from '../../src/adapters/bd.ts';
import { object } from '../../src/commands/intake-data.ts';

const linear = (issue: string) => `https://linear.app/team/issue/${issue}`;
const importing = (issue: string, ...flags: string[]) => ['import', 'linear', linear(issue), ...flags];
function failed(output: Output, status: number, message: RegExp): void {
  assert.equal(output.status, status, output.stderr);
  assert.match(output.stderr, message);
}
function metadata(bead: Readonly<Record<string, unknown>>) {
  const value = bead['metadata'] ?? {};
  assert.ok(object(value));
  return value;
}
function idOf(output: Output) {
  assert.equal(output.status, 0, output.stderr);
  const id = /^bead=(\S+)\s*$/.exec(output.stdout)?.[1];
  assert.ok(isBeadId(id), output.stdout);
  return id;
}

test('CLI usage and canonical selective import, including retry and write-free holds', (t) => {
  const f = intakeFixture(t);
  assert.match(f.ok(f.run(['import', '--help'])), /usage: orch import/);
  failed(f.run(['import', 'linear', 'TEST-1']), 1, /expected Linear/);
  const id = idOf(f.run(importing('test-1/title-slug')));
  const read = () => f.show(id);
  assert.equal(read()['parent'], f.epic);
  assert.equal(read()['status'], 'open');
  assert.equal(metadata(read())['key'], undefined);
  assert.equal(idOf(f.run(importing('TEST-1'))), id);
  assert.equal(f.lookup(linear('TEST-1')).length, 1);
  for (const mode of ['skip-apply', 'double-skip']) {
    f.write('pulls', '');
    assert.equal(idOf(f.run(importing('TEST-1'), { INTAKE_MODE: mode })), id);
    assert.equal(f.read('pulls').split('\n').length, 2);
  }
  const fields = () => [read()['status'], read()['assignee']];
  const before = fields();
  f.write('pulls', '');
  failed(f.dispatch(importing('TEST-1', '--dispatch', 'w-test-1'), { INTAKE_MODE: 'double-skip', INTAKE_LAST_SYNC: '2000-01-01T00:00:00Z' }), 1, /second pull skipped/);
  assert.equal(f.read('pulls').split('\n').length, 2);
  assert.deepEqual(fields(), before);
  assert.equal(metadata(read())['blocked_reason'], 'pull-skipped');
  assert.ok(records(f.beads('comments', id, '--json')).some((comment) => comment['text'] === 'event=blocked reason=pull-skipped'));
});

test('failed and malformed pulls do not claim; changed body and remote assignee are handled before dispatch', (t) => {
  const f = intakeFixture(t);
  const id = idOf(f.run(importing('TEST-1')));
  const dispatch = importing('TEST-1', '--dispatch', 'w-test-1');
  for (const [mode, error] of [['fail', /tracker unavailable/], ['errors', /pull failed/], ['garbage', /invalid JSON/]] as const) {
    failed(f.dispatch(dispatch, { INTAKE_MODE: mode }), 1, error);
    assert.notEqual(f.show(id)['assignee'], 'w-test-1');
    assert.equal(metadata(f.show(id))['key'], undefined);
  }
  assert.equal(idOf(f.dispatch(dispatch, { INTAKE_TITLE: 'Edited remote title', INTAKE_BODY: 'Edited remote body', INTAKE_ASSIGNEE: 'remote-user' })), id);
  const claimed = f.show(id);
  assert.deepEqual([claimed['status'], claimed['assignee'], metadata(claimed)['key'], claimed['description']], ['in_progress', 'w-test-1', 'test-1', 'Edited remote body']);
  assert.ok(records(f.beads('comments', id, '--json')).some((comment) => typeof comment['text'] === 'string' && /remote body changed.*\nBefore: .*Remote body.*\nAfter: .*Edited remote body/s.test(comment['text'])));
  assert.match(f.ok(f.run(['status', f.epic])), /\| in_progress \|/);
  failed(f.native('update', id, '--claim', '--actor', 'w-racer'), 1, /issue already claimed by w-test-1/);
  assert.deepEqual(f.show(id), claimed);
  f.write('pulls', '');
  failed(f.dispatch(dispatch), 1, /claimed bead/);
  assert.equal(f.read('pulls'), '');
});

test('claim ownership is rechecked before a skipped pull is retried', (t) => {
  const f = intakeFixture(t);
  const id = idOf(f.run(importing('BETWEEN-1')));
  f.write('pulls', '');
  failed(f.dispatch(importing('BETWEEN-1', '--dispatch', 'w-between-1'), { INTAKE_MODE: 'claim-between' }), 1, /claimed bead/);
  assert.equal(f.read('pulls').split('\n').length, 1);
  assert.deepEqual([f.show(id)['assignee'], f.show(id)['status']], ['w-racer', 'in_progress']);
  const owned = f.create('Other claimant', '--external-ref', linear('LOCAL-2'));
  f.beads('update', owned, '--claim', '--actor', 'o-other');
  f.write('pulls', '');
  failed(f.dispatch(importing('LOCAL-2', '--dispatch', 'w-local-2')), 1, /claimed bead/);
  assert.equal(f.read('pulls'), '');
  assert.equal(f.show(owned)['assignee'], 'o-other');
});

test('native claim is write-free for ineligible states; pull retains remote status until first dispatch', (t) => {
  const f = intakeFixture(t);
  for (const state of ['closed', 'blocked', 'deferred']) {
    const id = f.create(`Claim guard ${state}`, '--status', state);
    const before = f.show(id);
    failed(f.native('update', id, '--claim', '--actor', 'w-racer'), 1, new RegExp(`status ${state}`));
    assert.deepEqual(f.show(id), before);
  }
  for (const [index, state] of ['in_progress', 'blocked', 'deferred'].entries()) {
    const issue = `STATE-${index}`;
    const env = { INTAKE_STATUS: state, INTAKE_ASSIGNEE: 'remote-user' };
    const id = idOf(f.run(importing(issue), env));
    assert.deepEqual([f.show(id)['status'], f.show(id)['assignee']], [state, 'remote-user']);
    assert.equal(idOf(f.dispatch(importing(issue, '--dispatch', `w-state-${index}-worker`), env)), id);
    assert.deepEqual([f.show(id)['status'], f.show(id)['assignee']], ['in_progress', `w-state-${index}-worker`]);
  }
  for (const worker of ['w-other', 'w-state-90']) failed(f.dispatch(importing('STATE-9', '--dispatch', worker)), 1, /dispatch worker must be/);
  failed(f.run(importing('BAD-1', '--blocker', '--dispatch', 'w-bad-1')), 1, /unknown option: --dispatch/);
});

test('guarded prep and claim races preserve the competing writer; closed remote work is held', (t) => {
  const f = intakeFixture(t);
  for (const [suffix, race, code, state, assignee] of [[1, 'prep', 13, 'blocked', 'racer'], [2, 'claim', 1, 'in_progress', 'w-racer']] as const) {
    const issue = `RACE-${suffix}`;
    failed(f.dispatch(importing(issue, '--dispatch', `w-race-${suffix}`), { INTAKE_STATUS: 'blocked', INTAKE_RACE: race }), code, /race:/);
    const [bead] = f.lookup(linear(issue));
    assert.ok(bead);
    assert.deepEqual([bead['status'], bead['assignee'], metadata(bead)['key']], [state, assignee, undefined]);
  }
  failed(f.dispatch(importing('CLOSED-1', '--dispatch', 'w-closed-1'), { INTAKE_STATUS: 'closed' }), 1, /remote closed/);
  const [bead] = f.lookup(linear('CLOSED-1'));
  assert.ok(bead);
  assert.deepEqual([bead['status'], bead['assignee'] ?? ''], ['blocked', '']);
});

test('Jira uses the configured site, reconciles a key-only draft, and refuses identity conflicts', (t) => {
  const f = intakeFixture(t);
  const local = f.create('Local draft', '--parent', f.epic, '--metadata', '{"key":"local-1","sentinel":"x"}');
  const url = 'https://jira.example.invalid/browse/LOCAL-1';
  f.beads('config', 'set', 'jira.url', 'https://jira.example.invalid/');
  failed(f.run(['import', 'jira', 'https://other.invalid/browse/LOCAL-1']), 1, /configured jira.url/);
  assert.equal(f.read('pulls'), '');
  assert.equal(idOf(f.run(['import', 'jira', url])), local);
  assert.equal(f.lookup(url).length, 1);
  assert.equal(metadata(f.show(local))['sentinel'], undefined);
  f.create('Unreconciled local', '--parent', f.epic, '--metadata', '{"key":"local-1"}');
  f.write('pulls', '');
  failed(f.run(['import', 'jira', url]), 1, /reconciliation conflict/);
  assert.equal(f.read('pulls'), '');
});

test('outside blockers preserve remote state and prevent dispatch until closed; follow-up intake restores its icebox state', (t) => {
  const f = intakeFixture(t);
  const local = f.create('Discovered work');
  const gap = f.create('Import follow-up', '--deps', `discovered-from:${local}`, '--labels', 'follow-up', '--status', 'deferred',
    '--external-ref', linear('GAP-1'), '--metadata', '{"repo":"fixture","session":"t-orch"}');
  assert.equal(idOf(f.run(importing('GAP-1', '--blocker'))), gap);
  const restored = f.show(gap);
  assert.deepEqual([restored['status'], restored['parent'] ?? null, restored['external_ref'], restored['labels'], restored['metadata']],
    ['deferred', null, linear('GAP-1'), ['follow-up'], { repo: 'fixture', session: 't-orch' }]);
  assert.ok(Array.isArray(restored['dependencies']) && restored['dependencies'].some((dep: unknown) => object(dep) && dep['id'] === local && dep['dependency_type'] === 'discovered-from'));
  const outside = idOf(f.run(importing('BLOCK-1', '--blocker'), { INTAKE_STATUS: 'blocked' }));
  assert.deepEqual([f.show(outside)['status'], f.show(outside)['parent'] ?? null], ['blocked', null]);
  const waiting = idOf(f.run(importing('WAIT-1')));
  f.beads('dep', 'add', waiting, outside);
  failed(f.dispatch(importing('WAIT-1', '--dispatch', 'w-wait-1')), 1, /not ready/);
  f.beads('close', outside);
  assert.equal(idOf(f.dispatch(importing('WAIT-1', '--dispatch', 'w-wait-1'))), waiting);
});

test('native planning relations are replaced with session parenting and accumulate unique source URLs', (t) => {
  const f = intakeFixture(t);
  const urls = ['https://linear.app/team/project/planning', 'https://linear.app/team/project/second'];
  const first = f.create('Planning epic', '--type', 'epic', '--external-ref', urls[0] ?? '');
  const second = f.create('Second planning epic', '--type', 'epic', '--external-ref', urls[1] ?? '');
  f.beads('update', f.epic, '--set-metadata', 'source=seed-a');
  const id = idOf(f.run(importing('PARENT-1'), { INTAKE_PARENT: first }));
  assert.equal(f.show(id)['parent'], f.epic);
  idOf(f.run(importing('PARENT-2'), { INTAKE_PARENT: second }));
  assert.equal(idOf(f.run(importing('PARENT-1'), { INTAKE_PARENT: first })), id);
  assert.equal(metadata(f.show(f.epic))['source'], ['seed-a', ...urls].join(' '));
});

test('only explicit dead-session adoption makes a pull and changes the parent', (t) => {
  const f = intakeFixture(t);
  const old = f.create('Other session', '--type', 'epic', '--metadata', '{"session":"t-other"}');
  const id = f.create('Other task', '--parent', old, '--external-ref', linear('ADOPT-1'));
  const adopt = importing('ADOPT-1', '--adopt', old);
  failed(f.run(adopt, { INTAKE_MODE: 'live' }), 1, /live session/);
  failed(f.run(importing('ADOPT-1')), 1, /orphan:/);
  for (const mode of ['malformed', 'auth']) failed(f.run(adopt, { INTAKE_MODE: mode }), 1, /cannot inspect session/);
  assert.equal(f.show(id)['parent'], old);
  assert.equal(f.read('pulls'), '');
  assert.equal(idOf(f.run(adopt)), id);
  assert.equal(f.show(id)['parent'], f.epic);
  assert.ok(records(f.beads('comments', id, '--json')).some((comment) => comment['text'] === `event=adopted from=${old}`));
});

test('GitHub isolates per-pull auth and exact duplicates refuse before any pull', (t) => {
  const f = intakeFixture(t);
  const ref = 'https://github.com/owner/repo/issues/7';
  const args = ['import', 'github', ref, '--key', 'github-7'];
  idOf(f.run(args));
  f.create('Duplicate', '--external-ref', ref);
  f.write('pulls', '');
  failed(f.run(args), 5, /duplicate external_ref/);
  assert.equal(f.read('pulls'), '');
});

test('concurrent CLI dispatches for one ticket produce exactly one pull and one claim', async (t) => {
  const f = intakeFixture(t);
  const results = await Promise.all(['first', 'second'].map((suffix) => f.concurrently(importing('LOCK-1', '--dispatch', `w-lock-1-${suffix}`))));
  const winner = results.findIndex((result) => result.status === 0);
  assert.notEqual(winner, -1, JSON.stringify(results));
  assert.equal(results.filter((result) => result.status === 0).length, 1);
  assert.equal(f.read('pulls').split('\n').length, 1);
  const [bead, ...others] = f.lookup(linear('LOCK-1'));
  assert.ok(bead);
  assert.equal(others.length, 0);
  assert.equal(bead['assignee'], winner === 0 ? 'w-lock-1-first' : 'w-lock-1-second');
  assert.equal(bead['status'], 'in_progress');
  assert.match(results[1 - winner]?.stderr ?? '', /claimed bead/);
});
