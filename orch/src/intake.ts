import { addComment, bd, isBeadId, batchRefresh, batchRefreshKey, byRef, caller, databaseLock, field, inspectParents, isFirstDispatchReady, json, normalizeKey, object, openEpic, readBeads, requireUnclaimed, sessionId, show, slug as intakeImportSlug, createBead, dispatchKeyLimit, idList, isDispatchKey, jsonArg, textField, activeEpics, comments, sourceFolder } from './bd.ts';
import type { BeadId, Bead, JsonObject } from './bd.ts';
import { CommandError, run, withLocks, sha256, readInput, requireOrchestrator, sections, textOption, uncertain, usage as taskUsage } from './exec.ts';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { status } from './session.ts';
import { eventField, byCommentCreation } from './events.ts';
import { requireAgyExclusive } from './launch.ts';
import { settle } from './settle.ts';
import { encode } from './activity.ts';
import { parseArgs } from 'node:util';
import { followUp, taskRecord } from './records.ts';

const usage = 'usage: orch task import <tracker-url> --key <key> [--blocker] [--adopt <epic>]';
type Tracker = 'linear' | 'jira' | 'github';
type Ticket = { readonly tracker: Tracker; readonly ref: string; readonly identifier: string; readonly owner: string; readonly repo: string };
type ImportOptions = { readonly key: string; readonly adopt: string; readonly blocker: boolean; readonly worker: string };
type Claim = { readonly worker: string; readonly mode?: string };
type ImportContext = ImportOptions & { readonly epic: BeadId; readonly actor: string; readonly dispatch?: { readonly bead: BeadId; readonly mode: string } };

async function ticket(tracker: string, ref: string): Promise<Ticket> {
  switch (tracker) {
    case 'linear': {
      const [, team, key] = /^https:\/\/linear\.app\/([^/?#]+)\/issue\/([A-Za-z0-9]+-\d+)(?:\/[^/?#]+)?$/.exec(ref) ?? [];
      if (!team || !key) throw new CommandError('expected Linear ticket URL');
      const identifier = key.toUpperCase();
      return { tracker, ref: `https://linear.app/${team}/issue/${identifier}`, identifier, owner: '', repo: '' };
    }
    case 'jira': {
      const [, site, key] = /^(https:\/\/[^/?#]+)\/browse\/([A-Za-z0-9]+-\d+)$/.exec(ref) ?? [];
      if (!site || !key) throw new CommandError('expected Jira ticket URL');
      const config = json(await bd(['config', 'get', 'jira.url', '--json']), 'bd config');
      const configured = object(config) ? field(config, 'value').replace(/\/$/, '') : '';
      if (site !== configured) throw new CommandError(`Jira URL must be on configured jira.url (${configured || 'unset'})`);
      const identifier = key.toUpperCase();
      return { tracker, ref: `${configured}/browse/${identifier}`, identifier, owner: '', repo: '' };
    }
    case 'github': {
      const [, owner, repo, identifier] = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)$/.exec(ref) ?? [];
      if (!owner || !repo || !identifier) throw new CommandError('expected GitHub issue URL');
      return { tracker, ref, identifier, owner, repo };
    }
    default: throw new CommandError(`unsupported tracker: ${tracker}`);
  }
}

function checkWorker(worker: string, key: string): void {
  if (!intakeImportSlug(worker) || (worker !== `w-${key}` && !worker.startsWith(`w-${key}-`))) {
    throw new CommandError('dispatch worker must be w-<key> or w-<key>-<slug>');
  }
}

async function pull(input: Ticket, actor: string, expected?: BeadId): Promise<Bead> {
  const env = input.tracker === 'github' ? {
    ...process.env, GITHUB_TOKEN: (await run('gh', ['auth', 'token'])).trim(), GITHUB_OWNER: input.owner, GITHUB_REPO: input.repo,
  } : undefined;
  const args = [input.tracker, 'pull', input.identifier, '--json', ...(input.tracker === 'linear' ? ['--relations'] : [])];
  const hold = async (reason: string, message: string): Promise<never> => {
    const held = await byRef(input.ref);
    if (held) {
      requireUnclaimed(held);
      await addComment(held.id, actor, `event=blocked reason=${reason}`);
      await bd(['update', held.id, '--set-metadata', `blocked_reason=${reason}`, '--actor', actor]);
    }
    throw new CommandError(message);
  };
  // bd counts both "local edit since last sync" and "remote equals local" as skipped, and every pull moves
  // last_sync forward. So a second skip with no bead write since the first pull means the ticket is unchanged.
  // updated_at has whole-second precision; bd's guard needs updated_at past the first pull's next-second
  // last_sync, so any write that can trip it shows up as a changed updated_at here.
  let firstUpdated: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await byRef(input.ref);
    if (expected && current?.id !== expected) throw new CommandError(`reference no longer identifies ${expected}`, 13);
    if (current) requireUnclaimed(current);
    const result = json(await bd(args, env ? { env } : undefined), 'pull');
    const stats = object(result) ? result['stats'] : undefined;
    if (!object(result) || !object(stats) || typeof stats['skipped'] !== 'number' || (stats['errors'] ?? 0) !== 0) {
      throw new CommandError(`pull failed: ${input.ref}`);
    }
    const warnings = Array.isArray(result['warnings']) ? result['warnings'] : [];
    if (warnings.some((warning) => typeof warning === 'string' && /\bnot found\b/i.test(warning))) {
      await hold('pull-not-found', `held: ${input.ref} not found in ${input.tracker}; no dispatch`);
    }
    if (stats['skipped'] === 0) break;
    if (attempt === 0) {
      firstUpdated = (await byRef(input.ref))?.updated;
      continue;
    }
    const second = await byRef(input.ref);
    if (second && firstUpdated !== undefined && second.updated === firstUpdated) break;
    await hold('pull-skipped', `held: second pull skipped ${input.ref} after local changes; no dispatch`);
  }
  const after = await byRef(input.ref);
  if (!after) throw new CommandError(`pull did not produce external_ref=${input.ref}`);
  requireUnclaimed(after);
  return show(after.id);
}

async function attachToSession(bead: Bead, epic: Bead, context: ImportContext): Promise<void> {
  const old = await inspectParents(bead, context);
  const sources = new Set(field(epic.metadata, 'source').split(/\s+/).filter(Boolean));
  const previousSize = sources.size;
  for (const parent of bead.parents) {
    if (parent === epic.id) continue;
    if (!old.includes(parent)) {
      const planning = await show(parent);
      sources.add(planning.ref || planning.id);
    }
    await bd(['dep', 'remove', bead.id, parent, '--actor', context.actor]);
  }
  if (sources.size > previousSize) {
    await bd(['update', epic.id, '--set-metadata', `source=${[...sources].join(' ')}`, '--actor', context.actor]);
  }
  if (!bead.parents.includes(epic.id)) await bd(['dep', 'add', bead.id, epic.id, '--type', 'parent-child', '--actor', context.actor]);
  if (old.some((parent) => parent === context.adopt)) await addComment(bead.id, context.actor, `event=adopted from=${context.adopt}`);
}

async function claim(bead: Bead, key: string, { worker, mode }: Claim): Promise<BeadId> {
  try {
    await bd(['update', bead.id, '--claim', '--actor', worker,
      ...(bead.metadata['key'] === key ? [] : ['--set-metadata', `key=${key}`]),
      ...(mode === undefined || bead.metadata['mode'] === mode ? [] : ['--set-metadata', `mode=${mode}`])]);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    throw new CommandError(`race: claim failed for ${bead.id}: ${error.message}`, error.code);
  }
  return bead.id;
}

async function restoreFollowUp(before: Bead, actor: string): Promise<void> {
  const after = await show(before.id);
  if (after.status === 'deferred' && !after.assignee && after.labels.includes('follow-up') &&
      ['repo', 'session'].every((key) => after.metadata[key] === before.metadata[key])) return;
  requireUnclaimed(after);
  const metadata = ['repo', 'session'].flatMap((key) => {
    const value = field(before.metadata, key);
    return value ? ['--set-metadata', `${key}=${value}`] : [];
  });
  await bd(['update', before.id, '--status', 'deferred', '--set-labels', before.labels.join(','), '--assignee', '', ...metadata, '--actor', actor]);
}

async function importLocked(input: Ticket, epic: Bead, context: ImportContext): Promise<BeadId> {
  const expected = context.dispatch?.bead;
  const exact = await byRef(input.ref);
  if (expected !== undefined && exact?.id !== expected) throw new CommandError(`reference no longer identifies ${expected}`, 13);
  const drafts = context.blocker ? [] : (await readBeads(['list', '--parent', epic.id, '--all', '--limit', '0', '--brief',
    '--metadata-field', `key=${context.key}`])).filter((row) => !row.ref);
  if (drafts.length > 1) throw new CommandError(`ambiguous local key: ${context.key}`);
  const [draft] = drafts;
  if (exact && draft) throw new CommandError(`reconciliation conflict: ${draft.id} and ${exact.id}; resolve duplicate identity before pulling`);
  const found = exact ?? draft;
  const before = found && await show(found.id);
  if (before) {
    requireUnclaimed(before);
    if (before.issueType === 'epic') throw new CommandError(`cannot import or adopt epic ${before.id}`);
    if (context.worker && before.metadata['batch'] === true) throw new CommandError('batch parents are never claimed');
    await inspectParents(before, context);
  }
  if (draft) await bd(['update', draft.id, '--external-ref', input.ref, '--actor', context.actor]);
  const followUp = context.blocker && before?.status === 'deferred' && !before.parents.length && before.labels.includes('follow-up') ? before : undefined;
  let after: Bead;
  try {
    after = await pull(input, context.actor);
  } finally {
    if (followUp) await restoreFollowUp(followUp, context.actor);
  }
  if (expected !== undefined && after.id !== expected) throw new CommandError(`pull changed bead identity for ${expected}`, 13);
  if (before) await auditBodyChange(before, after, context.actor);
  if (context.blocker) return after.id;
  if (!context.dispatch) await attachToSession(after, epic, context);
  if (!context.worker) return after.id;
  const current = await show(after.id);
  requireUnclaimed(current);
  if (current.status === 'closed') {
    await bd(['update', current.id, '--status', 'blocked', '--if-status', current.status, '--if-assignee', current.assignee, '--actor', context.actor]);
    await addComment(current.id, context.actor, 'event=blocked reason=remote-closed');
    throw new CommandError(`remote closed: ${current.id} blocked; ask user before dispatch`);
  }
  const [parent] = current.parents;
  const batch = parent && parent !== epic.id ? await show(parent) : undefined;
  if (!await isFirstDispatchReady(current, epic.id, batch)) throw new CommandError(`not ready: ${current.id}; no claim`);
  const previousMode = before?.metadata['mode'];
  // A native pull can remove local metadata. Restore the pre-pull mode as part of the claim.
  const mode = context.dispatch && (typeof previousMode === 'string' ? previousMode : context.dispatch.mode);
  return claim(current, context.key, { worker: context.worker, ...(mode === undefined ? {} : { mode }) });
}

async function runImport(tracker: string, ref: string, options: ImportOptions): Promise<BeadId> {
  const input = await ticket(tracker, ref);
  const key = normalizeKey(options.key || input.identifier);
  if (options.worker) checkWorker(options.worker, key);
  if (options.blocker && options.worker) throw new CommandError('--blocker cannot dispatch');
  const { actor, terminal } = await caller();
  const epic = sessionId();
  return withLocks({ group: { kind: 'epic', id: epic }, repo: await databaseLock() }, async () =>
    importLocked(input, await openEpic(epic, terminal), { ...options, key, epic, actor }));
}

export async function importTicket(args: readonly string[]): Promise<void> {
  const [tracker, ref, ...flags] = args;
  if (tracker === '--help') { console.log(usage); return; }
  if (!tracker || !ref) throw new CommandError(usage);
  let key = '', adopt = '', blocker = false;
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index];
    if (flag === '--blocker') { blocker = true; continue; }
    if (flag !== '--key' && flag !== '--adopt') throw new CommandError(`unknown option: ${flag}`);
    const value = flags[++index];
    if (!value || value.startsWith('--')) throw new CommandError(`missing value for ${flag}`);
    if (flag === '--key') key = value;
    else if (isBeadId(value)) adopt = value;
    else throw new CommandError('invalid adoption epic ID');
  }
  console.log(`bead=${await runImport(tracker, ref, { key, worker: '', adopt, blocker })}`);
}

// Caller holds the epic and database locks and has verified the epic owner.
export async function claimTrackerTaskLocked(input: { readonly tracker: Tracker; readonly url: string; readonly key: string; readonly worker: string; readonly bead: BeadId; readonly mode: string }, epic: Bead, actor: string): Promise<BeadId> {
  checkWorker(input.worker, input.key);
  return importLocked(await ticket(input.tracker, input.url), epic,
    { key: input.key, worker: input.worker, epic: epic.id, actor, adopt: '', blocker: false, dispatch: input });
}

async function auditBodyChange(before: Bead, after: Bead, actor: string): Promise<void> {
  if (before.title === after.title && before.description === after.description) return;
  const body = (item: Bead) => JSON.stringify({ title: item.title, description: item.description });
  await addComment(after.id, actor, `event=note detail=remote body changed before dispatch\nBefore: ${body(before)}\nAfter: ${body(after)}`);
}

export async function refreshBatchParentLocked(parent: Bead, epic: Bead, source: { readonly tracker: Tracker; readonly actor: string }): Promise<void> {
  const { tracker, actor } = source;
  requireUnclaimed(parent);
  const receipt = batchRefresh(epic, parent);
  if (receipt?.phase === 'pending') throw new CommandError(`batch refresh completion is uncertain for ${parent.id}; inspect tracker state before resolving the receipt`, 2);
  const marker = batchRefreshKey(parent.id);
  const key = receipt?.key ?? field(parent.metadata, 'key');
  if (!intakeImportSlug(key)) throw new CommandError(`missing batch key on ${parent.id}`);
  if (!receipt && (parent.status === 'closed' || parent.metadata['blocked_reason'])) throw new CommandError(`batch parent ${parent.id} is closed or held`);
  if (!receipt && parent.metadata['orch_batch_refreshed'] === parent.ref) return;
  const input = await ticket(tracker, parent.ref);
  if (input.ref !== parent.ref || (await byRef(input.ref))?.id !== parent.id) {
    throw new CommandError(`batch parent ${parent.id} must own its canonical tracker reference ${input.ref}`);
  }
  const context = { epic: epic.id, actor, key, worker: '', blocker: false, adopt: '' };
  await inspectParents(parent, context);
  let refreshed = parent;
  if (!receipt) {
    await bd(['update', epic.id, '--set-metadata', `${marker}=pending ${key} ${input.ref}`, '--actor', actor]);
    refreshed = await pull(input, actor, parent.id);
    if (refreshed.id !== parent.id) throw new CommandError(`pull changed bead identity for ${parent.id}`);
    await auditBodyChange(parent, refreshed, actor);
    await bd(['update', epic.id, '--set-metadata', `${marker}=pulled ${key} ${input.ref}`, '--actor', actor]);
  }
  await attachToSession(refreshed, epic, context);
  const status = refreshed.status;
  const held = status === 'closed' || Boolean(refreshed.metadata['blocked_reason']);
  await bd(['update', parent.id, '--actor', actor, '--if-status', status, '--if-assignee', refreshed.assignee,
    '--set-metadata', 'batch=true', '--set-metadata', `key=${key}`,
    ...(status === 'closed' && !refreshed.metadata['blocked_reason'] ? ['--set-metadata', 'blocked_reason=remote-closed'] : []),
    ...(held ? [] : ['--set-metadata', `orch_batch_refreshed=${input.ref}`])]);
  await bd(['update', epic.id, '--unset-metadata', marker, '--actor', actor]);
  if (held) throw new CommandError(`batch parent ${parent.id} is closed or held after refresh`);
}

export async function claimLocalTaskLocked(bead: Bead, epic: BeadId, assignment: Claim): Promise<BeadId> {
  const parent = bead.parents[0];
  const batch = parent && parent !== epic ? await show(parent) : undefined;
  if (!await isFirstDispatchReady(bead, epic, batch)) throw new CommandError(`not ready: ${bead.id}; no claim`);
  const key = field(bead.metadata, 'key');
  if (!intakeImportSlug(key)) throw new CommandError(`missing task key on ${bead.id}`);
  checkWorker(assignment.worker, key);
  if (bead.ref && /^https:\/\/(linear\.app\/|github\.com\/)|\/browse\/[A-Z0-9]+-\d+$/.test(bead.ref)) {
    throw new CommandError('tracker work must be re-pulled before claim');
  }
  return claim(bead, key, typeof bead.metadata['mode'] === 'string' ? { worker: assignment.worker } : assignment);
}

const intakeTaskUsage = 'usage: orch task add --file <path|-> [--key <slug>]';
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
  if (base && !intakeImportSlug(localKey)) throw new CommandError(`invalid target key: ${localKey}`, 2);
  if (!title.trim()) throw new CommandError('task needs a nonempty title');
  if (!acceptance) throw new CommandError('task acceptance criteria must not be empty');
  if (Buffer.byteLength(acceptance) > 32_768) throw new CommandError('task acceptance criteria exceed 32 KiB');
  const blockers = idList(row['blockers'] ?? [], 'blockers');
  return { key, title, description, acceptance, design, blockers };
}

async function byKey(parent: BeadId, { key, title }: Definition): Promise<Bead | undefined> {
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
  readonly existing?: Bead;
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

async function addTask(args: readonly string[]): Promise<void> {
  if (args[0] !== 'add') throw new CommandError(intakeTaskUsage);
  const row = jsonArg(args.slice(1), intakeTaskUsage);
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
    const children = new Map<string, Bead>();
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

const intakeHandoffUsage = 'usage: orch task handoff --file <h.md> [--task <task>…] [--kind <kind>] [--flags <flags>]';
const kinds = { pi: 'pi', claude: 'claude', 'claude-code': 'claude', codex: 'codex', antigravity: 'agy', agy: 'agy', copilot: 'copilot' } as const;
type Kind = (typeof kinds)[keyof typeof kinds];
type Peer = { readonly tab: string; readonly terminal: TerminalId };
type Pointers = { readonly actor: string; readonly tasks: readonly BeadId[]; readonly epic: BeadId | undefined };

function kindOf(value: string): Kind {
  for (const [name, kind] of Object.entries(kinds)) if (value === name) return kind;
  throw new CommandError(`unsupported handoff agent kind: ${value || 'unknown'}`);
}

function peerFlags(value: string): string {
  const flags = value.trim().split(/\s+/).filter(Boolean);
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag !== '--watch' && flag !== '--auto' && flag !== '--track' && flag !== '--max') {
      throw new CommandError(`unsupported peer flag: ${flag}`);
    }
    if (seen.has(flag)) throw new CommandError(`duplicate peer flag: ${flag}`);
    seen.add(flag);
    if (flag === '--max' && !/^[1-9]\d*$/.test(flags[++i] ?? '')) throw new CommandError('--max requires a positive integer');
  }
  if (seen.has('--watch') && seen.has('--auto')) throw new CommandError('--watch and --auto are mutually exclusive');
  if (seen.has('--max') && !seen.has('--watch') && !seen.has('--auto')) throw new CommandError('--max requires --watch or --auto');
  return flags.join(' ');
}

function prompt(bead: BeadId, claimant: string, options: { readonly kind: Kind; readonly flags: string }): string {
  const { kind, flags } = options;
  const pointer = `Run bd prime, then bd show ${bead}.`;
  const plain = `${pointer} Do that work yourself on your own branch; when finished run bd close ${bead} --actor ${claimant}.`;
  const skill = kind === 'pi' ? '$skill:orchestrate-mode' : kind === 'claude' ? '/orchestrate-mode' : 'Load the orchestrate-mode skill with flags';
  const orchestrated = `${skill} ${flags}\n${pointer} Pass --from ${bead} when running orch session init.`;
  return `${flags ? orchestrated : plain}${kind === 'pi' ? ' ulw' : ''}`;
}

type Tab = { readonly id: string; readonly name: string; readonly terminals: readonly TerminalId[] };
type Space = { readonly id: string; readonly tabs: readonly Tab[] };
const hostId = /^[A-Za-z0-9._:-]+$/;

async function layout(): Promise<readonly Space[]> {
  const inventory = json(await run('herdr-app', ['ls']), 'herdr-app ls');
  const spaces = object(inventory) ? inventory['spaces'] : undefined;
  if (!Array.isArray(spaces)) throw new CommandError('herdr-app ls: invalid spaces');
  return spaces.map((space: unknown) => {
    if (!object(space) || !hostId.test(field(space, 'id')) || !Array.isArray(space['tabs'])) throw new CommandError('herdr-app ls: invalid space');
    const tabs = space['tabs'].map((tab: unknown) => {
      if (!object(tab) || !hostId.test(field(tab, 'id')) || !Array.isArray(tab['terminals'])) throw new CommandError('herdr-app ls: invalid tab');
      const terminals = tab['terminals'].flatMap((entry: unknown) => object(entry) && isTerminalId(entry['terminal']) ? [entry['terminal']] : []);
      return { id: field(tab, 'id'), name: field(tab, 'name'), terminals };
    });
    return { id: field(space, 'id'), tabs };
  });
}

async function verifyOverlap(tasks: readonly Bead[]): Promise<void> {
  if (!tasks.length) return;
  const fleet = json(await hc(['ls', '--json']), 'hc ls');
  const terminals = object(fleet) ? fleet['terminals'] : undefined;
  if (!Array.isArray(terminals)) throw new CommandError('hc ls: invalid terminals');
  const liveNames = terminals.flatMap((terminal: unknown) => {
    if (!object(terminal) || typeof terminal['state'] !== 'string') throw new CommandError('hc ls: invalid terminal');
    return terminal['state'] === 'finished' ? [] : [field(terminal, 'name')];
  });
  for (const item of tasks) {
    const key = field(item.metadata, 'key');
    if (!intakeImportSlug(key)) throw new CommandError(`cannot check overlap on ${item.id} without a task key`);
    const live = liveNames.find((name) => ['w', 'r'].some((role) => name === `${role}-${key}` || name.startsWith(`${role}-${key}-`)));
    if (!live) continue;
    const history = (await comments(item.id)).filter((comment) => comment.author.startsWith('o-')).toSorted(byCommentCreation);
    const last = history.map((comment) => eventField(comment.text.split('\n')[0] ?? '', 'event'))
      .findLast((event) => event === 'dispatched' || event === 'settled');
    if (last !== 'settled') throw new CommandError(`handoff overlap: ${item.id} has live worker or reviewer ${live}`);
  }
}

async function checkPeer(terminal: TerminalId, tab: string): Promise<Peer | undefined> {
  const snapshot = json(await hc(['get', terminal, '--json']), 'hc get');
  if (!hostId.test(terminal) || !object(snapshot) || field(snapshot, 'address') !== terminal || !Object.hasOwn(snapshot, 'parent')) {
    throw new CommandError('handoff peer cannot be verified');
  }
  if (snapshot['parent'] !== null && snapshot['parent'] !== '') throw new CommandError(`handoff peer ${terminal} is not top-level`);
  const status = object(snapshot['status']) ? field(snapshot['status'], 'state') : field(snapshot, 'status');
  if (snapshot['state'] === 'live' && status === 'working') return { tab, terminal };
  if (snapshot['state'] === 'finished' || status === 'blocked' || status === 'error') {
    throw new CommandError(`handoff peer ${terminal} did not start (${status || field(snapshot, 'state')})`);
  }
}

async function locatePeer(name: string): Promise<Peer | undefined> {
  const tabs = (await layout()).flatMap((space) => space.tabs.filter((tab) => tab.name === name));
  const [tab] = tabs;
  if (tabs.length > 1 || (tab && tab.terminals.length > 1)) throw new CommandError('ambiguous handoff peer tab');
  const terminal = tab?.terminals[0];
  if (tab && terminal) return checkPeer(terminal, tab.id);
}

function proof(metadata: JsonObject): Peer | undefined {
  const tab = field(metadata, 'handoff_tab');
  const terminal = metadata['handoff_terminal'];
  if (hostId.test(tab) && isTerminalId(terminal) && hostId.test(terminal)) return { tab, terminal };
}

async function openSourceTasks(bead: Bead, epic: BeadId | undefined): Promise<readonly Bead[]> {
  if (!epic || !bead.parents.includes(epic) || bead.status === 'closed' || bead.issueType !== 'task') {
    throw new CommandError(`${bead.id} is not an open task under ${epic}`);
  }
  if (bead.metadata['batch'] !== true) return [bead];
  const children = await readBeads(['list', '--parent', bead.id, '--all', '--limit', '0']);
  return [bead, ...children.filter((child) => child.status !== 'closed')];
}

async function recordCut(id: BeadId, peer: Peer, pointers: Pointers): Promise<void> {
  const event = `event=handed-off handoff=${id} tab=${peer.tab} terminal=${peer.terminal}`;
  for (const source of pointers.tasks.length ? pointers.tasks : [pointers.epic ?? id]) {
    if ((await comments(source)).some((comment) => comment.author === pointers.actor && comment.text === event)) continue;
    if (pointers.tasks.length) {
      const before = await show(source);
      if (!before.deps.some((dep) => dep.type === 'supersedes' && dep.id === id) &&
          !(await show(id)).deps.some((dep) => dep.type === 'supersedes' && dep.id === source)) {
        await verifyOverlap(await openSourceTasks(before, pointers.epic));
        await bd(['supersede', source, '--with', id, '--actor', pointers.actor]);
      }
    }
    await addComment(source, pointers.actor, event);
  }
  await bd(['update', id, '--unset-metadata', 'orch_intent', '--actor', pointers.actor]);
}

export async function handoff(args: readonly string[]): Promise<void> {
  const input = jsonArg(args, intakeHandoffUsage);
  const name = textField(input, 'slug');
  const title = textField(input, 'title');
  const description = textField(input, 'description');
  const request = textField(input, 'request', name);
  if (!intakeImportSlug(name) || !intakeImportSlug(request) || !title.trim() || !description.trim()) throw new CommandError('handoff needs a valid slug, request, title and description');
  const flags = peerFlags(textField(input, 'flags', ''));
  const tasks = idList(input['tasks'] ?? [], 'tasks');
  if (process.env['T3_MCP_URL']) throw new CommandError('T3 Code detected: unsupported host');
  const { terminal, actor, snapshot } = await caller();
  const status = snapshot['status'];
  const kind = kindOf(textField(input, 'kind', field(snapshot, 'agent') || (object(status) ? field(status, 'app') : '')));
  const configured = process.env['ORCH_EPIC'];
  if (configured && !isBeadId(configured)) throw new CommandError('invalid ORCH_EPIC');
  await bd(['ping']);
  const epic = isBeadId(configured) ? configured : (await activeEpics(terminal))[0]?.id;
  if (tasks.length && !epic) throw new CommandError('handoff task beads require an active epic');
  const receipt = `${epic ?? terminal}:handoff:${request}`;
  const signature = sha256(JSON.stringify({ name, title, description, kind, flags, tasks: [...tasks].sort() }));
  const result = await withLocks({ session: terminal, ...(epic ? { group: { kind: 'epic' as const, id: epic } } : {}),
    ...(kind === 'agy' ? { exclusive: 'agy' } : {}) }, async (signal) => {
    if (epic) await openEpic(epic, terminal);
    const [existing, ...duplicates] = await readBeads(['list', '--all', '--limit', '0', '--brief', '--metadata-field', `handoff_receipt=${receipt}`]);
    if (duplicates.length) throw new CommandError(`ambiguous handoff receipt ${receipt}`);
    if (existing) {
      if (existing.metadata['handoff_signature'] !== signature) throw new CommandError(`handoff request ${request} already has a different definition`);
      const confirmed = proof(existing.metadata);
      if (confirmed && !existing.metadata['orch_intent']) return { bead: existing.id, ...confirmed };
      const peer = confirmed ?? await locatePeer(`${name} (${existing.id})`);
      if (!peer) throw new CommandError(`unknown-state: unresolved handoff ${existing.id}; inspect the peer before retrying`);
      if (!confirmed) await saveProof(existing.id, actor, peer);
      await recordCut(existing.id, peer, { actor, tasks, epic });
      return { bead: existing.id, ...peer };
    }
    await requireAgyExclusive(kind);
    const sources: Bead[] = [];
    for (const task of tasks) {
      sources.push(...await openSourceTasks(await show(task), epic));
    }
    await verifyOverlap(sources);
    const space = (await layout()).find((candidate) => candidate.tabs.some((tab) => tab.terminals.includes(terminal)));
    if (!space) throw new CommandError(`herdr-app ls does not show the caller ${terminal} in a space`);
    const folder = await sourceFolder();
    const links = tasks.length ? tasks : epic ? [epic] : [];
    const id = await createBead(['--type', 'task', '--actor', actor, '--title', title,
      '--metadata', JSON.stringify({ repo: folder, handoff_receipt: receipt, handoff_signature: signature, orch_intent: receipt }),
      ...(links.length ? ['--deps', links.map((source) => `discovered-from:${source}`).join(',')] : [])], description);
    const claimant = `h-${name}`;
    await bd(['update', id, '--claim', '--actor', claimant]);
    const tabName = `${name} (${id})`;
    await run('herdr-app', ['do', 'tab.new', JSON.stringify({ name: tabName, space: space.id, folder, argv: [kind], task: prompt(id, claimant, { kind, flags }) })]);
    // tab.new can return before the terminal and its first agent turn are visible.
    for (let attempt = 0; attempt < 120; attempt++) {
      const peer = await locatePeer(tabName);
      if (peer) {
        await saveProof(id, actor, peer);
        await recordCut(id, peer, { actor, tasks, epic });
        return { bead: id, ...peer };
      }
      await delay(500, undefined, { signal });
    }
    throw new CommandError(`unknown-state: handoff ${id} did not show a working top-level peer after 60s`);
  });
  console.log(JSON.stringify(result));
}

async function saveProof(id: BeadId, actor: string, peer: Peer): Promise<void> {
  await bd(['update', id, '--set-metadata', `handoff_tab=${peer.tab}`, '--set-metadata', `handoff_terminal=${peer.terminal}`, '--actor', actor]);
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export async function task(args: readonly string[]): Promise<void> {
  const [verb, ...rest] = args;
  if (verb === 'settle') return settle(rest);
  if (verb === 'show') {
    if (rest.length !== 1 || !isBeadId(rest[0])) taskUsage('orch task show <task>');
    console.log(await bd(['show', rest[0], '--json'])); return;
  }
  if (verb === 'ready') {
    const { values } = parseArgs({ args: rest, options: { epic: { type: 'string' } } });
    return status([values.epic ?? sessionId(), '--ready']);
  }
  if (verb === 'import') {
    await requireOrchestrator();
    const [url, ...flags] = rest;
    if (!url || !flags.includes('--key')) taskUsage('orch task import <tracker-url> --key <key>');
    const tracker = url.startsWith('https://linear.app/') ? 'linear' : url.startsWith('https://github.com/') ? 'github' : 'jira';
    return importTicket([tracker, url, ...flags]);
  }
  if (verb === 'add' || verb === 'follow-up' || verb === 'handoff') {
    if (verb === 'handoff') await requireOrchestrator();
    const normalized: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] ?? '';
      if (arg === '--flags' && rest[i + 1] !== undefined) normalized.push(`--flags=${rest[++i]}`);
      else normalized.push(arg);
    }
    const { values } = parseArgs({ args: normalized, options: {
      ...(verb === 'add' ? { key: { type: 'string' } } as const : {}),
      file: { type: 'string' }, task: { type: 'string', multiple: true }, kind: { type: 'string' },
      flags: { type: 'string' }, 'flags-file': { type: 'string' },
    } });
    if (!values.file) taskUsage(`orch task ${verb} --file <path|->${verb === 'add' ? ' [--key <slug>]' : ''}${verb === 'follow-up' ? '  (file: "# Title" line, then the gap, its size and area)' : ''}`);
    const body = await readInput(values.file);
    const doc = sections(body);
    const key = slug(doc.title);
    if (!doc.title || (verb !== 'add' && !key)) taskUsage(verb === 'follow-up'
      ? 'file needs a "# Title" first line, then the gap, its size and area (for example under "## Description")'
      : 'file needs a "# Title" first line, then ## Description, ## Acceptance and ## Design sections');
    if (verb === 'follow-up') return followUp(doc.title, body);
    await requireOrchestrator();
    if (verb === 'add') {
      const explicitKey = typeof values.key === 'string' ? normalizeKey(values.key) : undefined;
      if (explicitKey === undefined && !key) taskUsage('file needs # Title');
      const boundary = key.lastIndexOf('-', dispatchKeyLimit);
      const dispatchKey = explicitKey ?? (key.length <= dispatchKeyLimit ? key : key.slice(0, boundary > 0 ? boundary : dispatchKeyLimit));
      const targets = (doc.sections.get('targets') ?? '').split('\n').filter((line) => line.trim()).map((line) => {
        const name = /^-\s+(.+)$/.exec(line)?.[1];
        if (!name || !slug(name)) taskUsage('## Targets needs one - <target> per line');
        return { key: slug(name), title: `${doc.title}: ${name}` };
      });
      return addTask(['add', '--json', JSON.stringify({ title: doc.title, key: dispatchKey, description: doc.sections.get('description') ?? '',
        acceptance: doc.sections.get('acceptance') ?? '', design: doc.sections.get('design') ?? '', targets })]);
    }
    const flags = await textOption(values, 'flags');
    try {
      return await handoff(['--json', JSON.stringify({ slug: key, title: doc.title, description: body,
        tasks: values.task ?? [], ...(values.kind ? { kind: values.kind } : {}), flags: flags ?? '' })]);
    } catch (error) {
      if (error instanceof CommandError && /unknown-state|peer.*(verified|top-level|start)|ambiguous handoff|launch connection lost|cannot open tab/.test(error.message)) uncertain(error.message);
      throw error;
    }
  }
  return taskRecord(verb, rest);
}
