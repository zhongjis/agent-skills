import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { test } from 'bun:test';
import ts from 'typescript';

const src = new URL('../src/', import.meta.url);
/** Folders a file may import from, lowest first. A file imports its own folder or a lower one. */
const order: readonly string[] = [];

type Edge = { readonly from: string; readonly to: string };

function imports(file: string, text: string): Edge[] {
  const nodes = ts.createSourceFile(file, text, ts.ScriptTarget.Latest).statements;
  return nodes.flatMap((node) => (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
    && ts.isStringLiteral(node.moduleSpecifier) && /^\..*\.ts$/.test(node.moduleSpecifier.text)
    ? [{ from: file, to: posix.join(posix.dirname(file), node.moduleSpecifier.text) }] : []);
}

/** Returns import cycles and imports of a higher folder; type-only imports count too. */
export function importViolations(edges: readonly Edge[]): string[] {
  const rank = (file: string) => file.includes('/') ? order.indexOf(posix.dirname(file)) : order.length;
  const upward = edges.filter(({ from, to }) => rank(from) < rank(to) || rank(from) < 0 || rank(to) < 0)
    .map(({ from, to }) => `${from} imports ${to}: move the shared code to a lower folder`);
  const targets = Map.groupBy(edges, ({ from }) => from);
  const done = new Set<string>(), cycles: string[] = [];
  const visit = (file: string, path: readonly string[]) => {
    if (path.includes(file)) { cycles.push(`import cycle: ${[...path.slice(path.indexOf(file)), file].join(' -> ')}`); return; }
    if (done.has(file)) return;
    for (const { to } of targets.get(file) ?? []) visit(to, [...path, file]);
    done.add(file);
  };
  for (const file of targets.keys()) visit(file, []);
  return [...upward, ...cycles];
}

test('orch source has no import cycles or upward imports', () => {
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && !file.endsWith('.d.md.ts'));
  assert.ok(files.length > 30, 'no source files scanned');
  assert.deepEqual(importViolations(files.flatMap((file) => imports(file, readFileSync(new URL(file, src), 'utf8')))), []);
});

test('import rules reject a cycle', () => {
  assert.match(importViolations([{ from: 'a.ts', to: 'b.ts' }, { from: 'b.ts', to: 'a.ts' }]).join(), /import cycle: a.ts -> b.ts -> a.ts/);
});
