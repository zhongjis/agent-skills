import { callerId, currentOwner, isConversation } from './conversation.ts';
import { mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandError, run, git } from './exec.ts';
import type { RunOptions } from './exec.ts';
import { callerTerminal, isTerminalId, hc } from './hc.ts';
import type { TerminalId } from './hc.ts';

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

export type MetaKey =
  | 'agent_harness' | 'base' | 'batch' | 'blocked_question' | 'blocked_reason' | 'branch' | 'checkout_identity'
  | 'handoff_receipt' | 'handoff_signature' | 'handoff_tab' | 'handoff_terminal' | 'head_sha' | 'key'
  | 'independent_review' | 'merged_sha' | 'mode_words' | 'mode' | 'model' | 'model_id' | 'model_effort' | 'requested_model' | 'no_ci'
  | 'orch_batch_refreshed' | 'orch_definition' | 'orch_intent' | 'pr_url' | 'prs' | 'repo' | 'playbook' | 'resume_kind' | 'resume_session'
  | 'review_agent' | 'review_base' | 'review_base_ref' | 'review_brief' | 'review_excluded' | 'review_from' | 'review_range'
  | 'review_head' | 'review_plan' | 'review_request' | 'review_previous' | 'review_round' | 'review_scope' | 'review_task' | 'reviewer' | 'round'
  | 'previous_owners' | 'ending' | 'cleanup_pending' | 'same_family' | 'scoped_epic' | 'session' | 'source' | 'delivery' | 'target' | 'worktree' | `orch_batch_refresh_${string}`;

type Fields = {
  readonly actor: string;
  readonly status?: string;
  readonly title?: string;
  readonly acceptance?: string;
  readonly designFile?: string;
  readonly externalRef?: string;
  readonly body?: string;
};

type Update = Fields & {
  readonly set?: Readonly<Partial<Record<MetaKey, string>>>;
  readonly unset?: readonly MetaKey[];
  readonly claim?: boolean;
  readonly assignee?: string;
  readonly labels?: string;
  readonly ifRevision?: string;
  readonly ifStatus?: string;
  readonly ifAssignee?: string;
  readonly description?: string;
  readonly design?: string;
};

function flag(name: string, value: string | undefined): readonly string[] {
  return value === undefined ? [] : [name, value];
}

export function updateArgs(id: BeadId, change: Update): readonly string[] {
  return ['update', id, ...flag('--if-revision', change.ifRevision), ...flag('--if-status', change.ifStatus), ...flag('--if-assignee', change.ifAssignee),
    ...(change.claim ? ['--claim'] : []), '--actor', change.actor,
    ...flag('--status', change.status), ...flag('--assignee', change.assignee), ...flag('--set-labels', change.labels),
    ...flag('--title', change.title), ...flag('--description', change.description), ...flag('--acceptance', change.acceptance),
    ...flag('--design', change.design), ...flag('--design-file', change.designFile),
    ...(change.body === undefined ? [] : ['--body-file', '-', '--allow-empty-description']),
    ...Object.entries(change.set ?? {}).flatMap(([key, value]) => ['--set-metadata', `${key}=${value}`]),
    ...(change.unset ?? []).flatMap((key) => ['--unset-metadata', key]), ...flag('--external-ref', change.externalRef)];
}

export function update(id: BeadId, change: Update, options?: Omit<RunOptions, 'input'>): Promise<string> {
  return bd(updateArgs(id, change), change.body === undefined ? options : { ...options, input: change.body });
}

export function replaceNotes(id: BeadId, assignment: { readonly actor: string; readonly notes: string }): Promise<string> {
  return bd(['update', id, '--if-status', 'in_progress', '--if-assignee', assignment.actor, '--actor', assignment.actor, '--notes', assignment.notes, '--force']);
}

type Close = { readonly actor: string; readonly reason?: string; readonly force?: boolean };

export function closeArgs(id: BeadId, options: Close): readonly string[] {
  return ['close', '--actor', options.actor, ...(options.force ? ['--force'] : []), ...flag('--reason', options.reason), '--', id];
}

export function close(id: BeadId, options: Close): Promise<string> {
  return bd(closeArgs(id, options));
}

type DepType = 'supersedes' | 'parent-child' | 'blocks' | 'discovered-from';

export const dep = {
  add(id: BeadId, target: BeadId, options: { readonly actor: string; readonly type: DepType }): Promise<string> {
    return bd(['dep', 'add', '--type', options.type, '--actor', options.actor, '--', id, target]);
  },
  remove(id: BeadId, target: BeadId, options: { readonly actor: string }): Promise<string> {
    return bd(['dep', 'remove', id, target, '--actor', options.actor]);
  },
  list(ids: readonly BeadId[], type: DepType): Promise<readonly Bead[]> {
    return beads(['dep', 'list', '--type', type, '--json', '--', ...ids]);
  },
};

export function supersede(id: BeadId, replacement: BeadId, options: { readonly actor: string }): Promise<string> {
  return bd(['supersede', id, '--with', replacement, '--actor', options.actor]);
}

export function metadataField(key: MetaKey, value: string): readonly [string, string] {
  return ['--metadata-field', `${key}=${value}`];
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
  if (!Array.isArray(value)) throw new CommandError('bd returned an invalid JSON list', 1, '', { error: 'bd_invalid_output' });
  return value;
}

export async function comments(id: BeadId, options?: RunOptions): Promise<readonly BeadComment[]> {
  return rows(await bd(['comments', '--json', '--', id], options)).map((row) => {
    if (!object(row)) throw new CommandError('bd returned an invalid comment', 1, '', { error: 'bd_invalid_output' });
    const { id: raw, author, text, created_at } = row;
    const id = typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
    if (!isCommentId(id) || typeof author !== 'string' || typeof text !== 'string' || typeof created_at !== 'string') {
      throw new CommandError('bd returned an invalid comment', 1, '', { error: 'bd_invalid_output' });
    }
    return { id, author, text, created_at };
  });
}

export function children(epic: BeadId, options?: RunOptions): Promise<readonly Bead[]> {
  return beads(['list', '--parent', epic, '--brief', '--all', '--limit', '0', '--json'], options);
}

export async function activeEpics(session?: TerminalId): Promise<readonly Bead[]> {
  const rows = await beads(['list', '--type', 'epic', ...(session === undefined ? ['--has-metadata-key', 'session'] : metadataField('session', session)), '--status', 'open,in_progress,blocked,deferred', '--brief', '--limit', '0', '--json']);
  if (session && isConversation(session) && rows.length > 1) throw new CommandError('multiple open conversation epics; resolve ownership before continuing', 1, '', { error: 'multiple_active_epics' });
  return rows;
}

/** Returns the new comment's ID. */
export async function addComment(id: BeadId, actor: string, text: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'orch-comment-'));
  try {
    const file = join(dir, 'comment');
    await writeFile(file, text, { mode: 0o600 });
    const added = json(await bd(['comments', 'add', '--json', '--actor', actor, '--file', file, '--', id]), 'bd comments add');
    const comment = object(added) ? added['id'] : undefined;
    if (typeof comment !== 'string' || !isCommentId(comment)) throw new CommandError('bd comments add returned no comment ID', 1, '', { error: 'bd_invalid_output' });
    return comment;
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
    throw new CommandError(`${source}: invalid JSON`, 1, '', { error: 'invalid_json' });
  }
}

export function field(row: JsonObject, name: string): string {
  const value = row[name];
  return typeof value === 'string' ? value : '';
}

export function textField(row: JsonObject, name: string, defaultValue?: string): string {
  const value = row[name] ?? defaultValue;
  if (typeof value !== 'string' || value.includes('\0')) throw new CommandError(`expected a string for ${name}`, 1, '', { error: 'invalid_text_field' });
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
  if (!Array.isArray(value) || !value.every(isBeadId)) throw new CommandError(`expected bead IDs in ${name}`, 1, '', { error: 'invalid_bead_ids' });
  return [...new Set(value)];
}

type Dependency = { readonly id: BeadId; readonly type: string; readonly status: string; readonly title: string };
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

function decodeDeps(raw: unknown, id: BeadId): readonly Dependency[] {
  if (!Array.isArray(raw)) throw new CommandError(`invalid dependencies on ${id}`, 1, '', { error: 'bd_invalid_output' });
  return raw.map((dep: unknown) => {
    if (!object(dep)) throw new CommandError('invalid dependency', 1, '', { error: 'bd_invalid_output' });
    const depId = dep['id'] ?? dep['depends_on_id'];
    const type = dep['dependency_type'] ?? dep['type'];
    if (!isBeadId(depId) || typeof type !== 'string') throw new CommandError('invalid dependency identity', 1, '', { error: 'bd_invalid_output' });
    return { id: depId, type, status: field(dep, 'status'), title: field(dep, 'title') };
  });
}

export async function beads(args: readonly string[], options?: RunOptions): Promise<readonly Bead[]> {
  return decodeBeads(rows(await bd(args, options)));
}

export async function inboxBeads(args: readonly string[], owner: TerminalId, options: RunOptions) {
  const all = rows(await bd([...args, '--json'], options)).filter(object);
  const meta = (row: JsonObject) => object(row['metadata']) ? row['metadata'] : {};
  const roots = all.filter(row => row['issue_type'] === 'epic' && meta(row)['session'] === owner);
  const owned = new Set(roots.map(row => row['id']).filter(isBeadId));
  const belongs = (row: JsonObject, parents: Set<BeadId>, direct: boolean) => {
    if (row['issue_type'] === 'epic') return false;
    const metadata = meta(row);
    const session = metadata['session'];
    if (isTerminalId(session)) {
      const scope = reviewScope({ metadata, session });
      if (scope) return direct && owned.has(scope);
    }
    if (session !== undefined && session !== owner) return false;
    const deps = row['dependencies'];
    const link = Array.isArray(deps) && deps.find(d => object(d) && (d['dependency_type'] ?? d['type']) === 'parent-child');
    const parent = row['parent'] ?? (link ? link.id ?? link.depends_on_id : undefined);
    if (parent != null) return isBeadId(parent) && parents.has(parent);
    return direct && session === owner && typeof row['assignee'] === 'string' && row['assignee'].startsWith('r-');
  };
  const children = all.filter(row => belongs(row, owned, true));
  const batches = new Set(children.filter(row => meta(row)['batch'] === true).map(row => row['id']).filter(isBeadId));
  const tasks = batches.size ? all.filter(row => belongs(row, batches, false)) : [];
  return decodeBeads([...roots, ...children, ...tasks]);
}

function decodeBeads(input: readonly unknown[]): readonly Bead[] {
  return input.map((row) => {
    if (!object(row) || !isBeadId(row['id']) || typeof row['title'] !== 'string' || typeof row['status'] !== 'string' || !row['status']) {
      throw new CommandError('bd returned an invalid bead', 1, '', { error: 'bd_invalid_output' });
    }
    const id = row['id'];
    const { assignee = '', issue_type: issueType = '', updated_at: updated = '', comment_count: commentCount = 0 } = row;
    if (typeof assignee !== 'string' || typeof issueType !== 'string' || typeof updated !== 'string') {
      throw new CommandError(`invalid assignee, issue type or update time on ${id}`, 1, '', { error: 'bd_invalid_output' });
    }
    if (typeof commentCount !== 'number' || !Number.isSafeInteger(commentCount) || commentCount < 0) {
      throw new CommandError(`invalid comment count on ${id}`, 1, '', { error: 'bd_invalid_output' });
    }
    const deps = decodeDeps(row['dependencies'] ?? [], id);
    const parent = row['parent'];
    if (parent != null && !isBeadId(parent)) throw new CommandError(`invalid parent ID on ${id}`, 1, '', { error: 'bd_invalid_output' });
    const parents = [...new Set([...deps.filter((d) => d.type === 'parent-child').map((d) => d.id), ...(parent != null ? [parent] : [])])];
    const labels: unknown = row['labels'] ?? [];
    if (!Array.isArray(labels) || !labels.every((l: unknown): l is string => typeof l === 'string')) throw new CommandError('invalid bead labels', 1, '', { error: 'bd_invalid_output' });
    const metadata = row['metadata'] ?? {};
    if (!object(metadata)) throw new CommandError('invalid bead metadata', 1, '', { error: 'bd_invalid_output' });
    const session = metadata['session'];
    if (session !== undefined && !isTerminalId(session)) throw new CommandError(`invalid session on ${id}`, 1, '', { error: 'bd_invalid_output' });
    return {
      id, title: row['title'], status: row['status'], deps, parents, labels, metadata,
      description: field(row, 'description'), acceptance: field(row, 'acceptance_criteria'), design: field(row, 'design'),
      assignee, issueType, updated, commentCount,
      ref: field(row, 'external_ref'), created_at: field(row, 'created_at'), closedAt: field(row, 'closed_at'), notes: field(row, 'notes'),
      ...(parent == null ? {} : { parent }),
      ...(typeof metadata['key'] === 'string' ? { key: metadata['key'] } : {}),
      ...(session === undefined ? {} : { session }),
      ...(typeof metadata['blocked_reason'] === 'string' ? { blockedReason: metadata['blocked_reason'] } : {}),
      ...(typeof metadata['blocked_question'] === 'string' ? { blockedQuestion: metadata['blocked_question'] } : {}),
      evidence: evidenceKeys.flatMap((name) => metadata[name] == null ? [] : [`${name}=${typeof metadata[name] === 'string' ? metadata[name] : JSON.stringify(metadata[name])}`]),
    };
  });
}

export function show(id: BeadId): Promise<Bead>;
export function show(id: BeadId, mode: 'raw'): Promise<string>;
export function show(id: BeadId, mode: 'exists'): Promise<void>;
export function show(id: BeadId, mode: 'optional'): Promise<Bead | undefined>;
export async function show(id: BeadId, mode?: 'raw' | 'exists' | 'optional'): Promise<Bead | string | void> {
  // bd exits 1 with this message for an unknown ID; classify it once here so every lookup refuses alike.
  const notFound = (error: unknown) => error instanceof CommandError && error.code === 1 && error.message.split('\n')[0] === `Issue ${id} not found`;
  const missing = (error: unknown): never => {
    if (!notFound(error)) throw error;
    throw new CommandError(`Issue ${id} not found`, 1, '', { error: 'bead_not_found', next: `bd history ${id}` });
  };
  if (mode === 'raw') return bd(['show', id, '--json']).catch(missing);
  if (mode === 'exists') {
    await bd(['show', '--json', '--', id]).catch(missing);
    return;
  }
  if (mode === 'optional') {
    const found = await beads(['show', '--json', '--', id]).catch((error: unknown) => { if (notFound(error)) return []; throw error; });
    return found[0];
  }
  const [bead] = await readBeads(['show', id]).catch(missing);
  if (bead?.id !== id) throw new CommandError(`bd show did not return ${id}`, 1, '', { error: 'bd_invalid_output' });
  return bead;
}

// Beads revisions are signed 64-bit integers. Never round them through a JS number.
export async function revisionOf(id: BeadId) {
  const rows: unknown = JSON.parse(await show(id, 'raw'), (key, value, context?: { source?: string }) =>
    key === 'revision' && typeof value === 'number' ? context?.source : value);
  const row: unknown = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  if (!object(row) || row['id'] !== id || !/^-?\d+$/.test(field(row, 'revision'))) throw new CommandError('missing revision; use Beads 1.4.2 or newer', 1, '', { error: 'revision_missing' });
  return field(row, 'revision');
}

export function previousOwners(epic: Bead): string[] {
  const value = epic.metadata['previous_owners'];
  if (value === undefined) return [];
  if (typeof value !== 'string' || !value.split(',').every(isConversation)) {
    throw new CommandError('invalid prior owners on ' + epic.id, 1, '', { error: 'invalid_owner_history' });
  }
  return value.split(',');
}

export function ownsReceipt(owner: Bead | TerminalId, author: string): boolean {
  if (typeof owner === 'string') return author === `o-${owner}`;
  return author === `o-${owner.session}` || previousOwners(owner).some(previous => author === `o-${previous}`);
}

/** A review is parentless in Beads but belongs to the work epic pinned at launch. */
export function reviewScope(bead: Pick<Bead, 'session' | 'metadata'>) {
  const scope = bead.metadata['scoped_epic'];
  return bead.metadata['review_head'] && isBeadId(scope) && bead.session && isConversation(bead.session) ? scope : undefined;
}

export async function workRoot(bead: Bead): Promise<Bead> {
  const scope = reviewScope(bead);
  if (scope) return show(scope);
  while (bead.parents[0]) bead = await show(bead.parents[0]);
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

export function taskEnding(task: Bead) {
  const ending = task.metadata['ending'];
  return task.status === 'closed' && (ending === 'canceled' || ending === 'replaced') ? ending : undefined;
}

export async function dispatchHold(bead: Bead): Promise<string | undefined> {
  const reason = bead.metadata['blocked_reason'];
  if (reason) return `held: ${bead.id} has blocked_reason=${String(reason)}`;
  for (const dep of bead.deps) {
    if (dep.type !== 'blocks') continue;
    const prerequisite = await show(dep.id);
    if (prerequisite.status !== 'closed') return `prerequisite_open: ${dep.id} blocks ${bead.id}`;
    const ending = taskEnding(prerequisite);
    if (ending) return `prerequisite_${ending}: ${dep.id} blocks ${bead.id}`;
    if (prerequisite.metadata['batch'] === true) {
      const pending = [...await children(dep.id)];
      const visited = new Set<BeadId>();
      for (const child of pending) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        if (child.status !== 'closed') return `prerequisite_open: ${child.id} blocks ${bead.id}`;
        if (taskEnding(child) === 'canceled') return `prerequisite_canceled: ${child.id} in ${dep.id} blocks ${bead.id}`;
        if (taskEnding(child) !== 'replaced') continue;
        for (const link of child.deps) {
          if (link.type === 'supersedes' && !visited.has(link.id)) pending.push(await show(link.id));
        }
      }
    }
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

export function batchRefreshKey(id: BeadId): `${typeof batchRefreshPrefix}${string}` {
  return `${batchRefreshPrefix}${Buffer.from(id).toString('hex')}`;
}

export function batchRefresh(epic: Bead, parent: Bead) {
  const receipt = field(epic.metadata, batchRefreshKey(parent.id));
  if (!receipt) return;
  const [phase, key, ref] = receipt.split(' ');
  if ((phase !== 'pending' && phase !== 'pulled') || !key || !slug(key) || !ref || ref !== parent.ref) {
    throw new CommandError(`batch refresh receipt disagrees with ${parent.id}`, 1, '', { error: 'batch_refresh_mismatch' });
  }
  return { phase, key };
}

export async function byRef(ref: string): Promise<Bead | undefined> {
  const rows = await readBeads(['list', '--all', '--limit', '0', '--external-ref', ref]);
  const [first, ...others] = rows;
  if (first && others.length) throw new CommandError(`duplicate external_ref: ${ref} (${rows.map((row) => row.id).join(', ')})`, 5, '', {
    error: 'duplicate_ref', next: `orch task show ${first.id}`,
  });
  return first;
}

export function requireUnclaimed(bead: Bead): void {
  if (/^[owrh]-/.test(bead.assignee)) throw new CommandError(`claimed bead: ${bead.id}; no pull`, 1, '', { error: 'bead_claimed' });
}

export async function caller(): Promise<{ readonly terminal: TerminalId; readonly actor: string; readonly snapshot: JsonObject }> {
  const { terminal, actor, snapshot, isWorker } = await callerTerminal().catch((error: unknown) => {
    if (error instanceof SyntaxError) throw new CommandError('hc get: invalid JSON', 1, '', { error: 'invalid_json' });
    throw error;
  });
  if (isWorker) throw new CommandError('orch cannot run from a worker or reviewer terminal', 1, '', { error: 'role_denied' });
  const owner = currentOwner() ?? terminal;
  return { terminal: owner, actor: currentOwner() ? `o-${owner}` as const : actor, snapshot };
}

export async function sessionId(): Promise<BeadId> {
  const terminal = callerId();
  const active = isTerminalId(terminal) ? (await activeEpics(terminal))[0]?.id : undefined;
  if (!active) throw new CommandError('no open epic for this terminal; run orch epic start', 1, '', { error: 'session_epic_required' });
  return active;
}

export async function openEpic(id: BeadId, terminal: TerminalId): Promise<Bead> {
  const epic = await show(id);
  if (isConversation(terminal) && epic.session === terminal && epic.status === 'closed') {
    throw new CommandError('epic closed before intake; check history before starting new work', 13, '', { error: 'session_epic_changed', next: 'orch epic history' });
  }
  if (epic.issueType !== 'epic' || epic.status !== 'open') throw new CommandError(`session epic ${id} must be an open epic`, 1, '', { error: 'session_epic_not_open' });
  if (epic.metadata['session'] !== terminal) throw new CommandError(`epic ${id} is not owned by calling terminal ${terminal}`, 1, '', { error: 'session_epic_not_owned' });
  return epic;
}

export async function databaseLock(): Promise<string> {
  // Beads are machine-wide: distinct worktrees and repos can import the same URL.
  const where = json(await bd(['where', '--json']), 'bd where');
  if (!object(where) || typeof where['path'] !== 'string') throw new CommandError('bd where: expected the active database path', 1, '', { error: 'bd_invalid_output' });
  return realpath(where['path']);
}

export async function sourceFolder(): Promise<string> {
  // The epic's planning source (epic start --source) is a reference, not necessarily a filesystem path.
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
    if (parent.status !== 'closed' && isConversation(session)) throw new CommandError('cannot adopt work from another open conversation', 1, '', { error: 'active_conversation' });
    if (parent.status !== 'open') continue;
    let state = 'finished';
    try {
      const terminal = json(await hc(['get', session, '--json']), 'hc get');
      state = object(terminal) ? field(terminal, 'state') : '';
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      if (error.code !== 3) {
        const info = error.info;
        throw new CommandError(`cannot inspect session ${session}: ${error.message}`, 1, '', {
          ...info, error: info.error && info.error !== 'failed' ? info.error : 'session_inspection_unavailable',
        });
      }
    }
    if (state === 'live') throw new CommandError(`conflict: ${bead.id} belongs to live session ${parentId} (${session})`);
    if (state !== 'finished') throw new CommandError(`cannot inspect session ${session}: ${state || 'missing terminal state'}`, 1, '', { error: 'session_inspection_unavailable' });
    if (context.adopt !== parentId) throw new CommandError(`orphan: ${bead.id} under ${parentId}; ask user, then --adopt ${parentId}`);
  }
  return previousSessions;
}

type Create = Fields & {
  readonly title: string;
  readonly labels?: string;
  readonly parent?: BeadId;
  readonly deps?: string;
  readonly metadata?: Readonly<Partial<Record<MetaKey, unknown>>>;
} & ({ readonly type: 'epic'; readonly body?: never } | { readonly type?: 'task'; readonly body: string });

export async function create(issue: Create): Promise<BeadId> {
  const metadata = flag('--metadata', issue.metadata === undefined ? undefined : JSON.stringify(issue.metadata));
  const args = issue.type === 'epic'
    ? ['--type', 'epic', ...metadata, '--actor', issue.actor, '--silent', '--', issue.title]
    : ['--silent', '--allow-empty-description', '--body-file', '-', ...flag('--type', issue.type), ...flag('--parent', issue.parent),
      '--actor', issue.actor, '--title', issue.title, ...flag('--status', issue.status), ...flag('--labels', issue.labels),
      ...flag('--acceptance', issue.acceptance), ...flag('--design-file', issue.designFile), ...metadata,
      ...flag('--deps', issue.deps), ...flag('--external-ref', issue.externalRef)];
  const id = (await bd(['create', ...args], issue.body === undefined ? undefined : { input: issue.body })).trim();
  if (!isBeadId(id)) throw new CommandError(`bd create did not return ${issue.type === 'epic' ? 'an epic' : 'a bead'} ID`, 1, '', { error: 'bd_invalid_output' });
  return id;
}
