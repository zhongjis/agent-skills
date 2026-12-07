import { realpath } from 'node:fs/promises';
import { dirname, basename } from 'node:path';
import { activeEpics, bd, isBeadId } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, executable } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { hc, isTerminalId, isWorkerTerminal } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { sessionGroup } from './session-fence.ts';

export function refuse(message: string, code = 1): never { throw new CommandError(message, code); }
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(x => typeof x === 'string'); }
export function str(value: unknown): string { return typeof value === 'string' ? value : ''; }
export function id(value: unknown): BeadId { return isBeadId(value) ? value : refuse('expected a bead id'); }
export function agent(value: unknown): string {
  return typeof value === 'string' && /^[wr]-[a-z0-9][a-z0-9_-]{0,29}$/.test(value) ? value : refuse(`invalid agent name: ${value}`);
}
export async function caller(): Promise<TerminalId> {
  if (process.env['T3_MCP_URL']) refuse('T3 Code detected: unsupported host');
  const value = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(value) || !executable('hc')) refuse('no supported orchestration host; needs HC_TERMINAL_ID and hc');
  if (await isWorkerTerminal(value)) refuse('worker or reviewer terminal cannot manage agents');
  return value;
}
export function rows(output: string): readonly Record<string, unknown>[] {
  const value: unknown = JSON.parse(output);
  if (!Array.isArray(value) || !value.every(object)) refuse('invalid bd JSON list');
  return value;
}
export async function task(id: BeadId) {
  const [row] = rows(await bd(['show', '--json', '--', id]));
  if (!row || row['id'] !== id) refuse(`bead ${id} not found`);
  const meta = row['metadata'] ?? {};
  if (!object(meta)) refuse(`invalid metadata on ${id}`);
  const rawGeneration = meta['gen'] ?? 1;
  const generation = typeof rawGeneration === 'string' && /^[1-9]\d*$/.test(rawGeneration) ? Number(rawGeneration) : rawGeneration;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) refuse(`invalid generation on ${id}`);
  return { id, meta, generation, status: str(row['status']), assignee: str(row['assignee']), design: str(row['design']) };
}
export type Task = Awaited<ReturnType<typeof task>>;
export function encode(value: string): string { return /[\r\n\t"]| [a-z][a-z0-9_-]*=/.test(value) ? JSON.stringify(value) : value; }
export function line(text: string): string { return text.split('\n')[0] ?? ''; }

function terminal(raw: unknown) {
  if (!object(raw) || !isTerminalId(raw['address']) || !['live', 'finished'].includes(str(raw['state']))) refuse('invalid hc terminal snapshot');
  const status = raw['status'];
  const labels = raw['labels'] ?? {};
  if (!object(labels) || !Object.values(labels).every(v => typeof v === 'string')) refuse('invalid hc labels');
  const argv = raw['argv'] ?? [];
  if (!strings(argv)) refuse('invalid hc argv');
  return { address: raw['address'], name: str(raw['name']), cwd: str(raw['cwd']), state: str(raw['state']),
    status: object(status) ? str(status['state']) : str(status), app: object(status) ? str(status['app']) : '',
    turn: typeof raw['turn'] === 'number' ? raw['turn'] : 0, screen: str(raw['screen']), argv,
    exitCode: typeof raw['exit_code'] === 'number' ? raw['exit_code'] : undefined,
    parent: str(raw['parent']), diesWithParent: raw['die_with_parent'] === true, labels };
}
export type Terminal = ReturnType<typeof terminal>;
export async function snapshot(target: string): Promise<Terminal> {
  return terminal(JSON.parse(await hc(['get', target, '--json'])));
}
export async function maybeTerminal(target: string): Promise<Terminal | undefined> {
  try { return await snapshot(target); }
  catch (error) { if (error instanceof CommandError && error.code === 3) return undefined; throw error; }
}
export async function fleet(label?: string): Promise<readonly Terminal[]> {
  const raw: unknown = JSON.parse(await hc(['ls', '--all', ...(label ? ['--label', label] : []), '--json']));
  if (!object(raw) || !Array.isArray(raw['terminals'])) refuse('invalid hc terminal list');
  // hc ls omits labels, argv and the status app; only hc get returns the full record. Skip terminals removed since the list.
  const listed = raw['terminals'].map(terminal);
  return (await Promise.all(listed.map(t => maybeTerminal(t.address)))).filter(t => t !== undefined);
}
export function argvParts(argv: readonly string[]) {
  let i = basename(argv[0] ?? '') === 'env' ? 1 : 0;
  const first = i;
  while (/^[A-Za-z_][A-Za-z_0-9]*=/.test(argv[i] ?? '')) i++;
  return { env: argv.slice(first, i), cmd: argv.slice(i) };
}
export function kindOf(t: Terminal): string {
  const exe = basename(argvParts(t.argv).cmd[0] ?? '');
  const app = t.app === 'claude-code' ? 'claude' : t.app;
  return [app, exe].includes('codex') ? 'codex' : [app, exe].find(k => ['pi','claude','agy','copilot'].includes(k)) ?? '';
}
export function labelBgCount(labels: Readonly<Record<string, unknown>> | undefined): number | undefined {
  if (!labels || !Object.hasOwn(labels, 'bg')) return undefined;
  const raw = labels['bg'];
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return undefined;
  const count = Number(raw);
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}
export function screenActivity(screen: string): { readonly bg: number; readonly compacting: boolean } {
  const tail = screen.trimEnd().split(/\r?\n/).slice(-15).join('\n');
  const match = /◉ (\d+) bg tasks?/.exec(tail);
  const bg = match ? Number(match[1]) : 0;
  return { bg: Number.isFinite(bg) && bg > 0 ? bg : 0, compacting: tail.includes('Compacting') };
}
/** Pi shows idle/done while a background job runs; prefer structured `bg` label, fall back to screen marker. */
export async function effectiveStatus(
  term: Pick<Terminal, 'address' | 'state' | 'status'> & { readonly labels?: Readonly<Record<string, unknown>> },
): Promise<{ readonly status: string; readonly bg: number }> {
  if (term.state !== 'live' || (term.status !== 'idle' && term.status !== 'done')) return { status: term.status, bg: 0 };
  const labeled = labelBgCount(term.labels);
  if (labeled !== undefined) return { status: labeled > 0 ? 'working' : term.status, bg: labeled };
  let screen = '';
  try { screen = await hc(['read', term.address, '--lines', '15']); }
  catch (error) { if (!(error instanceof CommandError && error.code === 3)) throw error; }
  const { bg } = screenActivity(screen);
  return { status: bg > 0 ? 'working' : term.status, bg };
}
export async function repoOf(cwd: string): Promise<string> {
  const root = await realpath(cwd);
  try { return dirname((await git(['rev-parse','--path-format=absolute','--git-common-dir'], {cwd:root})).trim()); }
  catch (error) { if (error instanceof CommandError && error.code === 128 && /not a git repository/i.test(error.message)) return root; throw error; }
}
export async function scope(owner: TerminalId, cwd: string) {
  const [epic] = await activeEpics(owner);
  const group = epic ? { kind: 'epic', id: epic.id } as const : sessionGroup(owner).group;
  return { group, repo: await repoOf(cwd) };
}
