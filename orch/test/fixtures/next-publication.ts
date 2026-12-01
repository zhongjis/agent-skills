import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { actor, agentFixture } from './agent.ts';

export function publicationFixture(t: TestContext) {
  const f = agentFixture(t, { commandTimeout: 60_000 });
  for (const tool of ['gh', 'pr-wait', 'review-diff.sh', 'reviewers.sh']) {
    writeFileSync(join(f.bin, tool), '#!/bin/sh\necho "unexpected fixture tool: $0" >&2\nexit 1\n', { mode: 0o755 });
  }
  const worker = 'w-publish';
  const bead = f.create(worker);
  const term = f.terminal(worker, bead);
  f.save(term);
  const head = () => f.git(f.wt, 'rev-parse', 'HEAD');
  const base = head();
  f.git(f.repo, 'remote', 'add', 'origin', 'https://github.com/fixture/publication.git');
  const definition = {
    objective: 'Publish a reviewed artifact', acceptance: ['Artifact is present'], design: 'Keep the artifact path',
    broadRun: 'none: documentation only', base: `main@${base}`, resetToOrigin: false, visual: false,
    landing: { kind: 'merge', target: 'main' },
  };
  f.bd(['update', bead, '--set-metadata', 'key=publication', '--set-metadata', 'mode=--auto',
    '--set-metadata', `orch_definition=${JSON.stringify(definition)}`]);
  const comment = (id: string, text: string, author = actor) => f.bd(['comments', 'add', id, '--actor', author, text]);
  comment(f.epic, 'event=mode flags=--auto max=none');
  comment(bead, `event=dispatched gen=1 agent=${worker} terminal=${term.address} result=working`);

  const advance = (message: string) => {
    f.git(f.wt, 'commit', '--allow-empty', '-qm', message);
    return head();
  };
  const ready = (sha: string) => comment(bead, `event=report gen=1 kind=ready-local head=${sha}`, worker);
  const review = (input: { readonly sha: string; readonly round: number; readonly notes?: string; readonly pr?: string }) => {
    const { sha, round, notes = '## Findings\nNone.', pr } = input;
    const reviewer = `r-local-${round}`;
    const plan = {
      gen: 1, round, serial: round, head: sha, from: base, range: { kind: 'full', base },
      worktree: f.wt, reviewer, launch: { kind: 'start', program: 'codex', family: 'gpt' }, ...(pr ? { reviewPr: pr } : {}),
    };
    // Review rounds are scoped by parent, external ref, and the bound launch receipt.
    const id = f.bd(['create', `Local review ${round}`, '--type', 'task', '--parent', bead,
      '--external-ref', `orch-review:${bead}:1:${round}:${pr ? `change:${pr}` : 'local'}`,
      '--metadata', JSON.stringify({ orch_review_task: bead, orch_review: plan }), '--silent']);
    f.bd(['update', id, '--claim', '--actor', reviewer, '--notes', notes]);
    const hash = createHash('sha256').update(JSON.stringify(['reconcile-review'])).digest('hex');
    const receipt = `${id}:1:start:${reviewer}:${hash}`;
    comment(id, `event=dispatched gen=1 agent=${reviewer} terminal=t-review-${round} result=working receipt=${receipt}`);
    comment(id, `event=report gen=1 kind=done head=${sha}`, reviewer);
    f.bd(['close', id, '--actor', reviewer]);
  };
  const reviewDecision = (input: { readonly sha: string; readonly round: number; readonly outcome: 'clean' | 'fix' }) => {
    const { sha, round, outcome } = input;
    const kind = 'judge-review';
    const id = `${bead}:${kind}:1:${round}`;
    const scope = JSON.stringify({ head: sha, round, findings: [], widen: 'auto' });
    comment(bead, `event=note gen=1 request=${id} format=orch-judgment\n\n${JSON.stringify({ id, bead, kind, gen: 1, n: round, scope })}`);
    const answer = JSON.stringify({ outcome, findings: [] });
    comment(bead, `event=decided gen=1 request=${id} by=orchestrator q=${kind} a=${JSON.stringify(answer)}`);
  };
  const env = { ORCH_EPIC: f.epic };
  const next = (...flags: readonly string[]): unknown => JSON.parse(f.run(['next', '--json', ...flags], env).stdout);
  const decide = (request: unknown, answer: object) => {
    assert.ok(request && typeof request === 'object' && 'id' in request && typeof request.id === 'string');
    f.run(['decide', request.id, '--answer-file', f.input(JSON.stringify(answer))], env);
  };
  const published = (sha: string) => {
    const url = 'https://github.com/fixture/publication/pull/1';
    const file = join(f.dir, 'pr.json');
    const setBody = (body: string) => writeFileSync(file, JSON.stringify({ url, headRefOid: sha, state: 'OPEN', baseRefName: 'main', body,
      mergeCommit: null, mergedAt: null, isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', autoMergeRequest: null }));
    setBody('Initial PR body');
    f.bd(['update', bead, '--set-metadata', `prs=${JSON.stringify([{ url, head: sha }])}`]);
    writeFileSync(join(f.bin, 'gh'), `#!${process.execPath}
const { readFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'api' && args[1] === 'rate_limit') console.log('5000');
else if (args[0] === 'pr' && args[1] === 'view' && args[2] === ${JSON.stringify(url)}) console.log(readFileSync(${JSON.stringify(file)}, 'utf8'));
else process.exitCode = 99;
`, { mode: 0o755 });
    const snapshot = { state: 'OPEN', head_sha: sha, merge_commit_sha: null, merge_queue_state: null, merge_state: 'CLEAN',
      checks: { status: 'pending', buckets: { build: 'pending' } }, bots: {}, bot_state_hash: 'idle', unresolved_threads: 0,
      bot_window_started_at: null, status: 'waiting', exit_code: 4 };
    writeFileSync(join(f.bin, 'pr-wait'), `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(snapshot))}); process.exitCode = 4;\n`, { mode: 0o755 });
    return { url, setBody };
  };
  const followUps = (): unknown => JSON.parse(f.bd(['list', '--all', '--label', 'follow-up', '--long', '--json']));
  return { bead, advance, ready, review, reviewDecision, next, decide, followUps, published,
    history: () => f.history(bead), sends: () => f.calls('send') };
}
