import { commandTimeout } from './timeout.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const mktool = readFileSync(new URL('./session-tools.mjs', import.meta.url), 'utf8');
export const terminal = 't-orch';
const birth = '2026-01-01T00:00:00Z';
const helperKeys = ['ORCH_REVIEW_DIFF', 'ORCH_REVIEWERS', 'ORCH_PR_WAIT', 'ORCH_WORKER_SKILL', 'ORCH_QUIRKS'] as const;

export function bead(id: string, fields: object = {}) {
  return { id, title: id, status: 'open', issue_type: 'task', created_at: birth, updated_at: birth, metadata: {}, ...fields };
}

export function comment(id: string, text: string, created_at = birth) {
  return { id, text, created_at, author: 'o-t-orch' };
}

type FixtureState = {
  readonly version: string;
  readonly beads: readonly ReturnType<typeof bead>[];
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
};

export function fixture(t: TestContext, seed: Partial<FixtureState> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const path = join(dir, 'db.json');
  const state: FixtureState = { version: '1.3.4', beads: [], comments: {}, links: {}, closes: [], pane: '[w] existing', ...seed };
  const save = (value: FixtureState) => writeFileSync(path, JSON.stringify(value));
  save(state);
  for (const tool of ['bd', 'hc', 'herdr-app']) writeFileSync(join(bin, tool), `#!${process.execPath}\n${mktool}`, { mode: 0o755 });
  const mode = join(dir, 'mode');
  mkdirSync(mode);
  writeFileSync(join(mode, 'SKILL.md'), 'mode skill\n');
  const home = join(dir, 'home');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`, HOME: home, TMPDIR: dir, ORCH_STATE_DIR: join(dir, 'state'),
    ORCH_FIXTURE: path, HC_TERMINAL_ID: terminal, ORCH_MODE_SKILL_DIR: mode, GIT_CONFIG_NOSYSTEM: '1',
  };
  const repo = realpathSync(dir);
  const git = (...args: readonly string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:fixture/repo.git');
  for (const key of helperKeys) {
    const path = join(dir, key);
    writeFileSync(path, `${key} fixture\n`, { mode: 0o755 });
    env[key] = path;
  }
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
