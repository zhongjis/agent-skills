import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolFake, ToolResult } from '../../src/exec.ts';
import type { Snapshot } from './agent.ts';

// Both tiers share the terminals.json state, agent.log call log and AGENT_* switches.

type Terminal = Omit<Snapshot, 'parent'> & { parent?: string | null; delivered?: boolean; gets?: number; exit_code?: number; entered?: number; reads?: number };

const ok = (stdout = ''): ToolResult => ({ code: 0, stdout, stderr: '' });
const fail = (message: string, code = 1): ToolResult => ({ code, stdout: '', stderr: `${message}\n` });
const print = (value: unknown) => ok(`${JSON.stringify(value)}\n`);
const launchedAgents = ['pi', 'claude', 'agy', 'copilot', 'codex', 'grok'] as const;

// Copilot 1.0.120's first-launch folder-trust dialog, captured live (`copilot -i hello` in an untrusted folder via
// `hc run --bg`, then `hc read`); it reports idle at turn 0. After the trust key the fake stays idle with the dialog
// visible past the next poll and its re-check, so the answered-once guard is exercised.
const copilotFaults = ['copilot-trust', 'copilot-trust-other', 'copilot-remember', 'copilot-hook', 'copilot-plugin', 'copilot-tool',
  'copilot-read-fail', 'copilot-blocked-turn', 'copilot-vanish', 'copilot-no-turn', 'copilot-turn-text', 'copilot-keys-fail',
  'copilot-turn-flip', 'copilot-clear-start', 'copilot-prose'];
export const trustProse = 'Startup note: Confirm folder trust is disabled for this workspace.';
const captured = readFileSync(new URL('./copilot-trust-screen.txt', import.meta.url), 'utf8');
/** The live capture for `path`; other variants change one detail. `no-outer`, `no-inner` and `unframed` drop framing; `shifted*` move one edge a column. */
export function copilotTrustScreen(path: string, fault = 'copilot-trust'): string {
  let rows = captured.trimEnd().split('\n');
  const heading = rows.findIndex((row) => row.startsWith('│ Confirm folder trust'));
  const width = Bun.stringWidth(rows[heading] ?? '');
  const pad = (text: string, room: number) => `${text}${' '.repeat(room - Bun.stringWidth(text))}`;
  const row = (text: string) => `│ ${pad(text, width - 4)} │`;
  // The path field keeps the live frame width for any path, measured in display columns.
  rows[heading + 3] = `│ │ ${pad(fault === 'copilot-trust-other' ? `${path}-foreign` : path, width - 8)} │ │`;
  const question = rows.findIndex((r) => r.startsWith('│ Do you trust the files'));
  const notice = { 'copilot-hook': 'This folder defines startup hooks that run when you trust it.', 'copilot-plugin': 'Trusting this folder installs the plugins its settings enable.' }[fault];
  if (notice) rows.splice(question, 0, row(notice), row(''));
  if (fault === 'copilot-remember') rows = rows.map((r) => r.replace('│ ❯ 1. Yes', '│   1. Yes').replace('│   2. Yes, and remember', '│ ❯ 2. Yes, and remember'));
  if (fault === 'copilot-tool') rows.push('Allow tool: shell(git push)?', '❯ 1. Yes', '  2. No');
  // Blank the frame rows in place, so only the frame check can reject these.
  if (fault === 'no-outer') rows[heading - 1] = '';
  if (fault === 'no-inner') rows.splice(heading + 2, 3, row(''), rows[heading + 3] ?? '', row(''));
  if (fault === 'shifted') rows[question] = rows[question]?.replace(/ │$/, '  │') ?? '';
  if (fault === 'shifted-separator') rows[heading + 1] = rows[heading + 1]?.replace('─ │', '── │') ?? '';
  if (fault === 'unframed') rows = [...rows.slice(0, heading - 1), ...rows.slice(heading, -1).map((r) => r.replace(/^[│\s]+|[│\s]+$/gu, '')).filter((r) => !/^[─╭╮╰╯\s]*$/u.test(r))];
  return `${rows.join('\n')}\n`;
}

export const agentPrograms = ['hc', ...launchedAgents, 'agent-browser', 'ss', 'docker', 'lsof', 'pgrep', 'herdr-app'] as const;

export function agentTools(dir: string): ReadonlyMap<string, ToolFake> {
  const file = join(dir, 'terminals.json');
  const logged = (program: string, body: (args: readonly string[], env: NodeJS.ProcessEnv) => ToolResult): [string, ToolFake] =>
    [program, (args, { env }) => {
      appendFileSync(join(dir, 'agent.log'), `${JSON.stringify([program, ...args])}\n`);
      return body(args, env);
    }];
  const tools: [string, ToolFake][] = [
    logged('herdr-app', () => ok('{"spaces":[]}\n')),
    logged('agent-browser', (_args, env) => {
      appendFileSync(join(dir, 'agent.log'), `${JSON.stringify(['namespace', env['AGENT_BROWSER_NAMESPACE']])}\n`);
      return ok();
    }),
    logged('docker', (args, env) => {
      const root = env['AGENT_COMPOSE'];
      const [cmd, target] = args;
      if (root && cmd === 'ps' && target === '-a') return ok(`mine\t${root}/app\nforeign\t${root}-other\n`);
      if (root && args.includes('--filter')) return ok(`${cmd}-${args.at(-1)?.split('=').at(-1)}\n`);
      return ok();
    }),
    logged('ss', (_args, env) => ok(`${env['AGENT_LISTENER'] ?? ''}\n`)),
    logged('lsof', (args, env) => args.includes('-iTCP')
      ? ok(`${[...(env['AGENT_LISTENER'] ?? '').matchAll(/pid=(\d+)/g)].map((match) => match[1]).join('\n')}\n`) : ok()),
    logged('pgrep', (args, env) => {
      if (env['AGENT_PGREP_AGY'] === 'error') return fail('cannot inspect processes', 2);
      return env['AGENT_PGREP_AGY'] === '1' && args.includes('agy') ? ok('4242\n') : { code: 1, stdout: '', stderr: '' };
    }),
    ...launchedAgents.map((program) => logged(program, ([cmd]) =>
      program === 'pi' && cmd === '--list-models' ? ok('provider model context\nopenai gpt-6 16K\nanthropic claude-x 16K\n') : ok())),
    logged('hc', (args, env) => hc(file, args, env)),
  ];
  return new Map(tools);
}

function hc(file: string, args: readonly string[], env: NodeJS.ProcessEnv): ToolResult {
  const [cmd, target, ...rest] = args;
  const val = (arg: string) => args[args.indexOf(arg) + 1] ?? '';
  const state: Terminal[] = JSON.parse(readFileSync(file, 'utf8'));
  const save = () => { writeFileSync(`${file}.tmp`, JSON.stringify(state)); renameSync(`${file}.tmp`, file); };
  const term = state.find((t) => t.address === target) ?? state.find((t) => t.name === target && t.state === 'live') ?? state.find((t) => t.name === target);
  const fault = env['AGENT_FAULT'];
  const context = env['AGENT_CONTEXT'];
  switch (cmd) {
    case 'events': return ok(); // Empty event stream ending at EOF.
    case 'ls': {
      const pair = args.includes('--label') ? val('--label') : undefined;
      // Real hc 0.1.23 ls: filters on labels but omits labels, argv, the status object and exit_code; hc get has them.
      return print({ terminals: state.filter((t) => !pair || Object.entries(t.labels).some(([k, v]) => `${k}=${v}` === pair))
        .map(({ address, name, cwd, parent, state: life, status, turn }) => ({ address, name, cwd, parent, state: life, status: status.state, turn })) });
    }
    case 'get': {
      if (!term) return fail('no such terminal', 3);
      if (fault === 'vanish' && term.delivered) return fail('vanished', 3);
      if (term.entered !== undefined && !term.turn) {
        if (++term.entered >= 3) { term.turn = 1; term.status.state = 'working'; }
        save();
      }
      if (fault === 'start-turn' && term.address.startsWith('new-') && !term.turn) {
        term.gets = (term.gets ?? 0) + 1;
        if (term.gets >= 2) term.turn = 1;
        save();
      }
      if (fault === 'copilot-clear-start' && (term.reads ?? 0) >= 2 && !term.turn) { term.turn = 1; term.status.state = 'working'; save(); }
      if (fault === 'copilot-turn-flip') { term.gets = (term.gets ?? 0) + 1; save(); }
      if (fault === 'copilot-no-turn' || fault === 'copilot-turn-text' || (fault === 'copilot-turn-flip' && (term.gets ?? 0) > 1)) return print({ ...term, turn: fault === 'copilot-no-turn' ? undefined : String(term.turn) });
      return print(term);
    }
    case 'run': {
      if (fault === 'before-launch') return fail('launch failed before effect');
      if (state.some((t) => t.state === 'live' && t.name === val('--name'))) return fail('name_taken');
      const labels = Object.fromEntries(args.flatMap((v, i) => v === '--label' ? [(args[i + 1] ?? '').split(/=(.*)/s).slice(0, 2)] : []));
      const address = `new-${randomUUID()}`;
      const blocked = ['trust', 'other-trust', 'hook', 'blocked', 'copilot-blocked-turn'].includes(fault ?? '');
      const t: Terminal = {
        address, name: val('--name'), cwd: val('--cwd'), parent: args.includes('--parent') ? val('--parent') : null, labels,
        state: ['finished-launch', 'missing-program'].includes(fault ?? '') ? 'finished' : 'live',
        ...(fault === 'missing-program' ? { exit_code: 127 } : fault === 'finished-launch' ? { exit_code: 1 } : {}),
        argv: args.slice(args.indexOf('--') + 1), turn: fault !== 'copilot-blocked-turn' && ['start-turn', 'idle', 'idle-blank', ...copilotFaults, ...['trust', 'other-trust', 'hook', 'blocked']].includes(fault ?? '') ? 0 : 1,
        status: { state: blocked ? 'blocked' : ['idle', 'idle-blank', 'start-turn', ...copilotFaults].includes(fault ?? '') ? 'idle' : 'working' }, screen: '',
      };
      state.push(t); save();
      return fault === 'after-launch' ? fail('lost launch response') : print({ address });
    }
    case 'send': {
      if (!term || fault === 'send-gone') return fail('gone', 3);
      term.delivered = true;
      if (fault !== 'stuck' && !copilotFaults.includes(fault ?? '')) { term.turn++; term.status.state = 'working'; }
      save();
      return fault === 'after-send' ? fail('lost send response') : ok();
    }
    case 'keys': {
      if (!term || fault === 'keys-fail') return fail('invalid_params');
      const typed = rest.slice(0, -1).map((key) => key === 'space' ? ' ' : key.startsWith('shift+') ? key.slice(6).toUpperCase() : key).join('');
      if (context && typed.startsWith('/compact')) term.screen = context === 'compact-stuck' ? 'Compacting context...' : 'Compacted 8 messages\nctx: 30%';
      else if (context && typed === '/new') {
        if (context === 'pi-exit') term.state = 'finished';
        else if (context === 'claude') term.screen = 'Conversation cleared';
        else term.screen = 'New session started\nctx: 2%';
      } else if (context && typed.startsWith('/handoff ')) {
        term.screen = context === 'claude' ? 'Handoff document written to `/tmp/fixture-handoff.md`' : `Handoff ready. Press Enter to start.\n${typed.slice('/handoff '.length)}`;
      } else if (copilotFaults.includes(fault ?? '')) {
        term.entered = 0;
        if (fault === 'copilot-keys-fail') { save(); return fail('lost keys response'); }
      }
      else { term.status.state = 'working'; term.turn++; }
      save();
      return context === 'lost-enter' && rest.length === 1 ? fail('lost context submit response') : ok();
    }
    case 'read': {
      if (context) return ok(`${term?.screen ?? ''}\n`);
      // Reading a trust prompt requires the terminal's cwd.
      if (!term) return fail(`TypeError: cannot read cwd of unknown terminal ${target}`);
      if (fault === 'idle-blank') return ok('❯ \n');
      if (fault === 'copilot-read-fail') return fail('read failed');
      if (fault === 'copilot-prose') return ok(`${trustProse}\n❯ \n`);
      if (fault === 'copilot-vanish' || fault === 'copilot-clear-start') { term.reads = (term.reads ?? 0) + 1; save(); if (term.reads > 1) return ok('❯ \n'); }
      if (copilotFaults.includes(fault ?? '')) return ok(copilotTrustScreen(term.cwd, fault));
      return ok(`${[fault === 'hook' ? 'Trust startup hooks?' : 'Do you trust this folder?', fault === 'other-trust' ? `${term.cwd}-foreign` : term.cwd, '❯ 1. Yes, I trust this folder'].join('\n')}\n`);
    }
    case 'label': {
      if (!term) return fail('gone', 3);
      const [key = '', value = ''] = (rest[0] ?? '').split(/=(.*)/s);
      term.labels[key] = value; save();
      return ok();
    }
    case 'rm': {
      if (!term) return fail('gone', 3);
      if (fault === 'rm-fail' || term.state === 'live') return fail('rm failed');
      state.splice(state.indexOf(term), 1); save();
      return ok();
    }
    case 'interrupt': {
      if (!term) return fail('gone', 3);
      term.status.state = 'idle'; save();
      return ok();
    }
    case 'kill': {
      if (!term) return fail('gone', 3);
      if (fault !== 'kill-ignored') term.state = 'finished';
      save();
      return ok();
    }
    default: return fail(`unexpected hc ${args.join(',')}`);
  }
}
