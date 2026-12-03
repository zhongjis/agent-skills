import { readFile } from 'node:fs/promises';
import { CommandError, executable } from '../adapters/exec.ts';
import { isTerminalId, isWorkerTerminal } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';

// Shared by every noun: exit codes, the host check, role guards and the long-input convention.

export const exit = { refused: 1, usage: 2, uncertain: 3, noSlot: 4, pending: 6, notInstalled: 7 } as const;

export function usage(message: string): never {
  throw new CommandError(message, exit.usage);
}

export function uncertain(message: string): never {
  throw new CommandError(`uncertain: ${message}`, exit.uncertain);
}

/** Ports detect-host.sh: refuse T3 Code first, then require a herdr-core terminal. */
export function hostTerminal(): TerminalId {
  if (process.env['T3_MCP_URL']) throw new CommandError('T3 Code detected: not supported yet (supported hosts: herdr)');
  const terminal = process.env['HC_TERMINAL_ID'];
  if (!isTerminalId(terminal) || !executable('hc')) {
    throw new CommandError('no supported orchestration host (supported hosts: herdr, inside a herdr-core terminal)');
  }
  return terminal;
}

/** Orchestrator-only commands refuse worker and reviewer terminals (labelled `orch=<owner>`). */
export async function requireOrchestrator(): Promise<TerminalId> {
  const terminal = hostTerminal();
  if (await isWorkerTerminal(terminal)) throw new CommandError('role_denied: a worker or reviewer terminal cannot run this command');
  return terminal;
}

const inlineLimit = 200;

/** Reads a path, or stdin for `-`. */
export async function readInput(path: string): Promise<string> {
  if (path === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    return Buffer.concat(chunks).toString('utf8');
  }
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    throw new CommandError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, exit.usage);
  }
}

/** A plain flag value must be one short line; longer text belongs in the `-file` twin. */
export function inline(name: string, value: string, fix = `write it to a file and use --${name}-file`): string {
  if (/[\r\n]/.test(value)) throw new CommandError(`refused: --${name} has a newline; ${fix}`, exit.usage);
  if (value.length > inlineLimit) {
    throw new CommandError(`refused: --${name} is longer than ${inlineLimit} characters; ${fix}`, exit.usage);
  }
  return value;
}

/** `--<name> <text>` or `--<name>-file <path|->`, never both. */
export async function textOption(values: Readonly<Record<string, unknown>>, name: string): Promise<string | undefined> {
  const text = values[name];
  const file = values[`${name}-file`];
  if (text !== undefined && file !== undefined) usage(`give --${name} or --${name}-file, not both`);
  if (typeof text === 'string') return inline(name, text);
  if (typeof file === 'string') return readInput(file);
  return undefined;
}

export type Sections = { readonly title: string; readonly sections: ReadonlyMap<string, string> };

/** Parses `# Title` plus `## Section` blocks, the shape bd already uses. Section names are lower-cased. */
export function sections(markdown: string): Sections {
  let title = '';
  let current: string | undefined;
  const found = new Map<string, string[]>();
  for (const line of markdown.split('\n')) {
    const heading = /^(#{1,2})\s+(.+?)\s*$/.exec(line);
    if (heading?.[1] === '#' && !title && current === undefined) { title = heading[2] ?? ''; continue; }
    if (heading?.[1] === '##') {
      current = (heading[2] ?? '').toLowerCase();
      if (found.has(current)) usage(`duplicate section: ## ${heading[2]}`);
      found.set(current, []);
      continue;
    }
    if (current !== undefined) found.get(current)?.push(line);
  }
  return { title, sections: new Map([...found].map(([key, lines]) => [key, lines.join('\n').trim()])) };
}
