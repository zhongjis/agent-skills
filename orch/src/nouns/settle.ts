import { parseArgs } from 'node:util';
import { addComment, bd } from '../adapters/bd.ts';
import { CommandError } from '../adapters/exec.ts';
import { reap as reapWorktree } from '../commands/agent-reap.ts';
import { orchestrator } from '../commands/events.ts';
import { readBeads, show } from '../commands/intake-data.ts';
import type { IntakeBead } from '../commands/intake-data.ts';
import { taskFacts, observeTaskPr, releaseStatus } from '../commands/pr-facts.ts';
import { readInput, requireOrchestrator, usage } from './common.ts';
import { reviewer } from './reviewer.ts';

async function sessionRoot(task: IntakeBead): Promise<IntakeBead> {
  let root = task;
  while (root.parents[0]) root = await show(root.parents[0]);
  return root;
}

/** Runs the cleanup a settled task needs; a refusal leaves the settlement in place and is reported for a rerun. */
async function cleanup(task: IntakeBead, workers: ReadonlySet<string>, merged: boolean): Promise<readonly string[]> {
  const pending: string[] = [];
  const attempt = async (what: string, step: () => Promise<void>) => {
    try { await step(); } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      pending.push(`${what}: ${error.message}`);
    }
  };
  const reviews = await readBeads(['list', '--metadata-field', `review_task=${task.id}`, '--status', 'open,in_progress,blocked', '--limit', '0']);
  // Close the newest round first: an older round refuses while its reviewer serves a newer one.
  for (const review of reviews.toSorted((a, b) => b.created.localeCompare(a.created))) await attempt(`reviewer ${review.id}`, () => reviewer(['close', review.id]));
  const worktree = task.metadata['worktree'], branch = task.metadata['branch'];
  const name = /^w-/.test(task.assignee) ? task.assignee : [...workers].at(-1);
  if (typeof worktree !== 'string' || !name) return pending;
  // Only merged work loses its branch; a local task's branch and worktree are its deliverable or evidence.
  const flags = merged && typeof branch === 'string' ? ['--full', branch] : ['--keep-agent'];
  await attempt('worker', () => reapWorktree(['--bead', task.id, worktree, name, ...flags]));
  return pending;
}

export async function settle(args: readonly string[]): Promise<void> {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, options: { result: { type: 'string' }, file: { type: 'string' } } });
  const [id] = positionals;
  const result = values.result ?? '';
  if (!id || positionals.length !== 1 || !['succeeded', 'failed', 'blocked', 'uncertain'].includes(result)) usage('usage: settle <task> --result succeeded|failed|blocked|uncertain [--file <evidence.md>]');
  const owner = await requireOrchestrator();
  const actor = `o-${owner}`;
  const evidence = values.file ? await readInput(values.file) : '';
  const { task, events, urls, workers } = await taskFacts(id);
  if ((await sessionRoot(task)).metadata['session'] !== owner) throw new CommandError(`refused: ${task.id} is not a task of this terminal's session`);
  const last = events.findLast(e => orchestrator(e) && e.name === 'settled');
  const repeat = last?.fields.get('result') === result && (result !== 'succeeded' || task.status === 'closed');
  if (!repeat) {
    if (result === 'succeeded') {
      const published = events.some(e => e.name === 'report' && workers.has(e.comment.author) && ['pushed', 'pr-opened'].includes(e.fields.get('kind') ?? ''));
      if (!urls.length && published) throw new CommandError('refused: the worker published work but no PR is recorded; dependents stay blocked');
      for (const url of urls) {
        const observation = await observeTaskPr(task, url);
        const status = await releaseStatus(task, observation);
        const { mergeSha: sha, head, branch } = observation.pr;
        if (status !== 'released' || !sha) throw new CommandError(`refused: release not verified on ${sha ?? url} (${status}); dependents stay blocked`);
        // One merge record per PR: the landed head proves a squash merge to reap; the target names where it landed.
        if (!events.some(e => orchestrator(e) && e.name === 'merged' && e.fields.get('pr') === url && e.fields.get('merged_sha') === sha)) {
          await addComment(task.id, actor, `event=merged sha=${sha} merged_sha=${sha} head=${head} target=${branch} pr=${url}`);
          await addComment(task.id, actor, `event=released sha=${sha} merged_sha=${sha} pr=${url}`);
        }
      }
      if (task.status !== 'closed') {
        // Close as the claimant: the dispatched worker keeps its claim until the task is done.
        const claimant = task.assignee || actor;
        if (claimant !== actor && !workers.has(claimant)) throw new CommandError(`refused: ${task.id} is claimed by ${claimant}, not a worker dispatched on it`);
        await bd(['close', task.id, '--actor', claimant]);
        for (const parentId of task.parents) {
          const parent = await show(parentId);
          if (parent.metadata['batch'] !== true) continue;
          const children = await readBeads(['list', '--parent', parentId, '--all', '--limit', '0']);
          if (children.length && children.every(child => child.id === task.id || child.status === 'closed')) await bd(['close', parentId, '--actor', actor]);
        }
      }
    }
    // Written last: a settlement counts only once its close (for success) has happened.
    await addComment(task.id, actor, `event=settled result=${result}${evidence ? `\n\n${evidence}` : ''}`);
  }
  const pending = await cleanup(await show(task.id), workers, result === 'succeeded' && urls.length > 0);
  if (pending.length) {
    console.log(`settled ${task.id} result=${result}; cleanup pending:\n${pending.map(line => `  ${line}`).join('\n')}\nrerun: orch task settle ${task.id} --result ${result}`);
    return;
  }
  console.log(`settled ${task.id} result=${result}; cleanup done`);
}
