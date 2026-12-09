import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { object } from '../../src/bd.ts';
import { executable } from '../../src/exec.ts';
import { testContext } from '../fixtures/context.ts';
import { intakeFixture, records } from '../fixtures/intake.ts';

const hasBd = executable('bd');
const skipReason = hasBd ? '' : ' (skipped: bd not found on PATH)';

function properties(schema: unknown) {
  assert.ok(object(schema) && object(schema['properties']));
  return schema['properties'];
}

test.skipIf(!hasBd)(`bd schema declares the persisted fields orch decodes${skipReason}`, () => {
  const fixture = intakeFixture(testContext(), { real: true });
  const schema: unknown = JSON.parse(fixture.beads('schema'));
  assert.ok(object(schema) && object(schema['types']));
  const issue = properties(schema['types']['issue']);
  const dependency = properties(schema['types']['dependency']);
  const comments = issue['comments'];
  assert.ok(object(comments));
  const comment = properties(comments['items']);
  for (const field of ['id', 'title', 'status', 'assignee', 'issue_type', 'updated_at', 'dependencies', 'labels',
    'metadata', 'description', 'acceptance_criteria', 'design', 'external_ref', 'created_at', 'closed_at', 'notes']) {
    assert.ok(Object.hasOwn(issue, field), `issue.${field} missing from bd schema`);
  }
  for (const field of ['id', 'depends_on_id', 'type']) {
    assert.ok(Object.hasOwn(dependency, field), `dependency.${field} missing from bd schema`);
  }
  for (const field of ['id', 'author', 'text', 'created_at']) {
    assert.ok(Object.hasOwn(comment, field), `issue.comments[].${field} missing from bd schema`);
  }
});

test.skipIf(!hasBd)(`bd CLI adds the decoded fields not declared in its persisted schemas${skipReason}`, () => {
  const fixture = intakeFixture(testContext(), { real: true });
  const child = fixture.create('Child', '--parent', fixture.epic);
  fixture.beads('comments', 'add', child, 'One comment');

  const [row] = records(fixture.beads('list', '--id', child, '--json'));
  assert.ok(row);
  assert.equal(row['parent'], fixture.epic);
  assert.equal(row['comment_count'], 1);
  const dependencies = fixture.show(child)['dependencies'];
  assert.ok(Array.isArray(dependencies));
  const parent: unknown = dependencies[0];
  assert.ok(object(parent));
  assert.equal(parent['dependency_type'], 'parent-child');
  assert.equal(parent['status'], 'open');
});
