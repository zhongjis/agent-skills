import { bd } from '../adapters/bd.ts';
import { CommandError } from '../adapters/exec.ts';
import type { Effect, TaskFacts } from '../state/types.ts';
import { transition } from '../state/transition.ts';
import { deriveTask } from '../state/derive.ts';
import { forGeneration, generation, history as taskHistory, orchestrator, owningSession, prerequisites, reportPrs, taskMode } from './next-data.ts';
import type { NextSession, NextTask } from './next-data.ts';
import { withPrTransaction } from './next-pr.ts';
import { projectPr, judgments, prContext } from './next-project.ts';
import type { Projection } from './next-project.ts';
import { currentTask, record, setMetadata } from './next-record.ts';

type PrEffect = Extract<Effect, { readonly kind: 'merge' | 'record-dequeued' | 'record-merged' | 'record-released' }>;
type StepContext = { readonly session: NextSession; readonly task: NextTask; readonly projection: Projection };
type ProjectedPr = Projection['prs'][number];

async function confirmAuthority(session: NextSession, task: NextTask, target: ProjectedPr): Promise<void> {
  const current = reportPrs(task.bead, forGeneration(task.events, generation(task.bead))).find(({ url }) => url === target.entry.url);
  if (!current || current.tracked !== target.entry.tracked || current.head !== target.entry.head) {
    throw new CommandError(`PR binding changed on ${task.bead.id}`, 2);
  }
  const ctx = await prContext(session, task, current);
  const planned = target.ctx;
  if (ctx.repo !== planned.repo || ctx.branch !== planned.branch || ctx.source !== planned.source || ctx.cwd !== planned.cwd) {
    throw new CommandError(`PR target authorization changed on ${task.bead.id}`, 2);
  }
}

async function holdForUser(session: NextSession, task: NextTask, fields: Readonly<Record<string, string>>, question: string) {
  await record(session, task, { name: 'blocked', fields: { reason: 'needs-user', ...fields, q: question } });
  const latest = (await taskHistory(task.bead.id)).findLast((event) => event.comment.author === session.actor && event.name === 'blocked' &&
    event.fields.get('q') === question && Object.entries(fields).every(([key, value]) => event.fields.get(key) === value));
  if (!latest) throw new CommandError('failed to bind the merge decision to its comment');
  await setMetadata(session, task.bead.id, { blocked_reason: 'needs-user', blocked_question: latest.comment.id,
    ...(fields['release-sha'] ? { orch_shared_release: fields['release-sha'] } : {}) });
}

export async function withCurrentPr<T>(context: StepContext, target: ProjectedPr, action: (current: NextTask, pr: ProjectedPr['pr']) => Promise<T>): Promise<T> {
  const { session, task } = context;
  return withPrTransaction(target.ctx, async (tx) => {
    const current = await currentTask(session, task);
    const active = await owningSession(session.owner);
    if (active?.epic.id !== session.epic.id) throw new CommandError('orchestration session ended', 2);
    await confirmAuthority(active, current, target);
    return action(current, tx.pr);
  });
}

export async function holdRelease(context: StepContext, target: ProjectedPr, reason: string): Promise<boolean> {
  const { session, task } = context;
  return withPrTransaction(target.ctx, async (tx) => {
    const current = await currentTask(session, task);
    const pr = tx.pr;
    const active = await owningSession(session.owner);
    if (active?.epic.id !== session.epic.id) return false;
    await confirmAuthority(active, current, target);
    if (pr.state !== 'MERGED' || !pr.mergeSha || pr.mergeSha !== target.pr.mergeSha || current.bead.metadata['blocked_reason'] === 'needs-user' ||
      current.events.some((event) => orchestrator(event) && event.name === 'released' && event.fields.get('pr') === pr.url && event.fields.get('merged_sha') === pr.mergeSha)) return false;
    await holdForUser(session, current, { pr: pr.url, 'release-sha': pr.mergeSha },
      `Release held (${reason}) for ${pr.url} at ${pr.mergeSha}. Answer clear to remove its target reservation after verifying recovery.`);
    return true;
  });
}

export async function reconcilePr(context: StepContext, target: ProjectedPr, effect?: PrEffect): Promise<boolean> {
  const { session, task, projection } = context;
  return withPrTransaction(target.ctx, async (tx) => {
    const current = await currentTask(session, task);
    const active = await owningSession(session.owner);
    if (active?.epic.id !== session.epic.id) throw new CommandError('orchestration session ended', 2);
    await confirmAuthority(active, current, target);
    const pr = tx.pr;
    const gen = generation(current.bead);
    const events = forGeneration(current.events, gen);
    const history = current.events.filter((event) => orchestrator(event) && event.fields.get('pr') === pr.url);
    const held = current.bead.metadata['blocked_reason'];
    const released = history.some((event) => event.name === 'released' && event.fields.get('merged_sha') === pr.mergeSha);
    if (released) {
      await tx.release();
      if (pr.mergeSha && current.bead.metadata['orch_shared_release'] === pr.mergeSha) {
        await bd(['update', '--actor', session.actor, '--unset-metadata', 'orch_shared_release', '--', current.bead.id]);
        return true;
      }
      return false;
    }
    const result = await tx.reconcile();
    const sharedSha = current.bead.metadata['orch_shared_release'];
    if (result.kind === 'merged' && pr.mergeSha && sharedSha === pr.mergeSha && held !== 'needs-user') {
      const blocker = history.findLast((event) => event.name === 'blocked' && event.fields.get('release-sha') === sharedSha);
      const cleared = blocker && current.events.some((event) => orchestrator(event) && event.name === 'decided' &&
        event.fields.get('question') === blocker.comment.id && event.fields.get('by') === 'user' && event.fields.get('a') === 'clear');
      if (cleared) {
        await record(session, current, { name: 'released', fields: { pr: pr.url, merged_sha: pr.mergeSha, deployed: 'false', via: 'shared-decision' } });
        await tx.release();
        await bd(['update', '--actor', session.actor, '--unset-metadata', 'orch_shared_release', '--', current.bead.id]);
        return true;
      }
      if (blocker) await holdForUser(session, current, { pr: pr.url, 'release-sha': pr.mergeSha, retry: blocker.comment.id },
        `Release remains held for ${pr.url} at ${pr.mergeSha}. An explicit clear answer is required.`);
      return !!blocker;
    }
    if (result.kind === 'unknown-state') throw new CommandError(`ambiguous merge for ${pr.url}; inspect the live queue and target.`, 2);
    if (result.kind === 'dequeued') {
      await record(session, current, { name: 'note', fields: { phase: 'dequeued', pr: pr.url, head: target.entry.head } });
      return true;
    }
    if (result.kind === 'merged' && result.pr.mergeSha && result.pr.mergedAt) {
      const { head, mergeSha, mergedAt } = result.pr;
      const alreadyMerged = history.some((event) => event.name === 'merged' && event.fields.get('merged_sha') === mergeSha);
      if (!alreadyMerged) {
        await record(session, current, { name: 'merged', fields: { pr: pr.url, head, target: pr.branch, merged_sha: mergeSha, 'merged-at': String(mergedAt) } });
        await setMetadata(session, current.bead.id, { merged_sha: mergeSha });
      }
      if (effect?.kind === 'record-released' && effect.mergeSha === mergeSha && held !== 'needs-user' && held !== 'shared') {
        await record(session, current, { name: 'released', fields: { pr: pr.url, merged_sha: mergeSha, deployed: String(effect.deployed) } });
        await tx.release();
        return true;
      }
      return !alreadyMerged;
    }
    if (effect?.kind !== 'merge' || result.kind !== 'open' || held === 'needs-user' || held === 'shared') return false;
    const fresh = await projectPr({ task: current, gen, events, dryRun: false }, target.entry, { ctx: target.ctx, pr });
    const dependencies = await prerequisites(current.bead);
    const mode = current.bead.metadata['mode'];
    const freshFacts: TaskFacts = { ...projection.facts, ...judgments(events, current.bead.id),
      mode: taskMode(typeof mode === 'string' ? mode : ''),
      needsUser: held === 'needs-user',
      prerequisites: dependencies.map(({ id, succeeded }) => succeeded ? { bead: id, settled: 'succeeded' } : { bead: id }),
      prs: projection.facts.prs?.map((item) => item.url === pr.url ? fresh.facts : item) ?? [],
    };
    if (!transition(deriveTask(freshFacts)).effects.some((item) => item.kind === 'merge' && item.pr === pr.url && item.head === effect.head)) return false;
    const merged = await tx.merge();
    if (merged.kind === 'unknown-state') throw new CommandError(`ambiguous merge for ${pr.url}; no automatic retry.`, 2);
    if (merged.kind === 'needs-user') {
      await holdForUser(session, current, { pr: pr.url }, `Merge policy or fresh checks do not permit squash at the recorded head for ${pr.url}. How should this PR proceed?`);
      return true;
    }
    if (merged.kind === 'queued') {
      await record(session, current, { name: 'note', fields: { phase: 'merging', pr: pr.url, head: effect.head } });
      return true;
    }
    if (merged.kind === 'merged' && merged.pr.mergeSha && merged.pr.mergedAt) {
      await record(session, current, { name: 'merged', fields: { pr: pr.url, head: merged.pr.head, target: merged.pr.branch, merged_sha: merged.pr.mergeSha, 'merged-at': String(merged.pr.mergedAt) } });
      await setMetadata(session, current.bead.id, { merged_sha: merged.pr.mergeSha });
      return true;
    }
    return false;
  });
}
