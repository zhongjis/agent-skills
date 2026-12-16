import { inline, readInput, usage } from './exec.ts';

export function stringFlag(brief: string, placeholder = 'value') {
  return { kind: 'parsed', optional: true, parse: String, brief, placeholder } as const;
}

export function requiredFlag(brief: string, placeholder = 'value') {
  return { kind: 'parsed', parse: String, brief, placeholder } as const;
}

/** Declare the pair under the route's camelCase flag keys; resolve it with readTextFlag. */
export function textFlags(name: string, brief: string) {
  return {
    inline: stringFlag(brief, 'text'),
    file: stringFlag(`Read --${name} from a file or stdin (-).`, 'path|-'),
  } as const;
}

/** `--<name> <text>` or `--<name>-file <path|->`, never both. */
export async function readTextFlag(name: string, value: string | undefined, file: string | undefined): Promise<string | undefined> {
  if (value !== undefined && file !== undefined) usage(`give --${name} or --${name}-file, not both`);
  if (value !== undefined) return inline(name, value);
  if (file !== undefined) return readInput(file);
  return undefined;
}

export type ModeFlags = { readonly watch: boolean; readonly auto: boolean; readonly track: boolean; readonly max?: string };
export const modeFlags = {
  watch: { kind: 'boolean', default: false, brief: 'Supervise work until settlement.' },
  auto: { kind: 'boolean', default: false, brief: 'Supervise and authorize gated merging.' },
  track: { kind: 'boolean', default: false, brief: 'Track missing tickets.' },
  max: stringFlag('Maximum working agents with --watch or --auto.', 'n'),
} as const;

export function modeOf({ watch, auto, track, max }: ModeFlags): string {
  if (watch && auto) usage('--watch and --auto are mutually exclusive');
  if (max !== undefined) {
    if (!watch && !auto) usage('--max requires --watch or --auto');
    if (!/^[1-9]\d*$/.test(max) || !Number.isSafeInteger(Number(max))) usage('--max requires a positive integer');
  }
  return [watch && '--watch', auto && '--auto', max && `--max ${max}`, track && '--track'].filter(Boolean).join(' ');
}

export const jsonFlag = { kind: 'boolean', default: false, withNegated: false, brief: 'Print one JSON value on stdout instead of text.' } as const;

/** The one `--json` rule: exactly one JSON value on stdout; otherwise the verb's text, if it has any. */
export function emit(json: boolean, value: unknown, text?: string): void {
  if (json) process.stdout.write(`${JSON.stringify(value)}\n`);
  else if (text !== undefined) process.stdout.write(text.endsWith('\n') || text === '' ? text : `${text}\n`);
}

/** The usage line after `orch <noun> <verb>`, as the help shows it. */
export function usageLine(suffix: string) {
  return { customUsage: [suffix] } as const;
}
