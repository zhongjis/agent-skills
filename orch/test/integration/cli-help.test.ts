import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { runInProcess } from '../fixtures/orch-driver.ts';

function run(args: readonly string[]) {
  return runInProcess(args, { cwd: process.cwd(), env: { PATH: '', HOME: '/nonexistent/orch-cli-home' } });
}

test('CLI help prints the requested mutating verb usage without dispatching', async () => {
  const out = await run(['agent', 'start', 'worker', '--task', '--name', 'w-example', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, '');
  assert.match(out.stdout, /^USAGE\n  orch agent start worker --task <task> [^\n]*--name <name>/);
  assert.match(out.stdout, /\nFLAGS\n[\s\S]*--name[^\n]*\s+\S/);
});

test('CLI short help resolves agent and PR verbs', async () => {
  for (const [args, usage] of [
    [['agent', 'stop', 'w-example', '-h'], /^USAGE\n  orch agent stop <name> \[--json\]\n/],
    [['gh', 'watch', '-h'], /^USAGE\n  orch gh watch .*--until/],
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
    [['agent', 'toString', '--help'], /^No command registered for `toString`\nrun: orch agent --help\n$/],
  ] as const) {
    const out = await run(args);
    assert.equal(out.status, 2);
    assert.equal(out.stdout, '');
    assert.match(out.stderr, message);
  }
});

const usageLines = [
  'orch session init --name <slug> [--scoped | --watch | --auto] [--max <n>] [--track] [--from <handoff>] [--json]',
  'orch session off [--json]',
  'orch session status [<epic>] [--live | --summary | --all-sessions] [--json]',
  'orch session watch [--agent <name>]… [--bead <id>]… [--timeout <dur>] [--after <comment-id>]… [--once] [--json]',
  'orch session context <orchestrator|agent> [--json]',
  'orch session doctor [--json]',
  'orch task import <tracker-url> --key <slug> [--blocker] [--adopt <epic>] [--json]',
  'orch task add --file <path|-> [--key <slug>] [--json]',
  'orch task show <task> [--json]',
  'orch task ready [--epic <id>] [--json]',
  'orch task log <task> --event <event> [--field <key=value>]… [--file <path|->] [--json]',
  'orch task ack <task> --report <report-id> [--json]',
  'orch task ask <task> --file <path|-> [--json]',
  'orch task answer <task> --question <id> --by <user|orchestrator> --file <path|-> [--json]',
  'orch task gate <task> [--pr <url>] [--json]',
  'orch task settle <task> --result <succeeded|failed|blocked|uncertain> [--file <path|->] [--dry-run] [--json]',
  'orch task reap <task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>]) [--dry-run] [--json]',
  'orch task follow-up --file <path|-> [--json]',
  'orch task handoff --file <path|-> [--task <task>]… [--harness <harness>] [--watch | --auto] [--max <n>] [--track] [--json]',
  'orch agent report --kind <ready-local|pushed|pr-opened|blocked|done> --head <sha> --file <path|-> [--pr <url>] [--replaces <url>] [--json]',
  'orch agent round <name> --target <commit> [--repin [--base <ref>]] [--harness <harness> --model <id> [--confirm-same-model-family]] [--json]',
  'orch agent list [--role <worker|reviewer|council>] [--json]',
  'orch agent watch <name> [--timeout <dur>] [--json]',
  'orch agent result <name> [--json]',
  'orch agent close <name> [--json]',
  'orch agent status <name> [--json]',
  'orch agent read <name> [--lines <n>] [--json]',
  'orch agent send <name> --file <path|-> [--fresh | --handoff] [--ack <report-id>] [--json]',
  'orch agent compact <name> [--file <path|->] [--json]',
  'orch agent interrupt <name> [--json]',
  'orch agent stop <name> [--json]',
  'orch agent revive <name> [--json]',
  'orch agent models [--harness <harness>] [--json]',
  'orch gh status (--pr <pr> | --task <task> | --commit <sha>) [--repo <owner/name>] [--workflow <file-or-id>] [--json]',
  'orch gh watch (--pr <pr> | --task <task> | --commit <sha>) [--repo <owner/name>] [--workflow <file-or-id>] [--until <checks|ready|merged|next-event>] [--interval <sec>] [--timeout <dur>] [--json]',
  'orch agent start worker --task <task> [--file <path|->] [--harness <harness>] [--model <id>] [--resume <session>] [--base <ref>] [--name <name>] [--json]',
  'orch agent start reviewer (--task <task> [--file <path|->] | --target <commit> --file <path|-> [--base <ref>]) --harness <harness> --model <id> [--not <family>] [--scope <name>] [--confirm-same-model-family] [--json]',
  'orch agent start council --file <path|-> --harness <harness> --model <id> [--not <family>] [--target <commit-ish>] [--json]',
] as const;

test('CLI help shows each verb its own usage line', async () => {
  for (const line of usageLines) {
    const words = line.split(' ');
    const args = words.slice(1, words[2] === 'start' ? 4 : 3);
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
    const key = second === 'start' ? 'agent start' : noun;
    verbs.set(key, [...verbs.get(key) ?? [], second === 'start' ? third : second]);
  }
  for (const [noun, expected] of verbs) {
    const out = await run([...noun.split(' '), '--help']);
    if (noun === 'agent') expected.push('start');
    assert.equal(out.status, 0, out.stderr);
    const listed = /\nCOMMANDS\n([\s\S]*?)(?:\n\n|$)/.exec(out.stdout)?.[1]?.split('\n').flatMap((row) => /^  (\S+)/.exec(row)?.[1] ?? []) ?? [];
    assert.deepEqual(listed.filter((verb) => verb !== '--help').toSorted(), expected.toSorted(), noun);
  }
});

test('CLI refuses a flag that belongs to another verb as a usage error', async () => {
  const out = await run(['task', 'add', '--harness', 'pi', '--file', 'x.md']);
  assert.equal(out.status, 2);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /--harness[\s\S]*\nrun: orch task add --help\n$/);
});

test('CLI session status refuses the retired --ready flag with its help hint', async () => {
  const out = await run(['session', 'status', '--ready']);
  assert.equal(out.status, 2);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /^No flag registered for --ready[^\n]*\nrun: orch session status --help\n$/);
});

test('retired forms fail with structured usage errors before dispatch', async () => {
  for (const args of [
    ['agent', 'info', 'self'], ['agent', 'wait', 'w-example'], ['agent', 'new', 'w-example'],
    ['agent', 'send', 'w-example', '--file', 'x', '--new-context'], ['task', 'note', 't1', '--event', 'note'],
    ['session', 'init', '--name', 'demo', '--mode', '--auto'], ['session', 'init', '--name', 'demo', '--mode-file', 'x'],
    ['task', 'handoff', '--file', 'x', '--flags', '--watch'], ['task', 'handoff', '--file', 'x', '--flags-file', 'x'],
    ['session', 'watch', '--terminal', 'w-a'], ['gh', 'wait', '--pr', '42'], ['gh', 'watch', '--pr', '42', '--until', 'green'],
    ['gh', 'watch', '--pr', '42', '--until', 'any-change'], ['gh', 'watch', '--pr', '42', '--until', 'actions'],
    ['worker', 'start', 'task-1'], ['reviewer', 'findings', 'review-1'], ['consult', 'list'],
    ['agent', 'w-api', 'stop'], ['agent', 'stop', 'info'], ['agent', 'models', 'pi'], ['agent', 'start', 'worker', '--kind', 'pi', '--task', 'task-1'],
    ['session', 'init', 'demo', '--scoped'], ['session', 'context', 'worker'],
    ['task', 'ack', 'task-1', 'report-1'], ['task', 'log', 'task-1', 'queued'],
  ]) {
    const out = await run([...args, '--json']);
    assert.equal(out.status, 2, args.join(' '));
    assert.equal(out.stdout, '');
    const { error } = JSON.parse(out.stderr);
    assert.equal(error.code, 'usage');
    assert.match(error.next, /--help$/);
  }
});
