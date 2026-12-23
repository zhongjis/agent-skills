import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CommandError, sha256, stateDir, withLocks } from './exec.ts';
import { callerTerminal, hc, isTerminalId, type TerminalId } from './hc.ts';
import { type DispatchMode, isDispatchMode, modeOf } from './flags.ts';

export type Settings = { mode: DispatchMode; track: boolean; max?: string };
type Binding = { terminal: TerminalId; settings: Settings | null };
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

function identity(label: unknown) {
  if (typeof label !== 'string') return;
  const match = /^(claude --resume|pi --session|codex (?:--no-daemon )?resume) ([a-zA-Z0-9_-]+)$/.exec(label);
  if (!match) return;
  const harness = match[1]!.split(' ')[0]!;
  const id = match[2]!;
  const variable = harness === 'pi' ? 'PI_SESSION_ID' : harness === 'claude' ? 'CLAUDE_CODE_SESSION_ID' : 'CODEX_THREAD_ID';
  return { owner: ('conv-' + sha256(harness + ':' + id)) as TerminalId, verified: process.env[variable] === id };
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
  const value = JSON.parse(raw);
  const s = value?.settings;
  if (!isTerminalId(value?.terminal) || (s !== null && (!isDispatchMode(s?.mode) || typeof s.track !== 'boolean'
    || (s.max !== undefined && typeof s.max !== 'string')))) throw new CommandError('invalid conversation record', 1, '', { error: 'invalid_conversation' });
  if (s) modeOf(s);
  return value;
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
  const id = identity(caller.labels['resume']);
  const binding = await bindingOf(owner);
  if (caller.isWorker || !id?.verified || id.owner !== owner || (binding ? binding.terminal !== terminal : !active.creating)) {
    throw new CommandError('conversation binding changed; check the active terminal', 1, '', { error: 'binding_changed' });
  }
}

async function stillHosted(previous: TerminalId, owner: TerminalId) {
  try {
    const { snapshot, labels } = await callerTerminal(previous);
    if (snapshot['state'] === 'finished') return false;
    const old = identity(labels['resume']);
    return !old || old.owner === owner;
  } catch (error) {
    if (error instanceof CommandError && error.code === 3 && /not_found|no terminal|unknown terminal|no such terminal/.test(error.message)) return false;
    throw error;
  }
}

// Resolve once per invocation. Never change the terminal ID inherited by subprocesses.
export async function inConversation<T>(args: readonly string[], run: () => Promise<T>): Promise<T> {
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal) || !['mode','agent','epic','task'].includes(args[0] ?? '')
    || args.includes('--help') || args[1] === 'models' || process.env['T3_MCP_URL']
    || !(process.env['CLAUDE_CODE_SESSION_ID'] || process.env['PI_SESSION_ID'] || process.env['CODEX_THREAD_ID'])) return run();
  const caller = await callerTerminal(terminal);
  if (caller.isWorker) return run();
  const id = identity(caller.labels['resume']);
  if (!id) {
    if (caller.labels['orch-owner']) throw new CommandError('bound terminal lost its resume identity', 1, '', { error: 'identity_missing' });
    return run();
  }
  if (!id.verified) throw new CommandError('harness session does not match terminal resume identity', 1, '', { error: 'identity_mismatch' });
  const { owner } = id;
  const enabling = args[0] === 'mode' && args[1] === 'on';
  if (!await bindingOf(owner)) {
    if (!enabling) {
      if (caller.labels['orch-owner'] === owner) throw new CommandError('restore the missing conversation record before continuing', 1, '', { error: 'binding_missing' });
      if (args[0] === 'mode' && args[1] === 'resume' && caller.labels['orch-owner']) {
        await hc(['label', terminal, 'orch-owner=', 'orch-context=']);
      }
      return run();
    }
    return current.run({ terminal, owner, creating: true }, run);
  }
  await withLocks({ session: owner }, async () => {
    const record = await bindingOf(owner);
    if (!record) throw new CommandError('conversation record disappeared', 1, '', { error: 'binding_missing' });
    if (record.terminal === terminal && caller.labels['orch-owner'] === owner) return;
    if (record.terminal !== terminal && await stillHosted(record.terminal, owner)) {
      throw new CommandError(`conversation already bound to ${record.terminal}`, 1, '', { error: 'conversation_in_use' });
    }
    const fresh = await callerTerminal(terminal);
    if (fresh.isWorker || identity(fresh.labels['resume'])?.owner !== owner) throw new CommandError('caller identity changed', 1, '', { error: 'caller_changed' });
    if (record.terminal !== terminal) await saveBinding(owner, { terminal, settings: record.settings });
    await hc(['label', terminal, 'orch-owner=' + owner, 'orch-context=' + (record.settings ? 'orch:orchestrator' : '')]);
  });
  return current.run({ terminal, owner, creating: false }, run);
}
