import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandError, run } from './exec.ts';
import type { RunOptions } from './exec.ts';
import { isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';

declare const beadIdentity: unique symbol;
declare const commentIdentity: unique symbol;
export type BeadId = string & { readonly [beadIdentity]: true };
type CommentId = string & { readonly [commentIdentity]: true };

export type Bead = {
  readonly id: BeadId;
  readonly title: string;
  readonly status: string;
  readonly created_at: string;
  readonly issueType?: string;
  readonly parent?: BeadId;
  readonly assignee?: string;
  readonly key?: string;
  readonly session?: TerminalId;
  readonly blockedReason?: string;
  readonly blockedQuestion?: string;
  readonly generation?: number;
  readonly evidence: readonly string[];
  readonly blockers: readonly BeadId[];
};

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

function record(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rows(output: string): readonly unknown[] {
  const value: unknown = JSON.parse(output);
  if (!Array.isArray(value)) throw new CommandError('bd returned an invalid JSON list');
  return value;
}

export async function beads(args: readonly string[]): Promise<readonly Bead[]> {
  return rows(await bd(args)).map((row) => {
    if (!record(row)) throw new CommandError('bd returned an invalid bead');
    const { id, title, status, created_at, metadata, assignee, parent, issue_type: issueType, dependencies } = row;
    if (!isBeadId(id) || typeof title !== 'string' || typeof status !== 'string' || typeof created_at !== 'string') {
      throw new CommandError('bd returned an invalid bead');
    }
    if (parent != null && !isBeadId(parent)) throw new CommandError(`invalid parent ID on ${id}`);
    const { key, session, blocked_reason: blockedReason, blocked_question: question, gen } = record(metadata) ? metadata : {};
    const blockedQuestion = typeof question === 'number' ? String(question) : question;
    const generation = typeof gen === 'string' && /^[1-9]\d*$/.test(gen) ? Number(gen) : gen;
    if (key != null && key !== false && typeof key !== 'string') throw new CommandError(`invalid task key on ${id}`);
    const evidence = record(metadata) ? evidenceKeys.flatMap((name) => {
      const value = metadata[name];
      return value == null ? [] : [`${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`];
    }) : [];
    if (dependencies != null && !Array.isArray(dependencies)) throw new CommandError(`invalid dependencies on ${id}`);
    const blockers = dependencies?.flatMap((dependency: unknown) => {
      if (!record(dependency)) throw new CommandError(`invalid dependency type on ${id}`);
      const expanded = Object.hasOwn(dependency, 'dependency_type');
      const type = expanded ? dependency['dependency_type'] : dependency['type'];
      if (typeof type !== 'string' || !type.trim()) throw new CommandError(`invalid dependency type on ${id}`);
      if (type !== 'blocks') return [];
      const blocker = expanded ? dependency['id'] : dependency['depends_on_id'];
      if (!isBeadId(blocker)) throw new CommandError(`invalid blocking dependency on ${id}`);
      return [blocker];
    }) ?? [];
    return {
      id, title, status, created_at, evidence, blockers,
      ...(typeof issueType === 'string' ? { issueType } : {}),
      ...(parent == null ? {} : { parent }),
      ...(typeof assignee === 'string' ? { assignee } : {}),
      ...(typeof key === 'string' ? { key } : {}),
      ...(isTerminalId(session) ? { session } : {}),
      ...(typeof blockedReason === 'string' ? { blockedReason } : {}),
      ...(typeof blockedQuestion === 'string' && blockedQuestion ? { blockedQuestion } : {}),
      ...(typeof generation === 'number' && Number.isSafeInteger(generation) && generation > 0 ? { generation } : {}),
    };
  });
}

export async function comments(id: BeadId, options?: RunOptions): Promise<readonly BeadComment[]> {
  return rows(await bd(['comments', '--json', '--', id], options)).map((row) => {
    if (!record(row)) throw new CommandError('bd returned an invalid comment');
    const { id: raw, author, text, created_at } = row;
    const id = typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
    if (!isCommentId(id) || typeof author !== 'string' || typeof text !== 'string' || typeof created_at !== 'string') {
      throw new CommandError('bd returned an invalid comment');
    }
    return { id, author, text, created_at };
  });
}

export function children(epic: BeadId): Promise<readonly Bead[]> {
  return beads(['list', '--parent', epic, '--brief', '--all', '--limit', '0', '--json']);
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
