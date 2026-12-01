import { constants } from 'node:fs';
import { access, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { activeEpics, addComment, bd, beads, children, isBeadId } from '../adapters/bd.ts';
import type { Bead, BeadId } from '../adapters/bd.ts';
import { CommandError, executable, run, withLocks } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { hc, isTerminalId, isWorkerTerminal } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { clearActiveSession, offFence, saveActiveSession, sessionGroup } from './session-fence.ts';
export { context, status } from './session-view.ts';

const executableHelpers = ['ORCH_REVIEW_DIFF', 'ORCH_REVIEWERS', 'ORCH_PR_WAIT', 'ORCH_BOT_ACTIVE', 'ORCH_PUSH_PINNED'] as const;
const readableHelpers = ['ORCH_WORKER_SKILL', 'ORCH_QUIRKS'] as const;
const initUsage = 'usage: orch init <slug> --mode <flags> [--from <handoff>] [--apply-to <bead…|all>]';

function terminalHost(): TerminalId {
  if (process.env['T3_MCP_URL']) throw new CommandError('T3 Code detected: not supported yet (supported hosts: herdr)');
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal) || !executable('hc')) {
    throw new CommandError('no supported orchestration host (supported hosts: herdr, inside a herdr-core terminal)');
  }
  return terminal;
}

export function detect(args: readonly string[]): void {
  if (args.length) throw new CommandError('usage: orch detect');
  terminalHost();
  console.log('herdr');
}

export async function doctor(args: readonly string[]): Promise<void> {
  if (args.length) throw new CommandError('usage: orch doctor');
  for (const tool of ['bd', 'hc']) {
    if (!executable(tool)) throw new CommandError(`${tool} not found on PATH`);
  }
  const version = (await bd(['--version'])).trim();
  const [, major = '0', minor = '0', patch = '0', prerelease] = /^bd version (\d+)\.(\d+)\.(\d+)(-[\w.-]+)?\b/.exec(version) ?? [];
  if (+major < 1 || (+major === 1 && (+minor < 3 || (+minor === 3 && (+patch < 4 || (+patch === 4 && prerelease)))))) {
    throw new CommandError(`bd >= 1.3.4 required; found ${version || 'unknown version'}`);
  }
  for (const key of [...executableHelpers, ...readableHelpers, 'ORCH_MODE_SKILL_DIR']) {
    const path = process.env[key];
    if (!path) throw new CommandError(`${key} is not configured`);
    try {
      const modeSkill = key === 'ORCH_MODE_SKILL_DIR';
      const file = await stat(path);
      if (modeSkill ? !file.isDirectory() : !file.isFile()) throw new CommandError(`${key} has an invalid path: ${path}`);
      await access(modeSkill ? join(path, 'SKILL.md') : path, executableHelpers.some((name) => name === key) ? constants.X_OK : constants.R_OK);
    } catch (error) {
      if (error instanceof Error) throw new CommandError(`${key}: ${error.message}`);
      throw error;
    }
  }
  console.log(`orch doctor: ${version}; hc and helper paths available`);
}

type InitOptions = {
  readonly slug: string;
  readonly mode: string;
  readonly max: string;
  readonly from: BeadId | undefined;
  readonly applyTo: readonly (BeadId | 'all')[];
};

function parseInit(args: readonly string[]): InitOptions {
  const [slug, ...flags] = args;
  if (!slug || slug.startsWith('-')) throw new CommandError(initUsage);
  let mode = 'none';
  let from: BeadId | undefined;
  const applyTo: (BeadId | 'all')[] = [];
  for (let i = 0; i < flags.length; i += 1) {
    switch (flags[i]) {
      case '--mode': {
        const value = flags[++i];
        if (value === undefined) throw new CommandError(initUsage);
        mode = value.trim() || 'none';
        break;
      }
      case '--from': {
        const value = flags[++i];
        if (!isBeadId(value)) throw new CommandError(initUsage);
        from = value;
        break;
      }
      case '--apply-to': {
        const start = applyTo.length;
        for (let id = flags[i + 1]; id && !id.startsWith('-'); id = flags[i + 1]) {
          if (id !== 'all' && !isBeadId(id)) throw new CommandError(initUsage);
          applyTo.push(id);
          i += 1;
        }
        if (applyTo.length === start) throw new CommandError(initUsage);
        break;
      }
      default: throw new CommandError(initUsage);
    }
  }
  if (applyTo.includes('all') && applyTo.length !== 1) throw new CommandError(initUsage);
  const words = mode.split(/\s+/);
  if (words.includes('--off')) throw new CommandError('Use orch off to end orchestration');
  let max = 'none';
  for (const [i, word] of words.entries()) {
    if (word !== '--max') continue;
    const value = words[i + 1] ?? '';
    if (!/^[1-9][0-9]*$/.test(value)) throw new CommandError(`--max needs a positive integer, got ${value || 'nothing'}`);
    if (!words.includes('--watch') && !words.includes('--auto')) {
      throw new CommandError('--max needs --watch or --auto: without supervision nothing frees a slot');
    }
    max = value;
  }
  return { slug, mode, max, from, applyTo };
}

async function pingBeads(): Promise<void> {
  try {
    await bd(['ping']);
  } catch (error) {
    if (error instanceof CommandError) throw new CommandError('shared blocker: bd ping failed; restore the beads service before dispatch');
    throw error;
  }
}

async function requireOrchestrator(terminal: TerminalId): Promise<void> {
  if (await isWorkerTerminal(terminal)) throw new CommandError('orch cannot change sessions from a worker or reviewer terminal');
}

async function setContextLabel(terminal: TerminalId, label: string, signal: AbortSignal): Promise<void> {
  try {
    await hc(['label', terminal, `orch-context=${label}`]);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof CommandError)) throw error;
    console.error(`warning: could not update orch-context label: ${error.message}`);
  }
}

async function markPane(terminal: TerminalId, slug: string | undefined): Promise<void> {
  if (!executable('herdr-app')) return;
  try {
    const panes = await run('herdr-app', ['ls']);
    const pane = (await run('jq', ['-r', '--arg', 't', terminal,
      '.spaces[].tabs[].terminals[] | select(.terminal == $t) | .pane'], { input: panes })).trim();
    if (!pane) return;
    const document = await hc(['connect'], { input: '{"jsonrpc":"2.0","id":1,"method":"doc.get","params":{"name":"herdr-app"}}\n' });
    const name = await run('jq', ['-r', '--arg', 'p', pane,
      'first(.result.value | .. | objects | select(.id? == $p) | .title // "")'], { input: document });
    const marked = name.startsWith('[o] ');
    if (slug === undefined ? !marked : marked) return;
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

async function modeTargets(epic: Bead | undefined, applyTo: InitOptions['applyTo']): Promise<readonly BeadId[]> {
  if (applyTo.length === 0) return [];
  const tasks = epic ? await children(epic.id) : [];
  const targets = new Set(tasks.map((task) => task.id));
  for (const task of tasks) {
    for (const child of await children(task.id)) {
      if (child.key !== undefined) targets.add(child.id);
    }
  }
  if (applyTo[0] === 'all') return [...targets];
  const selected = new Set<BeadId>();
  for (const id of applyTo) {
    if (id === 'all' || !targets.has(id)) throw new CommandError(`--apply-to: ${id} is not a task in this session`);
    selected.add(id);
  }
  return [...selected];
}

function encodedMode(mode: string): string {
  return /[\n\r\t]|^"| [a-z][a-z0-9_-]*=/.test(mode) ? JSON.stringify(mode) : mode;
}

function shellWord(value: string): string {
  return /^[a-zA-Z0-9_.-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function handoffActor(bead: Bead): string | undefined {
  return bead.issueType === 'task' && bead.parent === undefined && bead.assignee?.startsWith('h-') ? bead.assignee : undefined;
}

export async function init(args: readonly string[]): Promise<void> {
  const options = parseInit(args);
  const terminal = terminalHost();
  const actor = `o-${terminal}`;
  await withLocks(sessionGroup(terminal), async (signal) => {
    await requireOrchestrator(terminal);
    await pingBeads();
    if (options.from) {
      const [handoff] = await beads(['show', '--json', '--', options.from]);
      if (!handoff || handoff.status !== 'in_progress' || !handoffActor(handoff)) {
        throw new CommandError(`${options.from} is not an active handoff task`);
      }
    }
    const [existing] = await activeEpics(terminal);
    const targets = await modeTargets(existing, options.applyTo);
    const epic = existing?.id ?? (await bd(['create', '--type', 'epic', '--metadata', JSON.stringify({
      repo: await repoRoot(), session: terminal, source: process.env['ORCH_SOURCE'] ?? '',
    }), '--actor', actor, '--silent', '--', options.slug])).trim();
    if (!isBeadId(epic)) throw new CommandError('bd create did not return an epic ID');
    if (options.from) await bd(['dep', 'add', '--type', 'discovered-from', '--actor', actor, '--', epic, options.from]);
    for (const id of targets) await bd(['update', '--set-metadata', `mode=${options.mode}`, '--actor', actor, '--', id]);
    const mode = `event=mode flags=${encodedMode(options.mode)} max=${options.max}`;
    await addComment(epic, actor, mode);
    signal.throwIfAborted();
    await saveActiveSession(terminal, { epic, mode }, signal);
    signal.throwIfAborted();
    await rm(offFence(terminal), { force: true });
    await setContextLabel(terminal, 'orch:orchestrator', signal);
    await markPane(terminal, options.slug);
    signal.throwIfAborted();
    console.log(`epic=${shellWord(epic)}\nexport ORCH_EPIC=${shellWord(epic)}\n${options.max === 'none' ? 'unset ORCH_MAX' : `export ORCH_MAX=${options.max}`}`);
  });
}

async function closeHandoffs(epics: readonly BeadId[]): Promise<void> {
  if (epics.length === 0) return;
  const sources = await beads(['dep', 'list', '--type', 'discovered-from', '--json', '--', ...epics]);
  for (const { id, status } of sources) {
    if (status === 'closed') continue;
    const [handoff] = await beads(['show', '--json', '--', id]);
    const actor = handoff && handoffActor(handoff);
    if (actor && handoff?.status === 'in_progress') await bd(['close', '--actor', actor, '--', id]);
  }
}

export async function off(args: readonly string[]): Promise<void> {
  if (args.length) throw new CommandError('usage: orch off');
  const terminal = terminalHost();
  const actor = `o-${terminal}`;
  await withLocks(sessionGroup(terminal), async (signal) => {
    await requireOrchestrator(terminal);
    const fence = offFence(terminal);
    await mkdir(dirname(fence), { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    await writeFile(fence, '', { mode: 0o600, signal });
    signal.throwIfAborted();
    await clearActiveSession(terminal);
    await setContextLabel(terminal, '', signal);
    await markPane(terminal, undefined);
    await pingBeads();
    const [epic] = await activeEpics(terminal);
    if (epic) {
      await addComment(epic.id, actor, 'event=mode flags=--off max=none');
      if ((await children(epic.id)).every((child) => child.status === 'closed')) await bd(['close', '--actor', actor, '--', epic.id]);
    }
    const closed = await beads(['list', '--type', 'epic', '--metadata-field', `session=${terminal}`, '--status', 'closed', '--limit', '0', '--brief', '--json']);
    await closeHandoffs(closed.map(({ id }) => id));
    signal.throwIfAborted();
    await rm(fence, { force: true });
    signal.throwIfAborted();
    console.log('unset ORCH_EPIC\nunset ORCH_MAX');
  });
}
