import { inline, readInput, usage } from './exec.ts';

export function stringFlag(brief: string, placeholder = 'value') {
  return { kind: 'parsed', optional: true, parse: String, brief, placeholder } as const;
}

export const skillFlag = {
  ...stringFlag('Invoke one installed skill by bare name.', 'name'),
  parse(name: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) usage('--skill requires a bare skill name');
    return name;
  },
};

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

/** Epic start and task handoff share one `--mode`; each route names its own modes and default. */
export const permissions = ['manual', 'watch', 'auto'] as const;
export type Permission = typeof permissions[number];
export type Mode = 'plain' | Permission;
export function isTaskMode(mode: unknown): mode is Permission {
  return permissions.some(value => value === mode);
}

export function recordedMode(flags: string): Permission {
  const [first] = flags.split(' ');
  return first === '--watch' ? 'watch' : first === '--auto' ? 'auto' : 'manual';
}
export type ModeFlags<M extends Mode = Mode> = { readonly mode: M; readonly track: boolean; readonly max?: string };
export function modeFlags<const M extends Mode>(values: readonly M[], fallback: M, brief: string) {
  return {
    mode: { kind: 'enum', values, default: fallback, brief },
    track: { kind: 'boolean', default: false, brief: 'Track missing tickets in orchestrated work.' },
    max: stringFlag('Maximum working agents.', 'n'),
  } as const;
}

export function modeOf({ mode, track, max }: ModeFlags): string {
  if (mode === 'plain' && (track || max !== undefined)) usage('--max and --track require manual, watch or auto');
  if (max !== undefined && (!/^[1-9]\d*$/.test(max) || !Number.isSafeInteger(Number(max)))) usage('--max requires a positive integer');
  return [mode !== 'plain' && `--${mode}`, max && `--max ${max}`, track && '--track'].filter(Boolean).join(' ');
}

export const modelFamilyFlags = {
  author: stringFlag('Avoid the model family of this agent or family (claude, gpt, gemini or grok).', 'agent|family'),
  confirmSameModelFamily: { kind: 'boolean', default: false, withNegated: false, brief: 'Allow the model family that would otherwise be excluded.' },
} as const;

export const outputFlags = {
  json: { kind: 'boolean', default: false, withNegated: false, brief: 'Force a single JSON value. Agents already receive JSON.' },
  text: { kind: 'boolean', optional: true, withNegated: false, brief: 'Print human-readable text (default otherwise).' },
} as const;

/** The one `--json` rule: exactly one JSON value on stdout; otherwise the verb's text, if it has any. */
export function emit(json: boolean, value: unknown, text?: string): void {
  if (json) process.stdout.write(`${JSON.stringify(value)}\n`);
  else if (text !== undefined) process.stdout.write(text.endsWith('\n') || text === '' ? text : `${text}\n`);
}

/** The usage line after `orch <noun> <verb>`, as the help shows it. */
export function usageLine(suffix: string) {
  return { customUsage: [suffix] } as const;
}
