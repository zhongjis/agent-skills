import timers from 'node:timers/promises';
import { buildCommand } from '@stricli/core';
import { CommandError, setExitCode, usage } from './exec.ts';
import { stringFlag, jsonFlag, usageLine } from './flags.ts';
import { conditions, evaluateOnce, github, loadCache, resolveRepo, resolveTarget, WaitError, Watcher, withWatcherLock } from './gh-pr.ts';
import type { Until } from './gh-pr.ts';
import { readRuns, resolveCommit } from './gh-runs.ts';
import { bounded, duration } from './watch.ts';

type Flags = {
  pr?: string; task?: string; commit?: string; repo?: string; workflow?: string; json: boolean;
  until?: Until; interval?: number; timeout?: string;
};

function intervalSeconds(input: string): number {
  const seconds = Number(input.replace(/s$/, ''));
  if (!/^\d+s?$/.test(input) || !Number.isSafeInteger(seconds) || seconds > 2_147_483) usage('--interval must be an integer number of seconds');
  return Math.max(5, seconds);
}

async function observe(flags: Flags, watching: boolean) {
  const { pr, task, commit, repo, workflow, json, until, interval = 20, timeout } = flags;
  if ([pr, task, commit].filter(v => v !== undefined).length !== 1) usage('specify exactly one of --pr, --task or --commit');
  if (until && commit !== undefined) usage('--until applies only to PRs');
  if (workflow !== undefined && commit === undefined) usage('--workflow requires --commit');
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
      if (commit !== undefined) {
        const repository = await resolveRepo(repo, signal);
        return actions(repository, await resolveCommit(repository, commit, signal), signal);
      }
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

const targets = {
  pr: stringFlag('PR number or URL.', 'pr'),
  task: stringFlag('Task bead with one active PR.', 'task'),
  commit: stringFlag('Observe Actions for this commit.', 'sha'),
  repo: stringFlag('Repository for a number or commit.', 'owner/name'),
  workflow: stringFlag('Filter --commit by workflow filename or ID.', 'file-or-id'),
  json: jsonFlag,
};
const targetUsage = '(--pr <pr> | --task <task> | --commit <sha>) [--repo <owner/name>] [--workflow <file-or-id>]';

export const status = buildCommand({
  func: (flags: Omit<Flags, 'until' | 'interval' | 'timeout'>) => observe(flags, false),
  parameters: { flags: targets },
  docs: { brief: 'Read one PR or Actions snapshot.', ...usageLine(`${targetUsage} [--json]`) },
});

export const watch = buildCommand({
  func: (flags: Flags) => observe(flags, true),
  parameters: { flags: {
    ...targets,
    until: { kind: 'enum', values: conditions, optional: true, brief: 'PR condition (default ready). Merged PRs return their merge SHA.' },
    interval: { kind: 'parsed', parse: intervalSeconds, optional: true, placeholder: 'sec', brief: 'Polling seconds (default 20, minimum 5).' },
    timeout: stringFlag('Limit total wait time, e.g. 30m.', 'dur'),
  } },
  docs: { brief: 'Watch a PR or Actions on a commit.', ...usageLine(`${targetUsage} [--until <checks|ready|merged|next-event>] [--interval <sec>] [--timeout <dur>] [--json]`) },
});
