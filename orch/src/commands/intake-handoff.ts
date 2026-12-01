import { setTimeout as delay } from 'node:timers/promises';
import { activeEpics, addComment, bd, comments, isBeadId } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, run, sha256, withLocks } from '../adapters/exec.ts';
import { hc, isTerminalId } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import { caller, createBead, field, idList, json, jsonArg, object, openEpic, readBeads, show, slug, sourceFolder, textField } from './intake-data.ts';
import type { IntakeBead, JsonObject } from './intake-data.ts';
import { eventField } from './session-fence.ts';
import { byCommentCreation } from './session-view.ts';

const usage = 'usage: orch handoff --json <handoff> (slug, title, description; optional tasks, flags, kind, request)';
const kinds = { pi: 'pi', claude: 'claude', 'claude-code': 'claude', codex: 'codex', antigravity: 'agy', agy: 'agy', copilot: 'copilot' } as const;
type Kind = (typeof kinds)[keyof typeof kinds];
type Peer = { readonly tab: string; readonly terminal: TerminalId };
type Pointers = { readonly actor: string; readonly tasks: readonly BeadId[]; readonly epic: BeadId | undefined };

function kindOf(value: string): Kind {
  for (const [name, kind] of Object.entries(kinds)) if (value === name) return kind;
  throw new CommandError(`unsupported handoff agent kind: ${value || 'unknown'}`);
}

function peerFlags(value: string): string {
  const flags = value.trim().split(/\s+/).filter(Boolean);
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag !== '--watch' && flag !== '--auto' && flag !== '--track' && flag !== '--max') {
      throw new CommandError(`unsupported peer flag: ${flag}`);
    }
    if (seen.has(flag)) throw new CommandError(`duplicate peer flag: ${flag}`);
    seen.add(flag);
    if (flag === '--max' && !/^[1-9]\d*$/.test(flags[++i] ?? '')) throw new CommandError('--max requires a positive integer');
  }
  if (seen.has('--watch') && seen.has('--auto')) throw new CommandError('--watch and --auto are mutually exclusive');
  if (seen.has('--max') && !seen.has('--watch') && !seen.has('--auto')) throw new CommandError('--max requires --watch or --auto');
  return flags.join(' ');
}

function prompt(bead: BeadId, claimant: string, options: { readonly kind: Kind; readonly flags: string }): string {
  const { kind, flags } = options;
  const pointer = `Run bd prime, then bd show ${bead}.`;
  const plain = `${pointer} Do that work yourself on your own branch; when finished run bd close ${bead} --actor ${claimant}.`;
  const skill = kind === 'pi' ? '$skill:orchestrate-mode' : kind === 'claude' ? '/orchestrate-mode' : 'Load the orchestrate-mode skill with flags';
  const orchestrated = `${skill} ${flags}\n${pointer} Pass --from ${bead} when running orch init.`;
  return `${flags ? orchestrated : plain}${kind === 'pi' ? ' ulw' : ''}`;
}

type Tab = { readonly id: string; readonly name: string; readonly terminals: readonly TerminalId[] };
type Space = { readonly id: string; readonly tabs: readonly Tab[] };
const hostId = /^[A-Za-z0-9._:-]+$/;

async function layout(): Promise<readonly Space[]> {
  const inventory = json(await run('herdr-app', ['ls']), 'herdr-app ls');
  const spaces = object(inventory) ? inventory['spaces'] : undefined;
  if (!Array.isArray(spaces)) throw new CommandError('herdr-app ls: invalid spaces');
  return spaces.map((space: unknown) => {
    if (!object(space) || !hostId.test(field(space, 'id')) || !Array.isArray(space['tabs'])) throw new CommandError('herdr-app ls: invalid space');
    const tabs = space['tabs'].map((tab: unknown) => {
      if (!object(tab) || !hostId.test(field(tab, 'id')) || !Array.isArray(tab['terminals'])) throw new CommandError('herdr-app ls: invalid tab');
      const terminals = tab['terminals'].flatMap((entry: unknown) => object(entry) && isTerminalId(entry['terminal']) ? [entry['terminal']] : []);
      return { id: field(tab, 'id'), name: field(tab, 'name'), terminals };
    });
    return { id: field(space, 'id'), tabs };
  });
}

async function verifyOverlap(tasks: readonly IntakeBead[]): Promise<void> {
  if (!tasks.length) return;
  const fleet = json(await hc(['ls', '--json']), 'hc ls');
  const terminals = object(fleet) ? fleet['terminals'] : undefined;
  if (!Array.isArray(terminals)) throw new CommandError('hc ls: invalid terminals');
  const liveNames = terminals.flatMap((terminal: unknown) => {
    if (!object(terminal) || typeof terminal['state'] !== 'string') throw new CommandError('hc ls: invalid terminal');
    return terminal['state'] === 'finished' ? [] : [field(terminal, 'name')];
  });
  for (const item of tasks) {
    const key = field(item.metadata, 'key');
    if (!slug(key)) throw new CommandError(`cannot check overlap on ${item.id} without a task key`);
    const live = liveNames.find((name) => ['w', 'r'].some((role) => name === `${role}-${key}` || name.startsWith(`${role}-${key}-`)));
    if (!live) continue;
    const history = (await comments(item.id)).filter((comment) => comment.author.startsWith('o-')).toSorted(byCommentCreation);
    const last = history.map((comment) => eventField(comment.text.split('\n')[0] ?? '', 'event'))
      .findLast((event) => event === 'dispatched' || event === 'settled');
    if (last !== 'settled') throw new CommandError(`handoff overlap: ${item.id} has live worker or reviewer ${live}`);
  }
}

async function checkPeer(terminal: TerminalId, tab: string): Promise<Peer | undefined> {
  const snapshot = json(await hc(['get', terminal, '--json']), 'hc get');
  if (!hostId.test(terminal) || !object(snapshot) || field(snapshot, 'address') !== terminal || !Object.hasOwn(snapshot, 'parent')) {
    throw new CommandError('handoff peer cannot be verified');
  }
  if (snapshot['parent'] !== null && snapshot['parent'] !== '') throw new CommandError(`handoff peer ${terminal} is not top-level`);
  const status = object(snapshot['status']) ? field(snapshot['status'], 'state') : field(snapshot, 'status');
  if (snapshot['state'] === 'live' && status === 'working') return { tab, terminal };
  if (snapshot['state'] === 'finished' || status === 'blocked' || status === 'error') {
    throw new CommandError(`handoff peer ${terminal} did not start (${status || field(snapshot, 'state')})`);
  }
}

async function locatePeer(name: string): Promise<Peer | undefined> {
  const tabs = (await layout()).flatMap((space) => space.tabs.filter((tab) => tab.name === name));
  const [tab] = tabs;
  if (tabs.length > 1 || (tab && tab.terminals.length > 1)) throw new CommandError('ambiguous handoff peer tab');
  const terminal = tab?.terminals[0];
  if (tab && terminal) return checkPeer(terminal, tab.id);
}

function proof(metadata: JsonObject): Peer | undefined {
  const tab = field(metadata, 'handoff_tab');
  const terminal = metadata['handoff_terminal'];
  if (hostId.test(tab) && isTerminalId(terminal) && hostId.test(terminal)) return { tab, terminal };
}

async function openSourceTasks(bead: IntakeBead, epic: BeadId | undefined): Promise<readonly IntakeBead[]> {
  if (!epic || !bead.parents.includes(epic) || bead.status === 'closed' || bead.issueType !== 'task') {
    throw new CommandError(`${bead.id} is not an open task under ${epic}`);
  }
  if (bead.metadata['batch'] !== true) return [bead];
  const children = await readBeads(['list', '--parent', bead.id, '--all', '--limit', '0']);
  return [bead, ...children.filter((child) => child.status !== 'closed')];
}

async function recordCut(id: BeadId, peer: Peer, pointers: Pointers): Promise<void> {
  const event = `event=handed-off handoff=${id} tab=${peer.tab} terminal=${peer.terminal}`;
  for (const source of pointers.tasks.length ? pointers.tasks : [pointers.epic ?? id]) {
    if ((await comments(source)).some((comment) => comment.author === pointers.actor && comment.text === event)) continue;
    if (pointers.tasks.length) {
      const before = await show(source);
      if (!before.deps.some((dep) => dep.type === 'supersedes' && dep.id === id) &&
          !(await show(id)).deps.some((dep) => dep.type === 'supersedes' && dep.id === source)) {
        await verifyOverlap(await openSourceTasks(before, pointers.epic));
        await bd(['supersede', source, '--with', id, '--actor', pointers.actor]);
      }
    }
    await addComment(source, pointers.actor, event);
  }
  await bd(['update', id, '--unset-metadata', 'orch_intent', '--actor', pointers.actor]);
}

export async function handoff(args: readonly string[]): Promise<void> {
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return; }
  const input = jsonArg(args, usage);
  const name = textField(input, 'slug');
  const title = textField(input, 'title');
  const description = textField(input, 'description');
  const request = textField(input, 'request', name);
  if (!slug(name) || !slug(request) || !title.trim() || !description.trim()) throw new CommandError('handoff needs a valid slug, request, title and description');
  const flags = peerFlags(textField(input, 'flags', ''));
  const tasks = idList(input['tasks'] ?? [], 'tasks');
  if (process.env['T3_MCP_URL']) throw new CommandError('T3 Code detected: unsupported host');
  const { terminal, actor, snapshot } = await caller();
  const status = snapshot['status'];
  const kind = kindOf(textField(input, 'kind', field(snapshot, 'agent') || (object(status) ? field(status, 'app') : '')));
  const configured = process.env['ORCH_EPIC'];
  if (configured && !isBeadId(configured)) throw new CommandError('invalid ORCH_EPIC');
  await bd(['ping']);
  const epic = isBeadId(configured) ? configured : (await activeEpics(terminal))[0]?.id;
  if (tasks.length && !epic) throw new CommandError('handoff task beads require an active epic');
  const receipt = `${epic ?? terminal}:handoff:${request}`;
  const signature = sha256(JSON.stringify({ name, title, description, kind, flags, tasks: [...tasks].sort() }));
  const result = await withLocks({ group: { kind: 'epic', id: epic ?? `session:${terminal}` } }, async (signal) => {
    if (epic) await openEpic(epic, terminal);
    const [existing, ...duplicates] = await readBeads(['list', '--all', '--limit', '0', '--brief', '--metadata-field', `handoff_receipt=${receipt}`]);
    if (duplicates.length) throw new CommandError(`ambiguous handoff receipt ${receipt}`);
    if (existing) {
      if (existing.metadata['handoff_signature'] !== signature) throw new CommandError(`handoff request ${request} already has a different definition`);
      const confirmed = proof(existing.metadata);
      if (confirmed && !existing.metadata['orch_intent']) return { bead: existing.id, ...confirmed };
      const peer = confirmed ?? await locatePeer(`${name} (${existing.id})`);
      if (!peer) throw new CommandError(`unknown-state: unresolved handoff ${existing.id}; inspect the peer before retrying`);
      if (!confirmed) await saveProof(existing.id, actor, peer);
      await recordCut(existing.id, peer, { actor, tasks, epic });
      return { bead: existing.id, ...peer };
    }
    const sources: IntakeBead[] = [];
    for (const task of tasks) {
      sources.push(...await openSourceTasks(await show(task), epic));
    }
    await verifyOverlap(sources);
    const space = (await layout()).find((candidate) => candidate.tabs.some((tab) => tab.terminals.includes(terminal)));
    if (!space) throw new CommandError(`herdr-app ls does not show the caller ${terminal} in a space`);
    const folder = await sourceFolder();
    const links = tasks.length ? tasks : epic ? [epic] : [];
    const id = await createBead(['--type', 'task', '--actor', actor, '--title', title,
      '--metadata', JSON.stringify({ repo: folder, handoff_receipt: receipt, handoff_signature: signature, orch_intent: receipt }),
      ...(links.length ? ['--deps', links.map((source) => `discovered-from:${source}`).join(',')] : [])], description);
    const claimant = `h-${name}`;
    await bd(['update', id, '--claim', '--actor', claimant]);
    const tabName = `${name} (${id})`;
    await run('herdr-app', ['do', 'tab.new', JSON.stringify({ name: tabName, space: space.id, folder, argv: [kind], task: prompt(id, claimant, { kind, flags }) })]);
    // tab.new can return before the terminal and its first agent turn are visible.
    for (let attempt = 0; attempt < 120; attempt++) {
      const peer = await locatePeer(tabName);
      if (peer) {
        await saveProof(id, actor, peer);
        await recordCut(id, peer, { actor, tasks, epic });
        return { bead: id, ...peer };
      }
      await delay(500, undefined, { signal });
    }
    throw new CommandError(`unknown-state: handoff ${id} did not show a working top-level peer after 60s`);
  });
  console.log(JSON.stringify(result));
}

async function saveProof(id: BeadId, actor: string, peer: Peer): Promise<void> {
  await bd(['update', id, '--set-metadata', `handoff_tab=${peer.tab}`, '--set-metadata', `handoff_terminal=${peer.terminal}`, '--actor', actor]);
}
