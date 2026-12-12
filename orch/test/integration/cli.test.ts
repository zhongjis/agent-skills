import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { buildCommand, buildRouteMap } from '@stricli/core';
import type { Command, CommandContext } from '@stricli/core';
import { runOrch } from '../../src/app.ts';
import { normalizeArgv } from '../../src/cli.ts';
import { CommandError } from '../../src/exec.ts';
import { readTextFlag, stringFlag, textFlags } from '../../src/flags.ts';
import { runInProcess } from '../fixtures/orch-driver.ts';
import { commandTimeout } from '../fixtures/timeout.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

// These two entrypoint shortcuts are not Stricli routes.
function runEntrypoint(args: readonly string[]) {
  const out = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { PATH: '' }, timeout: commandTimeout,
  });
  if (out.error) throw out.error;
  return out;
}

function run(args: readonly string[]) {
  return runInProcess(args, { cwd: process.cwd(), env: { PATH: '', HOME: '/nonexistent/orch-cli-home' } });
}

function streams() {
  let stdout = '', stderr = '';
  return {
    stdout: { write: (text: string) => { stdout += text; } },
    stderr: { write: (text: string) => { stderr += text; } },
    read: () => ({ stdout, stderr }),
  };
}

function withRoute(noun: string, verb: string, command: Command<CommandContext>) {
  return buildRouteMap({ docs: { brief: 'Probe the command surface.' }, routes: {
    [noun]: buildRouteMap({ docs: { brief: 'Probe noun.' }, routes: { [verb]: command } }),
  } });
}

test('CLI without arguments sends root help to stderr as a usage error', () => {
  const out = runEntrypoint([]);
  assert.equal(out.status, 2);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /^USAGE\n[\s\S]*\nCOMMANDS\n/);
});

test('CLI root help lists consult and consult help lists its lifecycle verbs', async () => {
  assert.match((await run(['--help'])).stdout, /\bconsult\b/);
  const out = await run(['consult', '--help']);
  assert.equal(out.status, 0);
  for (const verb of ['start', 'wait', 'ask', 'list', 'close']) assert.match(out.stdout, new RegExp(`\\b${verb}\\b`));
});

test('CLI unknown noun points to the root help', async () => {
  const out = await run(['nope']);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /^No command registered for `nope`[^\n]*\nrun: orch --help\n$/);
});

test('CLI unknown PR verb points to the PR route help', async () => {
  const out = await run(['pr', 'nope']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'No command registered for `nope`\nrun: orch pr --help\n');
});

test('CLI rejects unregistered PR wait flags and points to the command help', async () => {
  const out = await run(['pr', 'wait', '17', '--bogus']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'No flag registered for --bogus\nrun: orch pr wait --help\n');
});

test('CLI missing PR wait argument points to the command help', async () => {
  const out = await run(['pr', 'wait']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'Expected argument for pr-or-task\nrun: orch pr wait --help\n');
});

test('CLI PR wait help includes a generated usage line and flag briefs', async () => {
  const out = await run(['pr', 'wait', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^USAGE\n  orch pr wait <pr-or-task> [^\n]*\n/);
  assert.match(out.stdout, /\nFLAGS\n[\s\S]*--repo\]\s+\S[^\n]*\n/);
});

test('CLI agent stop help keeps the public subject-first syntax', async () => {
  const out = await run(['agent', 'w-x', 'stop', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^USAGE\n  orch agent <name> stop \[--json\]\n/);
});

test('CLI agent routing swaps subject and verb without changing the remainder', () => {
  assert.deepEqual(normalizeArgv(['agent', 'w-x', 'stop', '--help']), ['agent', 'stop', 'w-x', '--help']);
  assert.deepEqual(normalizeArgv(['agent', 'models', 'pi']), ['agent', 'models', 'pi']);
  assert.deepEqual(normalizeArgv(['agent', 'w-x', '--help']), ['agent', 'w-x', '--help']);
});

test('CLI --skill prints the embedded guide', () => {
  const out = runEntrypoint(['--skill']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^# orch: /);
});

test('CLI prints bare command errors and preserves their exit codes', async () => {
  const status = 13;
  const command = buildCommand({ parameters: {}, docs: { brief: 'Report a stale claim.' }, func() {
    throw new CommandError('claim changed', status);
  } });
  const io = streams();
  assert.equal(await runOrch(['claim', 'check'], io, withRoute('claim', 'check', command)), status);
  assert.deepEqual(io.read(), { stdout: '', stderr: 'error=race message="claim changed"\n' });
});

test('CLI error envelope names a stable code, message, next command and retry safety', async () => {
  const cases = [
    [new CommandError('2 of max 2 working: w-a r-b', 4, '', { error: 'no_slot', next: 'orch session watch' }), 4,
      'error=no_slot message="2 of max 2 working: w-a r-b" next="orch session watch"\n',
      { code: 'no_slot', exit: 4, message: '2 of max 2 working: w-a r-b', next: 'orch session watch', retry: true }],
    [new CommandError('uncertain: stop_unknown: w-a is still live', 3, '', { error: 'uncertain', next: 'orch agent w-a info' }), 3,
      'error=uncertain message="stop_unknown: w-a is still live" next="orch agent w-a info" retry=false\n',
      { code: 'uncertain', exit: 3, message: 'stop_unknown: w-a is still live', next: 'orch agent w-a info', retry: false }],
    [new CommandError('role_denied: a worker or reviewer terminal cannot run this command'), 1,
      'error=role_denied message="a worker or reviewer terminal cannot run this command"\n',
      { code: 'role_denied', exit: 1, message: 'a worker or reviewer terminal cannot run this command', next: null, retry: false }],
    [new CommandError('bad "value"', 2), 2,
      'error=usage message="bad \\"value\\"" next="orch claim check --help"\n',
      { code: 'usage', exit: 2, message: 'bad "value"', next: 'orch claim check --help', retry: false }],
  ] as const;
  for (const [error, status, text, json] of cases) {
    const command = buildCommand({ parameters: { flags: { json: { kind: 'boolean', default: false, brief: 'JSON.' } } }, docs: { brief: 'Fail.' }, func() {
      throw error;
    } });
    const io = streams();
    assert.equal(await runOrch(['claim', 'check'], io, withRoute('claim', 'check', command)), status);
    assert.deepEqual(io.read(), { stdout: '', stderr: text });
    const jsonIo = streams();
    assert.equal(await runOrch(['claim', 'check', '--json'], jsonIo, withRoute('claim', 'check', command)), status);
    const output = jsonIo.read();
    assert.equal(output.stdout, '');
    assert.deepEqual(JSON.parse(output.stderr), { error: json });
  }
});

for (const [noun, verb, flag] of [['session', 'init', 'mode'], ['task', 'handoff', 'flags']] as const) {
  test(`CLI passes dash-prefixed --${flag} values through the Stricli scanner intact`, async () => {
    const value = '--max 3 --watch';
    const io = streams();
    const command = buildCommand<{ readonly mode?: string; readonly flags?: string }, readonly [string]>({
      parameters: {
        positional: { kind: 'tuple', parameters: [{ placeholder: 'slug', brief: 'Subject.', parse: String }] },
        flags: { mode: stringFlag('Session mode.'), flags: stringFlag('Handoff flags.') },
      },
      docs: { brief: 'Echo a mode value.' },
      func(flags, slug) {
        this.process.stdout.write(JSON.stringify([slug, flags[flag]]));
      },
    });
    const argv = normalizeArgv([noun, verb, 'example', `--${flag}`, value]);
    assert.equal(await runOrch(argv, io, withRoute(noun, verb, command)), 0);
    assert.equal(io.read().stdout, JSON.stringify(['example', value]));
  });
}

test('Stricli accepts kebab-case and repeated flags in one command', async () => {
  const io = streams();
  const command = buildCommand({
    parameters: { flags: {
      newContext: { kind: 'boolean', default: false, brief: 'Start a fresh context.' },
      task: { kind: 'parsed', variadic: true, default: [], brief: 'Task to include.', parse: String },
    } },
    docs: { brief: 'Collect tasks from repeated inputs.' },
    func(flags: { readonly newContext: boolean; readonly task: readonly string[] }) {
      this.process.stdout.write(JSON.stringify(flags));
    },
  });
  const routes = withRoute('batch', 'build', command);
  assert.equal(await runOrch(['batch', 'build', '--task', 'first', '--new-context', '--task', 'last'], io, routes), 0);
  assert.deepEqual(JSON.parse(io.read().stdout), { newContext: true, task: ['first', 'last'] });
});

test('CLI short help still works after an otherwise invalid command flag', async () => {
  const out = await run(['pr', 'wait', '--bogus', '-h']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^USAGE\n  orch pr wait /);
});

test('Stricli inline and file flag twins are mutually exclusive', async () => {
  const io = streams();
  const pair = textFlags('note', 'Short note.');
  const command = buildCommand({
    parameters: { flags: { note: pair.inline, noteFile: pair.file } },
    docs: { brief: 'Read a note.' },
    async func({ note, noteFile }: { readonly note?: string; readonly noteFile?: string }) {
      await readTextFlag('note', note, noteFile);
    },
  });
  assert.equal(await runOrch(['note', 'add', '--note-file', '-', '--note', 'hello'], io, withRoute('note', 'add', command)), 2);
  assert.equal(io.read().stderr, 'error=usage message="give --note or --note-file, not both" next="orch note add --help"\n');
});

test('CLI reviewer help lists each verb with a brief', async () => {
  const out = await run(['reviewer', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^USAGE\n[\s\S]*\nCOMMANDS\n/);
  for (const verb of ['start', 'round', 'findings', 'close']) {
    assert.match(out.stdout, new RegExp(`^  ${verb}[ \\t]+\\S[^\\n]*$`, 'm'));
  }
});

test('CLI rejects an unknown reviewer round flag and points to the command help', async () => {
  const out = await run(['reviewer', 'round', 'review-1', '--target', 'HEAD', '--bogus']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'No flag registered for --bogus\nrun: orch reviewer round --help\n');
});

test('CLI reviewer start rejects repeated --not', async () => {
  const out = await run(['reviewer', 'start', '--task', 'task-1', '--not', 'claude', '--not', 'gpt']);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /^Too many arguments for --not[^\n]*\nrun: orch reviewer start --help\n$/);
});

for (const [verb, args, flag] of [
  ['start', ['--task', 'task-1'], 'visual'],
  ['round', ['review-1', '--target', 'HEAD'], 'repin'],
] as const) {
  test(`CLI reviewer ${verb} rejects repeated --${flag}`, async () => {
    const out = await run(['reviewer', verb, ...args, `--${flag}`, `--${flag}`]);
    assert.equal(out.status, 2);
    assert.match(out.stderr, new RegExp(`^Too many arguments for --${flag}[^\\n]*\\nrun: orch reviewer ${verb} --help\\n$`));
  });
}

test('CLI task help lists every verb with a brief', async () => {
  const out = await run(['task', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\nCOMMANDS\n/);
  for (const verb of ['import', 'add', 'show', 'ready', 'note', 'ack', 'ask', 'answer', 'settle', 'follow-up', 'handoff']) {
    assert.match(out.stdout, new RegExp(`^  ${verb}\\s+\\S[^\\n]*$`, 'm'));
  }
});

test('CLI rejects an unknown task flag and points to the command help', async () => {
  const out = await run(['task', 'show', 'task-1', '--bogus']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'No flag registered for --bogus\nrun: orch task show --help\n');
});

test('CLI session help lists each verb with a brief', async () => {
  const out = await run(['session', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^USAGE\n[\s\S]*\nCOMMANDS\n/);
  for (const verb of ['init', 'off', 'status', 'watch', 'context', 'doctor']) {
    assert.match(out.stdout, new RegExp(`^  ${verb}\\s+\\S[^\\n]*$`, 'm'));
  }
});

test('CLI points a watch flag missing its value to the session watch help', async () => {
  const out = await run(['session', 'watch', '--after']);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /^[^\n]*--after[^\n]*\nrun: orch session watch --help\n$/);
});

test('CLI worker help lists all three verbs with briefs', async () => {
  const out = await run(['worker', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\nCOMMANDS\n/);
  for (const verb of ['start', 'report', 'reap']) {
    assert.match(out.stdout, new RegExp(`^  ${verb}\\s+\\S[^\\n]*$`, 'm'));
  }
});

test('CLI rejects an unknown worker flag and points to the command help', async () => {
  const out = await run(['worker', 'start', '--bogus']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'No flag registered for --bogus\nrun: orch worker start --help\n');
});

test('CLI worker start rejects repeated --kind', async () => {
  const out = await run(['worker', 'start', 'task-1', '--kind', 'pi', '--kind', 'claude']);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /^Too many arguments for --kind[^\n]*\nrun: orch worker start --help\n$/);
});

test('CLI worker start requires a task before dispatching', async () => {
  const out = await run(['worker', 'start']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'Expected argument for task\nrun: orch worker start --help\n');
});

test('CLI worker reap rejects repeated --keep-agent', async () => {
  const out = await run(['worker', 'reap', 'task-1', '--keep-agent', '--keep-agent']);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /^Too many arguments for --keep-agent[^\n]*\nrun: orch worker reap --help\n$/);
});

test('CLI worker reap treats an explicit zero keep-remote as a request to keep the remote', async () => {
  const out = await run(['worker', 'reap', 'task-1', '--full', 'w-task', '--keep-remote=0', '--ported', 'other-checkout']);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /^error=usage message="usage: orch worker reap <task>[^\n]*next="orch worker reap --help"\n$/);
});

test('CLI agent help lists each verb with a brief', async () => {
  const out = await run(['agent', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /\nCOMMANDS\n/);
  for (const verb of ['info', 'read', 'steer', 'compact', 'new', 'interrupt', 'stop', 'revive', 'models']) {
    assert.match(out.stdout, new RegExp(`^  ${verb}\\s+\\S[^\\n]*$`, 'm'));
  }
});

test('CLI rejects an unknown agent read flag and points to the command help', async () => {
  const out = await run(['agent', 'w-x', 'read', '--bogus']);
  assert.equal(out.status, 2);
  assert.equal(out.stderr, 'No flag registered for --bogus\nrun: orch agent read --help\n');
});

test('CLI agent read rejects repeated --lines', async () => {
  const out = await run(['agent', 'w-x', 'read', '--lines', '20', '--lines', '30']);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /^Too many arguments for --lines[^\n]*\nrun: orch agent read --help\n$/);
});

test('every command the skill guide names resolves to a route', async () => {
  const guide = await Bun.file(fileURLToPath(new URL('../../src/skill.md', import.meta.url))).text();
  const commands = new Set([...guide.matchAll(/orch (session|task|worker|reviewer|consult|agent|pr)(?: <name>| self)? ([a-z][a-z-]*)/g)]
    .map(([, noun, verb]) => `${noun} ${verb}`));
  assert.ok(commands.size > 0, 'skill.md names no commands');
  const sink = { write: () => true };
  for (const command of commands) {
    const code = await runOrch([...command.split(' '), '--help'], { stdout: sink, stderr: sink });
    assert.equal(code, 0, `orch ${command} --help`);
  }
});
