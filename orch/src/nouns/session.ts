import { activeEpics, children, comments, isBeadId } from '../adapters/bd.ts';
import { hc, isTerminalId } from '../adapters/hc.ts';
import { object, field } from '../commands/intake-data.ts';
import { CommandError } from '../adapters/exec.ts';
import { effectiveStatus } from '../commands/agent-data.ts';
import { parseEvent } from '../commands/event-parser.ts';
import { byCommentCreation } from '../commands/session-view.ts';
import { init, off, doctor } from '../commands/session.ts';
import { status, context } from '../commands/session-view.ts';
import { watch } from '../commands/watch.ts';
import { readInput, inline, requireOrchestrator, usage } from './common.ts';

export async function session(args: readonly string[]): Promise<void> {
  const [verb, ...rest] = args;
  if (verb === 'init') {
    await requireOrchestrator();
    const mode = rest.indexOf('--mode');
    const file = rest.indexOf('--mode-file');
    if (mode >= 0 && file >= 0) usage('give --mode or --mode-file, not both');
    if (file >= 0) {
      const path = rest[file + 1];
      if (!path) usage('--mode-file requires a path');
      return init([...rest.slice(0, file), '--mode', await readInput(path), ...rest.slice(file + 2)]);
    }
    if (mode < 0 || rest[mode + 1] === undefined) usage('orch session init <slug> --mode <flags>');
    inline('mode', rest[mode + 1] ?? '');
    return init(rest);
  }
  if (verb === 'off') { await requireOrchestrator(); return off(rest); }
  if (verb === 'doctor') return doctor(rest);
  if (verb === 'status') {
    await status(rest);
    if (rest.includes('--summary') || rest.includes('--ready')) return;
    const selected = rest.find((arg) => !arg.startsWith('-')) ?? process.env['ORCH_EPIC'];
    const caller = process.env['HC_TERMINAL_ID'];
    const epics = rest.includes('--all-sessions') ? await activeEpics()
      : isBeadId(selected) ? [{ id: selected }] : await activeEpics(isTerminalId(caller) ? caller : undefined);
    const attention: string[] = [];
    for (const epic of epics) {
      const tasks = await children(epic.id);
      for (const task of [...tasks, ...(await Promise.all(tasks.map((row) => children(row.id)))).flat()]) {
        if (task.status === 'closed') continue;
        const history = (await comments(task.id)).toSorted(byCommentCreation);
        const events = history.map(parseEvent).filter((event) => event !== undefined);
        const last = events.at(-1);
        const dispatch = events.findLast((event) => event.name === 'dispatched');
        const address = dispatch?.fields.get('terminal');
        if (rest.includes('--live') && address && !events.some((event) => event.name === 'report')) {
          try {
            const snapshot: unknown = JSON.parse(await hc(['get', address, '--json']));
            if (object(snapshot)) {
              const state = object(snapshot['status']) ? field(snapshot['status'], 'state') : field(snapshot, 'status');
              const live = field(snapshot, 'state');
              const labels = object(snapshot['labels']) ? snapshot['labels'] : undefined;
              if (state === 'idle' || state === 'done') {
                const eff = live === 'live' && isTerminalId(address)
                  ? await effectiveStatus({ address, state: live, status: state, ...(labels ? { labels } : {}) })
                  : { status: state, bg: 0 };
                if (eff.status === 'idle' || eff.status === 'done') attention.push(`${task.id}: agent idle with no report`);
              }
            }
          } catch (error) {
            if (!(error instanceof CommandError)) throw error;
            attention.push(`${task.id}: agent unavailable with no report`);
          }
        }
        const merged = events.findLastIndex((event) => event.name === 'merged');
        const settled = events.findLastIndex((event) => event.name === 'settled');
        if (merged > settled) attention.push(`${task.id}: merged but unsettled`);
        if (last?.name === 'report') attention.push(`${task.id}: report waiting`);
        if (task.blockedReason === 'needs-user') attention.push(`${task.id}: open question`);
        else if (task.status === 'blocked' || task.blockedReason) attention.push(`${task.id}: blocked`);
        if (last?.fields.get('result') === 'uncertain' || dispatch && dispatch.fields.get('result') !== 'working') attention.push(`${task.id}: uncertain effect`);
      }
    }
    if (attention.length) console.log(`\nNeeds attention:\n${attention.map((line) => `- ${line}`).join('\n')}`);
    return;
  }
  if (verb === 'context') return context(rest);
  if (verb === 'watch') return watch(rest);
  usage('orch session init|off|status|watch|context|doctor');
}
