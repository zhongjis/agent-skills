import { CommandError, run } from '../adapters/exec.ts';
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

export async function readPrSnapshot(url: string, signal?: AbortSignal): Promise<PrSnapshot> {
  const command = process.env['ORCH_PR_WAIT'] || 'pr-wait';
  let output: string;
  try {
    output = await run(command, [url, '--once', '--json'], { signal });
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
