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
