import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const args = process.argv.slice(2);
const [command, sub] = args;
const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const file = process.env.ORCH_FIXTURE;
const db = JSON.parse(readFileSync(file, 'utf8'));
const tool = basename(process.argv[1]);
const print = (value) => console.log(JSON.stringify(value));
const save = () => writeFileSync(file, JSON.stringify(db));
const unexpected = () => { throw new Error(`unexpected ${tool} ${args.join(' ')}`); };

if (tool === 'hc') {
  if (command === 'get' && sub === process.env.HC_TERMINAL_ID) print({ address: sub, state: 'live', labels: process.env.HC_TERMINAL_ID === 't-worker' ? { orch: 't-orch' } : {} });
  else if (command === 'get' && sub === 't-worker') print({ address: sub, state: 'live', labels: { orch: process.env.HC_TERMINAL_ID === sub ? 't-orch' : '' } });
  else if (command === 'get') process.exitCode = 3;
  else if (command === 'ls') print({ terminals: [] });
  else unexpected();
} else if (tool === 'bd') {
  const id = args.includes('--') ? option('--') : command === 'comments' ? args.at(-1) : sub;
  const row = db.beads.find((bead) => bead.id === id);
  if (command === '--version') console.log('bd version 1.3.4');
  else if (command === 'where') print({ path: dirname(file) });
  else if (command === 'show' && row) print([row]);
  else if (command === 'list') {
    const [key, value] = option('--metadata-field')?.split('=') ?? [];
    print(db.beads.filter((bead) =>
      (!option('--id') || option('--id').split(',').includes(bead.id)) &&
      (!option('--parent') || bead.parent === option('--parent')) &&
      (!args.includes('--no-parent') || !bead.parent) &&
      (!option('--type') || bead.issue_type === option('--type')) &&
      (!option('--status') || option('--status').split(',').includes(bead.status)) &&
      (!option('--assignee') || bead.assignee === option('--assignee')) &&
      (!key || bead.metadata[key] === value)));
  } else if (command === 'comments' && sub === 'add' && row) {
    const comments = db.comments[id] ??= [];
    const idNumber = comments.length + 1;
    comments.push({ id: String(idNumber), author: option('--actor'),
      created_at: new Date().toISOString(), text: readFileSync(option('--file'), 'utf8') });
    save();
  } else if (command === 'comments' && row) print(db.comments[id] ?? []);
  else if (command === 'update' && row) {
    for (const [i, arg] of args.entries()) {
      if (arg === '--unset-metadata') delete row.metadata[args[i + 1]];
      if (arg !== '--set-metadata') continue;
      const field = args[i + 1];
      const equals = field.indexOf('=');
      row.metadata[field.slice(0, equals)] = field.slice(equals + 1);
    }
    save();
  } else if (command === 'close' && row && row.assignee && option('--actor') !== row.assignee) {
    // Real bd refuses to close another actor's claim without --force.
    console.error(`cannot close ${id}: assignee is "${row.assignee}", actor is "${option('--actor')}"; reclaim or use --force to override`);
    process.exitCode = 1;
  } else if (command === 'close' && row) {
    row.status = 'closed';
    save();
  } else if (command === 'dep' && sub === 'list') print([]);
  else unexpected();
} else if (tool === 'agent-browser' && command === 'close' && sub === '--all') {
  // No live browser namespace exists in this fixture.
} else if (tool === 'docker' && command === 'ps' && sub === '-a') {
  // No Compose resources exist in this fixture.
} else if (tool === 'pr-wait' || tool === 'gh') {
  const url = args.find((arg) => arg.startsWith('https:'));
  const pr = db.prs[url];
  if (tool === 'pr-wait' && pr && sub === '--once' && args[2] === '--json') {
    const waiting = pr.botReviewed === false && !pr.botTimedOut;
    const exit = pr.botTimedOut ? 3 : waiting ? 4 : 0;
    print({ state: pr.state, head_sha: pr.head, merge_commit_sha: pr.state === 'MERGED' ? pr.sha : null,
      merge_queue_state: null, merge_state: 'CLEAN', checks: pr.checks ?? { status: 'green', buckets: { build: 'pass' } },
      bots: pr.bots ?? { bot: waiting ? 'pending' : 'done', ...(pr.botPending ? { second: 'pending' } : {}) }, bot_state_hash: pr.botHash, unresolved_threads: pr.threads,
      bot_window_started_at: 1, status: pr.state === 'OPEN' ? pr.botTimedOut ? 'bot_timeout' : waiting ? 'waiting' : 'ready' : pr.state.toLowerCase(),
      exit_code: exit });
    process.exitCode = exit;
  } else if (tool === 'gh' && command === 'pr' && sub === 'view' && pr) {
    print({ url, baseRefName: pr.target, state: pr.state, headRefOid: pr.head,
      mergeCommit: pr.state === 'MERGED' ? { oid: pr.sha } : null, mergedAt: pr.state === 'MERGED' ? pr.at : null,
      isDraft: pr.draft, mergeable: pr.mergeable ?? 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, reviewDecision: pr.review });
  } else if (tool === 'gh' && ((command === 'pr' && ['merge', 'comment'].includes(sub)) || args.some(arg => /enqueue/i.test(arg)))) {
    db.merges.push(args);
    save();
    // GitHub accepted the request, but neither the caller nor immediate reads have proof yet.
    process.exitCode = 1;
  } else if (tool === 'gh' && command === 'api') {
    const endpoint = args.at(-1);
    if (sub === 'graphql') print({ data: { repository: { squashMergeAllowed: true, mergeQueue: db.queue ? { configuration: { mergeMethod: 'SQUASH' } } : null } } });
    else if (sub === 'rate_limit') console.log('5000');
    else if (endpoint.includes('/git/ref/heads/')) print({ object: { sha: db.tip } });
    else if (endpoint.includes('/contents/')) console.log(db.workflow ?? 'on: push\njobs:\n  deploy:\n    environment: production\n    runs-on: ubuntu-latest\n    steps: []');
    else if (endpoint.includes('/actions/runs?')) {
      print([{ total_count: 0, workflow_runs: [] }]);
    } else unexpected();
  } else unexpected();
} else unexpected();
