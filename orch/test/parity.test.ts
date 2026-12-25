import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'bun:test';

const orch = new URL('../', import.meta.url);
const inventory = new URL('RULES.md', orch);

function tableCells(line: string): readonly string[] {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function assertEvidence(markdown: string): void {
  let mapped = 0;
  let tableWidth = 0;
  const lines = markdown.split('\n');
  for (const [index, line] of lines.entries()) {
    const columns = tableCells(line);
    if (columns.length < 2) {
      tableWidth = 0;
      continue;
    }
    if (tableWidth === 0) {
      const header = lines[index - 1];
      if (header !== undefined && tableCells(header).length === columns.length && columns.every((cell) => /^:?-+:?$/.test(cell))) {
        tableWidth = columns.length;
      }
      continue;
    }
    const location = `RULES.md:${index + 1}`;
    const [owner, evidence] = columns.slice(-2);
    assert.ok(columns.length === tableWidth && owner && evidence, `${location}: malformed rule row`);

    const links = [...evidence.matchAll(/\[([^\]\n]+)\]\((test\/[^)\s]+)\)/g)];
    if (/`orch(?: |`)/.test(owner)) {
      assert.ok(links.length > 0, `${location}: orch rule needs a named test`);
      mapped++;
    }
    for (const [, title, path] of links) {
      assert.ok(path && /^test\/(?:[\w-]+\/)*[\w-]+\.test\.ts$/.test(path), `${location}: invalid test path ${path}`);
      const source = readFileSync(new URL(path, orch), 'utf8');
      const names = source.matchAll(/^test(?:\.(?:concurrent|serial))?(?:\.each\(.*\))?\(\s*(['"])(.*?)\1\s*,/gm);
      assert.ok([...names].some(([, , name]) => name === title), `${location}: no test named ${title} in ${path}`);
    }
  }
  assert.ok(mapped > 0, 'RULES.md contains no orch rules');
}

test('orch parity rows name existing test cases', () => {
  assertEvidence(readFileSync(inventory, 'utf8'));
});

for (const row of [
  { kind: 'plain source', line: '| Preflight | Claim once | `orch next` | Missing test |' },
  { kind: 'linked source', line: '[Preflight](preflight.md) | Claim once | `orch next` | Missing test' },
] as const) {
  test(`orch parity rejects missing evidence for ${row.kind}`, () => {
    const markdown = [
      '| Source | Rule | Owner | Evidence |',
      '| --- | --- | --- | --- |',
      row.line,
    ].join('\n');
    assert.throws(() => assertEvidence(markdown), /RULES\.md:3: orch rule needs a named test/);
  });
}
