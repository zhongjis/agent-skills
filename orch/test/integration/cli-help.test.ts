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
  assert.match(out.stdout, /^USAGE\n  orch worker start <task> [^\n]*--name <name>/);
  assert.match(out.stdout, /\nFLAGS\n[\s\S]*--name[^\n]*\s+\S/);
});

test('CLI short help resolves agent and PR verbs', async () => {
  for (const [args, usage] of [
    [['agent', 'w-example', 'stop', '-h'], /^USAGE\n  orch agent <name> stop \[--json\]\n/],
    [['gh', 'wait', '-h'], /^USAGE\n  orch gh wait .*--until/],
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

const usageLines = [
  'orch session init <slug> (--mode <flags> | --mode-file <path|-> | --scoped) [--from <handoff>] [--json]',
  'orch session off [--json]',
  'orch session status [<epic>] [--live | --summary | --all-sessions] [--json]',
  'orch session watch [--terminal <name>]… [--bead <id>]… [--timeout <dur>] [--after <comment-id>]… [--once] [--json]',
  'orch session context <orchestrator|worker>',
  'orch session doctor [--json]',
  'orch task import <tracker-url> --key <slug> [--blocker] [--adopt <epic>] [--json]',
  'orch task add --file <path|-> [--key <slug>]',
  'orch task show <task> [--json]',
  'orch task ready [--epic <id>] [--json]',
  'orch task note <task> <event> [k=v…] [--file <path|->] [--json]',
  'orch task ack <task> <report-id> [--json]',
  'orch task ask <task> --file <path|-> [--json]',
  'orch task answer <task> --question <id> --by <user|orchestrator> --file <path|-> [--json]',
  'orch task settle <task> --result <succeeded|failed|blocked|uncertain> [--file <path|->] [--dry-run] [--json]',
  'orch task follow-up --file <path|-> [--json]',
  'orch task handoff --file <path|-> [--task <task>]… [--kind <kind>] [--flags <flags> | --flags-file <path|->]',
  'orch worker start <task> [--task-file <path|->] [--kind <kind>] [--model <id>] [--resume <session>] [--base <ref>] [--name <name>]',
  'orch worker report --kind <ready-local|pushed|pr-opened|blocked|done> --head <sha> --file <path|-> [--pr <url>] [--replaces <url>] [--json]',
  'orch worker reap <task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>]) [--dry-run] [--json]',
  'orch reviewer start (--task <task> [--brief-file <path|->] | --target <commit> --brief-file <path|-> [--base <ref>]) --kind <kind> --model <id> [--not <family>] [--scope <name>] [--confirm-same-model-family]',
  'orch reviewer round <review> --target <commit> [--repin [--base <ref>]] [--kind <kind> --model <id> [--confirm-same-model-family]]',
  'orch reviewer findings <review> [--json]',
  'orch reviewer close <review> [--json]',
  'orch consult start --brief-file <path|-> --kind <kind> --model <id> [--not <family>] [--at <commit-ish>] [--json]',
  'orch consult wait <name> [--timeout <dur>] [--json]',
  'orch consult ask <name> --file <path|-> [--json]',
  'orch consult list [--json]',
  'orch consult close <name> [--json]',
  'orch agent models [<kind>]',
  'orch agent <name> info [--json]',
  'orch agent <name> read [--lines <n>]',
  'orch agent <name> steer --file <path|-> [--new-context] [--ack <report-id>]',
  'orch agent <name> compact [--file <path|->] [--json]',
  'orch agent <name> new [--handoff-file <path|->] [--json]',
  'orch agent <name> interrupt [--json]',
  'orch agent <name> stop [--json]',
  'orch agent <name> revive',
  'orch gh wait (--pr <pr-or-task> | --commit <sha>) [--repo <owner/name>] [--workflow <file-or-id>] [--once] [--json] [--until <green|ready|any-change>] [--interval <sec>] [--timeout <dur>]',
  'orch task gate <task> [--pr <url>] [--json]',
] as const;

test('CLI help shows each verb its own usage line', async () => {
  for (const line of usageLines) {
    const words = line.split(' ');
    const args = words[1] === 'agent' && words[2] === '<name>' ? ['agent', 'w-example', words[3] ?? ''] : words.slice(1, 3);
    const out = await run([...args, '--help']);
    assert.equal(out.status, 0, `${line}: ${out.stderr}`);
    assert.equal(out.stdout.split('\n')[1], `  ${line}`);
    const flags = (text: string) => [...new Set(text.match(/--[a-z][a-z-]*/g) ?? [])].filter((flag) => flag !== '--help').toSorted();
    assert.deepEqual(flags(/\nFLAGS\n([\s\S]*?)(?:\n\n|$)/.exec(out.stdout)?.[1] ?? ''), flags(line), line);
  }
});

test('CLI help lists exactly the verbs of each noun', async () => {
  const verbs = new Map<string, string[]>();
  for (const line of usageLines) {
    const [, noun = '', second = '', third = ''] = line.split(' ');
    verbs.set(noun, [...verbs.get(noun) ?? [], second === '<name>' ? third : second]);
  }
  for (const [noun, expected] of verbs) {
    const out = await run([noun, '--help']);
    assert.equal(out.status, 0, out.stderr);
    const listed = /\nCOMMANDS\n([\s\S]*?)(?:\n\n|$)/.exec(out.stdout)?.[1]?.split('\n').flatMap((row) => /^  (\S+)/.exec(row)?.[1] ?? []) ?? [];
    assert.deepEqual(listed.filter((verb) => verb !== '--help').toSorted(), expected.toSorted(), noun);
  }
});

test('CLI refuses a flag that belongs to another verb as a usage error', async () => {
  const out = await run(['task', 'add', '--kind', 'pi', '--file', 'x.md']);
  assert.equal(out.status, 2);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /--kind[\s\S]*\nrun: orch task add --help\n$/);
});

test('CLI session status refuses the retired --ready flag with its help hint', async () => {
  const out = await run(['session', 'status', '--ready']);
  assert.equal(out.status, 2);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /^No flag registered for --ready[^\n]*\nrun: orch session status --help\n$/);
});
