import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { join } from 'node:path';
import { test } from 'node:test';
import { actor, agentFixture, caller } from '../fixtures/agent.ts';

const mode = (f: ReturnType<typeof agentFixture>, flags: string) =>
  f.bd(['comments', 'add', f.epic, `event=mode flags=${flags} max=1`, '--actor', actor]);

test('dry-run plans the oldest eligible task without a claim or a cursor', (t) => {
  const f = agentFixture(t);
  mode(f, '--auto');
  const first = f.bd(['create', 'First task', '--type', 'task', '--parent', f.epic, '--metadata', '{"key":"first"}', '--silent']);
  const second = f.bd(['create', 'Second task', '--type', 'task', '--parent', f.epic, '--metadata', '{"key":"second"}', '--silent']);
  f.bd(['comments', 'add', second, 'event=queued', '--actor', actor]);
  f.bd(['comments', 'add', first, 'event=queued', '--actor', actor]);
  f.interposeBd(`const output = bd(...args);
    if (args[0] !== 'comments' || !args.includes('--json')) process.stdout.write(output);
    else {
      const rows = JSON.parse(output);
      if (args.at(-1) === ${JSON.stringify(second)}) rows.find(row => row.text === 'event=queued').created_at = '2020-01-01T00:00:00Z';
      process.stdout.write(JSON.stringify(rows));
    }`);
  const out = f.run(['next', '--dry-run', '--json'], { ORCH_EPIC: f.epic });
  const result = JSON.parse(out.stdout);
  assert.equal(result.kind, 'none');
  assert.deepEqual(result.effects.map((effect: { bead: string }) => effect.bead), [second, first]);
  assert.equal(existsSync(join(f.dir, 'state', caller, 'cursor.json')), false);
  assert.equal(f.calls('run').length, 0);
});

test('an actor-bound non-merge report yields one stable acceptance request and cursor', (t) => {
  const f = agentFixture(t);
  mode(f, '--watch');
  const name = 'w-done';
  const bead = f.create(name);
  const head = f.git(f.wt, 'rev-parse', 'HEAD');
  f.bd(['update', bead, '--set-metadata', 'key=done', '--set-metadata', 'mode=--watch', '--set-metadata', `orch_definition=${JSON.stringify({
    objective: 'Deliver a local artifact', acceptance: ['artifact exists'], design: 'Keep the existing artifact path.', broadRun: 'none: single service',
    base: `main@${head}`, resetToOrigin: false, visual: false, landing: { kind: 'non-merge', reap: { kind: 'keep-remote' } },
  })}`]);
  const terminal = f.terminal(name, bead);
  f.save(terminal);
  f.bd(['comments', 'add', bead, `event=dispatched agent=${name} terminal=${terminal.address} result=working`, '--actor', actor]);
  f.bd(['comments', 'add', bead, `event=report kind=done head=${head}`, '--actor', 'w-unassigned']);
  const env = { ORCH_EPIC: f.epic };
  assert.equal(JSON.parse(f.run(['next', '--json'], env).stdout).kind, 'none');
  f.bd(['comments', 'add', bead, `event=report kind=done head=${head}`, '--actor', name]);
  const first = JSON.parse(f.run(['next', '--json'], env).stdout);
  const retry = JSON.parse(f.run(['next', '--json'], env).stdout);
  assert.equal(first.kind, 'accept');
  assert.equal(first.facts.delivery.head, head);
  assert.equal(retry.id, first.id);
  assert.equal(f.history(bead).filter(({ text }) => text.includes(`request=${first.id}`)).length, 1);
  assert.equal(existsSync(join(f.dir, 'state', caller, 'cursor.json')), true);
});

test('a shared release hold interrupts its bound running dependent once and resumes after clearing', (t) => {
  const f = agentFixture(t, { commandTimeout: 45_000 });
  mode(f, '--watch');
  const name = 'w-dependent';
  const bead = f.create(name);
  const base = f.git(f.repo, 'rev-parse', 'HEAD');
  const upstream = f.bd(['create', 'Held prerequisite', '--type', 'task', '--silent']);
  f.bd(['dep', 'add', bead, upstream, '--type', 'blocks']);
  f.bd(['update', upstream, '--set-metadata', `orch_shared_release=${base}`]);
  f.bd(['update', bead, '--set-metadata', 'key=dependent', '--set-metadata', 'mode=--watch', '--set-metadata', `orch_definition=${JSON.stringify({
    objective: 'Run a downstream task', acceptance: ['Deliver artifacts'], design: 'Use the local worktree.', broadRun: 'none: single service',
    base: `main@${base}`, resetToOrigin: false, visual: false, landing: { kind: 'non-merge', reap: { kind: 'keep-remote' } },
  })}`]);
  const terminal = f.terminal(name, bead, { status: { state: 'working', app: 'pi' } });
  f.save(terminal);
  f.bd(['comments', 'add', bead, `event=dispatched agent=${name} terminal=${terminal.address} result=working`, '--actor', actor]);
  const env = { ORCH_EPIC: f.epic };
  f.run(['next', '--json'], env);
  f.run(['next', '--json'], env);
  assert.deepEqual(f.calls('interrupt'), [['hc', 'interrupt', terminal.address]]);
  assert.equal(f.state().find(({ address }) => address === terminal.address)?.status.state, 'idle');
  assert.equal(f.calls('send').length, 0);
  f.bd(['update', upstream, '--unset-metadata', 'orch_shared_release']);
  f.save({ ...terminal, address: 't-replacement', status: { state: 'idle', app: 'pi' } });
  const refused = JSON.parse(f.run(['next', '--json'], env).stdout);
  assert.equal(refused.kind, 'unknown-state');
  assert.equal(f.calls('send').length, 0);
  f.save({ ...terminal, status: { state: 'idle', app: 'pi' } });
  f.run(['next', '--json'], env);
  f.run(['next', '--json'], env);
  assert.equal(f.calls('send').length, 1);
});

function pausedFixture(t: TestContext) {
  const f = agentFixture(t, { commandTimeout: 45_000 });
  mode(f, '--watch');
  const name = 'w-paused';
  const bead = f.create(name);
  const upstream = f.bd(['create', 'Upstream', '--type', 'task', '--silent']);
  f.bd(['dep', 'add', bead, upstream, '--type', 'blocks']);
  f.bd(['update', bead, '--set-metadata', 'key=paused']);
  const term = f.terminal(name, bead);
  f.save(term);
  f.bd(['comments', 'add', bead, `event=note phase=release-paused blocker=${upstream} terminal=${term.address} turn=${term.turn}`, '--actor', actor]);
  const next = () => JSON.parse(f.run(['next', '--json'], { ORCH_EPIC: f.epic }).stdout);
  return { ...f, bead, upstream, next };
}

for (const [source, flag] of [['bead', 'blocked_reason=needs-user'], ['upstream', 'blocked_reason=shared']] as const) {
  test(`paused delivery refuses a late ${source} hold`, (t) => {
    const f = pausedFixture(t);
    f.interposeBd(`const output = bd(...args);
      if (args[0] === 'show' && args.includes('--') && args.at(-1) === ${JSON.stringify(f.bead)}) {
        bd('update', ${JSON.stringify(f[source])}, '--set-metadata', ${JSON.stringify(flag)});
      }
      process.stdout.write(output);`);
    const result = f.next();
    assert.equal(result.kind, 'unknown-state');
    assert.match(result.facts.detail, /is held/);
    assert.equal(f.calls('send').length, 0);
    assert.equal(f.metadata(f.bead)['orch_intent'], undefined);
  });
}

test('paused delivery clears a completed receipt after its terminal disappears', (t) => {
  const f = pausedFixture(t);
  f.interposeBd(`if (args[0] === 'update' && args.includes('--unset-metadata') && args.includes('orch_intent') && args.at(-1) === ${JSON.stringify(f.bead)} && !process.env.RESUME_RETRY) {
      console.error('injected failure after completed receipt'); process.exit(2);
    }
    process.stdout.write(bd(...args));`);
  assert.equal(f.next().kind, 'unknown-state');
  const intent = f.metadata(f.bead)['orch_intent'];
  const completed = f.metadata(f.bead)['orch_sent'];
  assert.ok(typeof intent === 'string' && Array.isArray(completed) && completed.includes(intent));
  f.save();
  const result = JSON.parse(f.run(['next', '--json'], { ORCH_EPIC: f.epic, RESUME_RETRY: '1' }).stdout);
  assert.notEqual(result.kind, 'unknown-state');
  assert.equal(f.metadata(f.bead)['orch_intent'], undefined);
  assert.equal(f.calls('send').length, 1);
  assert.equal(f.history(f.bead).filter(({ text }) => text.includes('release-resumed=')).length, 1);
});
