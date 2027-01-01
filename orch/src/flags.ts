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
export type Mode = 'plain' | 'manual' | 'dispatch' | 'watch' | 'auto';
/** The modes that dispatch work: an epic's default and a task's own merge authority. */
export const dispatchModes = ['dispatch', 'watch', 'auto'] as const;
export const permissions = ['manual', 'watch', 'auto'] as const;
export type Permission = typeof permissions[number];
export type TaskMode = DispatchMode | Permission;
export const isTaskMode = (mode: unknown): mode is TaskMode => mode === 'manual' || isDispatchMode(mode);
export type DispatchMode = typeof dispatchModes[number];

export function isDispatchMode(value: unknown): value is DispatchMode {
  return dispatchModes.some((mode) => mode === value);
}

/** The dispatch mode a recorded `event=mode flags=…` value names. */
export function dispatchModeOf(flags: string): DispatchMode {
  const [first] = flags.split(' ');
  return first === '--watch' ? 'watch' : first === '--auto' ? 'auto' : 'dispatch';
}
export type ModeFlags<M extends Mode = Mode> = { readonly mode: M; readonly track: boolean; readonly max?: string };
const modeTraits: Readonly<Record<Mode, { readonly dispatches: boolean; readonly supervises: boolean }>> = {
  manual: { dispatches: true, supervises: true },
  plain: { dispatches: false, supervises: false },
  dispatch: { dispatches: true, supervises: false },
  watch: { dispatches: true, supervises: true },
  auto: { dispatches: true, supervises: true },
};

export function modeFlags<const M extends Mode>(values: readonly M[], fallback: M, brief: string) {
  return {
    mode: { kind: 'enum', values, default: fallback, brief },
    track: { kind: 'boolean', default: false, brief: 'Track missing tickets; needs --mode dispatch, watch or auto.' },
    max: stringFlag('Maximum working agents with --mode watch or auto.', 'n'),
  } as const;
}

export function supervises(mode: Mode): boolean {
  return modeTraits[mode].supervises;
}

/** The mode as the recorded `event=mode flags=…` value: `--watch`/`--auto`, `--max <n>`, `--track`. */
export function modeOf({ mode, track, max }: ModeFlags): string {
  const { dispatches, supervises } = modeTraits[mode];
  if (max !== undefined) {
    if (!supervises) usage('--max requires --mode watch or auto');
    if (!/^[1-9]\d*$/.test(max) || !Number.isSafeInteger(Number(max))) usage('--max requires a positive integer');
  }
  if (track && !dispatches) usage('--track requires --mode dispatch, watch or auto');
  return [supervises && `--${mode}`, max && `--max ${max}`, track && '--track'].filter(Boolean).join(' ');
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
