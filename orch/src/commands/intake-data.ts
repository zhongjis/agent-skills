import { realpath } from 'node:fs/promises';
import { bd, isBeadId } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { hc, isTerminalId } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';

export type JsonObject = Readonly<Record<string, unknown>>;

export function object(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function json(text: string, source: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new CommandError(`${source}: invalid JSON`);
  }
}

export function field(row: JsonObject, name: string): string {
  const value = row[name];
  return typeof value === 'string' ? value : '';
}

export function textField(row: JsonObject, name: string, defaultValue?: string): string {
  const value = row[name] ?? defaultValue;
  if (typeof value !== 'string' || value.includes('\0')) throw new CommandError(`expected a string for ${name}`);
  return value;
}

export function slug(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(value);
}

export const dispatchKeyLimit = 30;

export function isDispatchKey(value: string): boolean {
  return value.length <= dispatchKeyLimit && slug(value);
}

export function idList(value: unknown, name: string): readonly BeadId[] {
  if (!Array.isArray(value) || !value.every(isBeadId)) throw new CommandError(`expected bead IDs in ${name}`);
  return [...new Set(value)];
}

export function jsonArg(args: readonly string[], usage: string): JsonObject {
  const [option, input] = args;
  if (args.length !== 2 || option !== '--json' || input === undefined) throw new CommandError(usage);
  const value = json(input, '--json');
  if (!object(value)) throw new CommandError('--json expects one JSON object');
  return value;
}

type Dependency = { readonly id: BeadId; readonly type: string; readonly status: string };
export type IntakeBead = {
  readonly id: BeadId;
  readonly title: string;
  readonly description: string;
  readonly acceptance: string;
  readonly design: string;
  readonly created: string;
  readonly status: string;
  readonly assignee: string;
  readonly issueType: string;
  readonly ref: string;
  readonly updated: string;
  readonly deps: readonly Dependency[];
  readonly parents: readonly BeadId[];
  readonly labels: readonly string[];
  readonly metadata: JsonObject;
};

export async function readBeads(args: readonly string[]): Promise<readonly IntakeBead[]> {
  const value = json(await bd([...args, '--json']), 'bd');
  if (!Array.isArray(value)) throw new CommandError('bd returned an invalid bead list');
  return value.map((row: unknown) => {
    if (!object(row) || !isBeadId(row['id']) || typeof row['title'] !== 'string' || typeof row['status'] !== 'string') {
      throw new CommandError('bd returned an invalid bead');
    }
    const rawDeps: unknown = row['dependencies'] ?? [];
    if (!Array.isArray(rawDeps)) throw new CommandError(`invalid dependencies on ${row['id']}`);
    const deps = rawDeps.map((dep: unknown) => {
      if (!object(dep)) throw new CommandError('invalid dependency');
      const id = dep['id'] ?? dep['depends_on_id'];
      const type = dep['dependency_type'] ?? dep['type'];
      if (!isBeadId(id) || typeof type !== 'string') throw new CommandError('invalid dependency identity');
      return { id, type, status: field(dep, 'status') };
    });
    const parent = row['parent'];
    if (parent != null && !isBeadId(parent)) throw new CommandError('invalid parent ID');
    const parents = new Set(deps.filter((dep) => dep.type === 'parent-child').map((dep) => dep.id));
    if (parent != null) parents.add(parent);
    const labels: unknown = row['labels'] ?? [];
    if (!Array.isArray(labels) || !labels.every((label: unknown): label is string => typeof label === 'string')) {
      throw new CommandError('invalid bead labels');
    }
    const metadata = row['metadata'] ?? {};
    if (!object(metadata)) throw new CommandError('invalid bead metadata');
    return {
      id: row['id'], title: row['title'], status: row['status'], deps, parents: [...parents], labels, metadata,
      description: field(row, 'description'), acceptance: field(row, 'acceptance_criteria'), design: field(row, 'design'),
      assignee: field(row, 'assignee'), issueType: field(row, 'issue_type'),
      ref: field(row, 'external_ref'), created: field(row, 'created_at'), updated: field(row, 'updated_at'),
    };
  });
}

export async function show(id: BeadId): Promise<IntakeBead> {
  const [bead] = await readBeads(['show', id]);
  if (bead?.id !== id) throw new CommandError(`bd show did not return ${id}`);
  return bead;
}

const batchRefreshPrefix = 'orch_batch_refresh_';

export function batchRefreshKey(id: BeadId): string {
  return `${batchRefreshPrefix}${Buffer.from(id).toString('hex')}`;
}

export function batchRefresh(epic: IntakeBead, parent: IntakeBead) {
  const receipt = field(epic.metadata, batchRefreshKey(parent.id));
  if (!receipt) return;
  const [phase, key, ref] = receipt.split(' ');
  if ((phase !== 'pending' && phase !== 'pulled') || !key || !slug(key) || !ref || ref !== parent.ref) {
    throw new CommandError(`batch refresh receipt disagrees with ${parent.id}`);
  }
  return { phase, key };
}

export async function byRef(ref: string): Promise<IntakeBead | undefined> {
  const rows = await readBeads(['list', '--all', '--limit', '0', '--external-ref', ref]);
  if (rows.length > 1) throw new CommandError(`duplicate external_ref: ${ref}`, 5);
  return rows[0];
}

export function requireUnclaimed(bead: IntakeBead): void {
  if (/^[owrh]-/.test(bead.assignee)) throw new CommandError(`claimed bead: ${bead.id}; no pull`);
}

export async function caller(): Promise<{ readonly terminal: TerminalId; readonly actor: string; readonly snapshot: JsonObject }> {
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal)) throw new CommandError('needs HC_TERMINAL_ID');
  const snapshot = json(await hc(['get', terminal, '--json']), 'hc get');
  if (!object(snapshot) || !object(snapshot['labels'])) throw new CommandError('hc get: cannot verify calling terminal labels');
  if (Object.hasOwn(snapshot['labels'], 'orch')) throw new CommandError('orch cannot run from a worker or reviewer terminal');
  return { terminal, actor: `o-${terminal}`, snapshot };
}

export function sessionId(): BeadId {
  const epic = process.env['ORCH_EPIC'];
  if (!isBeadId(epic)) throw new CommandError('needs ORCH_EPIC');
  return epic;
}

export async function openEpic(id: BeadId, terminal: TerminalId): Promise<IntakeBead> {
  const epic = await show(id);
  if (epic.issueType !== 'epic' || epic.status !== 'open') throw new CommandError('ORCH_EPIC must be an open epic');
  if (epic.metadata['session'] !== terminal) throw new CommandError(`epic ${id} is not owned by calling terminal ${terminal}`);
  return epic;
}

export async function databaseLock(): Promise<string> {
  // Beads are machine-wide: distinct worktrees and repos can import the same URL.
  const where = json(await bd(['where', '--json']), 'bd where');
  if (!object(where) || typeof where['path'] !== 'string') throw new CommandError('bd where: expected the active database path');
  return realpath(where['path']);
}

export async function sourceFolder(): Promise<string> {
  // ORCH_SOURCE is a planning reference, not necessarily a filesystem path.
  try {
    return (await git(['rev-parse', '--show-toplevel'])).trimEnd();
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    return process.cwd();
  }
}

export async function inspectParents(bead: IntakeBead, context: { readonly epic: BeadId; readonly adopt: string }): Promise<readonly BeadId[]> {
  const previousSessions: BeadId[] = [];
  for (const parentId of bead.parents) {
    if (parentId === context.epic) continue;
    const parent = await show(parentId);
    const session = parent.metadata['session'];
    if (parent.issueType !== 'epic' || !isTerminalId(session)) continue;
    previousSessions.push(parentId);
    if (parent.status !== 'open') continue;
    let state = 'finished';
    try {
      const terminal = json(await hc(['get', session, '--json']), 'hc get');
      state = object(terminal) ? field(terminal, 'state') : '';
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      if (error.code !== 3) throw new CommandError(`cannot inspect session ${session}: ${error.message}`);
    }
    if (state === 'live') throw new CommandError(`conflict: ${bead.id} belongs to live session ${parentId} (${session})`);
    if (state !== 'finished') throw new CommandError(`cannot inspect session ${session}: ${state || 'missing terminal state'}`);
    if (context.adopt !== parentId) throw new CommandError(`orphan: ${bead.id} under ${parentId}; ask user, then --adopt ${parentId}`);
  }
  return previousSessions;
}

export async function createBead(args: readonly string[], body: string): Promise<BeadId> {
  const id = (await bd(['create', '--silent', '--allow-empty-description', '--body-file', '-', ...args], { input: body })).trim();
  if (!isBeadId(id)) throw new CommandError('bd create did not return a bead ID');
  return id;
}
