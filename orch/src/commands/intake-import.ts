import { addComment, bd, isBeadId } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, run, withLocks } from '../adapters/exec.ts';
import {
  batchRefresh, batchRefreshKey, byRef, caller, databaseLock, field, inspectParents, json, object, openEpic, readBeads, requireUnclaimed, sessionId, show, slug,
} from './intake-data.ts';
import type { IntakeBead } from './intake-data.ts';

const usage = 'usage: orch import <linear|jira|github> <url> [--key <key>] [--blocker] [--adopt <epic>]';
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
  if (!slug(worker) || (worker !== `w-${key}` && !worker.startsWith(`w-${key}-`))) {
    throw new CommandError('dispatch worker must be w-<key> or w-<key>-<slug>');
  }
}

function timestamp(value: string): string | undefined {
  const [, seconds, fraction = ''] = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value) ?? [];
  return seconds && Number.isFinite(Date.parse(`${seconds}Z`)) ? `${seconds}.${fraction.padEnd(9, '0')}Z` : undefined;
}

async function pull(input: Ticket, actor: string, expected?: BeadId): Promise<IntakeBead> {
  const env = input.tracker === 'github' ? {
    ...process.env, GITHUB_TOKEN: (await run('gh', ['auth', 'token'])).trim(), GITHUB_OWNER: input.owner, GITHUB_REPO: input.repo,
  } : undefined;
  const args = [input.tracker, 'pull', input.identifier, '--json', ...(input.tracker === 'linear' ? ['--relations'] : [])];
  let watermark: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await byRef(input.ref);
    if (expected && current?.id !== expected) throw new CommandError(`reference no longer identifies ${expected}`, 13);
    if (current) requireUnclaimed(current);
    const result = json(await bd(args, env ? { env } : undefined), 'pull');
    const stats = object(result) ? result['stats'] : undefined;
    if (!object(result) || !object(stats) || typeof stats['skipped'] !== 'number' || (stats['errors'] ?? 0) !== 0) {
      throw new CommandError(`pull failed: ${input.ref}`);
    }
    if (stats['skipped'] === 0) break;
    if (attempt === 0) {
      watermark = timestamp(field(result, 'last_sync'));
      continue;
    }
    const skipped = await byRef(input.ref);
    if (skipped) {
      requireUnclaimed(skipped);
      const updated = timestamp(skipped.updated);
      if (updated && watermark && updated <= watermark) return skipped;
      await addComment(skipped.id, actor, 'event=blocked reason=pull-skipped');
      await bd(['update', skipped.id, '--set-metadata', 'blocked_reason=pull-skipped', '--actor', actor]);
    }
    throw new CommandError(`held: second pull skipped ${input.ref} after local changes; no dispatch`);
  }
  const after = await byRef(input.ref);
  if (!after) throw new CommandError(`pull did not produce external_ref=${input.ref}`);
  requireUnclaimed(after);
  return show(after.id);
}

async function attachToSession(bead: IntakeBead, epic: IntakeBead, context: ImportContext): Promise<void> {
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

async function claim(bead: IntakeBead, key: string, { worker, mode }: Claim): Promise<BeadId> {
  requireUnclaimed(bead);
  if (bead.status === 'closed') throw new CommandError(`not ready: ${bead.id} is closed; no claim`);
  if (bead.metadata['batch'] === true) throw new CommandError('batch parents are never claimed');
  for (const dep of bead.deps) {
    if (dep.type !== 'blocks') continue;
    const status = dep.status || (await show(dep.id)).status;
    if (status !== 'closed') throw new CommandError(`not ready: ${bead.id}; no claim`);
  }
  if (bead.status !== 'open' || bead.assignee) {
    try {
      await bd(['update', bead.id, '--status', 'open', '--assignee', '', '--if-status', bead.status, '--if-assignee', bead.assignee, '--actor', worker]);
    } catch (error) {
      if (!(error instanceof CommandError) || error.code !== 13) throw error;
      throw new CommandError(`race: ${bead.id} changed before claim; nothing claimed`, 13);
    }
  }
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

async function restoreFollowUp(before: IntakeBead, actor: string): Promise<void> {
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

async function importLocked(input: Ticket, epic: IntakeBead, context: ImportContext): Promise<BeadId> {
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
  let after: IntakeBead;
  try {
    after = await pull(input, context.actor);
  } finally {
    if (followUp) await restoreFollowUp(followUp, context.actor);
  }
  if (expected !== undefined && after.id !== expected) throw new CommandError(`pull changed bead identity for ${expected}`, 13);
  if (before) await auditBodyChange(before, after, context.actor);
  if (context.blocker) return after.id;
  await attachToSession(after, epic, context);
  if (!context.worker) return after.id;
  const current = await show(after.id);
  requireUnclaimed(current);
  if (current.status === 'closed') {
    await bd(['update', current.id, '--status', 'blocked', '--if-status', current.status, '--if-assignee', current.assignee, '--actor', context.actor]);
    await addComment(current.id, context.actor, 'event=blocked reason=remote-closed');
    throw new CommandError(`remote closed: ${current.id} blocked; ask user before dispatch`);
  }
  const previousMode = before?.metadata['mode'];
  // A native pull can remove local metadata. Restore the pre-pull mode as part of the claim.
  const mode = context.dispatch && (typeof previousMode === 'string' ? previousMode : context.dispatch.mode);
  return claim(current, context.key, { worker: context.worker, ...(mode === undefined ? {} : { mode }) });
}

async function runImport(tracker: string, ref: string, options: ImportOptions): Promise<BeadId> {
  const input = await ticket(tracker, ref);
  const key = options.key || input.identifier.toLowerCase();
  if (!slug(key)) throw new CommandError('invalid key');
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

// Call only on first dispatch, with a slot already available and before writing task fields.
export function repullAndClaim(input: { readonly tracker: Tracker; readonly url: string; readonly key: string; readonly worker: string }): Promise<BeadId> {
  return runImport(input.tracker, input.url, { key: input.key, worker: input.worker, adopt: '', blocker: false });
}

// Caller holds the epic and database locks and has verified the epic owner.
export async function claimTrackerTaskLocked(input: { readonly tracker: Tracker; readonly url: string; readonly key: string; readonly worker: string; readonly bead: BeadId; readonly mode: string }, epic: IntakeBead, actor: string): Promise<BeadId> {
  checkWorker(input.worker, input.key);
  return importLocked(await ticket(input.tracker, input.url), epic,
    { key: input.key, worker: input.worker, epic: epic.id, actor, adopt: '', blocker: false, dispatch: input });
}

async function auditBodyChange(before: IntakeBead, after: IntakeBead, actor: string): Promise<void> {
  if (before.title === after.title && before.description === after.description) return;
  const body = (item: IntakeBead) => JSON.stringify({ title: item.title, description: item.description });
  await addComment(after.id, actor, `event=note detail=remote body changed before dispatch\nBefore: ${body(before)}\nAfter: ${body(after)}`);
}

export async function refreshBatchParentLocked(parent: IntakeBead, epic: IntakeBead, source: { readonly tracker: Tracker; readonly actor: string }): Promise<void> {
  const { tracker, actor } = source;
  requireUnclaimed(parent);
  const receipt = batchRefresh(epic, parent);
  if (receipt?.phase === 'pending') throw new CommandError(`batch refresh completion is uncertain for ${parent.id}; inspect tracker state before resolving the receipt`, 2);
  const marker = batchRefreshKey(parent.id);
  const key = receipt?.key ?? field(parent.metadata, 'key');
  if (!slug(key)) throw new CommandError(`missing batch key on ${parent.id}`);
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

export async function claimLocalTaskLocked(bead: IntakeBead, epic: BeadId, assignment: Claim): Promise<BeadId> {
  const parent = bead.parents[0];
  if (parent !== epic && !(parent && (await show(parent)).parents.includes(epic))) {
    throw new CommandError(`${bead.id} is not in ${epic}`);
  }
  const key = field(bead.metadata, 'key');
  if (!slug(key)) throw new CommandError(`missing task key on ${bead.id}`);
  checkWorker(assignment.worker, key);
  if (bead.ref && /^https:\/\/(linear\.app\/|github\.com\/)|\/browse\/[A-Z0-9]+-\d+$/.test(bead.ref)) {
    throw new CommandError('tracker work must be re-pulled before claim');
  }
  return claim(bead, key, typeof bead.metadata['mode'] === 'string' ? { worker: assignment.worker } : assignment);
}

export async function claimLocalTask(input: { readonly bead: BeadId; readonly worker: string }): Promise<BeadId> {
  const { terminal } = await caller();
  const epic = sessionId();
  return withLocks({ group: { kind: 'epic', id: epic }, repo: await databaseLock() }, async () => {
    const bead = await show(input.bead);
    await openEpic(epic, terminal);
    return claimLocalTaskLocked(bead, epic, input);
  });
}
