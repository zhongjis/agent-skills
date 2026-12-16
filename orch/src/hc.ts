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

export async function callerTerminal(terminal = process.env['HC_TERMINAL_ID']) {
  if (!isTerminalId(terminal)) throw new CommandError('needs HC_TERMINAL_ID', 1, '', { error: 'terminal_id_required' });
  const snapshot: unknown = JSON.parse(await hc(['get', terminal, '--json']));
  if (!record(snapshot) || !record(snapshot['labels'])) {
    throw new CommandError('hc get: cannot verify calling terminal labels', 1, '', { error: 'caller_labels_unverified' });
  }
  return { terminal, actor: `o-${terminal}` as const, snapshot, labels: snapshot['labels'], isWorker: Object.hasOwn(snapshot['labels'], 'orch') };
}

function record(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
