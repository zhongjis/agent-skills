import { reviewPlan } from './review-plan.ts';
import { permissionOf, modeWords } from './delivery.ts';
import { takeover } from './takeover.ts';
import { addressOf, bindingOf, callerId, currentOwner, isConversation, saveBinding, type Settings, withLocks, requireOrchestrator, offFence } from './conversation.ts';
import { mkdir, readFile, rename, rm, writeFile, access, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { isBeadId, reviewScope, previousOwners, ownsReceipt, activeEpics, addComment, bd, beads, children, close, create, dep, field, json, object, readBeads, show, comments, isBatchOf, isFirstDispatchReady, metadataField } from './bd.ts';
import type { BeadId, Bead, BeadComment } from './bd.ts';
import { CommandError, sha256, stateDir, executable, run, inline, usage, git } from './exec.ts';
import { hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { constants, existsSync } from 'node:fs';
import { githubRepoOf, sourceOrigins } from './git-repo.ts';
import { listener, prNotice, problem, resetDeliveries } from './notifications.ts';
import { encode, type TerminalFact } from './activity.ts';
import { byCommentId, byCommentCreation, commentStamp, eventField, finished, parseEvent, parseHistory, recordedFacts, taskPullRequests, unreadReports, wakesLead, isActiveMode } from './events.ts';
import { assets, playbooks, savedPlaybook } from './playbook.ts';
import { workerAssignment } from './launch.ts';
import { agentFact, observeTerminals, watch } from './watch.ts';
import { permissions, emit, isTaskMode, outputFlags, requiredFlag, modeOf, type Permission, type ModeFlags, stringFlag, usageLine } from './flags.ts';

export type ActiveSession = { readonly epic: BeadId; readonly mode: string };

function sessionGroup(terminal: TerminalId) {
  return { group: { kind: 'epic', id: `session:${terminal}` } } as const;
}

function activePath(terminal: TerminalId): string {
  return join(stateDir(), 'sessions', `active-${sha256(terminal)}.json`);
}

export async function readActiveSession(terminal: TerminalId): Promise<ActiveSession | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(activePath(terminal), 'utf8'));
    if (typeof value === 'object' && value !== null && 'epic' in value && isBeadId(value.epic)
      && 'mode' in value && isActiveMode(value.mode)) {
      return { epic: value.epic, mode: value.mode };
    }
    throw new CommandError('Invalid local orch session state', 1, '', { error: 'invalid_session_state' });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function saveActiveSession(terminal: TerminalId, session: ActiveSession, signal: AbortSignal): Promise<void> {
  const file = activePath(terminal);
  const pending = `${file}.${process.pid}.tmp`;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(pending, JSON.stringify(session), { mode: 0o600, signal });
    signal.throwIfAborted();
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}

export function clearActiveSession(terminal: TerminalId): Promise<void> {
  return rm(activePath(terminal), { force: true });
}

const helperPaths = ['ORCH_REVIEW_DIFF', 'ORCH_ASSETS_DIR', 'ORCH_MODE_SKILL_DIR'] as const;
const workerRoleFiles = { worker: 'contracts/worker.md', reviewer: 'contracts/reviewer.md' } as const;
const startUsage = '--name <slug> [--mode <manual|watch|auto>] [--manual] [--watch] [--auto] [--max <n> | --clear-max] [--track | --clear-track] [--source <ref>] [--from <handoff>] [--related <epic>] [--json | --text]';

type JsonFlags = { readonly json: boolean };

async function doctor({ json }: JsonFlags): Promise<void> {
  const hasBd = executable('bd');
  const hasHc = executable('hc');
  let rawVersion = '';
  let versionError: string | undefined;
  let versionExit = 1;
  if (hasBd) {
    try {
      rawVersion = (await bd(['--version'])).trim();
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      versionError = error.message;
      versionExit = error.code;
    }
    const [, major = '0', minor = '0', patch = '0', prerelease] = /^bd version (\d+)\.(\d+)\.(\d+)(-[\w.-]+)?\b/.exec(rawVersion) ?? [];
    if (+major < 1 || (+major === 1 && (+minor < 3 || (+minor === 3 && (+patch < 4 || (+patch === 4 && prerelease)))))) {
      versionError ??= `bd >= 1.3.4 required; found ${rawVersion || 'unknown version'}`;
    }
  }
  const bdMessage = hasBd ? versionError : 'bd not found on PATH';
  const hcMessage = hasHc ? undefined : 'hc not found on PATH';
  const helpers = await Promise.all(helperPaths.map(async (name) => {
    const path = process.env[name] || null;
    if (!path) return { name, path, ok: false, message: `${name} is not configured` };
    try {
      const skillDir = name !== 'ORCH_REVIEW_DIFF';
      const file = await stat(path);
      if (skillDir ? !file.isDirectory() : !file.isFile()) throw new CommandError(`${name} has an invalid path: ${path}`, 1, '', { error: 'invalid_helper_path' });
      if (skillDir) {
        const assets = name === 'ORCH_ASSETS_DIR' ? ['contracts/common.md', ...Object.values(workerRoleFiles), 'contracts/council.md', 'references/verify.md', 'references/publish.md', 'references/inbox.md', ...playbooks.map(name => 'playbooks/' + name + '.md')] : ['SKILL.md'];
        for (const asset of assets) {
          const file = join(path, asset);
          if (!(await stat(file)).isFile()) throw new CommandError(`${file} is not a file`, 1, '', { error: 'invalid_helper_path' });
          await access(file, constants.R_OK);
        }
      } else await access(path, constants.X_OK);
      return { name, path, ok: true };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { name, path, ok: false, message: `${name}: ${error.message}` };
    }
  }));
  const checks = [
    { name: 'bd', version: /^bd version (\S+)/.exec(rawVersion)?.[1] ?? null, ok: bdMessage === undefined, ...(bdMessage ? { message: bdMessage } : {}) },
    { name: 'hc', ok: hasHc, ...(hcMessage ? { message: hcMessage } : {}) },
    ...helpers,
  ];
  const failure = (hasBd ? hcMessage ?? versionError : bdMessage) ?? helpers.find((check) => !check.ok)?.message;
  emit(json, { ok: failure === undefined, checks }, failure === undefined ? `orch doctor: ${rawVersion}; hc available\n${helpers.map(({ name, path }) => `${name}: ${path}`).join('\n')}` : undefined);
  // A failing `bd --version` keeps bd's own exit code, as before.
  const exit = hasBd && hasHc && failure === versionError ? versionExit : 1;
  if (failure !== undefined) throw new CommandError(failure, exit, '', { error: 'doctor_failed' });
}

type Defaults = Omit<ModeFlags<Permission>, 'mode'> & { readonly mode?: Permission; readonly manual?: boolean; readonly watch?: boolean; readonly auto?: boolean; readonly clearMax: boolean; readonly clearTrack: boolean };
const defaultFlags = {
  mode: { kind: 'enum', values: permissions, optional: true, brief: 'Default for new tasks.' },
  manual: { kind: 'boolean', optional: true, withNegated: false, brief: 'Use manual mode.' },
  watch: { kind: 'boolean', optional: true, withNegated: false, brief: 'Use watch mode.' },
  auto: { kind: 'boolean', optional: true, withNegated: false, brief: 'Use auto mode.' },
  track: { kind: 'boolean', default: false, withNegated: false, brief: 'Enable ticket tracking.' },
  clearTrack: { kind: 'boolean', default: false, withNegated: false, brief: 'Disable ticket tracking.' },
  max: stringFlag('Maximum working agents.', 'n'),
  clearMax: { kind: 'boolean', default: false, withNegated: false, brief: 'Remove the working-agent limit.' },
} as const;

function defaults(flags: Defaults, saved?: Settings | null): Settings {
  if (flags.track && flags.clearTrack) usage('choose --track or --clear-track');
  if (flags.max !== undefined && flags.clearMax) usage('choose --max or --clear-max');
  const selected = permissions.filter(mode => flags[mode]);
  if (selected.length + Number(flags.mode !== undefined) > 1) usage('choose one mode');
  const mode = flags.mode ?? selected[0] ?? saved?.mode ?? 'manual';
  const max = flags.max ?? (flags.clearMax ? undefined : saved?.max);
  const track = !flags.clearTrack && (flags.track || saved?.track || false);
  return { mode, track, ...(max === undefined ? {} : { max }) };
}

type StartFlags = JsonFlags & Defaults & { readonly related?: string; readonly from?: string; readonly source?: string };

function startOptions(flags: StartFlags & Settings, slug: string) {
  const { from, source } = flags;
  modeOf(flags);
  if (!slug || slug.startsWith('-') || (from !== undefined && !isBeadId(from))) usage(`usage: orch epic start ${startUsage}`);
  return { slug, from,
    source: source === undefined ? '' : inline('source', source, 'pass one short planning reference') };
}

async function pingBeads(): Promise<void> {
  try {
    await bd(['ping']);
  } catch (error) {
    if (error instanceof CommandError) throw new CommandError('shared blocker: bd ping failed; restore the beads service before dispatch', 1, '', { error: 'bd_unreachable' });
    throw error;
  }
}

async function setContextLabel(terminal: TerminalId, label: string, signal: AbortSignal): Promise<void> {
  try {
    await hc(['label', addressOf(terminal), `orch-context=${label}`]);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof CommandError)) throw error;
    console.error(`warning: could not update orch-context label: ${error.message}`);
  }
}

function findPane(raw: string, terminal: TerminalId): string | undefined {
  const data = json(raw, 'herdr-app ls');
  if (!object(data) || !Array.isArray(data['spaces'])) return undefined;
  for (const space of data['spaces']) {
    if (!object(space) || !Array.isArray(space['tabs'])) continue;
    for (const tab of space['tabs']) {
      if (!object(tab) || !Array.isArray(tab['terminals'])) continue;
      for (const entry of tab['terminals']) {
        if (object(entry) && entry['terminal'] === terminal && typeof entry['pane'] === 'string') return entry['pane'];
      }
    }
  }
  return undefined;
}

function findPaneTitle(value: unknown, pane: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPaneTitle(item, pane);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (rec['id'] === pane) return typeof rec['title'] === 'string' ? rec['title'] : '';
  for (const child of Object.values(rec)) {
    const found = findPaneTitle(child, pane);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Names the pane `[o] <slug>`, or clears its mark without a slug. A marked pane keeps its name unless `replace` is set. */
async function markPane(terminal: TerminalId, slug: string | undefined, replace = false): Promise<void> {
  if (!executable('herdr-app')) return;
  try {
    const pane = findPane(await run('herdr-app', ['ls']), addressOf(terminal));
    if (!pane) return;
    const document = json(await hc(['connect'], { input: '{"jsonrpc":"2.0","id":1,"method":"doc.get","params":{"name":"herdr-app"}}\n' }), 'hc connect');
    const result = object(document) ? document['result'] : undefined;
    const name = object(result) ? findPaneTitle(result['value'], pane) ?? '' : '';
    const marked = name.startsWith('[o] ');
    if (slug === undefined ? !marked : marked && !replace) return;
    const title = slug === undefined ? '' : `[o] ${slug.replace(/[-_]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 4).join(' ')}`;
    await run('herdr-app', ['do', 'pane.rename', JSON.stringify({ pane, name: title })]);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
  }
}

async function repoRoot(): Promise<string> {
  try {
    return (await git(['rev-parse', '--show-toplevel'])).trimEnd();
  } catch (error) {
    if (error instanceof CommandError) return process.cwd();
    throw error;
  }
}

function handoffActor(bead: Bead): string | undefined {
  return bead.issueType === 'task' && bead.parent === undefined && bead.assignee?.startsWith('h-') ? bead.assignee : undefined;
}

async function start(flags: StartFlags, slug: string): Promise<void> {
  if (!slug || slug.startsWith('-')) usage(`usage: orch epic start ${startUsage}`);
  const terminal = await requireOrchestrator();
  const actor = `o-${terminal}`;
  await pingBeads();
  const [pinned] = await activeEpics(terminal);
  await withLocks({ session: terminal, ...(pinned ? { group: { kind: 'epic', id: pinned.id } } : {}) }, async (signal) => {
    const saved = (await bindingOf(terminal))?.settings;
    const settings = defaults(flags, saved);
    const options = startOptions({ ...flags, ...settings }, slug);
    if (flags.related !== undefined) {
      if (!isBeadId(flags.related) || pinned || flags.from) usage('--related requires a new epic and one completed predecessor');
      const prior = await show(flags.related);
      if (prior.status !== 'closed' || prior.issueType !== 'epic' || prior.session !== terminal) usage('expected a closed epic of this conversation');
    }
    if (options.from) {
      const handoff = await show(options.from, 'optional');
      if (!handoff || handoff.status !== 'in_progress' || !handoffActor(handoff)) {
        throw new CommandError(`${options.from} is not an active handoff task`, 1, '', { error: 'handoff_not_active' });
      }
    }
    const [existing] = await activeEpics(terminal);
    if (existing?.id !== pinned?.id) throw new CommandError('session epic changed before start; retry', 1, '', { error: 'session_epic_changed' });
    const repo = await repoRoot();
    if (settings.mode !== 'manual') {
      const source = (existing && field(existing.metadata, 'repo')) || repo;
      const origins = await sourceOrigins(source);
      if (!githubRepoOf(origins)) {
        throw new CommandError(`no_pr_host: ${source} origin ${origins.join(', ') || 'none'} is not a supported PR host; --mode watch|auto needs GitHub PRs`);
      }
    }
    const epic = existing?.id ?? await create({ type: 'epic', actor, title: options.slug, metadata: { repo, session: terminal, source: options.source } });
    if (options.from) await dep.add(epic, options.from, { actor, type: 'discovered-from' });
    if (isBeadId(flags.related)) await dep.add(epic, flags.related, { actor, type: 'discovered-from' });
    const mode = modeLine(settings);
    await addComment(epic, actor, mode);
    signal.throwIfAborted();
    if (isConversation(terminal)) await saveBinding(terminal, { terminal: addressOf(terminal), settings });
    else await saveActiveSession(terminal, { epic, mode }, signal);
    signal.throwIfAborted();
    await rm(offFence(terminal), { force: true });
    await setContextLabel(terminal, 'orch:orchestrator', signal);
    await markPane(terminal, options.slug, true);
    signal.throwIfAborted();
    emit(flags.json, { epic, reused: existing !== undefined }, `epic=${epic}`);
  });
}

async function closeHandoffs(epics: readonly BeadId[]): Promise<void> {
  if (epics.length === 0) return;
  const sources = await dep.list(epics, 'discovered-from');
  for (const { id, status } of sources) {
    if (status === 'closed') continue;
    const handoff = await show(id, 'optional');
    const actor = handoff && handoffActor(handoff);
    if (actor && handoff?.status === 'in_progress') await close(id, { actor });
  }
}

/** Ends orchestrator mode locally. Open reviews keep the orchestrator label and the pane mark (`reviews` names the epic) for the reviews note. */
async function clearSession(terminal: TerminalId, signal: AbortSignal, reviews?: Bead): Promise<void> {
  const fence = offFence(terminal);
  await mkdir(dirname(fence), { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  await writeFile(fence, '', { mode: 0o600, signal });
  signal.throwIfAborted();
  await clearActiveSession(terminal);
  await setContextLabel(terminal, reviews ? 'orch:orchestrator' : '', signal);
  await markPane(terminal, reviews?.title);
}

/** Open review beads pinned to the epic (`scoped_epic` is their internal pin). */
function openReviews(epic: BeadId) {
  return readBeads(['list', '--status', 'open,in_progress,blocked,deferred', '--limit', '0', ...metadataField('scoped_epic', epic)]);
}

/** Orchestrator mode is on while the epic's latest mode record is not `--off`. */
export async function orchestratorModeOn(epic: BeadId): Promise<boolean> {
  const owner = currentOwner();
  if (owner) return !!(await bindingOf(owner))?.settings;
  return isActiveMode(latestMode(await comments(epic)));
}

/**
 * The epic a new review joins: the terminal's open epic, else a new one with orchestrator mode off. Unless orchestrator
 * mode is on, the terminal gets the orchestrator label and pane mark so compaction restores the reviews note.
 */
export async function reviewEpicUnlocked(terminal: TerminalId, input: { readonly open: Bead | undefined; readonly title: string; readonly repo: string }, signal: AbortSignal): Promise<BeadId> {
  const { open, title } = input;
  if (open && await orchestratorModeOn(open.id)) return open.id;
  const actor = `o-${terminal}`;
  let epic = open?.id;
  if (epic === undefined) {
    epic = await create({ type: 'epic', actor, title, metadata: { repo: input.repo, session: terminal, source: '' } });
    await addComment(epic, actor, modeLine((await bindingOf(terminal))?.settings ?? null));
    await rm(offFence(terminal), { force: true });
  }
  await setContextLabel(terminal, 'orch:orchestrator', signal);
  await markPane(terminal, open?.title ?? title);
  return epic;
}

/**
 * An epic with orchestrator mode off closes itself once its last child task and pinned review close; the reviews note
 * ends with its last review. Returns whether this closed the epic.
 */
export async function closeEpicIfDoneUnlocked(terminal: TerminalId, epic: BeadId, signal: AbortSignal): Promise<boolean> {
  const session = await show(epic);
  if (session.metadata['session'] !== terminal || session.status === 'closed') return false;
  if (isConversation(terminal)) {
    if ((await openReviews(epic)).length) return false;
    for (const { bead } of await epicTasks(epic)) {
      if (bead.status !== 'closed' || bead.metadata['cleanup_pending']) return false;
      if (bead.issueType === 'epic') continue;
      if (!finished(session, bead, await comments(bead.id))) return false;
    }
    await closeHandoffs([epic]);
    await close(epic, { actor: `o-${terminal}` });
    if (!await orchestratorModeOn(epic)) {
      await setContextLabel(terminal, '', signal);
      await markPane(terminal, undefined);
    }
    return true;
  }
  if (await orchestratorModeOn(epic) || (await openReviews(epic)).length) return false;
  await setContextLabel(terminal, '', signal);
  await markPane(terminal, undefined);
  if ((await children(epic)).some((child) => child.status !== 'closed')) return false;
  await close(epic, { actor: `o-${terminal}` });
  await closeHandoffs([epic]);
  return true;
}

async function stop({ json }: JsonFlags): Promise<void> {
  if (currentOwner()) return changeMode(null, json);
  const terminal = await requireOrchestrator();
  const actor = `o-${terminal}`;
  const known = await activeEpics(terminal).catch((error: unknown) => {
    if (!(error instanceof CommandError)) throw error;
    return undefined;
  });
  const pinned = known?.[0];
  await withLocks({ session: terminal, ...(pinned ? { group: { kind: 'epic', id: pinned.id } } : {}) }, async (signal) => {
    const read = async () => {
      const [epic] = await activeEpics(terminal);
      if (!epic) return undefined;
      const [on, reviews] = await Promise.all([orchestratorModeOn(epic.id), openReviews(epic.id)]);
      return { epic, on, reviews: reviews.length };
    };
    const current = await read().catch(async (error: unknown) => {
      if (!(error instanceof CommandError)) throw error;
      await clearSession(terminal, signal);
      await pingBeads();
      throw error;
    });
    const epic = current?.epic;
    if (epic && epic.id !== pinned?.id) throw new CommandError('session epic changed before stop; retry', 1, '', { error: 'session_epic_changed' });
    const pending = async (id: BeadId) => (await children(id)).filter((child) => child.status !== 'closed').length + (current?.reviews ?? 0);
    if (current && !current.on) {
      // Orchestrator mode is already off (a review-only epic): change nothing.
      emit(json, { epic: current.epic.id, closed: false, open_children: await pending(current.epic.id) });
      return;
    }
    await clearSession(terminal, signal, current?.reviews ? current.epic : undefined);
    await pingBeads();
    let openChildren = 0;
    if (epic) {
      await addComment(epic.id, actor, 'event=mode flags=--off max=none');
      openChildren = await pending(epic.id);
      if (openChildren === 0) await close(epic.id, { actor });
    }
    const closed = await beads(['list', '--type', 'epic', ...metadataField('session', terminal), '--status', 'closed', '--limit', '0', '--brief', '--json']);
    await closeHandoffs(closed.map(({ id }) => id));
    signal.throwIfAborted();
    await rm(offFence(terminal), { force: true });
    signal.throwIfAborted();
    emit(json, { epic: epic?.id ?? null, closed: epic !== undefined && openChildren === 0, open_children: openChildren });
  });
}

const statusUsage = '[<epic>] [--live | --summary | --all] [--json | --text]';
const eventPattern = /^event=[a-z-]+( |$)/;
const skillsDir = resolve(import.meta.dirname, '../../skills/productivity');

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? '';
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byCreation(a: Bead, b: Bead): number {
  return compareText(a.created_at, b.created_at) || compareText(a.id, b.id);
}

async function sessionEpic(explicit?: BeadId): Promise<BeadId | undefined> {
  if (explicit) return explicit;
  const terminal = callerId();
  if (isTerminalId(terminal)) return (await activeEpics(terminal))[0]?.id;
}

function terminalState(term: TerminalFact | undefined): string {
  if (!term) return 'gone';
  if (term.state !== 'live') return term.state;
  return term.bg ? `working (bg=${term.bg})` : term.status || 'unknown';
}

const attentionText = {
  terminal_error: 'terminal blocked or in error',
  review_no_waiter: 'no worker inbox listening for the review',
  review_not_launched: 'review request not launched',
  review_not_delivered: 'finished review not delivered',
  agent_may_have_stopped: 'agent may have stopped without a report',
  agent_idle_no_report: 'agent idle with no report',
  agent_gone_no_report: 'agent unavailable with no report',
  pr_closed: 'PR closed without merging',
  pr_merged: 'all PRs merged; settle the task',
  pr_unreadable: 'PR state unreadable; check the active PRs',
  merged_unsettled: 'merged but unsettled',
  landed_unsettled: 'landed but unsettled',
  report_waiting: 'report waiting',
  open_question: 'open question',
  blocked: 'blocked',
  uncertain_effect: 'uncertain effect',
  invalid_pr_metadata: 'invalid PR metadata; active PRs unavailable',
} as const;

type Attention = { readonly task: BeadId; readonly reason: keyof typeof attentionText; readonly comment: string | null };

async function statusView(epic: BeadId, live: boolean, options: { readonly history?: readonly BeadComment[]; readonly attention: 'all' | 'landing' }) {
  const root = await show(epic);
  const owner = root.session;
  const recipient = owner && owner === callerId();
  const tasks = (await children(epic)).toSorted(byCreation);
  const notes = (options.history ?? await comments(epic)).filter(({ text }) => /^event=note( |$)/.test(text)).length;
  const attention: Attention[] = [];
  const rows = [];
  const targets = (await Promise.all(tasks.map(({ id }) => children(id)))).flat();
  const reviews = recipient && options.attention === 'all'
    ? (await readBeads(['list', '--all', '--limit', '0', ...metadataField('scoped_epic', epic)])).filter(r => reviewScope(r) === epic || r.session === owner) : [];
  const all = [...tasks, ...targets, ...reviews];
  const inspect = recipient && (live || options.attention === 'all' && all.some(t => t.status !== 'closed' && /^[wr]-/.test(t.assignee)));
  const agents = inspect ? await observeTerminals(owner, []) : [];
  const histories = await Promise.all(all.map((task) => comments(task.id)));
  for (const [index, task] of all.entries()) {
    const events = (histories[index] ?? []).filter(({ text }) => eventPattern.test(text) && (recipient || !/^event=(report|acked) /.test(text))).toSorted(byCommentCreation);
    const latest = events.at(-1);
    let worker: string | undefined;
    let terminal: TerminalId | undefined;
    for (const { text } of events.toReversed()) {
      const dispatch = firstLine(text);
      if (!dispatch.startsWith('event=dispatched ')) continue;
      const agent = /(?:^| )agent=([^ ]+)/.exec(dispatch)?.[1];
      if (!agent?.startsWith('w-')) continue;
      worker = agent;
      const address = /(?:^| )terminal=([^ ]+)/.exec(dispatch)?.[1];
      if (isTerminalId(address)) terminal = address;
      break;
    }
    if (/^[wr]-/.test(task.assignee)) worker = task.assignee;
    const term = worker ? agentFact(agents, worker) : undefined;
    if (live) terminal = term?.address;
    const line = firstLine(latest?.text ?? '');
    const recordedMode = permissionOf(task);
    const mode = isTaskMode(recordedMode) ? recordedMode : null;
    const words = modeWords(task);
    const parsed = parseHistory(events);
    let prs: readonly string[] = [];
    let facts;
    if (index < tasks.length) {
      try {
        const links = taskPullRequests(task, parsed);
        prs = links.urls;
        if (mode && (task.status !== 'closed' || words)) facts = recordedFacts(root, parsed, links);
      }
      catch (error) {
        if (!(error instanceof SyntaxError || (error instanceof CommandError
          && ['invalid_pr_metadata', 'invalid_pr_url'].includes(error.info.error ?? '')))) throw error;
        if (options.attention === 'all' && task.status !== 'closed') attention.push({ task: task.id, reason: 'invalid_pr_metadata', comment: null });
      }
    }
    const row = { id: task.id, key: task.key ?? null, status: task.status, agent: worker ?? null,
      terminal: terminal ?? null, pr: field(task.metadata, 'pr_url') || null,
      mode, ...(words && { mode_words: words }), facts, prs,
      latest: latest ? line.slice('event='.length) : null, since: latest?.created_at ?? task.created_at };
    const activity = live && worker ? terminalState(term ?? undefined) : '';
    const flag = (reason: Attention['reason'], comment: string | null = null) => attention.push({ task: task.id, reason, comment });
    // A successful settle closes the bead before recording settlement.
    const landing = owner && parsed.findLast(({ name, comment }) => ownsReceipt(root, comment.author)
      && (name === 'landed' || name === 'settled'));
    if (landing && landing.name === 'landed') flag('landed_unsettled', landing.comment.id);
    if (recipient && options.attention === 'all' && !task.metadata['review_request']) {
      for (const report of unreadReports(events, task.assignee, root)) if (wakesLead(task, report.kind)) flag('report_waiting', report.id);
      const notice = await prNotice(task, events, { owner });
      if (notice) flag(notice.reason);
    }
    if (options.attention === 'all' && task.status !== 'closed') {
      const dispatch = parsed.findLast((event) => event.name === 'dispatched');
      const last = parsed.at(-1);
      if (inspect && worker && term !== null && (live || task.assignee)) {
        const issue = await problem(events, root, { task, agent: worker, fact: term, updated: task.updated || task.created_at });
        if (issue) flag(issue.reason);
      }
      if (parsed.findLastIndex(({ name }) => name === 'merged') > parsed.findLastIndex(({ name }) => name === 'settled')) flag('merged_unsettled');
      if (task.blockedReason === 'needs-user') flag('open_question');
      else if (task.status === 'blocked' || task.blockedReason) flag('blocked');
      if (last?.fields.get('result') === 'uncertain' || dispatch && dispatch.fields.get('result') !== 'working') flag('uncertain_effect');
    }
    if (index < tasks.length) rows.push({ task: { ...row, ...(live ? { live: activity } : {}) }, evidence: task.evidence });
  }
  return { epic, rows, notes, attention, live, state: owner ? listener(owner) : 'absent' } as const;
}

function listenerLine(state: ReturnType<typeof listener>) {
  if (state === 'active') return 'Inbox: listening.';
  return 'Inbox: nothing is listening.' + (state === 'absent' ? '' : ' Adapter ' + state + '.');
}

type StatusView = Awaited<ReturnType<typeof statusView>>;

function renderStatus({ rows, notes, attention, live, state }: StatusView): string {
  let text = `| Task | Worker | Event | Result | Evidence | Since | Mode | Active PRs |${live ? ' Live |' : ''}\n`
    + `| --- | --- | --- | --- | --- | --- | --- | --- |${live ? ' --- |' : ''}\n`;
  for (const { task, evidence } of rows) {
    const latest = (task.latest ?? '').replace(/ terminal=\S+/, '');
    const cells = [task.key ?? task.id, task.agent ?? '',
      latest.split(' ', 1)[0] ?? '', task.status, [latest.replace(/^[^ ]+ ?/, ''), ...evidence].filter(Boolean).join(' '), task.since, [task.mode, ...task.mode_words ?? []].join(' '), task.prs.join(' ')];
    if (task.facts) cells[4] += ' ' + JSON.stringify(task.facts);
    if (task.live !== undefined) cells.push(task.live);
    text += `| ${cells.map((cell) => cell.replace(/[\r\n\t]/g, ' ').replaceAll('|', '&#124;')).join(' | ')} |\n`;
  }
  text += `\n${notes} notes (all).\n`;
  if (state !== 'active') text += listenerLine(state) + '\n';
  if (attention.length) text += `\nNeeds attention:\n${attention.map(({ task, reason }) => `- ${task}: ${attentionText[reason]}`).join('\n')}\n`;
  return text;
}

function statusJson({ epic, rows, notes, attention, state }: StatusView) {
  return { epic, listening: state === 'active', ...(state !== 'active' && state !== 'absent' ? { listener: state } : {}), tasks: rows.map(({ task }) => task), notes, attention };
}

function summaryEvents(history: readonly BeadComment[]) {
  return history.flatMap(({ author, text, created_at, id }) => {
    const line = firstLine(text);
    const name = /^event=([a-z-]+)( |$)/.exec(line)?.[1];
    if (!name || !author.startsWith('o-')) return [];
    return [{ name, line, stamp: commentStamp(created_at), id }];
  }).toSorted((a, b) => compareText(a.stamp, b.stamp) || byCommentId(a.id, b.id));
}

async function summary(epic: BeadId) {
  const tasks = (await children(epic)).toSorted(byCreation);
  const epicEvents = summaryEvents(await comments(epic));
  const taskEvents: ReturnType<typeof summaryEvents> = [];
  const results: string[] = [];
  for (const task of tasks) {
    const parentEvents = summaryEvents(await comments(task.id));
    const targets = (await children(task.id)).filter(({ key }) => key !== undefined).toSorted(byCreation);
    const units = targets.length > 0 ? [] : [parentEvents];
    for (const event of parentEvents) taskEvents.push(event);
    for (const target of targets) {
      const events = summaryEvents(await comments(target.id));
      for (const event of events) taskEvents.push(event);
      units.push(events);
    }
    for (const events of units) {
      const settled = events.findLast(({ name }) => name === 'settled');
      results.push((settled && eventField(settled.line, 'result')) ?? 'unsettled');
    }
  }
  const modes = epicEvents.filter(({ name }) => name === 'mode');
  const firstMode = modes[0];
  if (!firstMode) throw new CommandError('no event=mode comment on the epic', 1, '', { error: 'session_mode_missing' });
  const max = eventField(modes.at(-1)?.line ?? '', 'max');
  const agreed = epicEvents.filter(({ name }) => name === 'note')
    .map(({ line }) => eventField(line, 'prs_agreed')).findLast((value) => value !== undefined);
  let end = epicEvents.at(-1)?.stamp ?? firstMode.stamp;
  const merged = new Set<string>();
  for (const { name, line, stamp } of taskEvents) {
    if (stamp > end) end = stamp;
    if (name === 'merged' && stamp >= firstMode.stamp) {
      const pr = eventField(line, 'pr');
      if (pr !== undefined) merged.add(pr);
    }
  }
  const duration = (Date.parse(`${end.split('.')[0]}Z`) - Date.parse(`${firstMode.stamp.split('.')[0]}Z`)) / 1_000;
  const hours = Math.floor(duration / 3_600);
  const minutes = String(Math.floor((duration % 3_600) / 60)).padStart(2, '0');
  const count = (result: string) => results.filter((value) => value === result).length;
  return { epic, tasks: results.length, duration: `${hours}h${minutes}m`,
    succeeded: count('succeeded'), failed: count('failed'), blocked: count('blocked'),
    abandoned: count('abandoned'), uncertain: count('uncertain'), unsettled: count('unsettled'),
    prs_merged: merged.size, prs_agreed: agreed === undefined ? null : Number(agreed), max: max === 'none' ? null : max ?? null,
    agreedText: agreed };
}

function latestMode(history: readonly BeadComment[]): string | undefined {
  return summaryEvents(history).findLast(({ name }) => name === 'mode')?.line;
}

/** Every task bead of the epic, batch targets included, in creation order. */
async function epicTasks(epic: BeadId): Promise<readonly { readonly bead: Bead; readonly batch: Bead | undefined }[]> {
  await show(epic, 'exists');
  const list = (parent: BeadId) => readBeads(['list', '--parent', parent, '--all', '--limit', '0']);
  const rows = await list(epic);
  const tasks = rows.map((bead) => ({ bead, batch: undefined }));
  const candidates = [...tasks, ...(await Promise.all(rows.filter((batch) => isBatchOf(batch, epic)).map(async (batch) =>
    (await list(batch.id)).map((bead) => ({ bead, batch }))))).flat()];
  return candidates.toSorted((a, b) => compareText(a.bead.created_at, b.bead.created_at) || compareText(a.bead.id, b.bead.id));
}

export async function listTasks(epic: BeadId) {
  return (await epicTasks(epic)).map(({ bead: { id, key, title, status } }) => ({ id, key: key ?? null, title, status }));
}

export async function readyTasks(epic: BeadId) {
  const ready: { readonly id: BeadId; readonly key: string | null; readonly title: string }[] = [];
  for (const task of await epicTasks(epic)) {
    const { id, key, title } = task.bead;
    if (await isFirstDispatchReady(task.bead, epic, task.batch)) ready.push({ id, key: key ?? null, title });
  }
  return ready;
}

const statusModes = ['--live', '--summary', '--all'] as const;
type StatusMode = typeof statusModes[number];

async function showStatus(mode: StatusMode | undefined, explicit: BeadId | undefined, json: boolean): Promise<void> {
  if (mode === '--all') {
    const views: StatusView[] = [];
    for (const epic of (await activeEpics()).toSorted(byCreation)) {
      if (!epic.session || existsSync(offFence(epic.session))) continue;
      const history = await comments(epic.id);
      if (isConversation(epic.session) ? !(await bindingOf(epic.session))?.settings : !isActiveMode(latestMode(history))) continue;
      views.push(await statusView(epic.id, false, { history, attention: 'all' }));
    }
    emit(json, json ? views.map(statusJson) : undefined,
      json ? undefined : views.length ? views.map((view) => `Epic: ${view.epic}\n${renderStatus(view)}`).join('\n') : 'No active sessions.\n');
    return;
  }
  const epic = await sessionEpic(explicit);
  if (!epic) {
    throw new CommandError(process.env['HC_TERMINAL_ID'] ? 'no session epic' : 'no session epic: name the epic or run from its terminal', 1, '',
      { error: 'session_epic_missing' });
  }
  await show(epic, 'exists');
  if (mode === '--summary') {
    const { agreedText, ...data } = await summary(epic);
    emit(json, data, [
      `${data.tasks} tasks`, data.duration,
      ...(['succeeded', 'failed', 'blocked'] as const).map((result) => `${data[result]} ${result}`),
      ...(['abandoned', 'uncertain', 'unsettled'] as const).filter((result) => data[result] > 0).map((result) => `${data[result]} ${result}`),
      `PRs merged ${data.prs_merged}${agreedText === undefined ? ' (no agreed count)' : ` of ${agreedText} agreed`}`,
      ...(data.max === null ? [] : [`max ${data.max} working`]),
    ].join(', '));
  } else {
    const view = await statusView(epic, mode === '--live', { attention: 'all' });
    emit(json, json ? statusJson(view) : undefined, json ? undefined : renderStatus(view));
  }
}

async function contextTable(epic: BeadId, history: readonly BeadComment[]): Promise<string> {
  try {
    return renderStatus(await statusView(epic, true, { history, attention: 'landing' }));
  } catch (error) {
    if (!(error instanceof CommandError || error instanceof SyntaxError)) throw error;
    return renderStatus(await statusView(epic, false, { history, attention: 'landing' }));
  }
}

function renderContext(epic: BeadId, line: string, table?: string): string {
  const root = process.env['ORCH_MODE_SKILL_DIR'] || join(skillsDir, 'orchestrate-mode');
  return `Orchestrator mode ON (orchestrate-mode). Latest mode event: ${line}\n`
    + `Read ${join(root, 'SKILL.md')} and run orch --skill. Epic: ${epic}\n\n`
    + (table === undefined
      ? 'Warning: bd is unavailable; showing locally saved mode only. Restore bd and run orch epic context before acting.\n'
      : `Use this live session table and the mode's workflow references, not the compaction summary.\n\n${table}`);
}

function renderReviews(epic: BeadId, reviews: readonly Bead[]): string {
  return `Orchestrator mode OFF; reviews open.\nRecover each brief, pinned head, notes and events with orch task show <review> --json. Read findings with orch agent result <name> --json. Epic: ${epic}\n\n`
    + `Active reviews: ${reviews.map(({ id, assignee, status }) => `${id} (${assignee || 'unassigned'}, ${status})`).join(', ')}\n`;
}

async function invalidateInactiveSession(terminal: TerminalId, epic?: BeadId): Promise<void> {
  if (!(await readActiveSession(terminal))) return;
  await withLocks(sessionGroup(terminal), async (signal) => {
    const cached = await readActiveSession(terminal);
    if (!cached || (epic && cached.epic !== epic)) return;
    const inactive = epic
      ? eventField(latestMode(await comments(epic)) ?? '', 'flags') === '--off'
      : (await activeEpics(terminal)).length === 0;
    signal.throwIfAborted();
    if (inactive) await clearActiveSession(terminal);
  });
}

async function orchestratorContext(): Promise<string> {
  const owner = currentOwner();
  if (owner) return conversationContext(owner);
  const address = process.env['HC_TERMINAL_ID'];
  const terminal = isTerminalId(address) ? address : undefined;
  if (terminal && existsSync(offFence(terminal))) return '';
  let epic: BeadId | undefined;
  let observedInactive = false;
  try {
    epic = await sessionEpic();
    if (!epic) {
      observedInactive = true;
      if (terminal) await invalidateInactiveSession(terminal);
      return '';
    }
    const session = await show(epic, 'optional');
    if (!session) return '';
    const owner = session.session;
    if (owner && existsSync(offFence(owner))) return '';
    const history = await comments(epic);
    const line = latestMode(history);
    if (owner && line && eventField(line, 'flags') === '--off') {
      observedInactive = true;
      await invalidateInactiveSession(owner, epic);
    }
    if (session.status === 'closed') return '';
    if (isActiveMode(line)) return renderContext(epic, line, await contextTable(epic, history));
    const reviews = await openReviews(epic);
    return reviews.length ? renderReviews(epic, reviews) : '';
  } catch (error) {
    if (!(error instanceof CommandError) || !terminal) throw error;
    if (observedInactive) return '';
    const local = await readActiveSession(terminal);
    if (!local || (epic && local.epic !== epic)) return '';
    try {
      await bd(['ping']);
    } catch (pingError) {
      if (!(pingError instanceof CommandError)) throw pingError;
      if (!existsSync(offFence(terminal))) return renderContext(local.epic, local.mode);
    }
    return '';
  }
}

async function workerContext() {
  const actor = process.env['BEADS_ACTOR'] ?? '';
  const assignment = await workerAssignment(actor).catch((error: unknown) => {
    if (!(error instanceof CommandError || error instanceof SyntaxError)) throw error;
    if (error instanceof CommandError && error.info.error === 'ambiguous_assignment') throw error;
    throw new CommandError(`worker assignment unavailable: ${error.message}`, 1, '', { error: 'worker_context_unavailable' });
  });
  if (!assignment) {
    throw new CommandError(`no in_progress bead assigned to ${actor || 'an unset BEADS_ACTOR'} and no valid ORCH_BEAD`, 1, '', { error: 'worker_bead_unresolved', next: 'report a blocker; do not invent work' });
  }
  const { bead, kind } = assignment;
  const shown = await show(bead);
  if (kind === 'live' && (shown.status !== 'in_progress' || shown.assignee !== actor)) {
    throw new CommandError('assignment changed during context lookup', 1, '', { error: 'not_assigned' });
  }
  const role = (kind === 'live' ? actor : shown.assignee || actor).startsWith('r-') ? 'reviewer' : 'worker';
  const root = assets();
  const preface = kind === 'live'
    ? `${(await readFile(join(root, 'contracts/common.md'), 'utf8')).trimEnd()}\n\n${(await readFile(join(root, workerRoleFiles[role]), 'utf8')).trimEnd()}\n\ncontract root: ${root}\nassignment: live`
    : 'assignment: fallback (read-only)\nAnswer questions in the conversation only. Ask the orchestrator to restore the assignment before acting or writing.';
  const reviewTask = shown.metadata['review_task'];
  const source = role === 'reviewer' && isBeadId(reviewTask) ? await show(reviewTask, 'optional') : shown;
  const taskMode = source && permissionOf(source);
  const plan = source && reviewPlan(source);
  const words = source && modeWords(source);
  const fields = [`role: ${role}`, `actor: ${actor || '(unset)'}`, `bead: ${bead}`,
    `task mode: ${isTaskMode(taskMode) ? taskMode : '(none)'}`, ...(taskMode ? (words ?? []).map(word => 'User: ' + word) : ['HOLD: recover permission with orch task mode']),
    ...(plan ? ['review plan: ' + JSON.stringify(plan)] : []),
    ...(source?.metadata['no_ci'] === 'yes' ? ['no CI: full run required at the exact PR head'] : []), `checkout: ${field(shown.metadata, 'worktree') || '(none)'}`];
  const previous = shown.metadata['review_previous'];
  const previousNotes = role === 'reviewer' && isBeadId(previous) ? (await show(previous, 'optional'))?.notes : undefined;
  if (role === 'reviewer') {
    const from = field(shown.metadata, 'review_from'), head = field(shown.metadata, 'review_head');
    fields.push(`range: ${field(shown.metadata, 'review_range') || `${from ? `${from}..` : ''}${head || '(none)'}`}`,
      `scope: ${field(shown.metadata, 'review_scope') || 'brief'}`, `round: ${String(shown.metadata['round'] ?? '(none)')}`);
  }
  const history = (await comments(bead)).toSorted((a, b) => byCommentCreation(a, b) || compareText(a.id, b.id));
  const named = (name: string) => history.filter(({ text }) => firstLine(text).split(' ')[0] === `event=${name}`);
  const mine = (comment: BeadComment) => firstLine(comment.text).split(' ').includes(`agent=${actor}`);
  // Every instruction since this agent's latest dispatch; earlier ones belong to a previous run.
  const dispatched = history.findLastIndex(comment => firstLine(comment.text).startsWith('event=dispatched ') && mine(comment));
  const instructions = history.filter((comment, index) => index > dispatched && firstLine(comment.text).startsWith('event=re-instructed ') && mine(comment));
  const question = typeof shown.metadata['blocked_question'] === 'string' ? shown.metadata['blocked_question'] : undefined;
  const open = question === undefined ? [] : named('blocked').filter(({ text }) => eventField(firstLine(text), 'question') === question);
  const section = (title: string, rows: readonly BeadComment[]) => rows.length ? [`\n${title}`, ...rows.map(({ id, text }) => `[comment ${id}] ${text.replace(/\n+$/, '')}`)] : [];
  const dependencies = shown.deps.filter(({ type }) => type !== 'parent-child');
  const playbook = shown.metadata['playbook'];
  if (role === 'worker' && kind === 'live') {
    fields.push(`Verification: ${join(root, 'references/verify.md')}`, `Publication: ${join(root, 'references/publish.md')}`);
    if (playbook !== undefined) {
      fields.push('\n' + savedPlaybook(playbook));
    }
  }
  const task = [`${shown.id}: ${shown.title} [${shown.status}]`, ...(['worktree', 'branch', 'base', 'target'] as const).flatMap(key => typeof shown.metadata[key] === 'string' ? [`${key}: ${String(shown.metadata[key])}`] : []),
    `\nDESCRIPTION\n${shown.description}`, `\nACCEPTANCE CRITERIA\n${shown.acceptance}`, `\nDESIGN\n${shown.design}`, `\nNOTES\n${shown.notes}`,
    ...(previousNotes ? [`\nPREVIOUS REVIEW FINDINGS (${String(previous)})\n${previousNotes}`] : []),
    ...(dependencies.length ? ['\nDEPENDENCIES AND LINKED INPUTS', ...dependencies.map(({ type, id, title, status }) => `${type} ${id}: ${title} [${status}]`)] : []),
    ...section('OPEN QUESTION', open), ...section('DECISIONS', named('decided')), ...section('FINDING DECISIONS', named('finding-decision')), ...section('RE-INSTRUCTIONS', instructions),
    ...section('CONVERSATION', kind === 'fallback' ? named('conversation').filter(mine) : [])].join('\n');
  return `${preface}\n\n${fields.join('\n')}\n\n${task.replace(/\n+$/, '')}\n`;
}

function requireHc(): void {
  if (!executable('hc')) throw new CommandError('hc is not on PATH', 1, '', { error: 'hc_missing' });
}

async function agentContext(): Promise<void> {
  requireHc();
  // A worker acts on this text, so a failure refuses with the error envelope; the compaction hooks drop a non-zero result.
  try {
    process.stdout.write(await workerContext());
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && 'syscall' in error)) {
      throw new CommandError(`worker context unavailable: ${error.message}`, 1, '', { error: 'worker_context_unavailable' });
    }
    throw error;
  }
}

async function epicContext(): Promise<void> {
  requireHc();
  try {
    const context = await orchestratorContext();
    const owner = callerId();
    const verified = process.env['ORCH_INBOX_VERIFIED'] === '1';
    const guidance = verified ? 'Verified inbox adapter: no manual epic watch needed.'
      : 'No verified inbox adapter: keep orch epic watch running while work is open.';
    const health = isTerminalId(owner) ? listenerLine(listener(owner)) : '';
    const text = context && context.replace('\n', '\n' + guidance + '\n' + health + '\n');
    if (text) process.stdout.write(text);
  } catch (error) {
    // Session startup/compaction must still succeed when context is unavailable.
    if (error instanceof CommandError || error instanceof SyntaxError
      || (error instanceof Error && 'syscall' in error)) return;
    throw error;
  }
}

/** `orch agent context`: the worker's and reviewer's startup and recovery read. */
export const agentContextCommand = buildCommand({
  func: agentContext,
  parameters: {},
  docs: { brief: 'Print a worker or reviewer’s live assignment, or a read-only launch fallback.' },
});

/** `orch doctor`: a root meta command. */
export const doctorCommand = buildCommand({ func: doctor, parameters: { flags: { ...outputFlags } }, docs: { brief: 'Check required tools and helper paths.', ...usageLine('[--json | --text]') } });

function modeLine(settings: Settings | null) {
  return settings ? `event=mode flags=${encode(modeOf(settings) || 'none')} max=${settings.max ?? 'none'}` : 'event=mode flags=--off max=none';
}

async function changeMode(flags: Defaults | null, json: boolean, name?: string) {
  if (name !== undefined && (!name.trim() || name.startsWith('-'))) usage('--name needs a short slug for the work');
  const owner = await requireOrchestrator();
  if (!isConversation(owner)) throw new CommandError('mode requires a harness conversation ID', 1, '', { error: 'identity_required' });
  await withLocks({ session: owner }, async signal => {
    const binding = await bindingOf(owner);
    const settings = flags ? defaults(flags, binding?.settings) : null;
    const line = modeLine(settings);
    if (!binding) {
      if (!settings || (await activeEpics(owner)).length) {
        throw new CommandError('missing conversation record for existing work; recover it before enabling mode', 1, '', { error: 'binding_missing' });
      }
      if ((await activeEpics(addressOf(owner))).length) {
        throw new CommandError('finish terminal-owned work before enabling conversation mode', 1, '', { error: 'legacy_work_open' });
      }
    }
    await saveBinding(owner, { terminal: addressOf(owner), settings });
    await hc(['label', addressOf(owner), 'orch-owner=' + owner]);
    let reviews = false;
    let title: string | undefined;
    try {
      const [epic] = await activeEpics(owner);
      if (epic) {
        title = epic.title;
        await addComment(epic.id, `o-${owner}`, line);
        reviews = (await openReviews(epic.id)).length > 0;
      }
    } catch (error) {
      signal.throwIfAborted();
      console.error('warning: mode saved locally; Beads display unavailable:', (error as Error).message);
    }
    await setContextLabel(owner, settings || reviews ? 'orch:orchestrator' : '', signal);
    const slug = name ?? title;
    // Without a name or an open epic, leave the pane alone; the first epic names it.
    if (!settings && !reviews) await markPane(owner, undefined);
    else if (slug !== undefined) await markPane(owner, slug, name !== undefined);
    emit(json, { owner, settings, listening: listener(owner) === 'active' }, line);
  });
}

export const modeRoutes = buildRouteMap({
  docs: { brief: 'Manage orchestration for this conversation.' },
  routes: {
    on: buildCommand({
      func: ({ json, name, ...settings }: Defaults & JsonFlags & { readonly name?: string }) => changeMode(settings, json, name),
      parameters: { flags: { name: stringFlag('Name the pane after the work.', 'slug'), ...defaultFlags, ...outputFlags } },
      docs: { brief: 'Enable orchestration without creating an epic.' },
    }),
    off: buildCommand({
      func: ({ json }: JsonFlags) => changeMode(null, json),
      parameters: { flags: { ...outputFlags } },
      docs: { brief: 'Disable coordination without changing existing assignments.' },
    }),
    resume: buildCommand({
      async func() {
        const owner = currentOwner();
        if (owner) {
          resetDeliveries(owner);
          process.stdout.write(await conversationContext(owner));
        }
      },
      parameters: {},
      docs: { brief: 'Restore an existing harness conversation without starting work.' },
    }),
    status: buildCommand({
      async func({ json }: JsonFlags) {
        const owner = await requireOrchestrator();
        const settings = (await bindingOf(owner))?.settings ?? null;
        const state = listener(owner);
        emit(json, { owner, settings, listening: state === 'active', ...(state !== 'active' && state !== 'absent' ? { listener: state } : {}) }, (isConversation(owner) ? modeLine(settings) : 'No conversation binding.')
          + '\n' + listenerLine(state));
      },
      parameters: { flags: { ...outputFlags } },
      docs: { brief: 'Show local conversation settings.' },
    }),
  },
});

async function conversationContext(owner: TerminalId) {
  const settings = (await bindingOf(owner))?.settings;
  const header = settings ? `Orchestrator mode ON (orchestrate-mode). ${modeLine(settings)}\nRead ${join(process.env['ORCH_MODE_SKILL_DIR'] || join(skillsDir, 'orchestrate-mode'), 'SKILL.md')} and run orch --skill.\n` : '';
  try {
    const [epic] = await activeEpics(owner);
    if (!epic) return header ? header + 'No open epic. Start one before ticket or worker work.\n' : '';
    if (settings) return renderContext(epic.id, modeLine(settings), await contextTable(epic.id, await comments(epic.id)));
    const reviews = await openReviews(epic.id);
    return reviews.length ? renderReviews(epic.id, reviews) : '';
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    return header ? header + 'Work state unavailable. Restore Beads before acting.\n' : '';
  }
}

export const routes = buildRouteMap({
  docs: { brief: 'Start, inspect and stop the orchestration epic.' },
  routes: {
    takeover,
    history: buildCommand({
      async func({ json }: JsonFlags) {
        const owner = await requireOrchestrator();
        const rows = [...await beads(['list', '--type', 'epic', ...metadataField('session', owner), '--all', '--limit', '0', '--json'])];
        if (isConversation(owner)) {
          const past = await readBeads(['list', '--type', 'epic', '--has-metadata-key', 'previous_owners', '--all', '--limit', '0']);
          rows.push(...past.filter(row => row.session !== owner && previousOwners(row).includes(owner)));
        }
        emit(json, rows, rows.toSorted(byCreation).map(row => `${row.id} ${row.status} ${row.title}`).join('\n'));
      },
      parameters: { flags: { ...outputFlags } },
      docs: { brief: 'List current and completed epics of the caller.' },
    }),
    start: buildCommand({
      func: (flags: StartFlags & { name: string }) => start(flags, flags.name),
      parameters: {
        flags: {
          name: requiredFlag('Name for the epic.', 'slug'),
          ...defaultFlags,
          related: stringFlag('Completed predecessor epic.', 'epic'),
          source: stringFlag('Planning reference recorded as the new epic\'s source.', 'ref'),
          from: stringFlag('Link an active handoff task.', 'handoff'),
          ...outputFlags,
        },
      },
      docs: { brief: 'Start or update the orchestration epic.', ...usageLine(startUsage) },
    }),
    stop: buildCommand({ func: stop, parameters: { flags: { ...outputFlags } }, docs: { brief: 'End the active orchestration epic.', ...usageLine('[--json | --text]') } }),
    status: buildCommand<JsonFlags & {
      readonly live: boolean; readonly summary: boolean; readonly all: boolean;
    }, readonly [string?]>({
      async func({ live, summary, all, json }, epic) {
        const enabled = { '--live': live, '--summary': summary, '--all': all };
        const modes = statusModes.filter(mode => enabled[mode]);
        const [mode] = modes;
        if (modes.length > 1 || (epic !== undefined && (!isBeadId(epic) || mode === '--all'))) usage(`usage: orch epic status ${statusUsage}`);
        await showStatus(mode, epic, json);
      },
      parameters: {
        positional: { kind: 'tuple', parameters: [{ placeholder: 'epic', brief: 'Epic to inspect instead of the active one.', parse: String, optional: true }] },
        flags: {
          live: { kind: 'boolean', default: false, brief: 'Include live agent state.' },
          summary: { kind: 'boolean', default: false, brief: 'Summarize progress and outcomes.' },
          ...outputFlags,
          all: { kind: 'boolean', default: false, brief: 'Show every active epic; do not specify an epic.' },
        },
      },
      docs: { brief: 'Inspect epic progress, recorded task modes, active PRs and attention items.', ...usageLine(statusUsage) },
    }),
    watch: buildCommand({
      func: watch,
      parameters: {
        flags: {
          agent: { kind: 'parsed', variadic: true, default: [], placeholder: 'name', parse: String, brief: 'Watch this agent.' },
          task: { kind: 'parsed', variadic: true, default: [], placeholder: 'id', parse: String, brief: 'Watch this task and its assigned agent.' },
          timeout: stringFlag('Stop waiting after this duration (default unit: seconds).', 'dur'),
          after: { kind: 'parsed', variadic: true, default: [], placeholder: 'comment-id', parse: String, brief: 'Defer this report comment for this invocation.' },
          once: { kind: 'boolean', default: false, brief: 'Check once without waiting.' },
          ...outputFlags,
        },
      },
      docs: { brief: 'Wait for epic, agent or task activity.', ...usageLine('[--agent <name>]… [--task <id>]… [--timeout <dur>] [--after <comment-id>]… [--once] [--json | --text]') },
    }),
    context: buildCommand({
      func: epicContext,
      parameters: {},
      docs: { brief: 'Print the orchestrator recovery context for the active epic.' },
    }),
  },
});
