import { mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandError, run } from './exec.ts';
import type { RunOptions } from './exec.ts';
import { isTerminalId, hc } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { git } from './git-repo.ts';

declare const beadIdentity: unique symbol;
declare const commentIdentity: unique symbol;
export type BeadId = string & { readonly [beadIdentity]: true };
type CommentId = string & { readonly [commentIdentity]: true };

export type BeadComment = {
  readonly id: CommentId;
  readonly author: string;
  readonly text: string;
  readonly created_at: string;
};

export function bd(args: readonly string[], options?: RunOptions): Promise<string> {
  return run('bd', args, options);
}

export function isBeadId(value: unknown): value is BeadId {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
}

function isCommentId(value: string): value is CommentId {
  return /^[^\s]+$/.test(value);
}

const evidenceKeys = ['pr_url', 'head_sha', 'merged_sha', 'review_round', 'blocked_reason'] as const;

function rows(output: string): readonly unknown[] {
  const value: unknown = JSON.parse(output);
  if (!Array.isArray(value)) throw new CommandError('bd returned an invalid JSON list');
  return value;
}

export async function comments(id: BeadId, options?: RunOptions): Promise<readonly BeadComment[]> {
  return rows(await bd(['comments', '--json', '--', id], options)).map((row) => {
    if (!object(row)) throw new CommandError('bd returned an invalid comment');
    const { id: raw, author, text, created_at } = row;
    const id = typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
    if (!isCommentId(id) || typeof author !== 'string' || typeof text !== 'string' || typeof created_at !== 'string') {
      throw new CommandError('bd returned an invalid comment');
    }
    return { id, author, text, created_at };
  });
}

export function children(epic: BeadId, options?: RunOptions): Promise<readonly Bead[]> {
  return beads(['list', '--parent', epic, '--brief', '--all', '--limit', '0', '--json'], options);
}

export function activeEpics(session?: TerminalId): Promise<readonly Bead[]> {
  return beads(['list', '--type', 'epic', ...(session === undefined ? ['--has-metadata-key', 'session'] : ['--metadata-field', `session=${session}`]), '--status', 'open,in_progress,blocked,deferred', '--brief', '--limit', '0', '--json']);
}

export async function addComment(id: BeadId, actor: string, text: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'orch-comment-'));
  try {
    const file = join(dir, 'comment');
    await writeFile(file, text, { mode: 0o600 });
    await bd(['comments', 'add', '--actor', actor, '--file', file, '--', id]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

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
export type Bead = {
  readonly id: BeadId;
  readonly title: string;
  readonly description: string;
  readonly acceptance: string;
  readonly design: string;
  readonly created_at: string;
  readonly closedAt: string;
  readonly notes: string;
  readonly parent?: BeadId;
  readonly key?: string;
  readonly session?: TerminalId;
  readonly evidence: readonly string[];
  readonly blockedReason?: string;
  readonly blockedQuestion?: string;
  readonly status: string;
  readonly assignee: string;
  readonly issueType: string;
  readonly ref: string;
  readonly updated: string;
  readonly commentCount: number;
  readonly deps: readonly Dependency[];
  readonly parents: readonly BeadId[];
  readonly labels: readonly string[];
  readonly metadata: JsonObject;
};

export async function readBeads(args: readonly string[], options?: RunOptions): Promise<readonly Bead[]> {
  return beads([...args, '--json'], options);
}

export async function beads(args: readonly string[], options?: RunOptions): Promise<readonly Bead[]> {
  return rows(await bd(args, options)).map((row) => {
    if (!object(row) || !isBeadId(row['id']) || typeof row['title'] !== 'string' || typeof row['status'] !== 'string' || !row['status']) {
      throw new CommandError('bd returned an invalid bead');
    }
    const { assignee = '', issue_type: issueType = '', updated_at: updated = '', comment_count: commentCount = 0 } = row;
    if (typeof assignee !== 'string' || typeof issueType !== 'string' || typeof updated !== 'string') {
      throw new CommandError(`invalid assignee, issue type or update time on ${row['id']}`);
    }
    if (typeof commentCount !== 'number' || !Number.isSafeInteger(commentCount) || commentCount < 0) {
      throw new CommandError(`invalid comment count on ${row['id']}`);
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
    if (parent != null && !isBeadId(parent)) throw new CommandError(`invalid parent ID on ${row['id']}`);
    const parents = new Set(deps.filter((dep) => dep.type === 'parent-child').map((dep) => dep.id));
    if (parent != null) parents.add(parent);
    const labels: unknown = row['labels'] ?? [];
    if (!Array.isArray(labels) || !labels.every((label: unknown): label is string => typeof label === 'string')) {
      throw new CommandError('invalid bead labels');
    }
    const metadata = row['metadata'] ?? {};
    if (!object(metadata)) throw new CommandError('invalid bead metadata');
    const session = metadata['session'];
    if (session !== undefined && !isTerminalId(session)) throw new CommandError(`invalid session on ${row['id']}`);
    return {
      id: row['id'], title: row['title'], status: row['status'], deps, parents: [...parents], labels, metadata,
      description: field(row, 'description'), acceptance: field(row, 'acceptance_criteria'), design: field(row, 'design'),
      assignee, issueType, updated, commentCount,
      ref: field(row, 'external_ref'), created_at: field(row, 'created_at'), closedAt: field(row, 'closed_at'), notes: field(row, 'notes'),
      ...(parent == null ? {} : { parent }),
      ...(typeof metadata['key'] === 'string' ? { key: metadata['key'] } : {}),
      ...(session === undefined ? {} : { session }),
      ...(typeof metadata['blocked_reason'] === 'string' ? { blockedReason: metadata['blocked_reason'] } : {}),
      ...(typeof metadata['blocked_question'] === 'string' ? { blockedQuestion: metadata['blocked_question'] } : {}),
      evidence: evidenceKeys.flatMap((name) => {
        const value = metadata[name];
        return value == null ? [] : [`${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`];
      }),
    };
  });
}

export async function show(id: BeadId): Promise<Bead> {
  const [bead] = await readBeads(['show', id]);
  if (bead?.id !== id) throw new CommandError(`bd show did not return ${id}`);
  return bead;
}

export function isBatchOf(bead: Bead, epic: BeadId): boolean {
  return bead.metadata['batch'] === true && bead.parents.length === 1 && bead.parents[0] === epic;
}

export function isSessionTask(bead: Bead, epic: BeadId, batch?: Bead): boolean {
  const [parent] = bead.parents;
  return bead.parents.length === 1 && (parent === epic || (batch?.id === parent && batch !== undefined && isBatchOf(batch, epic)))
    && bead.issueType !== 'epic' && bead.metadata['batch'] !== true && !['closed', 'deferred'].includes(bead.status);
}

export async function dispatchHold(bead: Bead): Promise<string | undefined> {
  const reason = bead.metadata['blocked_reason'];
  if (reason) return `held: ${bead.id} has blocked_reason=${String(reason)}`;
  for (const dep of bead.deps) {
    if (dep.type === 'blocks' && (dep.status || (await show(dep.id)).status) !== 'closed') return `prerequisite_open: ${dep.id} blocks ${bead.id}`;
  }
}

export async function isFirstDispatchReady(bead: Bead, epic: BeadId, batch?: Bead): Promise<boolean> {
  return isSessionTask(bead, epic, batch) && bead.status === 'open' && !bead.assignee && !await dispatchHold(bead);
}

export function normalizeKey(key: string): string {
  const normalized = key.toLowerCase();
  if (normalized.length > dispatchKeyLimit || !/^[a-z0-9][a-z0-9-]*$/.test(normalized)) {
    throw new CommandError(`--key must be a slug (a-z, 0-9 and -) of at most ${dispatchKeyLimit} characters, e.g. a2a-885`, 2);
  }
  return normalized;
}

const batchRefreshPrefix = 'orch_batch_refresh_';

export function batchRefreshKey(id: BeadId): string {
  return `${batchRefreshPrefix}${Buffer.from(id).toString('hex')}`;
}

export function batchRefresh(epic: Bead, parent: Bead) {
  const receipt = field(epic.metadata, batchRefreshKey(parent.id));
  if (!receipt) return;
  const [phase, key, ref] = receipt.split(' ');
  if ((phase !== 'pending' && phase !== 'pulled') || !key || !slug(key) || !ref || ref !== parent.ref) {
    throw new CommandError(`batch refresh receipt disagrees with ${parent.id}`);
  }
  return { phase, key };
}

export async function byRef(ref: string): Promise<Bead | undefined> {
  const rows = await readBeads(['list', '--all', '--limit', '0', '--external-ref', ref]);
  if (rows.length > 1) throw new CommandError(`duplicate external_ref: ${ref}`, 5);
  return rows[0];
}

export function requireUnclaimed(bead: Bead): void {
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

export async function openEpic(id: BeadId, terminal: TerminalId): Promise<Bead> {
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

export async function inspectParents(bead: Bead, context: { readonly epic: BeadId; readonly adopt: string }): Promise<readonly BeadId[]> {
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
