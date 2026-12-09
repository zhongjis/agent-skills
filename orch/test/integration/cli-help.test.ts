import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { runInProcess } from '../fixtures/orch-driver.ts';

function run(args: readonly string[]) {
  return runInProcess(args, { cwd: process.cwd(), env: { PATH: '', HOME: '/nonexistent/orch-cli-home' } });
}

test('CLI help prints the requested mutating verb usage without dispatching', async () => {
  const out = await run(['worker', 'start', '--name', 'w-example', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, '');
  assert.match(out.stdout, /^USAGE\n  orch worker start [^\n]*--name name[^\n]*<task>/);
  assert.match(out.stdout, /\nFLAGS\n[\s\S]*--name[^\n]*\s+\S/);
});

test('CLI short help resolves agent and PR verbs', async () => {
  for (const [args, usage] of [
    [['agent', 'w-example', 'stop', '-h'], /^USAGE\n  orch agent <name> stop\n/],
    [['pr', 'wait', '-h'], /^USAGE\n  orch pr wait .*--until/],
  ] as const) {
    const out = await run(args);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, usage);
  }
});

test('CLI noun help lists verbs instead of dispatching', async () => {
  const out = await run(['task', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^USAGE\n  orch task [^\n]*\n[\s\S]*\nCOMMANDS\n/);
  assert.match(out.stdout, /^  add\s+\S/m);
  assert.match(out.stdout, /^  show\s+\S/m);
});

test('CLI rejects invalid watch arguments with usage exit before accessing the host', async () => {
  const out = await run(['session', 'watch', '--unknown']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'No flag registered for --unknown\nrun: orch session watch --help\n');
});

test('CLI help refuses an unknown noun or verb as a usage error', async () => {
  for (const [args, message] of [
    [['unknown', '--help'], /No command registered for `unknown`.*\nrun: orch --help/],
    [['worker', 'toString', '--help'], /^No command registered for `toString`\nrun: orch worker --help\n$/],
  ] as const) {
    const out = await run(args);
    assert.equal(out.status, 2);
    assert.equal(out.stdout, '');
    assert.match(out.stderr, message);
  }
});
