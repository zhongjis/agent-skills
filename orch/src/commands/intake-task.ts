import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addComment, bd, isBeadId } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, withLocks } from '../adapters/exec.ts';
import {
  byRef, caller, createBead, databaseLock, dispatchKeyLimit, idList, isDispatchKey, inspectParents, jsonArg, object, openEpic, readBeads, requireUnclaimed,
  sessionId, show, slug, textField,
} from './intake-data.ts';
import type { IntakeBead, JsonObject } from './intake-data.ts';

const usage = 'usage: orch task add --file <path|-> [--key <slug>]';
type Definition = {
  readonly title: string;
  readonly key: string;
  readonly description: string;
  readonly acceptance: string;
  readonly design: string;
  readonly blockers: readonly BeadId[];
};

function definition(row: JsonObject, base?: Definition): Definition {
  const localKey = textField(row, 'key');
  const key = base ? `${base.key}-${localKey}` : localKey;
  const title = textField(row, 'title', base?.title);
  const description = textField(row, 'description', base?.description ?? '');
  const acceptance = textField(row, 'acceptance', base?.acceptance ?? '').trim();
  const design = textField(row, 'design', base?.design ?? '');
  if (!isDispatchKey(key)) {
    const subject = base ? `combined key for target "${localKey}"` : 'task key';
    throw new CommandError(`${subject} must be a lowercase slug (a-z, 0-9, - and _) of at most ${dispatchKeyLimit} characters, e.g. a2a-885`, 2);
  }
  if (base && !slug(localKey)) throw new CommandError(`invalid target key: ${localKey}`, 2);
  if (!title.trim()) throw new CommandError('task needs a nonempty title');
  if (!acceptance) throw new CommandError('task acceptance criteria must not be empty');
  if (Buffer.byteLength(acceptance) > 32_768) throw new CommandError('task acceptance criteria exceed 32 KiB');
  const blockers = idList(row['blockers'] ?? [], 'blockers');
  return { key, title, description, acceptance, design, blockers };
}

async function byKey(parent: BeadId, { key, title }: Definition): Promise<IntakeBead | undefined> {
  const matches = await readBeads(['list', '--all', '--limit', '0', '--brief', '--parent', parent, '--metadata-field', `key=${key}`]);
  if (matches.length > 1) throw new CommandError(`ambiguous local key: ${key}`);
  const existing = matches[0];
  if (existing && existing.title !== title) {
    throw new CommandError(`key "${key}" already belongs to ${existing.id}: "${existing.title}" conflicts with "${title}"`);
  }
  return existing;
}

type Placement = {
  readonly parent: BeadId;
  readonly actor: string;
  readonly ref?: string;
  readonly batch?: boolean;
  readonly existing?: IntakeBead;
};

async function putTask(def: Definition, placement: Placement): Promise<BeadId> {
  const dir = await mkdtemp(join(tmpdir(), 'orch-design-'));
  try {
    const file = join(dir, 'design');
    await writeFile(file, def.design, { mode: 0o600 });
    return await saveTask(def, placement, file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function saveTask(def: Definition, { parent, actor, ref, batch, existing }: Placement, file: string): Promise<BeadId> {
  const metadata = { key: def.key, ...(batch ? { batch: true } : {}) };
  const fields = ['--actor', actor, '--title', def.title, '--acceptance', def.acceptance, '--design-file', file];
  let id: BeadId;
  if (existing) {
    requireUnclaimed(existing);
    if (existing.issueType !== 'task' || existing.status === 'closed') throw new CommandError(`cannot redefine ${existing.id}`);
    if ((existing.metadata['batch'] === true) !== Boolean(batch)) throw new CommandError(`cannot change batch role of ${existing.id}`);
    if (def.blockers.includes(existing.id)) throw new CommandError('a task cannot block itself');
    await bd(['update', existing.id, ...fields, '--body-file', '-', '--allow-empty-description', '--set-metadata', `key=${def.key}`,
      ...(ref && !existing.ref ? ['--external-ref', ref] : [])], { input: def.description });
    for (const previous of existing.parents) {
      if (previous !== parent) await bd(['dep', 'remove', existing.id, previous, '--actor', actor]);
    }
    if (!existing.parents.includes(parent)) await bd(['dep', 'add', existing.id, parent, '--type', 'parent-child', '--actor', actor]);
    id = existing.id;
  } else {
    id = await createBead(['--type', 'task', '--parent', parent, '--metadata', JSON.stringify(metadata),
      ...fields, ...(ref ? ['--external-ref', ref] : [])], def.description);
  }
  for (const blocker of def.blockers) {
    if (!existing?.deps.some((dep) => dep.id === blocker && dep.type === 'blocks')) {
      await bd(['dep', 'add', id, blocker, '--type', 'blocks', '--actor', actor]);
    }
  }
  return id;
}

export async function task(args: readonly string[]): Promise<void> {
  if (args[0] !== 'add') throw new CommandError(usage);
  const row = jsonArg(args.slice(1), usage);
  const base = definition(row);
  const ref = textField(row, 'external_ref', '').trim();
  const adopt = textField(row, 'adopt', '');
  if (adopt && !isBeadId(adopt)) throw new CommandError('invalid adoption epic ID');
  const rawTargets: unknown = row['targets'] ?? [];
  if (!Array.isArray(rawTargets)) throw new CommandError('targets must be an array');
  const targets = rawTargets.map((entry: unknown) => {
    if (!object(entry)) throw new CommandError('expected a target object');
    const target = definition(entry, base);
    return { ...target, blockers: [...new Set([...base.blockers, ...target.blockers])] };
  });
  if (new Set(targets.map((target) => target.key)).size !== targets.length) throw new CommandError('duplicate target key');
  const epic = sessionId();
  const { actor, terminal } = await caller();
  const result = await withLocks({ group: { kind: 'epic', id: epic }, repo: await databaseLock() }, async () => {
    await openEpic(epic, terminal);
    for (const id of new Set([...base.blockers, ...targets.flatMap((target) => target.blockers)])) await show(id);
    const keyed = await byKey(epic, base);
    const referenced = ref ? await byRef(ref) : undefined;
    if (keyed && ((keyed.ref && keyed.ref !== ref) || (referenced && keyed.id !== referenced.id))) {
      throw new CommandError(`reconciliation conflict for key ${base.key}`);
    }
    const match = referenced ?? keyed;
    const existing = match && await show(match.id);
    const previous = existing ? await inspectParents(existing, { epic, adopt }) : [];
    const children = new Map<string, IntakeBead>();
    if (existing) {
      for (const target of targets) {
        const keyedChild = await byKey(existing.id, target);
        if (keyedChild) children.set(target.key, await show(keyedChild.id));
      }
    }
    const bead = await putTask(base, { parent: epic, actor, ref, batch: targets.length > 0, ...(existing ? { existing } : {}) });
    if (previous.some((id) => id === adopt)) await addComment(bead, actor, `event=adopted from=${adopt}`);
    const ids: BeadId[] = [];
    for (const target of targets) {
      const child = children.get(target.key);
      ids.push(await putTask(target, { parent: bead, actor, ...(child ? { existing: child } : {}) }));
    }
    return { bead, targets: ids };
  });
  console.log(JSON.stringify(result));
}
