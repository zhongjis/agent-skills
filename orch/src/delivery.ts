import { json, type Bead } from './bd.ts';
import { CommandError } from './exec.ts';
import { isTaskMode, type Permission } from './flags.ts';

export function modeWords(task: Bead) {
  const value = task.metadata['mode_words'];
  if (value === undefined) return;
  const words: unknown = typeof value === 'string' ? json(value, 'mode_words') : value;
  if (!Array.isArray(words) || !words.every((word): word is string => typeof word === 'string' && !!word.trim())) {
    throw new CommandError('invalid mode_words on ' + task.id, 1, '', { error: 'invalid_mode_words' });
  }
  return words;
}

export function permissionOf(task: Bead): Permission | undefined {
  const { mode, delivery } = task.metadata;
  if (modeWords(task)) return isTaskMode(mode) ? mode : undefined;
  if (task.status === 'closed') return isTaskMode(mode) ? mode : undefined;
  if (mode === 'watch') {
    if (delivery === 'none' || delivery === 'local') return 'manual';
    if (delivery === 'pr' || delivery === 'pr-ready') return 'watch';
  }
  if (mode === 'auto' && (delivery === 'pr' || delivery === 'released')) return 'auto';
}

export function requirePermission(task: Bead): Permission {
  const mode = permissionOf(task);
  if (mode) return mode;
  throw new CommandError(`Held ${task.id}: mode=${task.metadata['mode'] ?? 'missing'} delivery=${task.metadata['delivery'] ?? 'missing'}; use orch task mode with the User’s words`, 1, '', {
    error: 'task_authority_missing', next: `orch task mode ${task.id} <manual|watch|auto> --file <words>`,
  });
}
