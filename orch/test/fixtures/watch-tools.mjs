import { appendFileSync, existsSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const [command, target, ...options] = process.argv.slice(2);
const args = process.argv.slice(2);
const option = (key) => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
const file = process.env.ORCH_FIXTURE;
const state = JSON.parse(readFileSync(file, 'utf8'));
const stream = process.env.ORCH_FIXTURE_STREAM;
const initialRead = `${file}.initial-read`;
const print = (value) => console.log(JSON.stringify(value));
const tool = basename(process.argv[1]);

if (tool === 'hc') {
  if (command === 'events') {
    if (stream) {
      const log = `${file}.subscriptions`;
      const first = !existsSync(log);
      appendFileSync(log, 'subscription\n');
      if (stream === 'fail') {
        appendFileSync(`${file}.retry-times`, `${Date.now()}\n`);
        console.error('fixture event transport failed');
        process.exit(2);
      }
      await new Promise((resolve) => {
        const watcher = watch(dirname(file), ready);
        function ready() {
          if (!existsSync(initialRead)) return;
          watcher.close();
          resolve();
        }
        ready();
      });
      if (stream === 'eof' && first) process.exit(0);
      const changed = state.terminals.map((entry) => ({ ...entry, state: 'finished' }));
      writeFileSync(`${file}.pending`, JSON.stringify({ ...state, terminals: changed }));
      renameSync(`${file}.pending`, file);
      print({ type: 'terminal.finished', address: state.terminals[0].address });
    }
    setInterval(() => {}, 60_000);
  } else if (command === 'ls') {
    const owner = option('--label')?.slice('orch='.length);
    print({ terminals: state.terminals.filter((terminal) => terminal.labels?.orch === owner) });
  } else {
    if (process.env.ORCH_FIXTURE_STALL === '1') await new Promise(() => setInterval(() => {}, 60_000));
    const terminal = state.terminals.find(({ address, name }) => address === target || name === target);
    if (command === 'get' && target === process.env.HC_TERMINAL_ID) print({ address: target, state: 'live', labels: {} });
    else if (!terminal) process.exit(3);
    else if (command === 'get') print(terminal);
    else if (command === 'read') {
      console.log(terminal.screen);
      if (stream) writeFileSync(initialRead, '');
    }
    else throw new Error(`unexpected hc ${args.join(' ')}`);
  }
} else if (tool === 'bd') {
  if (command === 'where') {
    print({ path: dirname(file) });
  } else if (command === 'list') {
    if ((args.includes('--no-parent') || (state.beadUpdatesOnId && args.includes('--id'))) && state.beadUpdates?.length) {
      const update = state.beadUpdates.shift();
      if (update) {
        const { id, comment, updated_at } = update;
        state.beads.find(row => row.id === id).updated_at = updated_at;
        (state.comments[id] ??= []).push(comment);
      }
      writeFileSync(`${file}.pending`, JSON.stringify(state));
      renameSync(`${file}.pending`, file);
    }
    const ids = option('--id')?.split(',');
    const [key, value] = option('--metadata-field')?.split('=') ?? [];
    const statuses = option('--status')?.split(',');
    print(state.beads.filter((row) =>
      (!ids || ids.includes(row.id)) &&
      (!key || row.metadata[key] === value) &&
      (!option('--parent') || row.parent === option('--parent')) &&
      (!args.includes('--no-parent') || !row.parent) &&
      (!option('--type') || row.issue_type === option('--type')) &&
      (!statuses || statuses.includes(row.status)),
    ).map((row) => ({ ...row, comment_count: state.comments[row.id]?.length ?? 0 })));
  } else if (command === 'show') {
    print(state.beads.filter((row) => row.id === target));
  } else if (command === 'comments') {
    const id = options.at(-1);
    if (state.forbidComments?.includes(id)) throw new Error(`unexpected history read for ${id}`);
    print(state.comments[id] ?? []);
  } else throw new Error(`unexpected bd ${args.join(' ')}`);
} else if (tool === 'gh' && command === 'api' && target === 'rate_limit') {
  console.log(state.budget);
} else if (tool === 'gh' && command === 'pr' && target === 'view' && state.prView) {
  const log = `${file}.pr-views`;
  const reads = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0;
  appendFileSync(log, 'view\n');
  print({ ...state.prView, headRefOid: state.viewHeads?.[reads] ?? state.prView.headRefOid });
} else if (tool === 'gh' && command === 'api' && args.at(-1)?.includes('/actions/runs?') && state.activeDeploy !== undefined) {
  const workflow_runs = state.activeDeploy && args.at(-1).endsWith('status=in_progress') ? [{ name: 'Production deploy' }] : [];
  print([{ total_count: workflow_runs.length, workflow_runs }]);
} else if (tool === 'pr-wait' && target === '--once' && options[0] === '--json') {
  print(state.pr);
  process.exitCode = state.pr.exit_code;
} else throw new Error(`unexpected ${tool} ${args.join(' ')}`);
