import { addressOf, bindingOf, isConversation, withLocks } from './conversation.ts';
import { access, constants, glob, open, realpath, stat } from 'node:fs/promises';
import { delimiter, resolve } from 'node:path';
import timers from 'node:timers/promises';
import { activeEpics, addComment, workRoot, beads, comments, field, isBeadId, object, show, update } from './bd.ts';
import type { Bead, BeadId } from './bd.ts';
import { CommandError, executable, home, run, exit, uncertain, usage } from './exec.ts';
import type { ErrorInfo } from './exec.ts';
import { hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, effectiveStatus, fleet, kindOf, maybeTerminal, namedAgent, snapshot, str } from './activity.ts';
import type { Terminal } from './activity.ts';
import { eventField } from './events.ts';
import { recordedMode, type Permission } from './flags.ts';
import { familyOfModel, fixedHarnessFamily, isFamily, isKind, modelArgs } from './models.ts';
import type { Family, Kind } from './models.ts';
export { encode } from './activity.ts';

export { effectiveStatus };

// Shared by worker, reviewer and council agents: terminal lookup, launch, first-turn
// confirmation, slots, model families and slash-command typing. Guards re-check live state; no receipts.

export type { Terminal };
export { familyOfModel, isFamily, isKind };
export type { Family, Kind };

export function refused(message: string, info?: ErrorInfo): never { throw new CommandError(message, exit.refused, '', info); }

export const assignedAgent = /^[wr]-[a-z0-9][a-z0-9_-]{0,29}$/;

export function agentName(value: unknown): string {
  return typeof value === 'string' && assignedAgent.test(value) ? value
    : usage(`invalid agent name ${String(value)}: use w-<stem> or r-<stem>, [a-z0-9_-], at most 32 characters`);
}

export function beadId(value: unknown): BeadId { return isBeadId(value) ? value : usage(`expected a bead id, got ${String(value)}`); }

export const envOf = (term: Terminal, key: string) => argvParts(term.argv).env.find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1);

/** The agent's current bead: its unique in-progress assignment, else the bead it was launched for. */
export async function currentBead(name: string, launchedFor?: string, signal?: AbortSignal): Promise<BeadId | undefined> {
  const [latest, other] = await beads(['list', '--assignee', name, '--status', 'in_progress', '--sort', 'updated', '--brief', '--limit', '2', '--json'], { signal });
  if (other) refused(`multiple assignments for ${name}`, { error: 'ambiguous_assignment' });
  return latest?.id ?? (isBeadId(launchedFor) ? launchedFor : undefined);
}

export async function workerAssignment(actor: string) {
  const live = actor ? await currentBead(actor) : undefined;
  const fallback = process.env['ORCH_BEAD'];
  if (live) return { bead: live, kind: 'live' } as const;
  if (isBeadId(fallback)) return { bead: fallback, kind: 'fallback' } as const;
}

export function requireAssignmentActor(actor: string, terminalName: unknown): void {
  if (terminalName !== actor) assignmentRequired();
}

function assignmentRequired(): never {
  refused('requires a unique live assignment matching the caller', { error: 'not_assigned' });
}

export type LiveAssignment = { readonly actor: string; readonly bead: BeadId };

export async function requireLiveAssignment(actor: string): Promise<LiveAssignment> {
  const assignment = await workerAssignment(actor).catch((error: unknown) => {
    if (error instanceof CommandError && error.info.error === 'ambiguous_assignment') return assignmentRequired();
    throw error;
  });
  if (assignment?.kind !== 'live') return assignmentRequired();
  return { actor, bead: assignment.bead };
}

export function withAssignmentLock<T>({ actor, bead }: LiveAssignment, run: (task: Bead) => Promise<T>): Promise<T> {
  return withLocks({ group: { kind: 'bead', id: bead } }, async () => {
    const task = await show(bead);
    if (task.status !== 'in_progress' || task.assignee !== actor) return assignmentRequired();
    return run(task);
  });
}

export function publicName(value: string): string {
  if (value === 'self') refused('self is only accepted by agent status', { error: 'self_requires_status' });
  if (!/^[wrc]-[a-z0-9][a-z0-9_-]{0,29}$/.test(value)) usage('expected an agent name (w-, r- or c-)');
  return value;
}

export type Role = 'worker' | 'reviewer' | 'council';

// Legacy terminals predate orch-role. Ownership and assignment checks remain separate.
export function roleOf(term: Terminal): Role {
  const role = term.labels['orch-role'];
  if (role === 'worker' || role === 'reviewer' || role === 'council') return role;
  if (term.labels['orch-consult'] || term.name.startsWith('c-')) return 'council';
  return term.name.startsWith('r-') ? 'reviewer' : 'worker';
}

/** Resolve an agent of the allowed roles within its owner's fleet. */
export async function owned(target: string, owner: TerminalId, prefixes: RegExp, signal?: AbortSignal): Promise<Terminal> {
  const term = await namedAgent(publicName(target), owner, { signal }) ?? refused(`agent ${target} not found`, { error: 'agent_not_found' });
  const role = roleOf(term);
  const prefix = { worker: 'w-', reviewer: 'r-', council: 'c-' }[role];
  if (!term.name.startsWith(prefix) || !prefixes.test(term.name)) {
    if (term.name.startsWith('c-')) refused(`council ${term.name}: use orch agent send for follow-ups`, { error: 'consultant_requires_ask' });
    refused(`agent ${target} is not an orchestrated agent of ${owner}`, { error: 'agent_not_owned' });
  }
  return term;
}

/**
 * Ports model-family.sh: fixed kinds by kind; Pi and Copilot by `model` label, then Pi's session record, then the model
 * recorded on a worker's or reviewer's current bead for the terminal's kind. `recorded` supplies that bead (`undefined`
 * keeps the lookup terminal-only); without it the current bead is resolved.
 */
export async function familyOf(term: Terminal, recorded?: { readonly bead: BeadId | undefined }): Promise<Family | undefined> {
  const kind = kindOf(term);
  const fixed = fixedHarnessFamily(kind);
  if (fixed) return fixed;
  if (kind !== 'pi' && kind !== 'copilot' && kind !== 'grok') return undefined;
  let model = str(term.labels['model']);
  const session = /(?:^|\s)--session[= ]([a-zA-Z0-9_-]+)(?=\s|$)/.exec(str(term.labels['resume']))?.[1];
  if (!model && kind === 'pi' && session) {
    try {
      for await (const path of glob(resolve(home(), `.pi/agent/sessions/*/*_${session}.jsonl`))) {
        await using file = await open(path);
        for await (const row of file.readLines()) {
          if (!row.trim()) continue;
          const event: unknown = JSON.parse(row);
          if (object(event) && event['type'] === 'model_change' && typeof event['modelId'] === 'string') model = `${str(event['provider'])}/${event['modelId']}`;
        }
        break;
      }
    } catch (error) {
      if (error instanceof SyntaxError || (error instanceof Error && 'syscall' in error)) model = '';
      else throw error;
    }
  }
  if (model) return familyOfModel(model);
  if (!/^[wr]-/.test(term.name)) return undefined;
  const bead = recorded ? recorded.bead : await currentBead(term.name, envOf(term, 'ORCH_BEAD'));
  const row = bead === undefined ? undefined : await show(bead, 'optional');
  const id = row && (field(row.metadata, 'reviewer') || field(row.metadata, 'agent_harness')) === kind ? field(row.metadata, 'model_id') : undefined;
  return id ? familyOfModel(id) : undefined;
}

type EpicMode = { readonly epic: BeadId; readonly mode: Permission; readonly max: string | undefined };

/** The max of an open session epic's latest `event=mode`, and the default mode its latest start set. */
export async function modeOfEpic(epicId: BeadId, owner: TerminalId): Promise<EpicMode> {
  if (isConversation(owner)) {
    const settings = (await bindingOf(owner))?.settings;
    return { epic: epicId, mode: settings?.mode ?? 'manual', max: settings?.max };
  }
  const records = (await comments(epicId)).flatMap((c) => c.author === `o-${owner}` && /^event=mode /.test(c.text) ? [c.text.split('\n')[0] ?? ''] : []);
  const started = records.map((line) => eventField(line, 'flags') ?? '').findLast((flags) => flags !== '--off');
  return { epic: epicId, mode: recordedMode(started ?? ''), max: eventField(records.at(-1) ?? '', 'max') };
}

/** The latest `event=mode` of the caller's open session epic, if any. */
export async function sessionMode(owner: TerminalId): Promise<EpicMode | undefined> {
  const [epic] = await activeEpics(owner);
  return epic ? modeOfEpic(epic.id, owner) : undefined;
}

/** Exit 4 when `--max` agents of this owner are already working (`name` itself does not need a new slot). */
export async function slot(owner: TerminalId, name?: string, options?: { readonly max?: string | undefined; readonly terminals?: readonly Terminal[] }): Promise<void> {
  const max = isConversation(owner) ? (await bindingOf(owner))?.settings?.max
    : options && 'max' in options ? options.max : (await sessionMode(owner))?.max;
  if (!max || max === 'none') return;
  if (!/^[1-9][0-9]*$/.test(max)) refused(`invalid max ${max}`, { error: 'invalid_session_max' });
  const listed = options?.terminals ? options.terminals.filter((t) => t.labels['orch'] === owner) : await fleet(`orch=${owner}`);
  const agents = listed.filter((t) => t.state === 'live' && /^[wrc]-/.test(t.name));
  const held = new Set((await Promise.all(agents.map(async (t) => ({ t, ...await effectiveStatus(t) })))).filter((a) => a.status === 'working').map((a) => a.t.name));
  if (held.size >= Number(max) && !(name && held.has(name))) {
    throw new CommandError(`${held.size} of max ${max} working: ${[...held].join(' ')}`, exit.noSlot, '', { error: 'no_slot', next: 'orch epic watch' });
  }
}

/** The model flag a relaunch of `kind` needs to keep the model recorded on its bead (`reviewer` on reviews, `agent_harness` on tasks). */
export function recordedModelArgs(kind: string, metadata: Readonly<Record<string, unknown>>): readonly string[] {
  const id = field(metadata, 'model_id');
  const recorded = field(metadata, 'reviewer') || field(metadata, 'agent_harness');
  return recorded === kind ? modelArgs(kind, id || undefined, field(metadata, 'model_effort') || undefined) : [];
}

/** The pointer every bootstrap sends: the bead is the authority, later instructions are bead comments. */
export function pointer(bead: BeadId, name: string): string {
  return `Run orch agent context, and work the bead it prints (expected ${bead}). It includes your re-instructions since dispatch. Later instructions arrive as new messages; never poll the bead for them.`;
}

const skillForms = {
  claude: '/', grok: '/', agy: '/', copilot: '/', codex: '$', pi: '$skill:',
} satisfies Record<Kind, string>;

function skillMessage(text: string, kind: string, skill?: string) {
  if (!skill) return text;
  if (!isKind(kind)) return refused('unknown harness for skill invocation', { error: 'unknown_skill_harness' });
  const prefix = skillForms[kind];
  // hc prefixes sends with a sender tag. Inline skill tokens need a word boundary.
  if (kind === 'codex') return 'Use ' + prefix + skill + ' for this instruction. ' + text;
  return prefix === '/' ? '/' + skill + ' ' + text : text + ' ' + prefix + skill;
}

export function bootstrap(text: string, agent: { readonly kind: string }, skill?: string): string {
  return skillMessage(text, agent.kind, skill) + (agent.kind === 'pi' ? ' ulw' : '');
}

export async function requireEmptyPrompt(term: Terminal) {
  const kind = kindOf(term);
  if (kind !== 'claude' && kind !== 'grok') return;
  const rows = (await hc(['read', term.address, '--lines', '0'])).trimEnd().split('\n');
  const i = rows.findLastIndex(line => kind === 'claude' ? /^\s*❯/.test(line) : /│\s*❯/.test(line));
  const empty = kind === 'claude'
    ? /^─+$/.test(rows[i - 1]?.trim() ?? '') && /^❯$/.test(rows[i]?.trim() ?? '') && /^─+$/.test(rows[i + 1]?.trim() ?? '')
    : /╭─+╮\s*$/.test(rows[i - 1] ?? '') && /│\s*❯\s*│\s*$/.test(rows[i] ?? '') && /╰─/.test(rows[i + 1] ?? '');
  if (kind === 'grok' && term.status === 'working') refused('Grok treats commands during a turn as text. Leave the instruction pending until idle.', { error: 'prompt_not_empty' });
  if (!empty || !['idle', 'done', 'working'].includes(term.status)) refused('Cannot verify an empty prompt; leave the instruction pending.', { error: 'prompt_not_empty' });
}

export async function sendPointer(term: Terminal, text: string, skill?: string) {
  const kind = kindOf(term);
  const message = skillMessage(text, kind, skill);
  if (skill && (kind === 'claude' || kind === 'grok')) {
    await requireEmptyPrompt(term);
    return typeCommand(term.address, message);
  }
  await hc(['send', term.address, message]);
}

const sessionId = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

export function resumeArgs(kind: string, session: string): readonly string[] {
  if (!session) return [];
  if (!sessionId.test(session)) refused(`invalid resume session ${JSON.stringify(session)}`, { error: 'resume_session_invalid' });
  switch (kind) {
    case 'pi': return ['--session', session];
    case 'grok':
    case 'claude': return ['--resume', session];
    case 'agy': return [`--conversation=${session}`];
    case 'copilot': return [`--resume=${session}`];
    case 'codex': return ['resume', session];
    default: return refused(`cannot resume a ${kind} agent`, { error: 'resume_unsupported' });
  }
}

/** The resumable session of an agent, from its `resume` label; refuses a label for another harness. */
export function resumeOf(term: Terminal) {
  const parts = argvParts(str(term.labels['resume']).trim().split(/\s+/));
  const program = parts.cmd[0] ?? '';
  const kind = program.split('/').at(-1) ?? '';
  const running = kindOf(term);
  if (running && kind && running !== kind) refused(`${term.name}: resume label names ${kind}, not ${running}`, { error: 'resume_kind_mismatch' });
  const flags: Readonly<Record<string, string>> = { pi: '--session', grok: '--resume', claude: '--resume', agy: '--conversation', copilot: '--resume', codex: 'resume' };
  const flag = flags[kind] ?? refused(`${term.name}: finished without a resumable session label`, { error: 'resume_session_missing' });
  const at = parts.cmd.findIndex((w) => w === flag || w.startsWith(`${flag}=`));
  const session = at > 0 ? parts.cmd[at]?.slice(flag.length + 1) || parts.cmd[at + 1] : '';
  if (!session || !sessionId.test(session)) refused(`${term.name}: finished without a resumable session`, { error: 'resume_session_missing' });
  return { kind, session, program, env: parts.env };
}


/** The agent's resumable session, or undefined when its label names none. */
export function sessionOf(term: Terminal): { readonly kind: Kind; readonly session: string } | undefined {
  try {
    const { kind, session } = resumeOf(term);
    return isKind(kind) ? { kind, session } : undefined;
  } catch (error) {
    if (error instanceof CommandError) return undefined;
    throw error;
  }
}

/** The session saved on a bead or consult record when its agent was closed. */
export function savedSession(record: Readonly<Record<string, unknown>>): { readonly kind: Kind; readonly session: string } | undefined {
  const kind = record['resume_kind'], session = record['resume_session'];
  return isKind(kind) && typeof session === 'string' && sessionId.test(session) ? { kind, session } : undefined;
}

/** Saves the closing agent's session on its bead (or clears a stale one), and warns when nothing is resumable. */
export async function saveSession(bead: BeadId, actor: string, term: Terminal): Promise<void> {
  const saved = sessionOf(term);
  if (saved) await update(bead, { actor, set: { resume_kind: saved.kind, resume_session: saved.session } });
  else {
    await update(bead, { actor, unset: ['resume_kind', 'resume_session'] });
    console.error(`warning: ${term.name} has no resumable session; it cannot be resumed after close`);
  }
}

export type Launch = {
  readonly name: string; readonly cwd: string; readonly kind: string; readonly bead?: BeadId;
  readonly conversation?: boolean; readonly session?: string; readonly savedPath?: string; readonly program?: string;
};

/** True when any live agy process exists (Herdr fleet or outside Herdr); agy shares ~/.gemini/antigravity-cli. */
export async function agyActive(terminals?: readonly Terminal[]): Promise<boolean> {
  const list = terminals ?? await fleet();
  if (list.some((t) => t.state === 'live' && kindOf(t) === 'agy')) return true;
  try { await run('pgrep', ['-x', 'agy']); return true; }
  catch (error) {
    if (!(error instanceof CommandError)) throw error;
    if (error.code === 1) return false;
    return refused(`agy_probe_failed: ${error.message}`);
  }
}

export async function requireAgyExclusive(kind: string, terminals?: readonly Terminal[]): Promise<void> {
  if (kind === 'agy' && await agyActive(terminals)) {
    refused("agy_busy: shared_app_data: another agy process is live on shared ~/.gemini/antigravity-cli; concurrent agy launches auto-resume each other's active conversations");
  }
}

/** Launch guards shared by `agent start worker`, `agent start reviewer`, `agent round`, `agent send` revival and `agent revive`. */
export async function launchGuards(l: Launch, owner: TerminalId, options?: { readonly max?: string | undefined }): Promise<void> {
  const reviewer = l.name.startsWith('r-');
  if (l.bead !== undefined) {
    const row = await show(l.bead, 'optional');
    if (row?.assignee !== l.name || (reviewer && row.status !== (l.conversation ? 'closed' : 'in_progress'))) {
      refused(`not_assigned: bead ${l.bead} is not assigned${reviewer ? ' in progress' : ''} to ${l.name}`);
    }
  }
  const directory = await stat(l.cwd).then((s) => s.isDirectory(), () => false);
  if (!directory) refused(`no worktree ${l.cwd}`, { error: 'worktree_missing' });
  const terminals = await fleet();
  if (terminals.some((t) => t.name === l.name && t.state === 'live')) refused(`name_taken: ${l.name} is live`);
  await requireAgyExclusive(l.kind, terminals);
  if (reviewer) {
    for (const t of terminals) {
      if (t.state === 'live' && t.status === 'working' && !t.name.startsWith('r-') && await realpath(t.cwd).catch(() => t.cwd) === l.cwd) {
        refused(`shared_checkout: ${t.address} is working in ${l.cwd}`);
      }
    }
  }
  resumeArgs(l.kind, l.session ?? '');
  const program = l.program ?? l.kind;
  if (l.savedPath !== undefined || program.includes('/')) {
    const candidates = program.includes('/') ? [resolve(l.cwd, program)] : (l.savedPath ?? '').split(delimiter).map((dir) => resolve(l.cwd, dir, program));
    let found = false;
    for (const file of candidates) {
      found = await access(file, constants.X_OK).then(() => stat(file)).then((s) => s.isFile(), () => false);
      if (found) break;
    }
    if (!found) refused(`agent program ${program} not found on saved PATH`, { error: 'agent_program_missing' });
  } else if (!executable(program)) {
    if (l.bead === undefined) throw new AgentNotInstalled(l.kind, l.name);
    refused(`agent program ${program} not found on PATH`, { error: 'agent_program_missing' });
  }
  await slot(owner, l.name, { terminals, ...(options && 'max' in options ? { max: options.max } : {}) });
}

async function runTerminal(name: string, args: readonly string[]): Promise<TerminalId> {
  let output: string;
  try {
    output = await hc(['run', '--bg', '--json', '--no-notify', ...args]);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    // A failed response can still have launched the terminal: never relaunch blindly.
    const launched = await maybeTerminal(name);
    if (launched?.state === 'live') uncertain(`hc run failed (${error.message}) but ${name} is live as ${launched.address}`);
    throw error;
  }
  const out: unknown = JSON.parse(output);
  if (!object(out) || !isTerminalId(out['address'])) uncertain(`hc run supplied no address for ${name}`);
  return out['address'];
}

type LaunchOptions = {
  readonly parent?: TerminalId;
  readonly prompt: string | undefined;
  readonly context?: string;
  readonly labels?: readonly string[];
  readonly args?: readonly string[];
};

/** Launches a hidden child with the caller's ownership label and the requested context. */
export async function launch(l: Launch, owner: TerminalId, { prompt, context, labels = [], args = [], parent: address = addressOf(owner) }: LaunchOptions): Promise<TerminalId> {
  const parent = await snapshot(address);
  const epic = l.bead && isConversation(owner) ? await workRoot(await show(l.bead)) : undefined;
  if (epic && epic.session !== owner) refused('work epic changed owner', { error: 'agent_owner_mismatch' });
  const space = str(parent.labels['space'] || parent.labels['herdr.space']);
  return runTerminal(l.name, ['--name', l.name, '--cwd', l.cwd, '--parent', address, '--outlive-parent',
    '--label', `orch=${owner}`, ...(epic ? ['--label', `orch-epic=${epic.id}`] : []), ...(context ? ['--label', `orch-context=${context}`] : []), ...(space ? ['--label', `space=${space}`] : []),
    ...(l.kind === 'grok' && args[0] === '--model' ? ['--label', 'model=' + args[1]] : []),
    ...labels.flatMap(label => ['--label', label]),
    '--', 'env', ...(l.bead === undefined ? ['-u', 'BEADS_ACTOR', '-u', 'ORCH_BEAD'] : []),
    `PATH=${process.env['PATH'] ?? ''}`, `AGENT_BROWSER_NAMESPACE=${l.name}`, 'AGENT_BROWSER_IDLE_TIMEOUT_MS=300000',
    ...(l.bead === undefined ? [] : [`BEADS_ACTOR=${l.name}`, `ORCH_BEAD=${l.bead}`,
      `BEADS_DIR=${process.env['BEADS_DIR'] ?? ''}`, `BEADS_DOLT_SHARED_SERVER=${process.env['BEADS_DOLT_SHARED_SERVER'] ?? ''}`]), l.kind,
    ...(l.kind === 'codex' ? ['--no-daemon'] : []), ...resumeArgs(l.kind, l.session ?? ''), ...args,
    ...(l.kind === 'agy' ? ['--settings', JSON.stringify({ trustedWorkspaces: [l.cwd] })] : []), ...(l.kind === 'agy' || l.kind === 'copilot' ? ['-i'] : []),
    ...(prompt === undefined ? [] : [prompt])]);
}

export async function relaunch(term: Terminal, args: { readonly cwd: string; readonly labels: readonly (readonly [string, string])[]; readonly argv: readonly string[] }): Promise<TerminalId> {
  const parent = isTerminalId(term.parent) && (await maybeTerminal(term.parent))?.state === 'live' ? term.parent : '';
  return runTerminal(term.name, ['--cwd', args.cwd, '--name', term.name, ...(parent ? ['--parent', parent] : ['--no-parent']),
    ...(term.diesWithParent ? [] : ['--outlive-parent']), ...args.labels.flatMap(([k, v]) => ['--label', `${k}=${v}`]), '--', 'env', ...args.argv]);
}

// Approve only a recognized, selected folder-trust choice showing the exact canonical checkout.
function folderTrust(screen: string, l: Launch): boolean {
  if (!['codex', 'agy', 'claude'].includes(l.kind) || /hook|plugin|(?:allow|approve) (?:command|tool)/i.test(screen)) return false;
  const lines = screen.split('\n').map((s) => s.replace(/^[│┃\s]+|[│┃\s]+$/gu, ''));
  return lines.some((s) => s === l.cwd || s === `Working directory: ${l.cwd}`)
    && lines.some((s) => /^[❯›>]\s*(?:1[.)]\s*)?Yes, (?:I )?trust (?:this|the) (?:folder|directory|workspace)[.!]?$/i.test(s));
}

/**
 * Copilot's folder-trust modal in its live 1.0.120 layout: an outer frame whose first row is the heading, a separator,
 * then an inner path box whose top border, checkout row and bottom border are adjacent. Every dialog row has the outer
 * frame's display width, so the outer and inner edges and the separator line up column for column. `answer` only when
 * the screen holds exactly one such dialog (a heading row holds only the phrase; the cursor is counted outside the path
 * field), its frame closes as the last row on screen, the path field is exactly `cwd`, its notice names no hook, plugin or tool, and the only cursor is
 * on the session-only `1. Yes` (never "remember"). Any other or partially framed dialog is `manual`; no heading is `none`.
 */
export function copilotTrust(screen: string, cwd: string): 'answer' | 'manual' | 'none' {
  const rows = screen.split('\n').map((s) => s.trimEnd());
  while (rows.at(-1) === '') rows.pop();
  // A heading is a row holding only the phrase, framed or not; prose that merely mentions it is no dialog.
  const headings = rows.flatMap((s, i) => s.replace(/^[│┃\s]+|[│┃\s]+$/gu, '') === 'Confirm folder trust' ? [i] : []);
  const [heading = 0] = headings;
  if (headings.length === 0) return 'none';
  const outside = rows.filter((_, i) => i !== heading + 3).join('\n');
  if (headings.length !== 1 || heading < 1 || !/^│ Confirm folder trust\s*│$/.test(rows[heading] ?? '') || outside.split('❯').length !== 2) return 'manual';
  const width = Bun.stringWidth(rows[heading - 1] ?? '');
  const framed = /^╭─+╮$/.test(rows[heading - 1] ?? '') && /^╰─+╯$/.test(rows.at(-1) ?? '') && /^│ ─+ │$/.test(rows[heading + 1] ?? '')
    && /^│ ╭─+╮ │$/.test(rows[heading + 2] ?? '') && /^│ ╰─+╯ │$/.test(rows[heading + 4] ?? '')
    && rows.slice(heading - 1).every((s) => Bun.stringWidth(s) === width);
  const path = /^│ │ (.*?)\s*│ │$/.exec(rows[heading + 3] ?? '')?.[1];
  const body = rows.slice(heading + 5, -1).map((s) => /^│(.*)│$/.exec(s)?.[1]?.trim());
  if (!framed || path !== cwd || body.some((s) => s === undefined)) return 'manual';
  const text = body.filter(Boolean);
  const question = text.indexOf('Do you trust the files in this folder?');
  const ok = question >= 0 && !text.slice(0, question).some((s) => /hook|plugin|tool|allow|approve/i.test(s ?? ''))
    && text.slice(question + 1).join('\n') === ['❯ 1. Yes', '2. Yes, and remember this folder for future sessions', '3. No (Esc)',
      '↑/↓ to navigate · enter to select · esc to cancel'].join('\n');
  return ok ? 'answer' : 'manual';
}

export type Confirmation = 'working' | 'blocked' | 'unconfirmed';

export class AgentNotInstalled extends CommandError {
  constructor(kind: string, name: string) { super(`not_installed: ${kind} (${name})`, exit.notInstalled); }
}

export async function refuseMissingProgram(term: Terminal, kind: string): Promise<void> {
  if (term.state === 'finished' && term.exitCode === 127) {
    await hc(['rm', term.address]);
    throw new AgentNotInstalled(kind, term.name);
  }
}

/**
 * Polls up to 60 s for a started turn. Answers folder trust once, only for the assigned worktree on first launch.
 * Copilot reports its trust modal as idle at an explicit turn 0; it is answered only with `assigned` (a fresh dispatch by
 * `agent start worker` or `agent start reviewer`), re-checked just before the key, and left for manual approval when ambiguous. The
 * key is `1`, which selects the session-only option itself (verified live on Copilot 1.0.120). hc has no conditional
 * submit; the redraw race between the re-check and the key is accepted.
 */
export async function confirm(address: TerminalId, l: Launch, previous?: Pick<Terminal, 'status' | 'turn'>, options?: { readonly assigned?: boolean }): Promise<Confirmation> {
  let answered = false;
  const copilot = l.kind === 'copilot' && options?.assigned === true && previous === undefined;
  // Fail closed: an unreadable screen or a failed key send ends unconfirmed with the adapter error, never retried.
  const failed = (what: string, error: unknown): 'unconfirmed' => {
    if (!(error instanceof CommandError)) throw error;
    console.error(`warning: ${what} ${l.name} at ${address} failed: ${error.message}`);
    return 'unconfirmed';
  };
  const dialog = () => hc(['read', address, '--lines', '0']).then((screen) => copilotTrust(screen, l.cwd), (error: unknown) => failed('reading the screen of', error));
  const trustable = (u: Terminal) => u.turnZero && (u.status === 'idle' || u.status === 'blocked') && resolve(u.cwd) === l.cwd;
  // A visible manual dialog, or a blocked status without one, is `blocked`; an idle screen without one keeps polling.
  const unanswered = (seen: 'manual' | 'none' | 'unconfirmed', status: string) =>
    seen === 'manual' || (seen === 'none' && status === 'blocked') ? 'blocked' : seen === 'none' ? 'poll' : seen;
  const copilotStep = async (t: Terminal): Promise<Confirmation | 'poll'> => {
    const seen = await dialog();
    if (seen !== 'answer') return unanswered(seen, t.status);
    // Re-check the terminal and screen immediately before typing.
    const now = await maybeTerminal(address);
    if (now?.state !== 'live' || !trustable(now)) return 'poll';
    const again = await dialog();
    if (again !== 'answer') return unanswered(again, now.status);
    answered = true;
    return hc(['keys', address, '1']).then(() => 'poll' as const, (error: unknown) => failed('sending the trust key to', error));
  };
  for (let n = 0; n < 30; n++) {
    const t = await maybeTerminal(address) ?? uncertain(`agent ${l.name}: process ${address} vanished`);
    if (t.state !== 'live') {
      if (previous === undefined) await refuseMissingProgram(t, l.kind);
      uncertain(`agent ${l.name}: process ${t.state}${t.exitCode === undefined ? '' : ` with exit code ${t.exitCode}`}`,
        { error: 'uncertain', next: `orch agent screen ${l.name}` });
    }
    if (copilot && !answered && trustable(t)) {
      const step = await copilotStep(t);
      if (step !== 'poll') return step;
    } else if (t.status === 'blocked' || t.status === 'error') {
      if (previous === undefined && t.status === 'blocked' && !answered && resolve(t.cwd) === l.cwd && folderTrust(await hc(['read', address, '--lines', '0']), l)) {
        await hc(['keys', address, 'enter']);
        answered = true;
      } else return 'blocked';
    } else if (t.turn > (previous?.turn ?? 0) || (t.status === 'working' && previous?.status !== 'working')) return 'working';
    if (n < 29) await timers.setTimeout(2000);
  }
  return 'unconfirmed';
}

/** Translates a slash command into `hc keys` names; refuses (before typing) any character with no key. */
export function keys(text: string): readonly string[] {
  if (!/^\/\S/.test(text) || /[\r\n]/.test(text)) refused('only a one-line slash command can be typed', { error: 'invalid_slash_command' });
  return [...text].map((c) => {
    if (c === ' ') return 'space';
    if (c === '_') return 'shift+-';
    if (/^[A-Z]$/.test(c)) return `shift+${c.toLowerCase()}`;
    if (/^[a-z0-9',./;=[\\\]`-]$/.test(c)) return c;
    return refused(`cannot type ${JSON.stringify(c)} as a key`, { error: 'unsupported_terminal_key' });
  });
}

export async function typeCommand(address: TerminalId, text: string): Promise<void> {
  const typed = keys(text);
  try { await hc(['keys', address, ...typed, 'enter']); }
  catch (error) {
    if (error instanceof CommandError) uncertain(`typing ${text.split(' ')[0]} failed: ${error.message}`);
    throw error;
  }
}

/** Best-effort pulse for the herdr-app panel. */
export async function stamp(address: TerminalId, action: string): Promise<void> {
  try { await hc(['label', address, `orch.in=${Date.now()}:${action}`]); }
  catch (error) { if (!(error instanceof CommandError)) throw error; console.error(`warning: ${error.message}`); }
}

export async function record(bead: BeadId, owner: TerminalId, header: string, body?: string): Promise<string> {
  return addComment(bead, `o-${owner}`, body ? `${header}\n\n${body}` : header);
}
