import timers from 'node:timers/promises';
import { buildCommand } from '@stricli/core';
import { CommandError, setExitCode, usage } from './exec.ts';
import { stringFlag, jsonFlag, usageLine } from './flags.ts';
import { conditions, evaluateOnce, github, loadCache, resolveRepo, resolveTarget, WaitError, Watcher, withWatcherLock } from './gh-pr.ts';
import type { Until } from './gh-pr.ts';
import { readRuns, resolveCommit } from './gh-runs.ts';
import { bounded, duration } from './watch.ts';

type Flags = {
  pr?: string; task?: string; commit?: string; repo?: string; workflow?: string; once: boolean; json: boolean;
  until?: Until; interval?: number; timeout?: string;
};

function intervalSeconds(input: string): number {
  const seconds = Number(input.replace(/s$/, ''));
  if (!/^\d+s?$/.test(input) || !Number.isSafeInteger(seconds) || seconds > 2_147_483) usage('--interval must be an integer number of seconds');
  return Math.max(5, seconds);
}

async function ghWait(flags: Flags) {
  const { pr, task, commit, repo, workflow, once, json, until, interval = 20, timeout } = flags;
  if ([pr, task, commit].filter(v => v !== undefined).length !== 1) usage('specify exactly one of --pr, --task or --commit');
  if (once && (until || flags.interval !== undefined)) usage('--until and --interval apply only to watch mode');
  if (until && (commit || json)) usage('--until applies only to PR event streams');
  if (workflow !== undefined && !/^(?:[1-9]\d*|[^/\\\r\n]+\.ya?ml)$/.test(workflow)) usage('expected a workflow filename or numeric ID');
  const ms = timeout === undefined ? undefined : duration(timeout);
  let identity: Record<string, unknown> = {};
  function finish(result: { status: string; exit_code: number; error?: string }, message: string) {
    if (json) console.log(JSON.stringify({ ...identity, ...result }));
    else console.log(message);
    setExitCode(result.exit_code);
  }
  async function actions(repository: string, sha: string, signal: AbortSignal, merged: boolean) {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new WaitError('missing or invalid merge SHA');
    identity = merged ? { ...identity, phase: 'post_merge', sha, merge_commit_sha: sha } : { phase: 'commit', sha };
    const discovery = Date.now() + 120_000;
    let seen = false;
    for (;;) {
      const result = await readRuns(repository, sha, workflow, signal);
      if (seen && !result.runs.length) throw new WaitError('previously observed Actions runs disappeared');
      seen = result.runs.length > 0;
      if (once || result.exit_code !== 4 || (!seen && Date.now() >= discovery)) {
        finish(result, [`${sha} ${result.status}`, ...result.runs.map(r => `${r.name} #${r.id} attempt ${r.run_attempt} ${r.conclusion ?? r.status} ${r.html_url}`)].join('\n'));
        return;
      }
      await timers.setTimeout(seen ? interval * 1000 : Math.min(interval * 1000, Math.max(0, discovery - Date.now())), undefined, { signal });
    }
  }
  const deadline = new WaitError('wait timed out');
  try {
    await bounded(ms, deadline, async signal => {
      if (commit !== undefined) {
        const repository = await resolveRepo(repo, signal);
        return actions(repository, await resolveCommit(repository, commit, signal), signal, false);
      }
      const target = await resolveTarget(pr ?? task ?? '', repo, signal, task !== undefined);
      const observe = async () => {
        for (;;) {
          const snapshot = await evaluateOnce(target);
          identity = { phase: snapshot.phase, sha: snapshot.sha, pr: snapshot.pr, state: snapshot.state, head_sha: snapshot.head_sha };
          if (snapshot.phase === 'post_merge') return actions(target.repo, snapshot.merge_commit_sha ?? '', signal, true);
          if (once || snapshot.exit_code !== 4) {
            finish(snapshot, `${snapshot.pr} ${snapshot.sha} ${snapshot.status}`);
            return;
          }
          await timers.setTimeout(interval * 1000, undefined, { signal });
        }
      };
      if (once) return observe();
      await withWatcherLock(target, async () => {
        if (json) return observe();
        try {
          await github(['pr', 'view', String(target.number), '-R', target.repo, '--json', 'number'], signal);
        } catch (error) {
          if (!(error instanceof WaitError && error.transient)) throw error;
        }
        const watcher = new Watcher(target, until ?? 'ready', await loadCache(target));
        const code = await watcher.run(interval);
        if (watcher.merged) return actions(target.repo, watcher.merged, signal, true);
        setExitCode(code);
      });
    });
  } catch (error) {
    // CLI boundary: one-shot errors are part of the JSON protocol; watch failures are visible to monitors.
    if (!(error instanceof CommandError || error instanceof SyntaxError) && !(error instanceof Error && 'code' in error)) throw error;
    if (error instanceof CommandError && error.code >= 128) throw error;
    const timedOut = error === deadline;
    if (json) console.error(JSON.stringify({ error: { code: timedOut ? 'timeout' : 'gh_wait_failed', exit: timedOut ? 4 : 2, message: error.message, next: null, retry: timedOut } }));
    finish({ status: timedOut ? 'timeout' : 'error', exit_code: timedOut ? 4 : 2, error: error.message }, `gh wait: ${error.message}`);
  }
}

export const wait = buildCommand({
  func: ghWait,
  parameters: {
    flags: {
      pr: stringFlag('PR number or URL.', 'pr'),
      task: stringFlag('Task bead with one active PR.', 'task'),
      commit: stringFlag('Watch Actions for this commit.', 'sha'),
      repo: stringFlag('Repository for a number or commit.', 'owner/name'),
      workflow: stringFlag('Filter Actions by workflow filename or ID.', 'file-or-id'),
      until: { kind: 'enum', values: conditions, optional: true, brief: 'PR watch condition (default = ready).' },
      interval: { kind: 'parsed', parse: intervalSeconds, optional: true, placeholder: 'sec', brief: 'Polling seconds (default = 20, minimum = 5).' },
      timeout: stringFlag('Limit total wait time, e.g. 30m.', 'dur'),
      once: { kind: 'boolean', withNegated: false, default: false, brief: 'Return a single snapshot.' },
      json: jsonFlag,
    },
  },
  docs: { brief: 'Use --once for a snapshot, --json for a final result, or --until for a text PR event stream.', ...usageLine('(--pr <pr> | --task <task> | --commit <sha>) [--repo <owner/name>] [--workflow <file-or-id>] [--once] [--json] [--until <green|ready|any-change>] [--interval <sec>] [--timeout <dur>]') },
});
