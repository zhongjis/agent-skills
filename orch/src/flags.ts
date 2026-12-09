import { textOption } from './exec.ts';

export function stringFlag(brief: string, placeholder = 'value') {
  return { kind: 'parsed', optional: true, parse: String, brief, placeholder } as const;
}

/** Declare the pair under the route's camelCase flag keys; resolve it with readTextFlag. */
export function textFlags(name: string, brief: string) {
  return {
    inline: stringFlag(brief, 'text'),
    file: stringFlag(`Read --${name} from a file or stdin (-).`, 'path|-'),
  } as const;
}

export function readTextFlag(name: string, value: string | undefined, file: string | undefined): Promise<string | undefined> {
  return textOption({ [name]: value, [`${name}-file`]: file }, name);
}
