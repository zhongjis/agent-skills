import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandError, run } from '../adapters/exec.ts';
import type { RunOptions } from '../adapters/exec.ts';
import { json, object } from './intake-data.ts';
const states = ['OPEN', 'MERGED', 'CLOSED'] as const;
const statuses = ['ready', 'merged', 'blocked', 'closed', 'bot_timeout', 'waiting'] as const;
const checksStatuses = ['green', 'failed', 'pending'] as const;
const botStatuses = ['done', 'pending', 'skipped'] as const;

export type PrSnapshot = {
  readonly state: typeof states[number];
  readonly head_sha: string;
  readonly merge_commit_sha: string | null;
  readonly merge_queue_state: string | null;
  readonly merge_state: string;
  readonly checks: { readonly status: typeof checksStatuses[number]; readonly buckets: Readonly<Record<string, string>> };
  readonly bots: Readonly<Record<string, typeof botStatuses[number]>>;
  readonly bot_state_hash: string;
  readonly unresolved_threads: number | null;
  readonly bot_window_started_at: number | null;
  readonly status: typeof statuses[number];
  readonly exit_code: number;
};

function stringRecord(value: unknown): value is Readonly<Record<string, string>> {
  return object(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

function botRecord(value: unknown): value is PrSnapshot['bots'] {
  return object(value) && Object.values(value).every((entry) => botStatuses.some(status => status === entry));
}

export async function readPrSnapshot(url: string, signal?: AbortSignal, options: { readonly dryRun?: boolean } = {}): Promise<PrSnapshot> {
  if (!options.dryRun) return invoke(url, { signal });
  const match = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/([1-9]\d*)\/?$/i.exec(url);
  if (!match) throw new CommandError(`Invalid PR URL: ${url}`);
  const prefix = `${match[1]}#${match[2]}#${match[3]}#`.toLowerCase();
  const cache = process.env['PR_WAIT_STATE_DIR'] || join(homedir(), '.local', 'state', 'pr-wait');
  const existing = join(cache, 'bot-windows');
  const directory = await mkdtemp(join(tmpdir(), 'orch-pr-preview-'));
  try {
    let files: string[];
    try { files = await readdir(existing); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      files = [];
    }
    const windows = join(directory, 'bot-windows');
    await mkdir(windows);
    for (const file of files) {
      if (file.startsWith(prefix)) await cp(join(existing, file), join(windows, file), { preserveTimestamps: true });
    }
    return await invoke(url, { signal, env: { ...process.env, PR_WAIT_STATE_DIR: directory } });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function invoke(url: string, options: RunOptions): Promise<PrSnapshot> {
  const command = process.env['ORCH_PR_WAIT'] || 'pr-wait';
  let output: string;
  try {
    output = await run(command, [url, '--once', '--json'], options);
  } catch (error) {
    if (!(error instanceof CommandError) || ![1, 3, 4].includes(error.code) || !error.stdout.trim()) throw error;
    output = error.stdout;
  }
  const raw = json(output, `pr-wait ${url}`);
  if (!object(raw)) throw new CommandError(`pr-wait ${url}: invalid snapshot`);
  const { state, head_sha, merge_commit_sha, merge_queue_state, merge_state, checks, bots, bot_state_hash,
    unresolved_threads, bot_window_started_at, status, exit_code } = raw;
  const prState = states.find(value => value === state);
  const prStatus = statuses.find(value => value === status);
  const checkStatus = object(checks) ? checksStatuses.find(value => value === checks['status']) : undefined;
  if (!prState || !prStatus || !checkStatus || typeof head_sha !== 'string' || typeof merge_state !== 'string' ||
    (merge_commit_sha !== null && typeof merge_commit_sha !== 'string') ||
    (merge_queue_state !== null && typeof merge_queue_state !== 'string') ||
    !object(checks) || !stringRecord(checks['buckets']) ||
    !botRecord(bots) || typeof bot_state_hash !== 'string' || typeof exit_code !== 'number' ||
    (unresolved_threads !== null && typeof unresolved_threads !== 'number') ||
    (bot_window_started_at !== null && typeof bot_window_started_at !== 'number')) {
    throw new CommandError(`pr-wait ${url}: invalid snapshot`);
  }
  return { state: prState, head_sha, merge_commit_sha, merge_queue_state, merge_state,
    checks: { status: checkStatus, buckets: checks['buckets'] }, bots, bot_state_hash,
    unresolved_threads, bot_window_started_at, status: prStatus, exit_code };
}
