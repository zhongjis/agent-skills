import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, basename, join } from 'node:path';
import { activeEpics, bd, comments, isBeadId } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, executable, sha256, withLocks } from '../adapters/exec.ts';
import { git } from '../adapters/git.ts';
import { hc, isTerminalId, isWorkerTerminal } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { eventField, sessionGroup } from './session-fence.ts';

export function refuse(message: string, code = 1): never { throw new CommandError(message, code); }
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(x => typeof x === 'string'); }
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
  const pendingReceipt = meta['orch_intent'];
  if (pendingReceipt !== undefined && (typeof pendingReceipt !== 'string' || !/^\S+$/.test(pendingReceipt))) refuse(`invalid orch_intent on ${id}`, 2);
  const rawSent = meta['orch_sent'] ?? [];
  if (!strings(rawSent)) refuse(`invalid orch_sent on ${id}`);
  return { id, meta, generation, pendingReceipt, completed: rawSent, status: str(row['status']), assignee: str(row['assignee']), design: str(row['design']) };
}
export type Task = Awaited<ReturnType<typeof task>>;
export function metadata(bead: BeadId, fields: readonly string[]): Promise<string> {
  return bd(['update', ...fields, '--', bead]);
}
export function encode(value: string): string { return /[\r\n\t]|^"| [a-z][a-z0-9_-]*=/.test(value) ? JSON.stringify(value) : value; }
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
  return raw['terminals'].map(terminal);
}
export async function replacement(receipt: string) {
  const matching = await fleet(`orch.receipt=${receipt}`);
  if (matching.length > 1 || matching.some(t => t.state !== 'live')) refuse(`unknown-state: no unique live terminal for receipt ${receipt}`, 2);
  return matching[0];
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
export async function available(owner: TerminalId, name?: string) {
  const [epic] = await activeEpics(owner);
  const mode = epic && (await comments(epic.id)).findLast(c => c.author === `o-${owner}` && /^event=mode /.test(c.text));
  const max = (mode && eventField(line(mode.text), 'max')) ?? process.env['ORCH_MAX'];
  if (!max || max === 'none') return;
  if (!/^[1-9][0-9]*$/.test(max)) refuse(`invalid ORCH_MAX ${max}`);
  const held = new Set((await fleet(`orch=${owner}`)).filter(t => t.state === 'live' && t.status === 'working' && /^[wr]-/.test(t.name)).map(t => t.name));
  const pending = rows(await bd(['list','--all','--brief','--limit','0','--metadata-field',`orch_intent_owner=${owner}`,'--json']));
  for (const row of pending) {
    const m = row['metadata'];
    if (!object(m)) continue;
    const match = /^[^:]+:\d+:(?:start|send):([wr]-[^:]+):/.exec(str(m['orch_intent']));
    if (match?.[1]) held.add(match[1]);
  }
  if (held.size >= Number(max) && !(name && held.has(name))) refuse(`no free slot: ${held.size} of max ${max} working: ${[...held].join(' ')}`, 4);
}
export function key(t: Task, effect: string, name: string, op: readonly unknown[]) {
  return `${t.id}:${t.generation}:${effect}:${name}:${sha256(JSON.stringify(op))}`;
}
export function pending(t: Task, receipt: string) {
  if (t.pendingReceipt !== undefined && t.pendingReceipt !== receipt) refuse(`unknown-state: pending ${t.pendingReceipt}`, 2);
  return t.pendingReceipt === receipt;
}
export async function intent(t: Task, info: { readonly receipt: string; readonly owner: string }, pre?: Terminal) {
  if (pending(t, info.receipt)) refuse(`unknown-state: no completion proof for ${info.receipt}`, 2);
  await metadata(t.id, ['--set-metadata',`orch_intent=${info.receipt}`,'--set-metadata',`orch_intent_owner=${info.owner}`,
    ...(pre ? ['--set-metadata',`orch_pre=${JSON.stringify({address:pre.address,turn:pre.turn,screen:sha256(pre.screen)})}`] : [])]);
}
const clear = ['--unset-metadata','orch_intent','--unset-metadata','orch_intent_owner','--unset-metadata','orch_pre'] as const;
export function clearIntent(t: Task) { return metadata(t.id, clear); }
export function sent(t: Task, receipt: string): boolean {
  return t.completed.includes(receipt);
}
export async function complete(t: Task, receipt: string) {
  const current = await task(t.id);
  const dir = await mkdtemp(join(tmpdir(), 'orch-receipts-'));
  try {
    const file = join(dir, 'metadata.json');
    await writeFile(file, JSON.stringify({ orch_sent: [...new Set([...current.completed, receipt])] }), { mode: 0o600 });
    await metadata(t.id, ['--metadata', `@${file}`]);
    await clearIntent(t);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function slot(args: readonly string[]) {
  if (args.length > 1) refuse('usage: orch slot [agent]');
  if (!process.env['HC_TERMINAL_ID'] && !process.env['ORCH_MAX']) return;
  const owner = await caller();
  await withLocks(sessionGroup(owner), () => available(owner,args[0]));
}
