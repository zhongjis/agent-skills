import timers from 'node:timers/promises';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { CommandError, setExitCode, usage } from './exec.ts';
import { stringFlag, outputFlags, usageLine } from './flags.ts';
import { conditions, evaluateOnce, github, loadCache, resolveRepo, resolveTarget, WaitError, Watcher, withWatcherLock } from './gh-pr.ts';
import type { Until } from './gh-pr.ts';
import { readRuns, resolveCommit } from './gh-runs.ts';
import { bounded, duration } from './watch.ts';

type Common = { readonly repo?: string; readonly json: boolean; readonly interval?: number; readonly timeout?: string };
type PrFlags = Common & { readonly task?: string; readonly until?: Until };
type CommitFlags = Common & { readonly workflow?: string };
/** One observation: a PR by number, URL or task, or the Actions runs of one commit. */
type Observation =
  | ({ readonly phase: 'pr'; readonly pr?: string } & PrFlags)
  | ({ readonly phase: 'commit'; readonly commit: string } & CommitFlags);

function intervalSeconds(input: string): number {
  const seconds = Number(input.replace(/s$/, ''));
  if (!/^\d+s?$/.test(input) || !Number.isSafeInteger(seconds) || seconds > 2_147_483) usage('--interval must be an integer number of seconds');
  return Math.max(5, seconds);
}

async function observe(request: Observation, watching: boolean) {
  const { repo, json, interval = 20, timeout } = request;
  if (request.phase === 'pr' && [request.pr, request.task].filter(v => v !== undefined).length !== 1) usage('specify exactly one of <pr> or --task');
  const workflow = request.phase === 'commit' ? request.workflow : undefined;
  if (workflow !== undefined && !/^(?:[1-9]\d*|[^/\\\r\n]+\.ya?ml)$/.test(workflow)) usage('expected a workflow filename or numeric ID');
  const ms = timeout === undefined ? undefined : duration(timeout);
  let identity: Record<string, unknown> = {};
  function finish(result: { status: string; exit_code: number; error?: string }, message: string) {
    if (json) console.log(JSON.stringify({ ...identity, ...result }));
    else console.log(message);
    setExitCode(result.exit_code);
  }
  async function actions(repository: string, sha: string, signal: AbortSignal) {
    identity = { phase: 'commit', sha };
    const discovery = Date.now() + 120_000;
    let seen = false;
    for (;;) {
      const result = await readRuns(repository, sha, workflow, signal);
      if (seen && !result.runs.length) throw new WaitError('previously observed Actions runs disappeared');
      seen = result.runs.length > 0;
      if (!watching || result.exit_code !== 4 || (!seen && Date.now() >= discovery)) {
        finish(result, [`${sha} ${result.status}`, ...result.runs.map(r => `${r.name} #${r.id} attempt ${r.run_attempt} ${r.conclusion ?? r.status} ${r.html_url}`)].join('\n'));
        return;
      }
      await timers.setTimeout(seen ? interval * 1000 : Math.min(interval * 1000, Math.max(0, discovery - Date.now())), undefined, { signal });
    }
  }
  const deadline = new CommandError('watch timed out', 6, '', { error: 'timeout' });
  try {
    await bounded(ms, deadline, async signal => {
      if (request.phase === 'commit') {
        const repository = await resolveRepo(repo, signal);
        return actions(repository, await resolveCommit(repository, request.commit, signal), signal);
      }
      const { pr, task, until } = request;
      const target = await resolveTarget(pr ?? task ?? '', repo, signal, task !== undefined);
      if (!watching) {
        const snapshot = await evaluateOnce(target);
        finish(snapshot, `${snapshot.pr} ${snapshot.sha} ${snapshot.status}`);
        return;
      }
      await withWatcherLock(target, async () => {
        try {
          await github(['pr', 'view', String(target.number), '-R', target.repo, '--json', 'number'], signal);
        } catch (error) {
          if (!(error instanceof WaitError && error.transient)) throw error;
        }
        const watcher = new Watcher(target, until ?? 'ready', await loadCache(target), json);
        const code = await watcher.run(interval);
        if (json) console.log(JSON.stringify(watcher.result(code)));
        setExitCode(code);
      });
    });
  } catch (error) {
    // CLI boundary: one-shot errors are part of the JSON protocol; watch failures are visible to monitors.
    if (!(error instanceof CommandError || error instanceof SyntaxError) && !(error instanceof Error && 'code' in error)) throw error;
    if (error instanceof CommandError && error.code >= 128) throw error;
    if (error === deadline) throw error;
    if (json) console.error(JSON.stringify({ error: { code: 'gh_observation_failed', exit: 2, message: error.message, next: null, retry: false } }));
    finish({ status: 'error', exit_code: 2, error: error.message }, `gh ${watching ? 'watch' : 'status'}: ${error.message}`);
  }
}

const repoFlag = stringFlag('Repository for a PR number or commit.', 'owner/name');
const workflowFlag = stringFlag('Filter by workflow filename or ID.', 'file-or-id');
const taskFlag = stringFlag('Task bead with one active PR, instead of <pr>.', 'task');
const prArgument = { kind: 'tuple', parameters: [{ placeholder: 'pr', brief: 'PR number or URL.', parse: String, optional: true }] } as const;
const shaArgument = { kind: 'tuple', parameters: [{ placeholder: 'sha', brief: 'Commit whose Actions runs to observe.', parse: String }] } as const;
const waitFlags = {
  interval: { kind: 'parsed', parse: intervalSeconds, optional: true, placeholder: 'sec', brief: 'Polling seconds (default 20, minimum 5).' },
  timeout: stringFlag('Limit total wait time, e.g. 30m.', 'dur'),
} as const;

export const status = buildRouteMap({
  docs: { brief: 'Read one PR or Actions snapshot.' },
  routes: {
    pr: buildCommand({
      func: (flags: Omit<PrFlags, 'until' | 'interval' | 'timeout'>, pr?: string) => observe({ phase: 'pr', ...flags, ...(pr === undefined ? {} : { pr }) }, false),
      parameters: { positional: prArgument, flags: { task: taskFlag, repo: repoFlag, ...outputFlags } },
      docs: { brief: 'Read one head-pinned PR snapshot.', ...usageLine('(<pr> | --task <task>) [--repo <owner/name>] [--json | --text]') },
    }),
    commit: buildCommand({
      func: (flags: Omit<CommitFlags, 'interval' | 'timeout'>, commit: string) => observe({ phase: 'commit', ...flags, commit }, false),
      parameters: { positional: shaArgument, flags: { repo: repoFlag, workflow: workflowFlag, ...outputFlags } },
      docs: { brief: 'Read the Actions runs of one commit.', ...usageLine('<sha> [--repo <owner/name>] [--workflow <file-or-id>] [--json | --text]') },
    }),
  },
});

export const watch = buildRouteMap({
  docs: { brief: 'Watch a PR or the Actions runs of a commit.' },
  routes: {
    pr: buildCommand({
      func: (flags: PrFlags, pr?: string) => observe({ phase: 'pr', ...flags, ...(pr === undefined ? {} : { pr }) }, true),
      parameters: { positional: prArgument, flags: {
        task: taskFlag, repo: repoFlag,
        until: { kind: 'enum', values: conditions, optional: true, brief: 'PR condition (default ready). Merged PRs return their merge SHA.' },
        ...waitFlags, ...outputFlags,
      } },
      docs: { brief: 'Watch PR activity until a condition, closure or merge.', ...usageLine('(<pr> | --task <task>) [--repo <owner/name>] [--until <checks|ready|merged|next-event>] [--interval <sec>] [--timeout <dur>] [--json | --text]') },
    }),
    commit: buildCommand({
      func: (flags: CommitFlags, commit: string) => observe({ phase: 'commit', ...flags, commit }, true),
      parameters: { positional: shaArgument, flags: { repo: repoFlag, workflow: workflowFlag, ...waitFlags, ...outputFlags } },
      docs: { brief: 'Watch the Actions runs of one commit.', ...usageLine('<sha> [--repo <owner/name>] [--workflow <file-or-id>] [--interval <sec>] [--timeout <dur>] [--json | --text]') },
    }),
  },
});
