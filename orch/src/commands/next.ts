import { parseArgs } from 'node:util';
import { bd } from '../adapters/bd.ts';
import { CommandError, sha256 } from '../adapters/exec.ts';
import { deriveTask } from '../state/derive.ts';
import { transition } from '../state/transition.ts';
import type { Effect, JudgmentRequest } from '../state/types.ts';
import { caller } from './agent-data.ts';
import { show } from './intake-data.ts';
import { generation, liveSlots, owningSession, scanTasks } from './next-data.ts';
import type { NextTask } from './next-data.ts';
import { execute, resumePaused } from './next-effects.ts';
import { reconcilePause } from './next-pause.ts';
import { reconcilePr } from './next-pr-step.ts';
import { PrObservationMismatch } from './next-pr.ts';
import type { TargetCache } from './next-pr.ts';
import type { ReleaseCache } from './next-pr-actions.ts';
import { projectTask } from './next-project.ts';
import { currentTask, inSession, record, recordRequest } from './next-record.ts';
import { captureCursor, writeCursor } from './watch-cursor.ts';

const usage = 'usage: orch next [--dry-run] [--json]';
type Output = JudgmentRequest | { readonly kind: 'none'; readonly waiting: readonly string[]; readonly effects?: readonly Effect[] };

function unknown(task: NextTask, message: string): JudgmentRequest {
  const gen = generation(task.bead);
  const facts = { reason: 'guard-refusal', detail: message } as const;
  return {
    bead: task.bead.id, gen, n: 0, kind: 'unknown-state', id: `${task.bead.id}:unknown-state:${gen}:0`,
    facts, scope: JSON.stringify(facts), answerSchema: null,
  };
}

function write(output: Output, json: boolean): void {
  if (json) console.log(JSON.stringify(output));
  else if (output.kind === 'none') console.log(`none${output.waiting.length ? ` ${output.waiting.join(' ')}` : ''}`);
  else console.log(`${output.kind} ${output.id} ${JSON.stringify(output.facts)}`);
}

export async function next(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) { console.log(usage); return; }
  const owner = await caller();
  const active = await owningSession(owner);
  if (!active) { write({ kind: 'none', waiting: ['no-active-session'] }, values.json === true); return; }
  const dryRun = values['dry-run'] === true;
  const applied = new Set<string>();
  const releaseCache: ReleaseCache = new Map();
  while (true) {
    const session = await owningSession(owner);
    if (session?.epic.id !== active.epic.id) throw new CommandError('orchestration session changed during reconcile', 2);
    // Sample before reading task facts so a concurrent report cannot disappear behind the cursor.
    const cursor = dryRun ? undefined : await captureCursor(owner, { epic: session.epic.id, releaseCache });
    const { closeCandidates, tasks } = await scanTasks(session);
    const slot = await liveSlots(session, tasks);
    const targetCache: TargetCache = new Map();
    const planned: Effect[] = [];
    const waiting = new Set<string>();
    let pending: { readonly task: NextTask; readonly request: JudgmentRequest } | undefined;
    let progress = false;
    for (const task of tasks) {
      let projection;
      try { projection = await projectTask({ session, task, slot, dryRun, releaseCache, targetCache }); }
      catch (error) {
        if (!(error instanceof CommandError) || error.code !== 2) throw error;
        pending ??= { task, request: unknown(task, error.message) };
        continue;
      }
      const execution = { session, task, projection };
      const plan = transition(deriveTask(projection.facts));
      if (plan.request) pending ??= { task, request: plan.request };
      if (plan.waiting && plan.waiting !== 'complete') waiting.add(plan.waiting);
      planned.push(...plan.effects);
      if (dryRun) continue;
      try {
        const pause = await reconcilePause(execution);
        if (pause.kind === 'resume') await resumePaused(execution, pause);
        if (pause.kind !== 'unchanged') { progress = true; break; }
        for (const entry of projection.prs) {
          if (entry.entry.tracked && entry.pr.state === 'OPEN' && entry.needsBotRevalidation) {
            await inSession(session, async () => record(session, await currentTask(session, task), { name: 'note', fields: {
              phase: 'bot-revalidation', pr: entry.entry.url, head: entry.pr.head, 'bot-hash': entry.pr.botHash,
            } }));
            progress = true; break;
          }
          if (entry.entry.tracked && (entry.pr.state === 'MERGED' || entry.pr.queue || entry.facts.queuedHead || entry.reservation)) {
            // Record authoritative readback even while the task is held.
            const release = plan.effects.find((effect): effect is Extract<Effect, { readonly kind: 'record-released' }> => effect.kind === 'record-released' && effect.pr === entry.pr.url);
            if (await reconcilePr(execution, entry, release)) { progress = true; break; }
          }
        }
        if (progress) break;
        for (const effect of plan.effects) {
          const fingerprint = sha256(JSON.stringify(effect));
          if (applied.has(fingerprint)) continue;
          applied.add(fingerprint);
          if (await execute(execution, effect)) { progress = true; break; }
        }
      } catch (error) {
        if (!(error instanceof CommandError) || ![2, 3, 4].includes(error.code)) throw error;
        if (error instanceof PrObservationMismatch) waiting.add('pr-observations');
        else if (error.code === 4) waiting.add('slot');
        else pending = { task, request: unknown(task, error.message) };
      }
      if (progress) break;
    }
    if (progress) continue;
    if (!dryRun) {
      for (const { parent, children } of closeCandidates) {
        if (parent.status === 'closed' || !children.length || children.some(({ status }) => status !== 'closed')) continue;
        await inSession(session, async () => {
          const current = await show(parent.id);
          if (current.status === 'closed' || current.metadata['batch'] !== true || current.parents.length !== 1 || current.parents[0] !== session.epic.id) return;
          await bd(['close', '--actor', current.assignee || session.actor, '--', current.id]);
        });
      }
      if (pending?.request.answerSchema) {
        const { task, request } = pending;
        await inSession(session, async () => recordRequest(session, await currentTask(session, task), request));
      }
      if (cursor) await writeCursor(owner, cursor);
    }
    write(pending?.request ?? { kind: 'none', waiting: [...waiting], ...(dryRun ? { effects: planned } : {}) }, values.json === true);
    return;
  }
}
