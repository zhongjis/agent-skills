import { kinds } from '../../src/models.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'bun:test';
import { runInProcess } from '../fixtures/orch-driver.ts';
import { commandTimeout } from '../fixtures/timeout.ts';

const cli = new URL('../../src/cli.ts', import.meta.url);

function commandGuide() {
  const out = spawnSync(process.execPath, [fileURLToPath(cli), '--skill'], {
    encoding: 'utf8', env: { PATH: '', HOME: '/nonexistent/orch-cli-home' }, timeout: commandTimeout,
  });
  if (out.error) throw out.error;
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
}

test('each harness has a capability row in both guides', async () => {
  for (const path of ['../../references/inbox.md', '../../../docs/orchestration.md']) {
    const guide = await readFile(new URL(path, import.meta.url), 'utf8');
    for (const kind of kinds) assert.ok(guide.includes('| ' + kind + ' |'), 'Add the ' + kind + ' row to ' + path);
  }
});

test('CLI command guide links to the inbox adapter protocol', async () => {
  const guide = commandGuide();
  const target = /\[[^\]\n]+\]\((\.\.\/references\/inbox\.md)\)/.exec(guide)?.[1];
  assert.ok(target, 'the emitted guide must link to the inbox reference');
  const reference = await readFile(new URL(target, cli), 'utf8');
  for (const [exit, meaning] of [
    ['0', /pointer/i], ['0', /ended|moved/i], ['1', /role_denied/], ['2', /usage/i],
    ['4', /no mode|no work/i], ['5', /duplicate/i], ['143', /SIGTERM/],
  ] as const) {
    const row = reference.split('\n').find(line => line.startsWith(`| ${exit} `) && meaning.test(line));
    assert.ok(row, `document inbox wait exit ${exit}: ${meaning}`);
  }
  for (const token of [
    'ORCH_INBOX_VERIFIED', 'ORCH_INBOX_PID', 'HC_TERMINAL_ID', 'CLAUDE_CODE_SESSION_ID', 'PI_SESSION_ID',
    'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'asyncRewake', 'pi.sendMessage', 'triggerTurn',
    '--deliver', '--no-daemon', 'codex queue', 'agy agentapi send-message',
  ]) assert.ok(reference.includes(token), `document the adapter protocol token ${token}`);
});

test('CLI command guide preserves the error envelope and trust rules', () => {
  const guide = commandGuide();
  for (const field of ['error.code', 'message', 'next', 'retry']) assert.ok(guide.includes(`\`${field}\``), `document ${field}`);
  assert.match(guide, /regardless of hints/i);
  assert.match(guide, /User[’']s direct reply/);
});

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
    [['agent', 'kill', 'w-example', '-h'], /^USAGE\n  orch agent kill <name> \[--json \| --text\]\n/],
    [['gh', 'watch', 'pr', '-h'], /^USAGE\n  orch gh watch pr .*--until/],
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
  const out = await run(['epic', 'watch', '--unknown']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'No flag registered for --unknown\nrun: orch epic watch --help\n');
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
  'orch config show [--json | --text]',
  'orch mode on [--name slug] [--mode dispatch|watch|auto] [--track] [--clear-track] [--max n] [--clear-max] [--json] [--text]',
  'orch inbox wait [--deliver <command>]',
  'orch mode resume',
  'orch mode off [--json] [--text]',
  'orch mode status [--json] [--text]',
  'orch epic takeover <epic> [--approve <digest>] [--json | --text]',
  'orch epic history [--json] [--text]',
  'orch epic start --name <slug> [--mode <dispatch|watch|auto>] [--max <n> | --clear-max] [--track | --clear-track] [--source <ref>] [--from <handoff>] [--related <epic>] [--json | --text]',
  'orch epic stop [--json | --text]',
  'orch epic status [<epic>] [--live | --summary | --all] [--json | --text]',
  'orch epic watch [--agent <name>]… [--task <id>]… [--timeout <dur>] [--after <comment-id>]… [--once] [--json | --text]',
  'orch epic context',
  'orch doctor [--json | --text]',
  'orch task import <tracker-url> --key <slug> [--blocker] [--adopt <epic>] [--repo <path>] [--mode <dispatch|watch|auto|manual>] [--delivery <local|local-squash|pushed|pr-open|pr-ready|merged|released|none|pr>] [--independent-review] [--review-plan <path>] [--no-ci] [--json | --text]',
  'orch task add --file <path|-> [--key <slug>] [--repo <path>] [--mode <dispatch|watch|auto|manual>] [--delivery <local|local-squash|pushed|pr-open|pr-ready|merged|released|none|pr>] [--independent-review] [--review-plan <path>] [--no-ci] [--json | --text]',
  'orch task mode <task> <manual|watch|auto> --file <words> [--json | --text]',
  'orch task amend-review <task> --review-plan <path> --file <reason> [--json | --text]',
  'orch task show <task> [--json | --text]',
  'orch task ls [--ready] [--epic <id>] [--json | --text]',
  'orch task log <task> --event <event> [--field <key=value>]… [--file <path|->] [--json | --text]',
  'orch task ack <task> --report <report-id> [--json | --text]',
  'orch task ask <task> --file <path|-> [--json | --text]',
  'orch task answer <task> --by <user|orchestrator> [--question <id>] --file <path|-> [--json | --text]',
  'orch task gate <task> [--local] [--pr <url>] [--json | --text]',
  'orch task settle <task> --result <succeeded|failed|blocked|uncertain> [--unlanded] [--file <path|->] [--dry-run] [--json | --text]',
  'orch task reap <task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>]) [--dry-run] [--json | --text]',
  'orch task follow-up --file <path|-> [--json | --text]',
  'orch task handoff --file <path|-> [--task <task>]… [--harness <harness>] [--mode <plain|dispatch|watch|auto>] [--max <n>] [--track] [--json | --text]',
  'orch agent context',
  'orch agent notes --file <path|-> [--json | --text]',
  'orch agent report --kind <ready-local|pushed|pr-opened|blocked|question|failed|done> --head <sha> --file <path|-> [--pr <url>] [--replaces <url>] [--release <evidence>] [--full-pass] [--json | --text]',
  'orch agent round <name> --target <commit> [--skill <name>] [--harness <harness> --model <id> [--author <agent|family>] [--confirm-same-model-family]] [--json | --text]',
  'orch agent ls [--role <worker|reviewer|council>] [--json | --text]',
  'orch agent watch <name> [--timeout <dur>] [--json | --text]',
  'orch agent result <name> [--report <report-id>] [--json | --text]',
  'orch agent close <name> [--json | --text]',
  'orch agent status <name> [--json | --text]',
  'orch agent screen <name> [--lines <n>]',
  'orch agent send <name> --file <path|-> [--skill <name>] [--clear | --handoff] [--ack <report-id>] [--json | --text]',
  'orch agent compact <name> [--file <path|->] [--json | --text]',
  'orch agent interrupt <name> [--json | --text]',
  'orch agent kill <name> [--json | --text]',
  'orch agent revive <name> [--json | --text]',
  'orch agent models [--harness <harness>] [--json | --text]',
  'orch gh status pr (<pr> | --task <task>) [--repo <owner/name>] [--json | --text]',
  'orch gh status commit <sha> [--repo <owner/name>] [--workflow <file-or-id>] [--json | --text]',
  'orch gh watch pr (<pr> | --task <task>) [--repo <owner/name>] [--until <checks|ready|merged|next-event>] [--interval <sec>] [--timeout <dur>] [--json | --text]',
  'orch gh watch commit <sha> [--repo <owner/name>] [--workflow <file-or-id>] [--interval <sec>] [--timeout <dur>] [--json | --text]',
  'orch agent start worker --task <task> [--skill <name>] [--playbook <name|path>] [--file <path|->] [--harness <harness>] [--model <id>] [--effort <level>] [--resume <session>] [--base <ref>] [--target <branch>] [--delivery <local|local-squash|pushed|pr-open|pr-ready|merged|released|none|pr>] [--name <name>] [--json | --text]',
  'orch task finding <review> --id <id> --outcome <choice> --file <path|-> [--json | --text]',
  'orch agent request-review [--json | --text]',
  'orch agent start reviewer (--task <task> [--file <path|->] | --target <commit> --file <path|-> [--base <ref>]) [--skill <name>] [--harness <harness>] --model <id> [--effort <level>] [--author <agent|family>] [--scope <name>] [--confirm-same-model-family] [--json | --text]',
  'orch agent start council --file <path|-> [--harness <harness>] --model <id> [--effort <level>] [--author <agent|family>] [--confirm-same-model-family] [--target <commit-ish>] [--json | --text]',
] as const;

/** The route words of a usage line: everything after `orch` up to the first argument or flag. */
function route(line: string): readonly string[] {
  const words = line.split(' ').slice(1);
  const end = words.findIndex((word) => /^[-<[(]/.test(word));
  return end === -1 ? words : words.slice(0, end);
}

test('CLI help shows each verb its own usage line', async () => {
  for (const line of usageLines) {
    const out = await run([...route(line), '--help']);
    assert.equal(out.status, 0, `${line}: ${out.stderr}`);
    assert.equal(out.stdout.split('\n')[1], `  ${line}`);
    const flags = (text: string) => [...new Set(text.match(/--[a-z][a-z-]*/g) ?? [])].filter((flag) => flag !== '--help').toSorted();
    assert.deepEqual(flags(/\nFLAGS\n([\s\S]*?)(?:\n\n|$)/.exec(out.stdout)?.[1] ?? ''), flags(line), line);
  }
});

test('CLI help lists exactly the verbs of each noun', async () => {
  const verbs = new Map<string, Set<string>>();
  for (const line of usageLines) {
    const words = route(line);
    for (const [index, word] of words.entries()) {
      const prefix = words.slice(0, index).join(' ');
      verbs.set(prefix, (verbs.get(prefix) ?? new Set()).add(word));
    }
  }
  for (const [noun, expected] of verbs) {
    const out = await run([...noun.split(' ').filter(Boolean), '--help']);
    assert.equal(out.status, 0, out.stderr);
    const listed = /\nCOMMANDS\n([\s\S]*?)(?:\n\n|$)/.exec(out.stdout)?.[1]?.split('\n').flatMap((row) => /^  (\S+)/.exec(row)?.[1] ?? []) ?? [];
    assert.deepEqual(listed.filter((verb) => verb !== '--help').toSorted(), [...expected].toSorted(), noun);
  }
});

test('CLI refuses a flag that belongs to another verb as a usage error', async () => {
  const out = await run(['task', 'add', '--harness', 'pi', '--file', 'x.md']);
  assert.equal(out.status, 2);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /--harness[\s\S]*\nrun: orch task add --help\n$/);
});

test('CLI epic status refuses the retired --ready flag with its help hint', async () => {
  const out = await run(['epic', 'status', '--ready']);
  assert.equal(out.status, 2);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /^No flag registered for --ready[^\n]*\nrun: orch epic status --help\n$/);
});

test('retired forms fail with structured usage errors before dispatch', async () => {
  for (const args of [
    ['agent', 'info', 'self'], ['agent', 'wait', 'w-example'], ['agent', 'new', 'w-example'],
    ['agent', 'send', 'w-example', '--file', 'x', '--new-context'], ['task', 'note', 't1', '--event', 'note'],
    ['epic', 'start', '--name', 'demo', '--mode-file', 'x'],
    ['task', 'handoff', '--file', 'x', '--flags', '--watch'], ['task', 'handoff', '--file', 'x', '--flags-file', 'x'],
    ['epic', 'watch', '--terminal', 'w-a'], ['gh', 'wait', '--pr', '42'], ['gh', 'watch', 'pr', '42', '--until', 'green'],
    ['gh', 'watch', 'pr', '42', '--until', 'any-change'], ['gh', 'watch', 'pr', '42', '--until', 'actions'],
    ['worker', 'start', 'task-1'], ['reviewer', 'findings', 'review-1'], ['consult', 'list'],
    ['agent', 'w-api', 'stop'], ['agent', 'kill', 'info'], ['agent', 'models', 'pi'], ['agent', 'start', 'worker', '--kind', 'pi', '--task', 'task-1'],
    ['epic', 'start', 'demo', '--mode', 'scoped'], ['epic', 'context', 'worker'], ['agent', 'context', 'worker'],
    ['task', 'ack', 'task-1', 'report-1'], ['task', 'log', 'task-1', 'queued'],
    ['session', 'init', '--name', 'demo'], ['session', 'off'], ['session', 'doctor'], ['session', 'status'], ['session', 'watch'],
    ['session', 'context', 'orchestrator'], ['session', 'context', 'agent'], ['epic', 'init', '--name', 'demo'], ['epic', 'off'], ['epic', 'doctor'],
    ['epic', 'start', '--name', 'demo', '--watch'], ['epic', 'start', '--name', 'demo', '--auto'], ['epic', 'start', '--name', 'demo', '--scoped'],
    ['epic', 'status', '--all-sessions'], ['epic', 'watch', '--bead', 'task-1'], ['epic', 'context', 'orchestrator'], ['epic', 'context', 'agent'],
    ['agent', 'list'], ['agent', 'read', 'w-example'], ['agent', 'stop', 'w-example'], ['agent', 'send', 'w-example', '--file', 'x', '--fresh'],
    ['task', 'ready'], ['task', 'ready', '--epic', 'epic-1'], ['task', 'handoff', '--file', 'x', '--watch'], ['task', 'handoff', '--file', 'x', '--auto'],
    ['gh', 'status', '--pr', '42'], ['gh', 'watch', '--pr', '42'], ['gh', 'status', '--task', 'task-1'], ['gh', 'watch', '--commit', 'abc1234'],
    ['gh', 'status', 'pr', '42', '--until', 'ready'], ['gh', 'watch', 'commit', 'abc1234', '--until', 'checks'], ['gh', 'status', 'pr', '42', '--workflow', 'ship.yml'],
  ]) {
    const out = await run([...args, '--json']);
    assert.equal(out.status, 2, args.join(' '));
    assert.equal(out.stdout, '');
    const { error } = JSON.parse(out.stderr);
    assert.equal(error.code, 'usage');
    assert.match(error.next, /--help$/);
  }
});

test('every structured route offers both formats and raw protocols reject both', async () => {
  const raw = new Set(['agent context', 'epic context', 'agent screen', 'mode resume', 'inbox wait']);
  for (const line of usageLines) {
    const args = route(line);
    const structured = !raw.has(args.join(' '));
    for (const flag of ['--text','--json']) {
      assert.equal(line.includes(flag), structured, line);
      if (!structured) {
        const out = await run([...args, flag]);
        assert.equal(out.status, 2, line);
        assert.match(out.stderr, /No flag registered/, line);
      }
    }
    if (structured) {
      const out = await run([...args, '--json', '--text']);
      assert.equal(out.status, 2, line);
      assert.equal(out.stdout, '');
      assert.equal(JSON.parse(out.stderr).error.code, 'usage');
    }
  }
  for (const flag of ['--text','--json']) {
    const out = spawnSync(process.execPath, [fileURLToPath(cli), '--skill', flag], { env: { PATH: '' }, encoding: 'utf8' });
    assert.equal(out.status, 2);
    assert.equal(out.stdout, '');
  }
});

test('agent defaults and overrides cover both results and errors without a TTY', async () => {
  const call = (args: string[], env: NodeJS.ProcessEnv = {}) => runInProcess(['config','show',...args],
    { cwd: process.cwd(), env: { HOME: '/nonexistent/orch-cli-home', PATH: '', ...env } });
  const human = await call([]);
  assert.match(human.stdout, /^# No config/);
  const machine = await call(['--json']);
  assert.deepEqual(JSON.parse(machine.stdout), {});
  assert.deepEqual(await call([], { HC_TERMINAL_ID: 't1', CI: '1' }), human);
  for (const key of ['CODEX_TOOL_CALL_ID', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'PI_SESSION_ID',
    'COPILOT_AGENT_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID']) {
    const env = { [key]: 'sample' };
    assert.deepEqual(await call([], env), machine, key);
    assert.deepEqual(await call(['--text'], env), human, key);
    assert.equal(JSON.parse((await call(['--bad'], env)).stderr).error.code, 'usage');
    assert.deepEqual(await call(['--text', '--bad'], env), await call(['--bad']));
  }
});
