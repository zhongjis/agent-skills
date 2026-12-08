import { CommandError, run } from './exec.ts';
import type { RunOptions } from './exec.ts';

declare const terminalIdentity: unique symbol;
export type TerminalId = string & { readonly [terminalIdentity]: true };

export function isTerminalId(value: unknown): value is TerminalId {
  return typeof value === 'string' && /^[^-\s]\S*$/.test(value);
}

export function hc(args: readonly string[], options?: RunOptions): Promise<string> {
  return run('hc', args, options);
}

export async function isWorkerTerminal(terminal: TerminalId): Promise<boolean> {
  const snapshot: unknown = JSON.parse(await hc(['get', terminal, '--json']));
  const labels = typeof snapshot === 'object' && snapshot !== null && 'labels' in snapshot ? snapshot.labels : undefined;
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
    throw new CommandError('hc get: cannot verify calling terminal labels');
  }
  return Object.hasOwn(labels, 'orch');
}
