import { commandTimeout } from './timeout.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'bun:test';
import type { Context } from './context.ts';
import { fileURLToPath } from 'node:url';

import { object } from '../../src/bd.ts';
import type { ToolFake, ToolResult } from '../../src/exec.ts';
import { runInProcess } from './orch-driver.ts';
import type { BdInterceptor } from './decision-db.ts';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const mktool = readFileSync(new URL('./session-tools.mjs', import.meta.url), 'utf8');
export const terminal = 't-orch';
const birth = '2026-01-01T00:00:00Z';

type BeadFields = {
  readonly parent?: string;
  readonly assignee?: string;
  readonly notes?: string;
  readonly comment_count?: unknown;
  readonly dependencies?: readonly { readonly type?: string; readonly depends_on_id?: string; readonly dependency_type?: string; readonly id?: string }[];
};

export function bead<T extends object>(id: string, fields?: T) {
  return { id, title: id, status: 'open', issue_type: 'task', created_at: birth, updated_at: birth, metadata: {}, ...fields };
}

export function comment(id: string, text: string, created_at = birth) {
  return { id, text, created_at, author: 'o-t-orch' };
}

type FixtureState = {
  readonly version: string;
  readonly beads: readonly (ReturnType<typeof bead> & BeadFields & { readonly metadata: Readonly<Record<string, unknown>> })[];
  readonly comments: Readonly<Record<string, readonly ReturnType<typeof comment>[]>>;
  readonly links: Readonly<Record<string, readonly string[]>>;
  readonly closes: readonly { readonly id: string; readonly actor: string }[];
  readonly pane: string;
  readonly label?: string;
  readonly outage?: boolean;
  readonly failClose?: string;
  readonly failLabel?: boolean;
  readonly terminalLabels?: Readonly<Record<string, string>>;
  readonly terminalStates?: Readonly<Record<string, string>>;
  readonly terminalSnapshots?: Readonly<Record<string, unknown>>;
  readonly terminalScreens?: Readonly<Record<string, string>>;
  readonly terminals?: readonly WatchTerminal[];
  readonly beadUpdatesOnId?: boolean;
  readonly beadUpdates?: readonly (null | { readonly id: string; readonly updated_at: string; readonly comment: ReturnType<typeof comment> })[];
};

type WatchTerminal = {
  readonly address: string;
  readonly name?: string;
  readonly labels?: { readonly orch?: string; readonly bg?: string };
  readonly screen?: string;
  readonly state?: string;
  readonly status?: string | { readonly state: string; readonly app?: string };
  readonly status_ms?: number;
  readonly created_ms?: number;
  readonly turn?: number;
};

let sessionGitTemplate: string | undefined;
afterAll(() => {
  if (sessionGitTemplate) rmSync(sessionGitTemplate, { recursive: true, force: true });
  sessionGitTemplate = undefined;
});

function workspace(ctx: Context) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-session-'));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const mode = join(dir, 'mode');
  mkdirSync(mode);
  writeFileSync(join(mode, 'SKILL.md'), 'mode skill\n');
  const home = join(dir, 'home');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`, HOME: home, TMPDIR: dir, ORCH_STATE_DIR: join(dir, 'state'),
    HC_TERMINAL_ID: terminal, ORCH_MODE_SKILL_DIR: mode, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const repo = realpathSync(dir);
  const git = (...args: readonly string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  if (!sessionGitTemplate) {
    sessionGitTemplate = mkdtempSync(join(tmpdir(), 'orch-session-git-'));
    execFileSync('git', ['init', '-q'], { cwd: sessionGitTemplate, env, encoding: 'utf8' });
    execFileSync('git', ['config', 'core.fsync', 'none'], { cwd: sessionGitTemplate, env, encoding: 'utf8' });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:fixture/repo.git'], { cwd: sessionGitTemplate, env, encoding: 'utf8' });
  }
  cpSync(join(sessionGitTemplate, '.git'), join(repo, '.git'), { recursive: true });
  const diff = join(dir, 'review-diff');
  writeFileSync(diff, 'review diff fixture\n', { mode: 0o755 });
  env['ORCH_REVIEW_DIFF'] = diff;
  const worker = join(dir, 'worker-contract');
  mkdirSync(join(worker, 'contracts'), { recursive: true });
  writeFileSync(join(worker, 'contracts/common.md'), 'ORCH_ASSETS_DIR fixture\n');
  for (const role of ['worker', 'reviewer']) writeFileSync(join(worker, 'contracts', `${role}.md`), `${role} contract\n`);
  for (const file of ['contracts/council', 'references/verify', 'references/publish', 'references/inbox', 'playbooks/bug-fix', 'playbooks/feature', 'playbooks/refactoring', 'playbooks/investigation']) {
    mkdirSync(join(worker, file.split('/')[0]!), { recursive: true });
    writeFileSync(join(worker, file + '.md'), file);
  }
  env['ORCH_ASSETS_DIR'] = worker;
  return { dir, env, bin, repo, git };
}

const initial = (seed: Partial<FixtureState>): FixtureState => ({
  version: '1.3.4', beads: [], comments: {}, links: {}, closes: [], pane: '[w] existing', ...seed,
});

/** Subprocess fixture for tests that need independent CLI processes or real tool streams. */
export function fixture(ctx: Context, seed: Partial<FixtureState> = {}) {
  const { dir, env, bin, repo, git } = workspace(ctx);
  const path = join(dir, 'db.json');
  env['ORCH_FIXTURE'] = path;
  const save = (value: FixtureState) => writeFileSync(path, JSON.stringify(value));
  save(initial(seed));
  for (const tool of ['bd', 'hc', 'herdr-app']) writeFileSync(join(bin, tool), `#!${process.execPath}\n${mktool}`, { mode: 0o755 });
  return {
    dir, env, bin, save, repo, git,
    read: (): FixtureState => JSON.parse(readFileSync(path, 'utf8')),
    run: (args: readonly string[], extra: NodeJS.ProcessEnv = {}) => {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8', timeout: commandTimeout });
      assert.ifError(result.error);
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

const ok = (stdout = ''): ToolResult => ({ code: 0, stdout, stderr: '' });
const json = (data: unknown): ToolResult => ok(`${JSON.stringify(data)}\n`);
const fail = (stderr: string, code = 1): ToolResult => ({ code, stdout: '', stderr });

/** In-process CLI over raw bead and terminal projections, including deliberately malformed test rows. */
export function sessionFixture(ctx: Context, seed: Partial<FixtureState> = {}) {
  const { dir, env, bin, repo, git } = workspace(ctx);
  let state = structuredClone(initial(seed));
  const save = (next: FixtureState) => { state = structuredClone(next); };
  let subscriptions = 0;
  let initialReadSeen = false;
  let onInitialRead: (() => void) | undefined;
  const waitForInitialRead = (signal?: AbortSignal) => initialReadSeen ? Promise.resolve() : new Promise<void>((resolve) => {
    const done = () => { onInitialRead = undefined; signal?.removeEventListener('abort', done); resolve(); };
    onInitialRead = done;
    signal?.addEventListener('abort', done, { once: true });
  });
  const find = (id: string | undefined) => state.beads.find((entry) => entry.id === id);
  const bd: ToolFake = (args, call) => {
    const [command, sub] = args;
    const option = (key: string) => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
    const positional = args.slice(args.indexOf('--') + 1);
    const id = args.includes('--') ? positional[0] : sub;
    const row = find(id);
    if (command === '--version') return ok(`bd version ${state.version}\n`);
    if (state.outage) return fail('beads offline');
    switch (command) {
      case 'ping': return ok('ok\n');
      case 'where': return json({ path: dir });
      case 'list': {
        const type = option('--type'), parent = option('--parent'), assignee = option('--assignee');
        const status = option('--status')?.split(','), ids = option('--id')?.split(',');
        const key = option('--has-metadata-key');
        const [field, value] = option('--metadata-field')?.split('=') ?? [];
        const [update, ...remaining] = state.beadUpdates ?? [];
        if (state.beadUpdates?.length && (args.includes('--no-parent') || (state.beadUpdatesOnId && ids))) {
          state = { ...state, beadUpdates: remaining };
          if (update) state = {
            ...state,
            beads: state.beads.map((entry) => entry.id === update.id ? { ...entry, updated_at: update.updated_at } : entry),
            comments: { ...state.comments, [update.id]: [...state.comments[update.id] ?? [], update.comment] },
          };
        }
        const rows = state.beads.filter((entry) =>
          (!ids || ids.includes(entry.id)) && (!type || entry.issue_type === type) && (!parent || entry.parent === parent)
          && (!assignee || entry.assignee === assignee) && (!status || status.includes(entry.status))
          && (!field || entry.metadata[field] === value) && (!key || Object.hasOwn(entry.metadata, key))
          && (!args.includes('--no-parent') || !entry.parent));
        if (option('--sort') === 'updated') rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
        const result = rows.slice(0, Number(option('--limit')) || rows.length);
        return json(state.terminals ? result.map((entry) => ({ ...entry, comment_count: state.comments[entry.id]?.length ?? 0 })) : result);
      }
      case 'create': {
        if (find('toy-epic')) return fail('duplicate epic');
        const metadata: unknown = JSON.parse(option('--metadata') ?? '{}');
        assert.ok(object(metadata));
        state = { ...state, beads: [...state.beads, bead('toy-epic', { title: positional[0], issue_type: 'epic', metadata })] };
        return ok('toy-epic\n');
      }
      case 'show': {
        if (!row) return fail(`${id} not found`);
        if (!args.includes('--json')) return ok(`${row.id}: ${row.title}\nNotes: ${row.notes ?? ''}\n`);
        if (state.terminals) return json([row]);
        return json([{ ...row, dependencies: row.dependencies?.map(({ type, depends_on_id }) => ({ ...find(depends_on_id), dependency_type: type })) }]);
      }
      case 'comments': {
        if (!row) return fail(`${id} not found`);
        if (sub !== 'add') return json(state.comments[row.id] ?? []);
        const history = state.comments[row.id] ?? [];
        const file = option('--file'), author = option('--actor');
        assert.ok(file && author, `unexpected bd ${args.join(' ')}`);
        const text = file === '-' ? call.input ?? '' : readFileSync(file, 'utf8');
        const added = { ...comment(String(history.length), text, '2026-01-01T00:04:00Z'), author };
        state = { ...state, comments: { ...state.comments, [row.id]: [...history, added] } };
        return args.includes('--json') ? json({ ...added, issue_id: row.id }) : ok();
      }
      case 'update': {
        if (!row) return fail(`${id} not found`);
        assert.ok(args.includes('--unset-metadata') || args.includes('--set-metadata'));
        const metadata = { ...row.metadata };
        for (const [index, arg] of args.entries()) {
          const field = args[index + 1];
          if (arg === '--unset-metadata' && field) delete metadata[field];
          if (arg !== '--set-metadata' || !field) continue;
          const equals = field.indexOf('=');
          const value = field.slice(equals + 1);
          metadata[field.slice(0, equals)] = value === 'true' ? true : value;
        }
        state = { ...state, beads: state.beads.map((entry) => entry === row ? { ...row, metadata } : entry) };
        return ok();
      }
      case 'dep': {
        if (sub === 'list') return json(positional.flatMap((key) => state.links[key] ?? []).map(find));
        const [source, target] = positional;
        assert.ok(sub === 'add' && source && target, `unexpected bd ${args.join(' ')}`);
        state = { ...state, links: { ...state.links, [source]: [...new Set([...state.links[source] ?? [], target])] } };
        return ok();
      }
      case 'close': {
        if (!row) return fail(`${id} not found`);
        if (row.id === state.failClose) return fail('close failed');
        const actor = option('--actor');
        assert.ok(actor, `unexpected bd ${args.join(' ')}`);
        if (row.assignee && actor !== row.assignee) return fail(`cannot close ${row.id}: assignee is "${row.assignee}", actor is "${actor}"`);
        state = { ...state, closes: [...state.closes, { id: row.id, actor }], beads: state.beads.map((entry) => entry === row ? { ...row, status: 'closed' } : entry) };
        return ok();
      }
      default: throw new Error(`unexpected bd ${args.join(' ')}`);
    }
  };
  const hc: ToolFake = async (args, { env: callEnv, input, signal }) => {
    const [command, target, ...rest] = args;
    switch (command) {
      case 'events': {
        const stream = callEnv['ORCH_FIXTURE_STREAM'];
        const first = subscriptions++ === 0;
        if (stream === 'fail') return fail('fixture event transport failed\n', 2);
        if (stream === 'event' || stream === 'eof') {
          await waitForInitialRead(signal);
          if (signal?.aborted) return ok();
          if (stream === 'eof' && first) return ok();
          const changed = (state.terminals ?? []).map((entry) => ({ ...entry, state: 'finished' }));
          state = { ...state, terminals: changed };
          return json({ type: 'terminal.finished', address: changed[0]?.address });
        }
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return ok();
      }
      case 'label': {
        if (state.failLabel) return fail('label write failed', 4);
        assert.ok(rest[0]);
        state = { ...state, label: rest[0] };
        return ok();
      }
      case 'ls': {
        const owner = args.includes('--label') ? args[args.indexOf('--label') + 1]?.slice('orch='.length) : undefined;
        return json({ terminals: state.terminals?.filter((entry) => !owner || entry.labels?.orch === owner) ?? [] });
      }
      case 'get':
      case 'read': {
        assert.ok(target);
        if (target !== callEnv['HC_TERMINAL_ID'] || command !== 'get') assert.notEqual(callEnv['ORCH_FIXTURE_STALL'], '1', 'terminal baseline must not be read before the report');
        if (target === 't-error') return fail('hc offline', 4);
        if (target === 't-gone') return fail('unknown terminal', 3);
        if (state.terminals) {
          const entry = state.terminals.find(({ address, name }) => address === target || name === target);
          if (command === 'get' && target === callEnv['HC_TERMINAL_ID']) return json({ address: target, state: 'live', labels: {}, ...state.terminalSnapshots?.[target] as object });
          if (!entry) return fail('unknown terminal', 3);
          if (command === 'read') { initialReadSeen = true; onInitialRead?.(); }
          return command === 'get' ? json(entry) : ok(`${entry.screen ?? ''}\n`);
        }
        if (command === 'read') return ok(`${state.terminalScreens?.[target] ?? ''}\n`);
        const snapshot = state.terminalSnapshots?.[target];
        const terminalState = state.terminalStates?.[target] ?? 'live';
        return json(object(snapshot) ? { address: target, ...snapshot } : {
          address: target, state: terminalState, ...(terminalState === 'finished' ? {} : { status: { state: 'working' } }), labels: state.terminalLabels ?? {},
        });
      }
      case 'connect': {
        const request: unknown = JSON.parse(input ?? '');
        assert.ok(object(request) && request['method'] === 'doc.get');
        return json({ result: { value: { children: [{ id: 'pane-a', title: state.pane }, { id: 'pane-b', title: '[o] unrelated' }] } } });
      }
      default: throw new Error(`unexpected hc ${args.join(' ')}`);
    }
  };
  const app: ToolFake = ([command, action, data]) => {
    if (command === 'ls') return json({ spaces: [{ tabs: [{ terminals: [{ terminal, pane: 'pane-a' }] }] }] });
    assert.ok(command === 'do' && action === 'pane.rename' && data);
    const payload: unknown = JSON.parse(data);
    assert.ok(object(payload) && payload['pane'] === 'pane-a' && typeof payload['name'] === 'string');
    state = { ...state, pane: payload['name'] };
    return ok();
  };
  const fakes = new Map<string, ToolFake>([['bd', bd], ['hc', hc], ['herdr-app', app]]);
  return {
    dir, env, bin, repo, git, save, fakes,
    subscriptions: () => subscriptions,
    interceptBd(interceptor: BdInterceptor | undefined) {
      fakes.set('bd', interceptor ? (args, call) => interceptor(args, async (rewritten = args) => bd(rewritten, call)) : bd);
    },
    read: (): FixtureState => structuredClone(state),
    run: (args: readonly string[], extra: NodeJS.ProcessEnv = {}) => runInProcess(args, { cwd: repo, env: { ...env, ...extra }, fakes }),
  };
}
