import { json, type Bead } from './bd.ts';
import { CommandError } from './exec.ts';
import { isDispatchMode, type DispatchMode } from './flags.ts';

const lines = ['local', 'local-squash', 'pushed', 'pr-open', 'pr-ready', 'merged', 'released'] as const;
export const deliveries = [...lines, 'none', 'pr'] as const;

export function normalizeDelivery(mode: DispatchMode, value: unknown) {
  if (value === 'none') return 'local';
  if (value === 'pr') return mode === 'auto' ? 'released' : 'pr-ready';
  return lines.find(line => line === value);
}

export function modeWords(task: Bead) {
  const value = task.metadata['mode_words'];
  if (value === undefined) return;
  const words: unknown = typeof value === 'string' ? json(value, 'mode_words') : value;
  if (!Array.isArray(words) || !words.every((word): word is string => typeof word === 'string' && !!word.trim())) {
    throw new CommandError('invalid mode_words on ' + task.id, 1, '', { error: 'invalid_mode_words' });
  }
  return words;
}

type FinishLine = typeof lines[number];

export function finishLine(task: Bead): FinishLine | undefined;
export function finishLine(task: Bead, required: boolean): FinishLine | undefined;
export function finishLine(task: Bead, required = true): FinishLine | undefined {
  const mode = task.metadata['mode'];
  if (modeWords(task) && (mode === 'manual' || mode === 'watch' || mode === 'auto')) return;
  const line = isDispatchMode(mode) && normalizeDelivery(mode, task.metadata['delivery']);
  if (line && !(mode === 'dispatch' && line === 'local-squash')) return line;
  if (required) {
    throw new CommandError(`Recover the original mode and delivery for ${task.id}; dispatch local-squash requires watch or auto`, 1, '', {
      error: 'task_authority_missing',
      next: `From the orchestrator, run bd update ${task.id} --set-metadata mode=<original-mode> --set-metadata delivery=<original-delivery>`,
    });
  }
}
