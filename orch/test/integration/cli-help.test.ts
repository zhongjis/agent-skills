import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commandTimeout } from '../fixtures/timeout.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

function run(args: readonly string[]) {
  // A handler needing external tools or a host terminal cannot execute here.
  const out = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { PATH: '' }, timeout: commandTimeout,
  });
  if (out.error) throw out.error;
  return out;
}

test('CLI help prints the requested mutating verb usage without dispatching', () => {
  const out = run(['worker', 'start', '--name', 'w-example', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, '');
  assert.match(out.stdout, /^usage: orch worker start <task> .*--name <name>/);
});

test('CLI short help resolves agent and PR verbs', () => {
  for (const [args, usage] of [
    [['agent', 'w-example', 'stop', '-h'], /^usage: orch agent <name> stop\s*$/],
    [['pr', 'wait', '-h'], /^usage: orch pr wait <pr-or-task> .*--until/],
  ] as const) {
    const out = run(args);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, usage);
  }
});

test('CLI noun help lists verbs instead of dispatching', () => {
  const out = run(['task', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^usage: orch task .*\badd\|show\b/);
});

test('CLI rejects invalid watch arguments with usage exit before accessing the host', () => {
  const out = run(['session', 'watch', '--unknown']);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /unknown option/i);
});

test('CLI help refuses an unknown noun or verb as a usage error', () => {
  for (const [args, message] of [
    [['unknown', '--help'], /unknown noun: unknown/],
    [['worker', 'toString', '--help'], /unknown verb: toString/],
  ] as const) {
    const out = run(args);
    assert.equal(out.status, 2);
    assert.equal(out.stdout, '');
    assert.match(out.stderr, message);
  }
});
