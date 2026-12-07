import { access, constants, glob, open, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { activeEpics, addComment, beads, comments, isBeadId, type BeadId } from '../adapters/bd.ts';
import { CommandError, executable, run } from '../adapters/exec.ts';
import { hc, isTerminalId, type TerminalId } from '../adapters/hc.ts';
import { argvParts, effectiveStatus, fleet, kindOf, maybeTerminal, object, snapshot, str, type Terminal } from '../commands/agent-data.ts';
export { effectiveStatus };
import { eventField } from '../commands/session-fence.ts';
import { exit, uncertain, usage } from './common.ts';

// Shared by `orch worker`, `orch reviewer` and `orch agent`: terminal lookup, launch, first-turn
// confirmation, slots, model families and slash-command typing. Guards re-check live state; no receipts.

export type { Terminal };
export type Family = 'claude' | 'gpt' | 'gemini';
const families: readonly Family[] = ['claude', 'gpt', 'gemini'];
const kinds = ['pi', 'claude', 'codex', 'agy', 'copilot'] as const;
export type Kind = (typeof kinds)[number];

export function refused(message: string): never { throw new CommandError(message, exit.refused); }
export function isFamily(value: unknown): value is Family { return families.some((family) => family === value); }
export function isKind(value: unknown): value is Kind { return kinds.some((kind) => kind === value); }

/** `parseArgs` with unknown options and missing values reported as usage errors (exit 2). */
export function parse<T extends NonNullable<ParseArgsConfig['options']>>(args: readonly string[], options: T, positionals = 0) {
  try {
    const parsed = parseArgs({ args: [...args], options, allowPositionals: positionals > 0, strict: true });
    if (parsed.positionals.length > positionals) usage(`unexpected argument: ${parsed.positionals[positionals]}`);
    return parsed;
  } catch (error) {
    if (error instanceof TypeError) usage(error.message);
    throw error;
  }
}

export function agentName(value: unknown): string {
  return typeof value === 'string' && /^[wr]-[a-z0-9][a-z0-9_-]{0,29}$/.test(value) ? value
    : usage(`invalid agent name ${String(value)}: use w-<stem> or r-<stem>, [a-z0-9_-], at most 32 characters`);
}

export function beadId(value: unknown): BeadId { return isBeadId(value) ? value : usage(`expected a bead id, got ${String(value)}`); }

export const envOf = (term: Terminal, key: string) => argvParts(term.argv).env.find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1);

/** The agent's current bead: its newest in-progress assignment, else the bead it was launched for. */
export async function currentBead(name: string, launchedFor?: string): Promise<BeadId | undefined> {
  const [latest] = await beads(['list', '--assignee', name, '--status', 'in_progress', '--sort', 'updated', '--brief', '--limit', '1', '--json']);
  return latest?.id ?? (isBeadId(launchedFor) ? launchedFor : undefined);
}

/** A `w-`/`r-` terminal launched by `owner` (by name or address). */
export async function owned(target: string, owner: TerminalId): Promise<Terminal> {
  const term = await maybeTerminal(target) ?? refused(`agent ${target}: no such terminal`);
  if (!/^[wr]-/.test(term.name) || term.labels['orch'] !== owner) refused(`agent ${target} is not an orchestrated agent of ${owner}`);
  return term;
}

export function familyOfModel(model: string): Family {
  const [provider = '', id = model] = model.toLowerCase().split(/\/(.*)/);
  return id.includes('gpt') ? 'gpt' : id.includes('gemini') || provider.startsWith('google') ? 'gemini' : 'claude';
}

/** Ports model-family.sh: fixed kinds by kind; Pi and Copilot by `model` label, then Pi's session record. */
export async function familyOf(term: Terminal): Promise<Family | undefined> {
  const kind = kindOf(term);
  if (kind === 'claude') return 'claude';
  if (kind === 'codex') return 'gpt';
  if (kind === 'agy') return 'gemini';
  if (kind !== 'pi' && kind !== 'copilot') return undefined;
  let model = str(term.labels['model']);
  const session = /(?:^|\s)--session[= ]([a-zA-Z0-9_-]+)(?=\s|$)/.exec(str(term.labels['resume']))?.[1];
  if (!model && kind === 'pi' && session) {
    for await (const path of glob(resolve(homedir(), `.pi/agent/sessions/*/*_${session}.jsonl`))) {
      await using file = await open(path);
      for await (const row of file.readLines()) {
        if (!row.trim()) continue;
        const event: unknown = JSON.parse(row);
        if (object(event) && event['type'] === 'model_change' && typeof event['modelId'] === 'string') model = `${str(event['provider'])}/${event['modelId']}`;
      }
      break;
    }
  }
  return model ? familyOfModel(model) : undefined;
}

/** The latest `event=mode` of the caller's open session epic, if any. */
export async function sessionMode(owner: TerminalId): Promise<{ readonly epic: BeadId; readonly flags: string; readonly max: string | undefined } | undefined> {
  const [epic] = await activeEpics(owner);
  if (!epic) return undefined;
  const mode = (await comments(epic.id)).findLast((c) => c.author === `o-${owner}` && /^event=mode /.test(c.text));
  const header = mode?.text.split('\n')[0] ?? '';
  return { epic: epic.id, flags: eventField(header, 'flags') ?? '', max: eventField(header, 'max') };
}

/** Exit 4 when `--max` agents of this owner are already working (`name` itself does not need a new slot). */
export async function slot(owner: TerminalId, name?: string): Promise<void> {
  const max = (await sessionMode(owner))?.max ?? process.env['ORCH_MAX'];
  if (!max || max === 'none') return;
  if (!/^[1-9][0-9]*$/.test(max)) refused(`invalid max ${max}`);
  const agents = (await fleet(`orch=${owner}`)).filter((t) => t.state === 'live' && /^[wr]-/.test(t.name));
  const held = new Set((await Promise.all(agents.map(async (t) => ({ t, ...await effectiveStatus(t) })))).filter((a) => a.status === 'working').map((a) => a.t.name));
  if (held.size >= Number(max) && !(name && held.has(name))) {
    throw new CommandError(`no free slot: ${held.size} of max ${max} working: ${[...held].join(' ')}`, exit.noSlot);
  }
}

export function designSkills(design: string): readonly string[] { return [...new Set(design.match(/\$skill:[a-zA-Z0-9_-]+/g))].sort(); }

/** The pointer every bootstrap sends: the bead is the authority, later instructions are bead comments. */
export function pointer(bead: BeadId, name: string): string {
  return `Load the orchestrate-worker skill, run bd prime, read bead ${bead} with bd show ${bead} --json, and work that bead. Read its latest event=re-instructed comment with agent=${name} in bd comments ${bead}, if any. Later instructions arrive as new messages; never poll the bead for them.`;
}

/** Per-kind first prompt (agent-quirks.md): Pi takes `$skill:` triggers and `ulw`; Claude reviewers run design skills as `/skill`. */
export function bootstrap(text: string, design: string, agent: { readonly kind: string; readonly name: string }): string {
  const tokens = designSkills(design);
  if (agent.kind === 'pi') return [text, '$skill:orchestrate-worker', ...tokens, 'ulw'].join(' ');
  if (!agent.name.startsWith('r-')) return text;
  if (agent.kind === 'claude') return [...tokens.map((s) => `/${s.slice(7)}`), text].join(' ');
  return [text, ...tokens.map((s) => `Load the ${s.slice(7)} skill and use it for this review.`)].join(' ');
}

function resumeArgs(kind: string, session: string): readonly string[] {
  if (!session) return [];
  switch (kind) {
    case 'pi': return ['--session', session];
    case 'claude': return ['--resume', session];
    case 'agy': return [`--conversation=${session}`];
    case 'copilot': return [`--resume=${session}`];
    default: return refused(`cannot resume a ${kind} agent`);
  }
}

/** The resumable session of a finished agent, from its `resume` label. Codex never resumes. */
export function resumeOf(term: Terminal) {
  const parts = argvParts(str(term.labels['resume']).trim().split(/\s+/));
  const program = parts.cmd[0] ?? '';
  const kind = program.split('/').at(-1) ?? '';
  if (kind === 'codex' || kindOf(term) === 'codex') refused(`${term.name}: never revives Codex`);
  const flags: Readonly<Record<string, string>> = { pi: '--session', claude: '--resume', agy: '--conversation', copilot: '--resume' };
  const flag = flags[kind] ?? refused(`${term.name}: finished without a resumable session label`);
  const at = parts.cmd.findIndex((w) => w === flag || w.startsWith(`${flag}=`));
  const session = at > 0 ? parts.cmd[at]?.slice(flag.length + 1) || parts.cmd[at + 1] : '';
  if (!session || session.startsWith('-')) refused(`${term.name}: finished without a resumable session`);
  return { kind, session, program, env: parts.env };
}

export type Launch = {
  readonly name: string; readonly cwd: string; readonly kind: string; readonly bead: BeadId;
  readonly session?: string; readonly savedPath?: string; readonly program?: string;
};

/** True when any live agy process exists (Herdr fleet or outside Herdr); agy shares ~/.gemini/antigravity-cli. */
export async function agyActive(terminals?: readonly Terminal[]): Promise<boolean> {
  const list = terminals ?? await fleet();
  if (list.some((t) => t.state === 'live' && kindOf(t) === 'agy')) return true;
  if (!executable('pgrep')) return false;
  try { return (await run('pgrep', ['-x', 'agy'])).trim().length > 0; }
  catch { return false; }
}

export async function requireAgyExclusive(kind: string, terminals?: readonly Terminal[]): Promise<void> {
  if (kind === 'agy' && await agyActive(terminals)) {
    refused("shared_app_data: another agy process is live on shared ~/.gemini/antigravity-cli; concurrent agy launches auto-resume each other's active conversations");
  }
}

/** Launch guards shared by `worker start`, `reviewer start|round`, `agent steer` revival and `agent revive`. */
export async function launchGuards(l: Launch, owner: TerminalId): Promise<void> {
  const [row] = await beads(['show', '--json', '--', l.bead]);
  const reviewer = l.name.startsWith('r-');
  if (row?.assignee !== l.name || (reviewer && row.status !== 'in_progress')) {
    refused(`not_assigned: bead ${l.bead} is not assigned${reviewer ? ' in progress' : ''} to ${l.name}`);
  }
  const directory = await stat(l.cwd).then((s) => s.isDirectory(), () => false);
  if (!directory) refused(`no worktree ${l.cwd}`);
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
    if (!found) refused(`agent program ${program} not found on saved PATH`);
  } else if (!executable(program)) refused(`agent program ${program} not found on PATH`);
  await slot(owner, l.name);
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

/** Launches the hidden child with identity env and `orch=<owner>`, `orch-context=orch:worker` labels. */
export async function launch(l: Launch, owner: TerminalId, prompt: string, extraArgs: readonly string[] = []): Promise<TerminalId> {
  const parent = await snapshot(owner);
  const space = str(parent.labels['space'] || parent.labels['herdr.space']);
  return runTerminal(l.name, ['--name', l.name, '--cwd', l.cwd, '--parent', owner, '--outlive-parent',
    '--label', `orch=${owner}`, '--label', 'orch-context=orch:worker', ...(space ? ['--label', `space=${space}`] : []),
    '--', 'env', `PATH=${process.env['PATH'] ?? ''}`, `AGENT_BROWSER_NAMESPACE=${l.name}`, `BEADS_ACTOR=${l.name}`, `ORCH_BEAD=${l.bead}`,
    `BEADS_DIR=${process.env['BEADS_DIR'] ?? ''}`, `BEADS_DOLT_SHARED_SERVER=${process.env['BEADS_DOLT_SHARED_SERVER'] ?? ''}`, l.kind,
    ...(l.kind === 'codex' ? ['--no-daemon'] : []), ...resumeArgs(l.kind, l.session ?? ''), ...extraArgs,
    ...(l.kind === 'agy' ? ['--settings', JSON.stringify({ trustedWorkspaces: [l.cwd] })] : []), ...(l.kind === 'agy' || l.kind === 'copilot' ? ['-i'] : []),
    prompt]);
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

/** Polls up to 60 s for a started turn. Answers folder trust once, only for the assigned worktree on first launch. */
export async function confirm(address: TerminalId, l: Launch, previous?: number): Promise<Confirmation> {
  let answered = false;
  for (let n = 0; n < 30; n++) {
    const t = await maybeTerminal(address) ?? uncertain(`agent ${l.name}: terminal ${address} vanished`);
    if (t.state !== 'live') {
      if (previous === undefined) await refuseMissingProgram(t, l.kind);
      uncertain(`agent ${l.name}: terminal ${t.state}`);
    }
    if (t.status === 'blocked' || t.status === 'error') {
      if (previous === undefined && t.status === 'blocked' && !answered && resolve(t.cwd) === l.cwd && folderTrust(await hc(['read', address, '--lines', '0']), l)) {
        await hc(['keys', address, 'enter']);
        answered = true;
      } else return 'blocked';
    } else if (t.status === 'working' || t.turn > (previous ?? 0)) return 'working';
    if (n < 29) await delay(2000);
  }
  return 'unconfirmed';
}

/** Translates a slash command into `hc keys` names; refuses (before typing) any character with no key. */
export function keys(text: string): readonly string[] {
  if (!/^\/\S/.test(text) || /[\r\n]/.test(text)) refused('only a one-line slash command can be typed');
  return [...text].map((c) => {
    if (c === ' ') return 'space';
    if (/^[A-Z]$/.test(c)) return `shift+${c.toLowerCase()}`;
    if (/^[a-z0-9',./;=[\\\]`-]$/.test(c)) return c;
    return refused(`cannot type ${JSON.stringify(c)} as a key`);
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

/** Single-line `k=v` values; quotes values the event parser would split. */
export { encode } from '../commands/agent-data.ts';

export async function record(bead: BeadId, owner: TerminalId, header: string, body?: string): Promise<void> {
  await addComment(bead, `o-${owner}`, body ? `${header}\n\n${body}` : header);
}

/** Switches a Pi or Copilot agent to an explicit model id and confirms it through the `model` label. */
export async function switchModel(term: Terminal, id: string): Promise<void> {
  const kind = kindOf(term);
  if (kind !== 'pi' && kind !== 'copilot') refused(`fixed_kind: ${term.name} runs ${kind || 'an unknown kind'}; only Pi and Copilot switch models`);
  const shows = (label: string) => label === id || label.endsWith(`/${id}`);
  if (shows(str(term.labels['model']))) return;
  if (term.state !== 'live' || (term.status !== 'idle' && term.status !== 'done')) refused(`${term.name} must be idle to switch models; interrupt first`);
  await typeCommand(term.address, kind === 'pi' ? `/mode-model ${id}` : `/model ${id}`);
  for (let n = 0; n < 15; n++) {
    if (shows(str((await snapshot(term.address)).labels['model']))) return;
    if (n < 14) await delay(2000);
  }
  uncertain(`${term.name} does not show model ${id} after the switch`);
}
