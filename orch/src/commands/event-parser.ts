import type { BeadComment } from '../adapters/bd.ts';

type Recorded = { readonly name: string; readonly fields: ReadonlyMap<string, string>; readonly body: string };

export function parseEvent({ text }: Pick<BeadComment, 'text'>): Recorded | undefined {
  const newline = text.indexOf('\n');
  const line = newline < 0 ? text : text.slice(0, newline);
  const name = /^event=([a-z-]+)(?: |$)/.exec(line)?.[1];
  if (!name) return;
  const fields = new Map<string, string>();
  const parts = / ([a-z][a-z0-9_-]*)=("(?:[^"\\]|\\.)*"(?= |$)|.*?(?= [a-z][a-z0-9_-]*=|$))/g;
  for (const [, key, value] of line.matchAll(parts)) {
    if (key === undefined || value === undefined || fields.has(key)) continue;
    fields.set(key, value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1).replace(/\\([\\"nrt])/g, (_, char: string) => {
      if (char === 'n') return '\n';
      if (char === 'r') return '\r';
      if (char === 't') return '\t';
      return char;
    }) : value);
  }
  return { name, fields, body: newline < 0 ? '' : text.slice(newline + 1).replace(/^\n/, '') };
}
