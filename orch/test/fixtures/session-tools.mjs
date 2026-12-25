import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const [command, sub, ...rest] = process.argv.slice(2);
const args = [command, sub, ...rest].filter((arg) => arg !== undefined);
const file = process.env.ORCH_FIXTURE;
const state = JSON.parse(readFileSync(file, 'utf8'));
const tool = basename(process.argv[1]);
const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const positional = () => args.slice(args.indexOf('--') + 1);
const print = (value) => console.log(JSON.stringify(value));
const save = () => writeFileSync(file, JSON.stringify(state));
const fail = (text, code = 1) => { console.error(text); process.exit(code); };

if (process.env.ORCH_FIXTURE_TRACE && tool === 'bd') appendFileSync('calls', Date.now() + ' ' + args.join(' ') + '\n');
if (tool === 'hc' && existsSync('hc-offline')) fail('temporary hc outage', 4);
if (tool === 'bd') {
  const bead = (id) => state.beads.find((entry) => entry.id === id) ?? fail(`${id} not found`);
  if (command === '--version') console.log(`bd version ${state.version}`);
  else if (state.outage) fail('beads offline');
  else if (command === 'ping') console.log('ok');
  else if (command === 'list') {
    if (process.env.ORCH_FIXTURE_OFFLINE_AFTER_LIST && option('--type') === 'epic') {
      const marker = `${file}.epic-read`;
      if (existsSync(marker)) fail('beads offline during revalidation');
      writeFileSync(marker, '');
    }
    const meta = option('--metadata-field')?.split('=');
    const statuses = option('--status')?.split(',');
    print(state.beads.filter((row) =>
      (!option('--id') || option('--id').split(',').includes(row.id)) &&
      (!args.includes('--no-parent') || !row.parent) &&
      (!option('--type') || row.issue_type === option('--type')) &&
      (!option('--parent') || row.parent === option('--parent')) &&
      (!meta || row.metadata[meta[0]] === meta[1]) &&
      (!statuses || statuses.includes(row.status)) &&
      (!option('--assignee') || row.assignee === option('--assignee'))
    ).sort((a, b) => option('--sort') === 'updated' ? b.updated_at.localeCompare(a.updated_at) : 0)
      .slice(0, Number(option('--limit')) || state.beads.length));
  } else if (command === 'create') {
    if (state.beads.some((row) => row.id === 'toy-epic')) fail('duplicate epic');
    state.beads.push({ id: 'toy-epic', title: positional()[0], issue_type: 'epic', status: 'open', created_at: '2026-01-01T00:00:00Z', metadata: JSON.parse(option('--metadata')) });
    save();
    console.log('toy-epic');
  } else if (command === 'show') {
    const id = args.includes('--') ? positional()[0] : sub;
    if (args.includes('--json')) {
      const row = bead(id);
      const dependencies = row.dependencies?.map(({ type, depends_on_id }) => ({
        ...bead(depends_on_id), dependency_type: type,
      }));
      print([{ ...row, dependencies }]);
    } else console.log(`${id}: ${bead(id).title}\nNotes: ${bead(id).notes ?? ''}`);
  } else if (command === 'comments' && sub === 'add') {
    const [id] = positional();
    bead(id);
    state.comments[id] ??= [];
    const comment = { id: String(state.comments[id].length), author: option('--actor'), created_at: '2026-01-01T00:04:00Z', text: readFileSync(option('--file'), 'utf8') };
    state.comments[id].push(comment);
    save();
    if (args.includes('--json')) print({ ...comment, issue_id: id });
  } else if (command === 'comments') {
    const id = args.includes('--') ? positional()[0] : sub;
    bead(id);
    const pause = process.env.ORCH_FIXTURE_PAUSE_COMMENTS;
    if (pause && !existsSync(`${pause}.read`)) {
      await new Promise((resolve) => {
        const watcher = watch(dirname(pause), () => {
          if (existsSync(pause)) { watcher.close(); resolve(); }
        });
        writeFileSync(`${pause}.read`, '');
      });
    }
    print(state.comments[id] ?? []);
  } else if (command === 'update') {
    const id = args.includes('--') ? positional()[0] : sub;
    const unset = option('--unset-metadata');
    if (unset) delete bead(id).metadata[unset];
    else {
      const field = option('--set-metadata');
      const equals = field.indexOf('=');
      const value = field.slice(equals + 1);
      bead(id).metadata[field.slice(0, equals)] = value === 'true' ? true : value;
    }
    save();
  } else if (command === 'dep' && sub === 'add') {
    const [id, dependency] = positional();
    state.links[id] = [...new Set([...(state.links[id] ?? []), dependency])];
    save();
  } else if (command === 'dep' && sub === 'list') {
    print(positional().flatMap((id) => state.links[id] ?? []).map(bead));
  } else if (command === 'close') {
    const [id] = positional();
    if (id === state.failClose) fail('close failed');
    state.closes.push({ id, actor: option('--actor') });
    bead(id).status = 'closed';
    save();
  } else fail(`unexpected bd args: ${args.join(' ')}`);
} else if (tool === 'hc') {
  if (command === 'events') {
    writeFileSync('subscribed', '');
    if (process.env.ORCH_FIXTURE_TRACE) setInterval(() => print({ type: 'terminal.changed' }), 100);
    print({ type: 'terminal.changed' });
  } else if (command === 'label') {
    if (state.failLabel) fail('label write failed', 4);
    state.label = rest[0];
    save();
  } else if (command === 'ls') {
    const label = option('--label');
    const rows = (state.terminals ?? []).filter(t => !label || `orch=${t.labels?.orch}` === label);
    print({ terminals: rows.map(({ name, address, state }) => ({ name, address, state })) });
  } else if (command === 'get') {
    if (sub === 't-gone') fail('unknown terminal', 3);
    if (sub === 't-error') fail('hc offline', 4);
    const term = state.terminals?.find(t => t.address === sub);
    if (term) print(term);
    else if (state.terminalSnapshots?.[sub]) print({ address: sub, ...state.terminalSnapshots[sub] });
    else print({ address: sub, state: state.terminalStates?.[sub] ?? 'live', ...(state.terminalStates?.[sub] === 'finished' ? {} : { status: { state: 'working' } }), labels: state.terminalLabels ?? {} });
  } else if (command === 'read') {
    if (sub === 't-gone') fail('unknown terminal', 3);
    console.log(state.terminalScreens?.[sub] ?? '');
  } else if (command === 'connect') {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    if (request.method !== 'doc.get') fail('unexpected hc request');
    print({ result: { value: { children: [{ id: 'pane-a', title: state.pane }, { id: 'pane-b', title: '[o] unrelated' }] } } });
  } else fail(`unexpected hc args: ${args.join(' ')}`);
} else if (tool === 'herdr-app') {
  if (command === 'ls') print({ spaces: [{ tabs: [{ terminals: [{ terminal: 't-orch', pane: 'pane-a' }] }] }] });
  else if (command === 'do' && sub === 'pane.rename') {
    const { pane, name } = JSON.parse(rest[0]);
    if (pane !== 'pane-a') fail(`unexpected pane ${pane}`);
    state.pane = name;
    save();
  } else fail(`unexpected herdr-app args: ${args.join(' ')}`);
}
