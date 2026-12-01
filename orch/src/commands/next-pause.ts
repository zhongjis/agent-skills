import { setTimeout as delay } from 'node:timers/promises';
import { CommandError } from '../adapters/exec.ts';
import { hc, isTerminalId } from '../adapters/hc.ts';
import { maybeTerminal, str } from './agent-data.ts';
import { forGeneration, generation, orchestrator, prerequisites } from './next-data.ts';
import { currentTask, inSession, record } from './next-record.ts';
import type { Execution } from './next-effects.ts';
import type { PausedTurn } from './agent.ts';

export async function reconcilePause(execution: Execution): Promise<{ readonly kind: 'unchanged' | 'paused' } | { readonly kind: 'resume'; readonly op: string; readonly binding: PausedTurn }> {
  const { session, task, projection } = execution;
  const pending = projection.inheritedHold;
  const latestPause = (events: Execution['task']['events']) => events.findLast((event) => orchestrator(event) && event.name === 'note' && event.fields.get('phase') === 'release-paused');
  const currentEvents = forGeneration(task.events, generation(task.bead));
  const pause = latestPause(currentEvents);
  if (!pending && !pause) return { kind: 'unchanged' };
  return inSession(session, async () => {
    const current = await currentTask(session, task);
    const dependencies = await prerequisites(current.bead);
    const blocker = dependencies.find(({ held }) => held);
    const events = forGeneration(current.events, generation(current.bead));
    if (!blocker) {
      const recorded = latestPause(events);
      if (!recorded || current.bead.metadata['blocked_reason'] || current.bead.metadata['orch_shared_release']) return { kind: 'unchanged' };
      const op = `release-resume:${recorded.comment.id}`;
      if (events.some((event) => orchestrator(event) && event.fields.get('release-resumed') === op)) return { kind: 'unchanged' };
      const terminal = recorded.fields.get('terminal'), turn = Number(recorded.fields.get('turn'));
      if (!isTerminalId(terminal) || !Number.isSafeInteger(turn) || turn < 0) throw new CommandError(`invalid pause binding on ${current.bead.id}`, 2);
      return { kind: 'resume', op, binding: { terminal, turn } };
    }
    const worker = current.bead.assignee;
    if (current.bead.status !== 'in_progress' || !/^w-/.test(worker)) return { kind: 'unchanged' };
    const terminal = await maybeTerminal(worker);
    if (!terminal || terminal.state !== 'live') return { kind: 'unchanged' };
    const worktree = str(current.bead.metadata['worktree']);
    if (terminal.name !== worker || terminal.labels['orch'] !== session.owner || !worktree || worktree !== terminal.cwd) {
      throw new CommandError(`cannot bind running dependent ${current.bead.id} to its worker`, 2);
    }
    const fields = { blocker: blocker.id, terminal: terminal.address, turn: String(terminal.turn) };
    const matches = (event: (typeof events)[number], phase: string) => orchestrator(event) && event.name === 'note' && event.fields.get('phase') === phase &&
      Object.entries(fields).every(([key, value]) => event.fields.get(key) === value);
    const intent = events.some((event) => matches(event, 'release-pausing'));
    if (events.some((event) => matches(event, 'release-paused'))) return { kind: 'unchanged' };
    if (terminal.status === 'working') {
      if (intent) throw new CommandError(`ambiguous release pause for ${current.bead.id}; inspect ${terminal.address}`, 2);
      await record(session, current, { name: 'note', fields: { ...fields, phase: 'release-pausing' } });
      await hc(['interrupt', terminal.address]);
      for (let attempt = 0; attempt < 10; attempt++) {
        const observed = await maybeTerminal(terminal.address);
        if (!observed || observed.state !== 'live' || observed.turn !== terminal.turn) throw new CommandError(`worker changed while pausing ${current.bead.id}`, 2);
        if (observed.status === 'idle' || observed.status === 'done') break;
        if (attempt === 9) throw new CommandError(`worker did not settle after pausing ${current.bead.id}`, 2);
        await delay(500);
      }
    } else if (!intent || (terminal.status !== 'idle' && terminal.status !== 'done')) return { kind: 'unchanged' };
    await record(session, current, { name: 'note', fields: { ...fields, phase: 'release-paused' } });
    return { kind: 'paused' };
  });
}
