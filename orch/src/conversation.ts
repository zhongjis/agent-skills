import { acquireLocks } from './lock.ts';
import { type ChildProcess } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CommandError, executable, sha256, stateDir, exit, lockScope } from './exec.ts';
import { callerTerminal, hc, isTerminalId, type TerminalId } from './hc.ts';
import { type Permission, isTaskMode, modeOf } from './flags.ts';

export type Settings = { mode: Permission; track: boolean; max?: string };
type Binding = { terminal: TerminalId | null; settings: Settings | null };
const current = new AsyncLocalStorage<{ owner: TerminalId; terminal: TerminalId; creating: boolean }>();
export const currentOwner = () => current.getStore()?.owner;
export const callerId = () => currentOwner() ?? process.env['HC_TERMINAL_ID'];
export const isConversation = (id: string) => /^conv-[a-f0-9]{64}$/.test(id);
export function addressOf(owner: TerminalId): TerminalId {
  const binding = current.getStore();
  if (!isConversation(owner)) return owner;
  if (binding?.owner !== owner) throw new CommandError('conversation has no verified terminal', 1, '', { error: 'unbound_owner' });
  return binding.terminal;
}

const sources = {
  codex: 'CODEX_THREAD_ID',
  claude: 'CLAUDE_CODE_SESSION_ID',
  pi: 'PI_SESSION_ID',
  grok: 'GROK_SESSION_ID',
  agy: 'ANTIGRAVITY_CONVERSATION_ID',
  copilot: 'COPILOT_AGENT_SESSION_ID',
};

// Presentation hint only. Identity and authorization still require their own checks.
export function agentCaller(): boolean {
  return !!process.env['CODEX_TOOL_CALL_ID'] || Object.values(sources).some(key => !!process.env[key]);
}

export function identity() {
  const present = Object.entries(sources).filter(([, key]) => process.env[key]);
  if (present.length > 1) throw new CommandError('multiple harness session IDs; isolate the caller', 1, '', { error: 'identity_ambiguous' });
  const [entry] = present;
  if (!entry) return;
  const [harness, key] = entry;
  const id = process.env[key]!;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/.test(id)) throw new CommandError('invalid harness session ID', 1, '', { error: 'identity_invalid' });
  return ('conv-' + sha256(harness + ':' + id)) as TerminalId;
}

function path(owner: TerminalId) {
  if (!isConversation(owner)) throw new CommandError('conversation identity required', 1, '', { error: 'identity_required' });
  return join(stateDir(), 'conversations', owner + '.json');
}

export async function bindingOf(owner: TerminalId): Promise<Binding | undefined> {
  if (!isConversation(owner)) return;
  let raw: string;
  try { raw = await readFile(path(owner), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  const invalid = () => new CommandError('invalid conversation record', 1, '', { error: 'invalid_conversation' });
  if (!value || typeof value !== 'object' || !('terminal' in value) || !('settings' in value)) throw invalid();
  const { terminal, settings } = value;
  if (terminal !== null && !isTerminalId(terminal)) throw invalid();
  if (settings === null) return { terminal, settings };
  if (!settings || typeof settings !== 'object' || !('mode' in settings) || !('track' in settings)) throw invalid();
  const mode = settings.mode === 'dispatch' ? 'manual' : settings.mode;
  const max = 'max' in settings ? settings.max : undefined;
  if (!isTaskMode(mode) || typeof settings.track !== 'boolean' || (max !== undefined && typeof max !== 'string')) throw invalid();
  const saved = { mode, track: settings.track, ...(max !== undefined && { max }) };
  modeOf(saved);
  return { terminal, settings: saved };
}

export async function saveBinding(owner: TerminalId, binding: Binding) {
  const file = path(owner), tmp = file + '.' + crypto.randomUUID();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, JSON.stringify(binding), { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
}

export async function checkBinding() {
  const active = current.getStore();
  if (!active) return;
  const { terminal, owner } = active;
  const caller = await callerTerminal(terminal);
  const binding = await bindingOf(owner);
  if (caller.isWorker || identity() !== owner || (binding ? binding.terminal !== terminal : !active.creating)) {
    throw new CommandError('conversation binding changed; check the active terminal', 1, '', { error: 'binding_changed' });
  }
}

async function stillHosted(previous: TerminalId, owner: TerminalId) {
  try {
    const { snapshot, labels } = await callerTerminal(previous);
    if (snapshot['state'] === 'finished') return false;
    const route = labels['orch-owner'];
    return !isTerminalId(route) || !isConversation(route) || route === owner;
  } catch (error) {
    if (error instanceof CommandError && error.code === 3 && /not_found|no terminal|unknown terminal|no such terminal/.test(error.message)) return false;
    throw error;
  }
}

// Resolve once per invocation. Never change the terminal ID inherited by subprocesses.
export async function inConversation<T>(args: readonly string[], run: () => Promise<T>): Promise<T> {
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal) || !['mode','agent','epic','task'].includes(args[0] ?? '')
    || args.includes('--help') || args.includes('-h') || args[1] === 'models' || process.env['T3_MCP_URL'] || !executable('hc')) return run();
  if (args[0] === 'agent' && args[1] === 'status' && args[2] === 'self') return run();
  const caller = await callerTerminal(terminal);
  if (caller.isWorker) return run();
  const owner = identity();
  const route = caller.labels['orch-owner'];
  const resume = args[0] === 'mode' && args[1] === 'resume';
  const enabling = args[0] === 'mode' && args[1] === 'on';
  if (!owner) {
    if (route) throw new CommandError('bound terminal needs a harness conversation ID', 1, '', { error: 'identity_missing' });
    return run();
  }
  if (route && route !== owner && !resume) {
    throw new CommandError('terminal is serving another conversation; resume this conversation first', 1, '', { error: 'identity_mismatch' });
  }
  const previous = resume && isTerminalId(route) && isConversation(route) && route !== owner ? route : undefined;
  const existing = await bindingOf(owner);
  if (!existing && route === owner) throw new CommandError('restore the missing conversation record before continuing', 1, '', { error: 'binding_missing' });
  if (!existing && !previous) return enabling ? current.run({ terminal, owner, creating: true }, run) : run();
  await withLocks({ session: owner, ...(previous ? { transferFrom: previous } : {}) }, async () => {
    const record = await bindingOf(owner);
    if (!!record !== !!existing) throw new CommandError('conversation binding changed; retry', 1, '', { error: 'binding_changed' });
    if (record?.terminal === terminal && route === owner) return;
    if (record?.terminal && record.terminal !== terminal && await stillHosted(record.terminal, owner)) {
      throw new CommandError(`conversation already bound to ${record.terminal}`, 1, '', { error: 'conversation_in_use' });
    }
    const fresh = await callerTerminal(terminal);
    if (fresh.isWorker || fresh.labels['orch-owner'] !== route) throw new CommandError('caller identity changed', 1, '', { error: 'caller_changed' });
    // A harness switch releases the old route without disabling its settings.
    if (previous) {
      const old = await bindingOf(previous);
      if (old?.terminal === terminal) await saveBinding(previous, { ...old, terminal: null });
    }
    if (!record) {
      await hc(['label', terminal, 'orch-owner=', 'orch-context=']);
      return;
    }
    if (record.terminal !== terminal) await saveBinding(owner, { terminal, settings: record.settings });
    await hc(['label', terminal, 'orch-owner=' + owner, 'orch-context=' + (record.settings ? 'orch:orchestrator' : '')]);
  });
  return existing ? current.run({ terminal, owner, creating: false }, run) : run();
}

type LockScopes = {
  readonly session?: string;
  readonly transferFrom?: string;
  readonly target?: { readonly repo: string; readonly branch: string };
  readonly group?: { readonly kind: 'epic' | 'bead'; readonly id: string };
  readonly repo?: string;
  readonly exclusive?: string;
};

export async function withLocks<T>(scopes: LockScopes, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const { target, group, repo, exclusive } = scopes;
  const session = scopes.session ?? currentOwner();
  const owners = [...new Set([session, scopes.transferFrom].filter((id): id is string => !!id))].sort();
  const names = [
    ...(target ? [`target-${sha256(JSON.stringify([target.repo, target.branch]))}`] : []),
    ...owners.map(id => `epic-${sha256(`session:${id}`)}`),
    ...(group ? [`${group.kind}-${sha256(group.id)}`] : []),
    ...(repo ? [`repo-${sha256(repo)}`] : []),
    ...(exclusive ? [`exclusive-${sha256(exclusive)}`] : []),
  ];
  if (names.length === 0 || lockScope.getStore()) throw new CommandError('Specify all lock scopes in a single acquisition', 1, '', { error: 'invalid_lock_scope' });
  const dir = join(stateDir(), 'locks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const controller = new AbortController();
  const children = new Set<ChildProcess>();
  const terminationCodes = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 } as const;
  const signals = Object.keys(terminationCodes).filter((signal): signal is keyof typeof terminationCodes => Object.hasOwn(terminationCodes, signal));
  const onTermination = (signal: keyof typeof terminationCodes) => {
    controller.abort(new CommandError(`interrupted by ${signal}`, terminationCodes[signal]));
  };
  for (const signal of signals) process.on(signal, onTermination);
  let release: (() => void) | undefined;
  try {
    release = await acquireLocks(names.map((name) => join(dir, name)), controller.signal);
    controller.signal.throwIfAborted();
    const result = await lockScope.run({ signal: controller.signal, children }, async () => {
      await checkBinding();
      return action(controller.signal);
    });
    controller.signal.throwIfAborted();
    return result;
  } finally {
    await Promise.all(Array.from(children, (child) => new Promise<void>((done) => child.once('close', () => done()))));
    release?.();
    for (const signal of signals) process.off(signal, onTermination);
    controller.signal.throwIfAborted();
  }
}

/** Ports detect-host.sh: refuse T3 Code first, then require a herdr-core terminal. */
export function hostTerminal(): TerminalId {
  if (process.env['T3_MCP_URL']) throw new CommandError('T3 Code detected: not supported yet (supported hosts: herdr)', exit.refused, '', { error: 'unsupported_host' });
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal) || !executable('hc')) {
    throw new CommandError('no supported orchestration host (supported hosts: herdr, inside a herdr-core terminal)', exit.refused, '', { error: 'no_host' });
  }
  return terminal;
}

/** Orchestrator-only commands refuse worker and reviewer terminals (labelled `orch=<owner>`). */
export async function requireOrchestrator(): Promise<TerminalId> {
  const terminal = hostTerminal();
  if ((await callerTerminal(terminal)).isWorker) throw new CommandError('role_denied: a worker or reviewer cannot run this command');
  return currentOwner() ?? terminal;
}

export function offFence(terminal: TerminalId): string {
  return join(stateDir(), 'sessions', `off-${sha256(terminal)}`);
}
