import { realpath } from 'node:fs/promises';
import { dirname, basename, resolve } from 'node:path';
import { object } from './bd.ts';
import { CommandError, git } from './exec.ts';
import type { ErrorInfo, RunOptions } from './exec.ts';
import { hc, isTerminalId, type TerminalId } from './hc.ts';

export function refuse(message: string, code = 1, info?: ErrorInfo): never { throw new CommandError(message, code, '', info); }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(x => typeof x === 'string'); }
export function str(value: unknown): string { return typeof value === 'string' ? value : ''; }
export function encode(value: string): string { return /[\r\n\t"]| [a-z][a-z0-9_-]*=/.test(value) ? JSON.stringify(value) : value; }

function terminal(raw: unknown) {
  if (!object(raw) || !isTerminalId(raw['address']) || !['live', 'finished'].includes(str(raw['state']))) refuse('invalid hc terminal snapshot', 1, { error: 'hc_invalid_snapshot' });
  const status = raw['status'];
  const labels = raw['labels'] ?? {};
  if (!object(labels) || !Object.values(labels).every(v => typeof v === 'string')) refuse('invalid hc labels', 1, { error: 'hc_invalid_snapshot' });
  const argv = raw['argv'] ?? [];
  if (!strings(argv)) refuse('invalid hc argv', 1, { error: 'hc_invalid_snapshot' });
  return { address: raw['address'], name: str(raw['name']), cwd: str(raw['cwd']), state: str(raw['state']),
    status: object(status) ? str(status['state']) : str(status), app: object(status) ? str(status['app']) : '',
    statusMs: typeof raw['status_ms'] === 'number' ? raw['status_ms'] : 0,
    createdMs: typeof raw['created_ms'] === 'number' ? raw['created_ms'] : null,
    program: object(raw['program']) ? str(raw['program']['name']) : str(raw['program']),
    turn: typeof raw['turn'] === 'number' ? raw['turn'] : 0, turnZero: raw['turn'] === 0, screen: str(raw['screen']), argv,
    exitCode: typeof raw['exit_code'] === 'number' ? raw['exit_code'] : undefined,
    parent: str(raw['parent']), diesWithParent: raw['die_with_parent'] === true, labels };
}
export type Terminal = ReturnType<typeof terminal>;
export type TerminalFact = {
  readonly name?: string;
  readonly address: TerminalId;
  readonly created_ms: number | null;
  readonly status: string;
  readonly state: string;
  readonly turn: number;
  readonly harness?: string;
  readonly statusMs?: number;
  readonly settled?: boolean;
  readonly bg?: number;
  readonly fingerprint: string;
};
export type TerminalObservation = { readonly target: TerminalId; readonly fact?: TerminalFact; readonly screen: string };
export async function snapshot(target: string, options?: RunOptions): Promise<Terminal> {
  return terminal(JSON.parse(await hc(['get', target, '--json'], options)));
}
export async function maybeTerminal(target: string, options?: RunOptions): Promise<Terminal | undefined> {
  try { return await snapshot(target, options); }
  catch (error) { if (error instanceof CommandError && error.code === 3) return undefined; throw error; }
}
export async function fleet(label?: string, name?: string, options?: RunOptions): Promise<readonly Terminal[]> {
  const raw: unknown = JSON.parse(await hc(['ls', '--all', ...(label ? ['--label', label] : []), '--json'], options));
  if (!object(raw) || !Array.isArray(raw['terminals'])) refuse('invalid hc terminal list', 1, { error: 'hc_invalid_list' });
  // hc ls omits labels, argv and the status app; only hc get returns the full record. Skip terminals removed since the list.
  const listed = raw['terminals'].map(terminal).filter(t => !name || !t.name || t.name === name);
  return (await Promise.all(listed.map(t => maybeTerminal(t.address, options)))).filter(t => t !== undefined);
}
export function uniqueAgent(terms: readonly Terminal[], name: string, owner?: TerminalId): Terminal | undefined {
  const matches = terms.filter(t => t.name === name && (!owner || t.labels['orch'] === owner));
  if (matches.length > 1) refuse(`multiple instances of ${name}; inspect agent ls`, 1, { error: 'ambiguous_agent' });
  return matches[0];
}

export async function namedAgent(name: string, owner?: TerminalId, options?: RunOptions) {
  const terms = await fleet(undefined, name, options);
  const term = uniqueAgent(terms, name, owner);
  if (!term && terms.some(t => t.name === name)) refuse(`agent ${name} belongs to another owner`, 1, { error: 'agent_owner_mismatch' });
  if (term && !term.labels['orch']) refuse(`${name} is not an orchestrated agent`, 1, { error: 'not_orchestrated_agent' });
  return term;
}

export function argvParts(argv: readonly string[]) {
  let i = basename(argv[0] ?? '') === 'env' ? 1 : 0;
  if (i) while (argv[i] === '-u' && argv[i + 1] !== undefined) i += 2;
  const first = i;
  while (/^[A-Za-z_][A-Za-z_0-9]*=/.test(argv[i] ?? '')) i++;
  return { env: argv.slice(first, i), cmd: argv.slice(i) };
}
export function kindOf(t: Terminal): string {
  const exe = basename(argvParts(t.argv).cmd[0] ?? '');
  const app = t.app === 'claude-code' ? 'claude' : t.app;
  if ([app, exe, t.program].some(k => k === 'cursor-agent' || k === 'agent')) return 'grok';
  return [app, exe, t.program].includes('codex') ? 'codex' : [app, exe, t.program].find(k => ['pi','claude','agy','copilot','grok'].includes(k)) ?? '';
}
function labelBgCount(labels: Terminal['labels']): number | undefined {
  const raw = labels['bg'];
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d*)$/.test(raw)) return undefined;
  const count = Number(raw);
  return Number.isSafeInteger(count) ? count : undefined;
}
export function screenActivity(screen: string): { readonly bg: number; readonly compacting: boolean } {
  const tail = screen.trimEnd().split(/\r?\n/).slice(-15).join('\n');
  const match = /◉ (\d+) bg tasks?/.exec(tail);
  const bg = match ? Number(match[1]) : 0;
  return { bg: Number.isSafeInteger(bg) && bg > 0 ? bg : 0, compacting: tail.includes('Compacting') };
}
/** Pi shows idle/done while a background job runs; prefer structured `bg` label, fall back to screen marker. */
export async function effectiveStatus(
  term: Terminal, observedScreen?: string,
): Promise<{ readonly status: string; readonly bg: number }> {
  if (term.state !== 'live' || kindOf(term) !== 'pi' || (term.status !== 'idle' && term.status !== 'done')) return { status: term.status, bg: 0 };
  const labeled = labelBgCount(term.labels);
  if (labeled !== undefined) return { status: labeled > 0 ? 'working' : term.status, bg: labeled };
  let screen = observedScreen ?? '';
  try { if (observedScreen === undefined) screen = await hc(['read', term.address, '--lines', '15']); }
  catch (error) { if (!(error instanceof CommandError && error.code === 3)) throw error; }
  const { bg } = screenActivity(screen);
  return { status: bg > 0 ? 'working' : term.status, bg };
}
export async function repoOf(cwd: string): Promise<string> {
  const root = await realpath(resolve(process.cwd(), cwd));
  try { return dirname((await git(['rev-parse','--path-format=absolute','--git-common-dir'], {cwd:root})).trim()); }
  catch (error) { if (error instanceof CommandError && error.code === 128 && /not a git repository/i.test(error.message)) return root; throw error; }
}
