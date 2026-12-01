import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isBeadId } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, sha256, stateDir } from '../adapters/exec.ts';
import type { TerminalId } from '../adapters/hc.ts';

export type ActiveSession = { readonly epic: BeadId; readonly mode: string };

export function eventField(line: string, key: string): string | undefined {
  for (const [, name, value] of line.matchAll(/(?:^| )([a-z][a-z0-9_-]*)=("(?:[^"\\]|\\.)*"(?= |$)|[^ ]*)/g)) {
    if (name === key) return value?.startsWith('"') ? value.slice(1, -1) : value;
  }
}

export function isActiveMode(line: unknown): line is string {
  if (typeof line !== 'string' || !/^event=mode [^\r\n]+$/.test(line)) return false;
  const flags = eventField(line, 'flags');
  return !!flags && flags !== '--off';
}

export function sessionGroup(terminal: TerminalId) {
  return { group: { kind: 'epic', id: `session:${terminal}` } } as const;
}

export function offFence(terminal: TerminalId): string {
  return join(stateDir(), 'sessions', `off-${sha256(terminal)}`);
}

function activePath(terminal: TerminalId): string {
  return join(stateDir(), 'sessions', `active-${sha256(terminal)}.json`);
}

export async function readActiveSession(terminal: TerminalId): Promise<ActiveSession | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(activePath(terminal), 'utf8'));
    if (typeof value === 'object' && value !== null && 'epic' in value && isBeadId(value.epic)
      && 'mode' in value && isActiveMode(value.mode)) {
      return { epic: value.epic, mode: value.mode };
    }
    throw new CommandError('Invalid local orch session state');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function saveActiveSession(terminal: TerminalId, session: ActiveSession, signal: AbortSignal): Promise<void> {
  const file = activePath(terminal);
  const pending = `${file}.${process.pid}.tmp`;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(pending, JSON.stringify(session), { mode: 0o600, signal });
    signal.throwIfAborted();
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}

export function clearActiveSession(terminal: TerminalId): Promise<void> {
  return rm(activePath(terminal), { force: true });
}
