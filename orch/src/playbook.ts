import { isAbsolute, join, resolve } from 'node:path';
import { readInput, usage } from './exec.ts';

export const assets = () => process.env['ORCH_ASSETS_DIR'] || resolve(import.meta.dirname, '..');
export const swarm = process.env['ORCH_SWARM_SKILL_DIR'] || resolve(import.meta.dirname, '../../skills/productivity/swarm-mind');
export const playbooks = ['feature', 'bug-fix', 'refactoring', 'investigation'];

// Snapshot the text at dispatch. A resume must never open a path supplied by bead metadata.
export async function loadPlaybook(value: string): Promise<string> {
  const builtin = playbooks.includes(value);
  if (!builtin && !(isAbsolute(value) && value.endsWith('.md'))) usage('--playbook needs a built-in name or absolute Markdown path');
  const file = builtin ? join(assets(), 'playbooks', value + '.md') : value;
  const body = await readInput(file);
  if (!body.trim() || body.includes('\0')) usage('playbook must be nonempty Markdown');
  const snapshot = `ASSIGNED PLAYBOOK (${builtin ? value : 'custom'})\n${body}`;
  if (Buffer.byteLength(snapshot) > 65536) usage('playbook exceeds 64 KiB including title');
  return snapshot;
}

export function savedPlaybook(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('ASSIGNED PLAYBOOK (')) {
    usage('missing or invalid playbook; pass --playbook <name|/path/to/file.md> at launch');
  }
  return value;
}
