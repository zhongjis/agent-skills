import type { Bead } from './bd.ts';
import { CommandError } from './exec.ts';
import { isDispatchMode, type DispatchMode } from './flags.ts';

const lines = ['local', 'local-squash', 'pushed', 'pr-open', 'pr-ready', 'merged', 'released'] as const;
export const deliveries = [...lines, 'none', 'pr'] as const;

export function normalizeDelivery(mode: DispatchMode, value: unknown) {
  if (value === 'none') return 'local';
  if (value === 'pr') return mode === 'auto' ? 'released' : 'pr-ready';
  return lines.find(line => line === value);
}

type FinishLine = typeof lines[number];

export function finishLine(task: Bead): FinishLine;
export function finishLine(task: Bead, required: boolean): FinishLine | undefined;
export function finishLine(task: Bead, required = true): FinishLine | undefined {
  const mode = task.metadata['mode'];
  const line = isDispatchMode(mode) && normalizeDelivery(mode, task.metadata['delivery']);
  if (line && !(mode === 'dispatch' && line === 'local-squash')) return line;
  if (required) {
    throw new CommandError(`Recover the original mode and delivery for ${task.id}; dispatch local-squash requires watch or auto`, 1, '', {
      error: 'task_authority_missing',
      next: `From the orchestrator, run bd update ${task.id} --set-metadata mode=<original-mode> --set-metadata delivery=<original-delivery>`,
    });
  }
}
