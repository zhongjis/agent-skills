import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicationFixture } from '../fixtures/next-publication.ts';

test('next persists an exact-head publication instruction and waits for the worker report on retry', (t) => {
  const f = publicationFixture(t);
  const head = f.advance('reviewed change');
  const finding = '- The sample needs its fixture account documented.';
  const deferred = '- The example generator could be shared.';
  const title = 'Share the example generator';
  f.review({ sha: head, round: 1, notes: `## Findings\n${finding}\n${deferred}` });
  f.ready(head);

  const judge = f.next();
  assert.partialDeepStrictEqual(judge, { kind: 'judge-review', facts: { head, round: 1 } });
  f.decide(judge, { outcome: 'clean', findings: [
    { id: 'finding-1', action: 'list-in-pr-body' }, { id: 'finding-2', action: 'follow-up', title },
  ] });
  const audit = f.next();
  assert.partialDeepStrictEqual(audit, { kind: 'claims-audit', facts: { stage: 'publish', head } });
  f.decide(audit, { outcome: 'clear' });

  const waiting = { kind: 'none', waiting: ['publish-report'] };
  assert.deepEqual(f.next(), waiting);
  assert.deepEqual(f.next(), waiting);
  const history = f.history();
  const notes = history.filter(({ text }) => /\bphase=publication-requested\b/.test(text));
  assert.equal(notes.length, 1);
  assert.match(notes[0]?.text ?? '', new RegExp(`\\bgen=1\\b.*\\bhead=${head}\\b`));
  const instructions = history.filter(({ text }) => /^event=re-instructed\b/.test(text));
  assert.equal(instructions.length, 1);
  const [instruction] = instructions;
  assert.ok(instruction);
  assert.ok(instruction.text.includes(finding));
  assert.ok(!instruction.text.includes(deferred));
  assert.equal(f.sends().length, 1);
  const followUps = f.followUps();
  assert.ok(Array.isArray(followUps));
  assert.equal(followUps.length, 1);
  assert.partialDeepStrictEqual(followUps, [{
    status: 'deferred', title, description: deferred,
    dependencies: [{ depends_on_id: f.bead, type: 'discovered-from' }],
  }]);
});

test('next waits for an exact PR body edit before applying an agreed published finding', (t) => {
  const f = publicationFixture(t);
  const head = f.advance('reviewed published head');
  const { url, setBody } = f.published(head);
  const evidence = '- Keep this compatibility limitation visible.';
  f.review({ sha: head, round: 1, pr: url, notes: `## Findings\n${evidence}` });
  const judgment = f.next();
  assert.partialDeepStrictEqual(judgment, { kind: 'judge-review', facts: { head, pr: url } });
  f.decide(judgment, { outcome: 'clean', findings: [{ id: 'finding-1', action: 'list-in-pr-body' }] });
  f.next();
  const applied = () => f.history().filter(({ text }) => /phase=review-dispositions/.test(text));
  assert.equal(applied().length, 0);
  const instruction = f.history().find(({ text }) => /^event=re-instructed\b/.test(text));
  const block = instruction?.text.match(/<!-- orch-review:[a-f0-9]{64} -->[\s\S]+?<!-- \/orch-review:[a-f0-9]{64} -->/)?.[0];
  assert.ok(block);
  assert.ok(block.includes(evidence));
  setBody(`Initial PR body\n\n${block.replace(evidence, '- Unrelated entry.')}`);
  f.next();
  assert.equal(f.sends().length, 1);
  assert.equal(applied().length, 0);
  setBody(`Initial PR body\n\n${block}`);
  f.next();
  assert.equal(applied().length, 1);
  assert.equal(f.sends().length, 1);
});

test('next offers auto local-cap restart at the last clean review, not the newer failed review', (t) => {
  const f = publicationFixture(t);
  const clean = f.advance('clean review');
  const failed = f.advance('failed review');
  const head = f.advance('post-cap change');
  f.review({ sha: clean, round: 1 });
  f.reviewDecision({ sha: clean, round: 1, outcome: 'clean' });
  f.review({ sha: failed, round: 2 });
  f.reviewDecision({ sha: failed, round: 2, outcome: 'fix' });
  f.ready(head);

  const cap = f.next();
  assert.partialDeepStrictEqual(cap, {
    kind: 'cap-decision', facts: { cap: 'local', head, nRounds: 2, mode: 'auto', lastGood: clean },
    answerSchema: { properties: { action: { enum: ['restart', 'hold'] } } },
  });
  f.decide(cap, { action: 'restart' });
  assert.partialDeepStrictEqual(f.next(), {
    kind: 'context', facts: { repair: { cause: 'cap', from: head, restartHead: clean } },
  });
  assert.equal(f.sends().length, 0);
});
