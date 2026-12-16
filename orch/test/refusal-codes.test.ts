import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'bun:test';
import ts from 'typescript';
import { carriedInfo, codePrefix, envelope, refusalWords, CommandError } from '../src/exec.ts';
import { runInProcess } from './fixtures/orch-driver.ts';

const src = new URL('../src/', import.meta.url);
// Exit classes whose class name is itself the stable code; exit 1 (refused) needs a specific one.
const classExits = new Set(['2', '3', '4', '5', '6', '7', '13', 'exit.usage', 'exit.uncertain', 'exit.noSlot', 'exit.pending', 'exit.notInstalled']);
const classWords = new Set(['refused', 'usage', 'uncertain', 'no_slot', 'duplicate_ref', 'pending', 'not_installed', 'race', 'failed']);

function literalHead(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text;
  return undefined;
}

function namesCode(args: readonly ts.Expression[]): boolean {
  return args.some((arg) => ts.isObjectLiteralExpression(arg)
    && arg.properties.some((property) => property.name !== undefined && ts.isIdentifier(property.name) && property.name.text === 'error'));
}

/** Exit-1 refusals built from a literal message must name a specific code: a `snake_case:` prefix or `{ error }`. */
function uncodedRefusals(file: string): string[] {
  const text = readFileSync(new URL(file, src), 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    const call = ts.isCallExpression(node) || ts.isNewExpression(node) ? node : undefined;
    const callee = call && ts.isIdentifier(call.expression) ? call.expression.text : undefined;
    if (call && (callee === 'CommandError' ? ts.isNewExpression(call) : callee === 'refused' || callee === 'refuse')) {
      const args = [...call.arguments ?? []];
      const head = literalHead(args[0]);
      const exit = args[1]?.getText(source);
      const word = head === undefined ? undefined : codePrefix.exec(head)?.[1];
      const coded = word !== undefined && !classWords.has(word) && (word.includes('_') || refusalWords.has(word));
      if (head !== undefined && (exit === undefined || exit === '1' || exit === 'exit.refused') && !coded && !namesCode(args)) {
        found.push(`${file}:${source.getLineAndCharacterOfPosition(call.getStart()).line + 1}: ${head.slice(0, 60)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test('every exit-1 refusal names its own stable error code', () => {
  const files = readdirSync(src).filter((file) => file.endsWith('.ts') && !file.endsWith('.d.md.ts') && file !== 'gh-pr.ts');
  assert.deepEqual(files.flatMap(uncodedRefusals), []);
});

test('error envelope keeps exit classes, labels crashes and subprocess failures, and ignores a disagreeing class prefix', () => {
  assert.equal(envelope(new TypeError('boom')).code, 'internal');
  assert.equal(envelope(new CommandError('refused: --x has a newline', 2), 'orch x y --help').code, 'usage');
  assert.equal(envelope(new CommandError('refused: --x has a newline', 2), 'orch x y --help').next, 'orch x y --help');
  assert.equal(envelope(new CommandError('bd exploded', 1, '', { error: 'failed' })).code, 'failed');
  assert.equal(envelope(new CommandError('uncertain: hc said so', 1)).code, 'refused');
  assert.equal(envelope(new CommandError('role_denied: no', 1)).code, 'role_denied');
});

test('a rethrown uncertain effect reports uncertain and keeps only the inner next', () => {
  const inner = new CommandError('git worktree remove failed', 128, '', { error: 'failed', next: 'orch agent status w-a' });
  const value = envelope(new CommandError('uncertain: git worktree remove failed', 3, '', carriedInfo(inner, 'uncertain')));
  assert.deepEqual(value, { code: 'uncertain', exit: 3, message: 'git worktree remove failed', next: 'orch agent status w-a', retry: false });
  assert.deepEqual(carriedInfo(new CommandError('duplicate', 5, '', { error: 'duplicate_ref' }), 'claim_rejected'), { error: 'claim_rejected' });
  assert.deepEqual(carriedInfo(new CommandError('bd failed', 1, '', { error: 'failed' })), { error: 'failed' });
  assert.deepEqual(carriedInfo(new CommandError('bad', 2, '', { error: 'usage' })), {});
  assert.deepEqual(carriedInfo(new CommandError('held', 1, '', { error: 'not_ready' })), { error: 'not_ready' });
});

test('the help next accompanies only usage errors', () => {
  assert.equal(envelope(new CommandError('bd exited 2', 2, '', { error: 'failed' }), 'orch x y --help').next, null);
  assert.equal(envelope(new CommandError('bad flag', 2), 'orch x y --help').next, 'orch x y --help');
});

test('loose boolean --json forms select the JSON error envelope', async () => {
  for (const flag of ['--json=yes', '--json=ON', '--json=t']) {
    const out = await runInProcess(['task', 'ack', 'bd-1', '--report', 'c-1', flag], { cwd: process.cwd(), env: { PATH: '', HOME: '/nonexistent/orch-codes-home' } });
    assert.equal(out.status, 1);
    assert.equal(JSON.parse(out.stderr).error.code, 'no_host', flag);
  }
});
