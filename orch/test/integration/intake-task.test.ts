import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { intakeFixture, records } from '../fixtures/intake.ts';
import { bead, comment, sessionFixture, terminal } from '../fixtures/session.ts';
import { object } from '../../src/bd.ts';

test('task add refuses empty or oversized acceptance and worker callers', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  for (const acceptance of ['', 'a'.repeat(32769)]) {
    f.write('task.md', `# Audit\n## Acceptance\n${acceptance}`);
    const out = await f.run(['task', 'add', '--file', `${f.env['INTAKE_FIXTURE']}/task.md`]);
    assert.equal(out.status, 1, out.stderr); assert.match(out.stderr, /acceptance/);
  }
  f.write('task.md', '# Audit\n## Acceptance\nWorks');
  const worker = await f.run(['task', 'add', '--file', `${f.env['INTAKE_FIXTURE']}/task.md`], { INTAKE_MODE: 'worker' });
  assert.equal(worker.status, 1); assert.match(worker.stderr, /role_denied/);
  assert.equal(records(f.beads('list', '--all', '--json')).length, 1);
});

test('task add files create idempotent batch children with inherited long fields; show and ready read them', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx), description = 'Body\n'.repeat(10000);
  f.write('task.md', `# Audit\n## Description\n${description}\n## Acceptance\nName owner\n## Design\nDo not deploy\n## Targets\n- eu\n- us`);
  const args = ['task', 'add', '--json', '--file', `${f.env['INTAKE_FIXTURE']}/task.md`];
  const first: unknown = JSON.parse(f.ok(await f.run(args))); assert.ok(object(first));
  assert.deepEqual(JSON.parse(f.ok(await f.run(args))), first);
  const targets = first['targets']; assert.ok(Array.isArray(targets)); assert.equal(targets.length, 2);
  for (const target of targets) {
    assert.equal(typeof target, 'string');
    const row = f.show(target); assert.equal(row['description'], description.trim());
    assert.equal(row['acceptance_criteria'], 'Name owner');
    assert.equal((await f.run(['task', 'show', target])).status, 0);
  }
  assert.equal((await f.run(['task', 'ls', '--ready', '--epic', f.epic])).status, 0);
  assert.equal(f.ok(await f.run(['task', 'ls', '--ready'])), f.ok(await f.run(['task', 'ls', '--ready', '--epic', f.epic])));
});

test.each(['author', 'assignment', 'recipient', 'unowned'] as const)('task ack refuses a report with the wrong %s', async mismatch => {
  const f = intakeFixture(testContext());
  const epic = mismatch === 'unowned' ? f.create('Unowned', '--type', 'epic') : f.epic;
  const task = f.create('Assignment', '--parent', epic, '--assignee', 'w-owner', '--status', 'in_progress');
  const other = f.create('Other assignment', '--parent', f.epic, '--assignee', 'w-other', '--status', 'in_progress');
  const bead = mismatch === 'assignment' ? other : task;
  f.beads('comments', 'add', bead, 'event=report kind=question head=abcdef1', '--actor', mismatch === 'author' ? 'w-other' : 'w-owner');
  const [report] = records(f.beads('comments', bead, '--json'));
  assert.ok(report);
  const before = f.beads('comments', task, '--json');

  const result = await f.run(['task', 'ack', task, '--report', String(report['id'])], mismatch === 'recipient' ? { HC_TERMINAL_ID: 't-peer' } : {});
  assert.equal(result.status, 1, result.stdout);
  assert.equal(f.beads('comments', task, '--json'), before);
});

test('task show JSON projects task fields and only parsed events', async () => {
  const f = intakeFixture(testContext());
  const id = f.create('Audit', '--parent', f.epic, '--assignee', 'w-audit', '--status', 'in_progress', '--metadata', '{"key":"audit"}');
  f.beads('update', id, '--description', 'Inspect events', '--acceptance', 'Name owner', '--design', 'Read only', '--notes', 'Keep history');
  f.beads('comments', 'add', id, 'Freeform comment', '--actor', 'w-audit');
  f.beads('comments', 'add', id, 'event=report kind=ready-local head=abcdef0\n\nReady for review', '--actor', 'w-audit');
  const report = records(f.beads('comments', id, '--json')).find((row) => String(row['text']).startsWith('event=report'));
  assert.ok(report);
  const text = f.ok(await f.run(['task', 'show', id]));
  assert.ok(text.startsWith(id + '  Audit'));
  assert.match(text, /Acceptance\nName owner/);
  assert.match(text, /Freeform comment/);
  const value: unknown = JSON.parse(f.ok(await f.run(['task', 'show', id, '--json'])));
  assert.ok(object(value));
  assert.deepEqual(Object.keys(value).toSorted(), ['acceptance', 'assignee', 'closed_at', 'created_at', 'dependencies', 'description', 'design', 'events',
    'external_ref', 'id', 'issue_type', 'labels', 'metadata', 'mode', 'notes', 'parent', 'parents', 'status', 'title', 'updated_at']);
  assert.equal(value['mode'], null);
  const { title, status, assignee, metadata, description, acceptance, design, notes, parent, parents, events } = value;
  assert.deepEqual({ id: value['id'], title, status, issue_type: value['issue_type'], closed_at: value['closed_at'], assignee, metadata, description, acceptance, design, notes, parent, parents, events }, {
    id, title: 'Audit', status: 'in_progress', issue_type: 'task', closed_at: null, assignee: 'w-audit', metadata: { key: 'audit' },
    description: 'Inspect events', acceptance: 'Name owner', design: 'Read only', notes: 'Keep history', parent: f.epic, parents: [f.epic],
    events: [{ id: String(report['id']), event: 'report', author: 'w-audit', created_at: report['created_at'], kind: 'ready-local', head: 'abcdef0', body: 'Ready for review' }],
  });
});

test.each([['worker', 'w-audit'], ['reviewer', 'r-audit']] as const)('task show lets the live assigned %s read its own report', async (role, actor) => {
  const epic = bead('epic', { issue_type: 'epic', metadata: { session: terminal } });
  const task = bead('audit', { status: 'in_progress', assignee: actor, ...(role === 'worker' ? { parent: epic.id } : {
    metadata: { review_head: 'abcdef0', session: terminal },
  }) });
  const body = 'Ready for review';
  const f = sessionFixture(testContext(), {
    beads: [epic, task], comments: { [task.id]: [{ ...comment('1', `event=report kind=ready-local head=abcdef0\n\n${body}`), author: actor }] },
    terminalSnapshots: { 't-agent': { name: actor, state: 'live', labels: { orch: terminal, 'orch-role': role } } },
  });

  const out = await f.run(['task', 'show', task.id, '--json'], { HC_TERMINAL_ID: 't-agent', BEADS_ACTOR: actor, ORCH_BEAD: task.id });

  assert.equal(out.status, 0, out.stderr);
  const value: unknown = JSON.parse(out.stdout);
  assert.ok(object(value) && Array.isArray(value['events']));
  assert.deepEqual([value['id'], value['events'][0]?.body], [task.id, body]);
});

test.each(['foreign bead', 'foreign scope', 'inactive bead', 'inactive terminal', 'wrong terminal name', 'wrong role', 'ambiguous assignment'] as const)(
  'task show denies an assigned agent with %s', async mismatch => {
    const actor = 'w-audit';
    const epic = bead('epic', { issue_type: 'epic', metadata: { session: terminal } });
    const own = bead('audit', { parent: epic.id, status: mismatch === 'inactive bead' ? 'closed' : 'in_progress', assignee: actor });
    const otherActor = mismatch === 'ambiguous assignment' ? actor : 'w-other';
    const other = bead('other', { parent: epic.id, status: 'in_progress', assignee: otherActor });
    const target = mismatch === 'foreign bead' ? other.id : own.id;
    const f = sessionFixture(testContext(), {
      beads: [epic, own, other], comments: { [target]: [{ ...comment('1', 'event=report kind=ready-local head=abcdef0\n\nPrivate report'), author: target === own.id ? actor : otherActor }] },
      terminalSnapshots: { 't-agent': {
        name: mismatch === 'wrong terminal name' ? 'w-other' : actor,
        state: mismatch === 'inactive terminal' ? 'finished' : 'live',
        labels: { orch: mismatch === 'foreign scope' ? 't-peer' : terminal, 'orch-role': mismatch === 'wrong role' ? 'reviewer' : 'worker' },
      } },
    });

    const out = await f.run(['task', 'show', target, '--json'], { HC_TERMINAL_ID: 't-agent', BEADS_ACTOR: actor, ORCH_BEAD: target });

    assert.equal(out.status, 1, out.stdout);
    assert.equal(out.stdout, '');
    assert.match(out.stderr, /task_not_in_session/);
  },
);

test('task add --mode stores the task override on the task and its targets for task show', async () => {
  const f = intakeFixture(testContext());
  f.write('task.md', '# Audit\n## Acceptance\nName owner\n## Targets\n- eu');
  const { bead, targets } = JSON.parse(f.ok(await f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--mode', 'auto', '--repo', otherRepo(f, 'hosted', 'https://github.com/acme/hosted.git')])));
  for (const id of [bead, ...targets]) {
    const task = JSON.parse(f.ok(await f.run(['task', 'show', id, '--json'])));
    assert.deepEqual([task.mode, task.mode_words], ['auto', []]);
  }
});

function otherRepo(f: ReturnType<typeof intakeFixture>, name: string, origin?: string) {
  const repo = join(realpathSync(f.env['INTAKE_FIXTURE'] ?? ''), name);
  mkdirSync(join(repo, 'sub'), { recursive: true });
  const git = (...args: readonly string[]) => assert.equal(spawnSync('git', args, { cwd: repo, env: f.env }).status, 0);
  git('init', '-q');
  if (origin) git('remote', 'add', 'origin', origin);
  return repo;
}

test('task add --repo records the source checkout on the task and its targets until a worktree exists', async () => {
  const f = intakeFixture(testContext());
  const repo = otherRepo(f, 'other'), next = otherRepo(f, 'next');
  f.write('task.md', '# Audit\n## Acceptance\nName owner\n## Targets\n- eu');
  const add = (...flags: readonly string[]) => f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--mode', 'manual', ...flags]);
  const { bead, targets: [target] } = JSON.parse(f.ok(await add('--repo', join(repo, 'sub'))));
  const recorded = () => [bead, target].map(id => {
    const metadata = f.show(id)['metadata'];
    assert.ok(object(metadata));
    return metadata['repo'];
  });
  assert.deepEqual(recorded(), [repo, repo]);
  f.ok(await add());
  assert.deepEqual(recorded(), [repo, repo]);
  f.ok(await add('--repo', next));
  assert.deepEqual(recorded(), [next, next]);
  f.beads('update', target, '--set-metadata', 'worktree=/started');
  const moved = await add('--repo', repo);
  assert.equal(moved.status, 2, moved.stderr);
  assert.match(moved.stderr, /already has a worktree/);
  assert.deepEqual(recorded(), [next, next]);
});

test('task add --repo refuses an unusable repository before creating a task', async () => {
  const f = intakeFixture(testContext());
  const dir = f.env['INTAKE_FIXTURE'] ?? '';
  f.write('task.md', '# Audit\n## Acceptance\nName owner');
  const add = (repo: string, delivery: string) => f.run([...addArgs(dir), '--mode', delivery === 'local' ? 'manual' : 'watch', '--repo', repo]);
  for (const [repo, delivery, message] of [
    [join(dir, 'missing'), 'local', /not a directory/],
    [join(dir, 'home'), 'local', /not a Git checkout/],
    [otherRepo(f, 'no-host'), 'pr-ready', /no_pr_host/],
  ] as const) {
    const out = await add(repo, delivery);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, message);
  }
  assert.equal(records(f.beads('list', '--all', '--json')).length, 1);
  f.ok(await add(otherRepo(f, 'hosted', 'https://github.com/acme/hosted.git'), 'pr-ready'));
});

for (const mode of ['manual', 'watch', 'auto', 'dispatch', undefined]) {
  for (const delivery of ['none', 'local', 'local-squash', 'pushed', 'pr-open', 'pr-ready', 'pr', 'merged', 'released', undefined]) {
    test(`old task ${mode}/${delivery} never gains permission on either read`, async () => {
      const f = intakeFixture(testContext());
      const metadata = { key: 'audit', mode, delivery };
      const id = f.create('Audit', '--parent', f.epic, '--metadata', JSON.stringify(metadata));
      const expected = mode === 'watch' && (delivery === 'local' || delivery === 'none') ? 'manual'
        : mode === 'watch' && (delivery === 'pr-ready' || delivery === 'pr') ? 'watch'
        : mode === 'auto' && (delivery === 'released' || delivery === 'pr') ? 'auto' : null;
      for (let i = 0; i < 2; i++) {
        const row = JSON.parse(f.ok(await f.run(['task', 'show', id, '--json'])));
        assert.equal(row.mode, expected);
        assert.deepEqual(row.metadata, JSON.parse(JSON.stringify(metadata)));
        if (expected === 'manual') {
          f.write('task.md', '# Audit\n## Acceptance\nName owner');
          f.ok(await f.run(addArgs(f.env['INTAKE_FIXTURE'])));
        }
        if (!expected) {
          f.write('task.md', '# Audit\n## Acceptance\nName owner');
          const out = await f.run(addArgs(f.env['INTAKE_FIXTURE']));
          assert.equal(out.status, 1);
          assert.ok(out.stderr.includes(`mode=${mode ?? 'missing'} delivery=${delivery ?? 'missing'}`));
          assert.match(out.stderr, /orch task mode/);
        }
      }
    });
  }
}

test('task add keeps recorded authority across an epic mode change and accepts an equivalent canonical choice', async () => {
  const f = intakeFixture(testContext());
  const bead = f.create('Audit', '--parent', f.epic, '--metadata', '{"key":"audit","mode":"watch","delivery":"pr"}');
  f.beads('comments', 'add', f.epic, 'event=mode flags=--auto max=none', '--actor', 'o-t-orch');
  f.write('task.md', '# Audit\n## Acceptance\nName owner');
  const args = addArgs(f.env['INTAKE_FIXTURE']);
  f.ok(await f.run(args));
  f.ok(await f.run([...args, '--mode', 'watch']));
  assert.equal((await f.run([...args, '--mode', 'auto'])).status, 2);
  assert.deepEqual(f.show(bead)['metadata'], { key: 'audit', mode: 'watch', delivery: 'pr' });
});

test('task add holds an existing task without a recorded finish line', async () => {
  const f = intakeFixture(testContext());
  const bead = f.create('Audit', '--parent', f.epic, '--metadata', '{"key":"audit","mode":"watch"}');
  f.write('task.md', '# Audit\n## Acceptance\nName owner');
  const out = await f.run(addArgs(f.env['INTAKE_FIXTURE']));
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /delivery|finish line/);
  assert.deepEqual(f.show(bead)['metadata'], { key: 'audit', mode: 'watch' });
});

for (const [metadata, missing] of [[{ delivery: 'pushed' }, 'mode'], [{ mode: 'watch' }, 'delivery']] as const) {
  test(`task add holds an existing batch target without explicit ${missing}`, async () => {
    const f = intakeFixture(testContext());
    const bead = f.create('Audit', '--parent', f.epic, '--metadata', '{"key":"audit","batch":true,"mode":"watch","delivery":"pr"}');
    const child = f.create('Audit: eu', '--parent', bead, '--metadata', JSON.stringify({ key: 'audit-eu', ...metadata }));
    f.write('task.md', '# Audit\n## Acceptance\nName owner\n## Targets\n- eu');
    const out = await f.run(addArgs(f.env['INTAKE_FIXTURE']));
    assert.equal(out.status, 1, out.stderr);
    assert.ok(out.stderr.includes(`Held ${child}`), out.stderr);
  });
}

test('task add allows requested independent review in manual', async () => {
  const f = intakeFixture(testContext());
  f.write('task.md', '# Audit\n## Acceptance\nName owner');
  const { bead } = JSON.parse(f.ok(await f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--independent-review'])));
  assert.deepEqual(f.show(bead)['metadata'], { key: 'audit', mode: 'manual', mode_words: '[]', independent_review: 'yes' });
});

test('task show refuses a missing bead with the bead_not_found envelope', async () => {
  const f = intakeFixture(testContext());
  const out = await f.run(['task', 'show', 'not-a-bead', '--json']);
  assert.equal(out.status, 1, out.stderr);
  assert.equal(out.stdout, '');
  assert.deepEqual(JSON.parse(out.stderr), { error: { code: 'bead_not_found', exit: 1, message: 'Issue not-a-bead not found', next: 'bd history not-a-bead', retry: false } });
});

const addArgs = (dir: string | undefined) => ['task', 'add', '--json', '--file', `${dir}/task.md`];

for (const [title, key, override] of [
  ['Slugkit: strip diacritics in slugify', 'slugkit-strip-diacritics-in', []],
  ['abcdefghijklmnopqrstuvwxyzabcdefgh end', 'abcdefghijklmnopqrstuvwxyzabcd', []],
  ['Unrelated title', '012345678901234567890123456789', ['--key', '012345678901234567890123456789']],
] as const) {
  test(`task add stores dispatchable key ${key}`, async () => {
    const ctx = testContext();
    const f = intakeFixture(ctx);
    f.write('task.md', `# ${title}\n## Acceptance\nWorks`);
    const value: unknown = JSON.parse(f.ok(await f.run([...addArgs(f.env['INTAKE_FIXTURE']), ...override])));
    assert.ok(object(value) && typeof value['bead'] === 'string');
    assert.deepEqual(f.show(value['bead'])['metadata'], { key, mode: 'manual', mode_words: '[]' });
  });
}

test('task add normalizes a mixed-case dispatch key', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  f.write('task.md', '# Audit\n## Acceptance\nWorks');
  const { bead } = JSON.parse(f.ok(await f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--key', 'A2A-911'])));
  assert.deepEqual(f.show(bead)['metadata'], { key: 'a2a-911', mode: 'manual', mode_words: '[]' });
});

test('task add rejects an invalid or oversized explicit key before creating a bead', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  f.write('task.md', '# Audit\n## Acceptance\nWorks');
  for (const key of ['Bad key', 'a'.repeat(31)]) {
    const out = await f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--key', key]);
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, /--key.*30/);
  }
  assert.equal(records(f.beads('list', '--all', '--json')).length, 1);
});

test('task add refuses a derived key collision without redefining the existing bead', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  const title = 'Slugkit: strip diacritics in slugify';
  const conflicting = 'Slugkit: strip diacritics in normalization';
  const id = f.create(title, '--parent', f.epic, '--metadata', '{"key":"slugkit-strip-diacritics-in"}');
  f.write('task.md', `# ${conflicting}\n## Acceptance\nWorks`);
  const out = await f.run(addArgs(f.env['INTAKE_FIXTURE']));
  assert.equal(out.status, 1, out.stderr);
  assert.equal(JSON.parse(out.stderr).error.code, 'task_key_conflict');
  for (const value of [id, title, conflicting]) assert.ok(out.stderr.includes(value), out.stderr);
  assert.equal(f.show(id)['title'], title);
});

test('task add rejects an oversized combined batch key before creating any beads', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx);
  f.write('task.md', '# Audit\n## Acceptance\nWorks\n## Targets\n- production');
  const out = await f.run([...addArgs(f.env['INTAKE_FIXTURE']), '--key', 'abcdefghijklmnopqrst']);
  assert.equal(out.status, 2, out.stderr);
  assert.equal(JSON.parse(out.stderr).error.code, 'usage');
  assert.match(JSON.parse(out.stderr).error.message, /target "production".*30/);
  assert.equal(records(f.beads('list', '--all', '--json')).length, 1);
});

test('task follow-up JSON identifies the deferred bead', async () => {
  const f = intakeFixture(testContext());
  f.write('follow.md', '# New gap\n## Description\nInvestigate');
  const source = f.create('Assigned', '--assignee', 'w-assigned', '--status', 'in_progress');
  const out = await f.run(['task', 'follow-up', '--file', `${f.env['INTAKE_FIXTURE']}/follow.md`, '--json'],
    { INTAKE_MODE: 'worker', BEADS_ACTOR: 'w-assigned', ORCH_BEAD: source });
  const [deferred] = records(f.beads('list', '--status', 'deferred', '--json'));
  assert.ok(deferred);
  assert.deepEqual(JSON.parse(f.ok(out)), { bead: deferred['id'], status: 'deferred' });
});

test('task follow-up requires a worker and assigned actor then creates one deferred parentless bead', async () => {
  const ctx = testContext();
  const f = intakeFixture(ctx); f.write('follow.md', '# Discovered issue\n## Description\nInvestigate');
  const args = ['task', 'follow-up', '--file', `${f.env['INTAKE_FIXTURE']}/follow.md`];
  assert.equal((await f.run(args)).status, 1);
  const unassigned = await f.run(args, { INTAKE_MODE: 'worker', BEADS_ACTOR: undefined });
  assert.equal(unassigned.status, 1);
  assert.match(unassigned.stderr, /^error=missing_beads_actor /);
  const source = f.create('Assigned', '--assignee', 'w-assigned', '--status', 'in_progress');
  const id = f.ok(await f.run(args, { INTAKE_MODE: 'worker', BEADS_ACTOR: 'w-assigned', ORCH_BEAD: source }));
  const row = f.show(id); assert.equal(row['status'], 'deferred'); assert.equal(row['parent'] ?? null, null);
  assert.ok(Array.isArray(row['labels']) && row['labels'].includes('follow-up'));
  assert.ok(Array.isArray(row['dependencies']) && row['dependencies'].some((dep: unknown) => object(dep) && dep['id'] === source));
});

test('manual accepts a lead plan and preserves it on refresh', async () => {
  const f = intakeFixture(testContext());
  const plan = { harness: 'codex', model: 'gpt-6', scopes: ['api'], rounds: 2, focus: 'errors' };
  f.write('task.md', '# Audit\n## Acceptance\nName owner');
  f.write('plan.json', JSON.stringify(plan));
  const args = addArgs(f.env['INTAKE_FIXTURE']);
  const { bead } = JSON.parse(f.ok(await f.run([...args, '--review-plan', f.env['INTAKE_FIXTURE'] + '/plan.json'])));
  f.ok(await f.run(args));
  assert.deepEqual(f.show(bead)['metadata'], { key: 'audit', mode: 'manual', mode_words: [], independent_review: 'yes', review_plan: plan });
});

const oldPlan = { harness: 'claude', model: 'claude-x', scopes: ['api'], rounds: 1 };
const newPlan = { harness: 'codex', model: 'gpt-6', scopes: ['api', 'cli'], rounds: 2, focus: 'error paths' };

function amendmentFixture({ open = false, foreign = false, reason = 'The first round is exhausted.' } = {}) {
  const f = intakeFixture(testContext());
  const epic = foreign ? f.create('Foreign', '--type', 'epic', '--metadata', '{"session":"t-peer"}') : f.epic;
  const metadata = { key: 'audit', mode: 'manual', mode_words: '[]', independent_review: 'yes', agent_harness: 'claude', review_plan: oldPlan };
  const task = f.create('Audit', '--parent', epic, '--assignee', 'w-assigned', '--status', 'in_progress', '--metadata', JSON.stringify(metadata));
  const head = 'a'.repeat(40);
  const review = f.create('Prior review', '--assignee', 'r-audit', '--status', open ? 'in_progress' : 'closed', '--metadata',
    JSON.stringify({ scoped_epic: epic, review_task: task, review_request: 'request-1', review_scope: 'api', review_round: 1, review_head: head }));
  if (!open) f.beads('comments', 'add', review, `event=report kind=done head=${head}\n\n[]`, '--actor', 'r-audit');
  f.write('plan.json', JSON.stringify(newPlan));
  f.write('reason.md', reason);
  const dir = f.env['INTAKE_FIXTURE'];
  return { f, task, review, metadata, reason, args: ['task', 'amend-review', task, '--review-plan', `${dir}/plan.json`, '--file', `${dir}/reason.md`] };
}

test('task amend-review replaces an exhausted same-family plan while preserving its review history', async () => {
  const { f, task, review, metadata, reason, args } = amendmentFixture();
  const priorReview = f.show(review);

  f.ok(await f.run(args));

  const result = JSON.parse(f.ok(await f.run(['task', 'show', task, '--json'])));
  assert.deepEqual(result.metadata, { ...metadata, review_plan: newPlan });
  assert.deepEqual(f.show(review), priorReview);
  const [event] = result.events;
  assert.equal(event.event, 'review-plan-amended');
  assert.equal(event.author, 'o-t-orch');
  assert.deepEqual(JSON.parse(event.body), { reason, before: oldPlan, after: newPlan });
});

test('repair the mode on a held batch parent before reconciling its targets', async () => {
  const f = intakeFixture(testContext());
  const dir = f.env['INTAKE_FIXTURE'];
  const id = f.create('Batch','--parent',f.epic,'--metadata',JSON.stringify({key:'batch',batch:true,mode:'dispatch'}));
  f.write('words','Keep all targets local.');
  f.write('batch.md', '# Batch\n## Acceptance\nName owner\n## Targets\n- eu');
  f.ok(await f.run(['task','mode',id,'manual','--file',dir+'/words']));
  const result = JSON.parse(f.ok(await f.run(['task','add','--json','--file',dir+'/batch.md'])));
  assert.equal(result.bead,id);
  assert.deepEqual(JSON.parse(f.ok(await f.run(['task','show',result.targets[0],'--json']))).mode_words,['Keep all targets local.']);
});

test('batch refresh preserves a target’s amended plan', async () => {
  const f = intakeFixture(testContext());
  const dir = f.env['INTAKE_FIXTURE'];
  f.write('batch.md', '# Batch\n## Acceptance\nName owner\n## Targets\n- eu');
  f.write('original.json', JSON.stringify(oldPlan));
  f.write('plan.json', JSON.stringify(newPlan));
  f.write('reason.md', 'Include CLI review for this target.');
  const add = ['task', 'add', '--json', '--file', `${dir}/batch.md`, '--review-plan', `${dir}/original.json`];
  const { targets: [target] } = JSON.parse(f.ok(await f.run(add)));
  f.ok(await f.run(['task', 'amend-review', target, '--review-plan', `${dir}/plan.json`, '--file', `${dir}/reason.md`]));

  f.ok(await f.run(add));

  assert.deepEqual(f.show(target)['metadata'], { key: 'batch-eu', mode: 'manual', mode_words: [], independent_review: 'yes', review_plan: newPlan });
});

test.each([
  ['open review', { open: true }, {}, 1, /review_open/],
  ['worker caller', {}, { INTAKE_MODE: 'worker' }, 1, /role_denied/],
  ['foreign lead', { foreign: true }, {}, 1, /task_not_in_session/],
  ['blank reason', { reason: '  \n' }, {}, 2, /reason/],
] as const)('task amend-review refuses %s without altering the task', async (_, options, env, status, error) => {
  const { f, task, metadata, args } = amendmentFixture(options);

  const result = await f.run(args, env);

  assert.equal(result.status, status, result.stderr);
  assert.match(result.stderr, error);
  assert.deepEqual(f.show(task)['metadata'], metadata);
  assert.deepEqual(records(f.beads('comments', task, '--json')), []);
});

test.each([
  [{ agent_harness: 'claude' }, 'claude-x'],
  [{ agent_harness: 'pi', model_id: 'openai/gpt-6' }, 'gpt-6'],
] as const)('task intake refuses a reviewer in the recorded worker family %j', async (worker, model) => {
  const f = intakeFixture(testContext());
  const metadata = { key: 'audit', mode: 'manual', mode_words: '[]', ...worker };
  const task = f.create('Audit', '--parent', f.epic, '--metadata', JSON.stringify(metadata));
  f.write('task.md', '# Audit\n## Acceptance\nName owner');
  f.write('same.json', JSON.stringify({ ...oldPlan, harness: 'pi', model }));
  const dir = f.env['INTAKE_FIXTURE'];

  const result = await f.run([...addArgs(dir), '--review-plan', `${dir}/same.json`]);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /same_family/);
  assert.deepEqual(f.show(task)['metadata'], metadata);
});

test('review plan pins concrete scope settings and permissions across config edits', async () => {
  const f = intakeFixture(testContext());
  const dir = f.env['INTAKE_FIXTURE']!;
  mkdirSync(join(dir, 'home/config/orch'), { recursive: true });
  const config = 'home/config/orch/config.toml';
  f.write(config, `
[claude]
harness="claude"
model="claude-opus-5-6"
effort="medium"
[claude.review.main]
model="claude-sonnet-5-6"
effort="high"
[review.visual]
order=["claude"]
allow_author=true
optional=true
`);
  f.write('task.md', '# Audit\n## Acceptance\nName owner');
  f.write('plan.json', JSON.stringify({ scopes: ['main','visual'].map(name => ({name, harness: 'claude', model: 'claude'})), rounds: 2 }));
  const args = addArgs(dir);
  const { bead } = JSON.parse(f.ok(await f.run([...args, '--review-plan', dir + '/plan.json'])));
  f.write(config, '[claude]\nenabled=false');
  f.ok(await f.run(args));
  const row = f.show(bead)['metadata'] as { review_plan: unknown };
  assert.deepEqual(row.review_plan, { rounds: 2, scopes: [
    { name: 'main', harness: 'claude', model: 'claude-sonnet-5-6', effort: 'high' },
    { name: 'visual', harness: 'claude', model: 'claude-opus-5-6', effort: 'medium', confirmSameModelFamily: true },
  ] });
});
