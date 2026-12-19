import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'bun:test';
import ts from 'typescript';

const root = new URL('../', import.meta.url);
const readOnlyBd = new Set(['ping', '--version', 'where', 'config', 'pull']);

function sources(dir: string): string[] {
  return readdirSync(new URL(dir, root), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.md.ts'))
    .map((file) => `${dir}${file}`);
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(new URL(file, root), 'utf8'), ts.ScriptTarget.Latest, true);
}

function walk(source: ts.SourceFile, visit: (node: ts.Node) => void): void {
  const step = (node: ts.Node) => { visit(node); ts.forEachChild(node, step); };
  step(source);
}

const at = (source: ts.SourceFile, node: ts.Node) => `${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

/** Returns violations of the orch source rules; each names the required replacement. */
export function sourceViolations(source: ts.SourceFile): string[] {
  const found: string[] = [];
  const inSrc = source.fileName.startsWith('src/');
  const arrays = new Map<string, ts.ArrayLiteralExpression>();
  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      arrays.set(node.name.text, node.initializer);
    }
  });
  walk(source, (node) => {
    if (inSrc && source.fileName !== 'src/exec.ts' && ts.isIdentifier(node) && node.text === 'homedir') {
      found.push(`${at(source, node)}: read HOME through home() in src/exec.ts; Bun caches os.homedir() at startup`);
    }
    if (inSrc && ts.isPropertyAccessExpression(node) && node.getText(source) === 'process.execPath') {
      found.push(`${at(source, node)}: run tools by name with argv arrays; process.execPath is orch itself in the compiled binary`);
    }
    if (inSrc && ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'shell' && node.initializer.kind !== ts.SyntaxKind.FalseKeyword) {
      found.push(`${at(source, node)}: pass argv arrays through run()/spawn without a shell`);
    }
    if (inSrc && source.fileName !== 'src/bd.ts' && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'bd') {
      const first = node.arguments[0];
      const array = first && ts.isArrayLiteralExpression(first) ? first : first && ts.isIdentifier(first) ? arrays.get(first.text) : undefined;
      const words = array?.elements.flatMap((element) => ts.isStringLiteral(element) ? [element.text] : []) ?? [];
      if (!(words[0] !== undefined && readOnlyBd.has(words[0])) && !words.includes('pull')) {
        found.push(`${at(source, node)}: mutate beads through the typed helpers in src/bd.ts (update, close, dep, supersede, create)`);
      }
    }
    if (!inSrc && ts.isCallExpression(node)) {
      const callee = node.expression;
      const isTest = (ts.isIdentifier(callee) && callee.text === 'test')
        || (ts.isCallExpression(callee) && ts.isPropertyAccessExpression(callee.expression) && callee.expression.getText(source) === 'test.skipIf');
      const callback = isTest ? node.arguments[1] : undefined;
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && callback.parameters.length > 0) {
        found.push(`${at(source, node)}: use a zero-parameter test callback; a parameter makes Bun wait for done()`);
      }
    }
  });
  return found;
}

test('orch source keeps HOME, process, bd and test-callback rules', () => {
  assert.deepEqual([...sources('src/'), ...sources('test/')].flatMap((file) => sourceViolations(parse(file))), []);
});

test('source rules reject each violation with its replacement', () => {
  const check = (fileName: string, text: string) => sourceViolations(ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true));
  assert.match(check('src/x.ts', "import { homedir } from 'node:os';").join(), /home\(\)/);
  assert.match(check('src/x.ts', 'spawn(process.execPath, []);').join(), /argv arrays/);
  assert.match(check('src/x.ts', "spawn('sh', [], { shell: true });").join(), /without a shell/);
  assert.match(check('src/x.ts', "await bd(['close', id]);").join(), /typed helpers/);
  assert.deepEqual(check('src/x.ts', "await bd(['ping']); const args = ['linear', 'pull', id]; await bd(args);"), []);
  assert.match(check('test/x.test.ts', "test('x', (done) => done());").join(), /zero-parameter/);
  assert.match(check('test/x.test.ts', "test.skipIf(true)('x', async (t) => {});").join(), /zero-parameter/);
  assert.deepEqual(check('test/x.test.ts', "test('x', () => {});"), []);
});
