import { plannedReviews } from './findings.ts';
import { buildCommand, buildRouteMap } from '@stricli/core';
import timers from 'node:timers/promises';
import { comments, type BeadId } from './bd.ts';
import { type TerminalFact, effectiveStatus, maybeTerminal, namedAgent } from './activity.ts';
import { bindingOf, identity, isConversation, hostTerminal } from './conversation.ts';
import { assignedTask, landingWorker, type LandingWorker } from './records.ts';
import { handOff } from './reviewer.ts';
import { callerTerminal } from './hc.ts';
import { assignedAgent, slot } from './launch.ts';
import { byCommentCreation, parseEvent, reportKinds, unreadReports } from './events.ts';
import { CommandError, run, setExitCode, usage, withCommandTimeout } from './exec.ts';
import { stringFlag, usageLine } from './flags.ts';
import type { TerminalId } from './hc.ts';
import { deliveries, lockWaiter, problem } from './notifications.ts';
import { agentFact, bounded, follow, observeBeads, observeTerminals } from './watch.ts';

type Pending = { key: string; pointer: string; error?: TerminalFact };

async function items(owner: TerminalId, signal: AbortSignal, inbox: Map<BeadId, number>) {
  const rows = await observeBeads([], { session: owner, caller: owner, inbox, after: new Set(), signal });
  const assigned = rows.filter(row => row.history !== undefined).filter(row => assignedAgent.test(row.assignee));
  const reports = assigned.flatMap(row => row.reports.map(report => ({ row, report })))
    .sort((a, b) => byCommentCreation(a.report.comment, b.report.comment));
  const pending: Pending[] = reports.map(({ row, report }) => {
    const kind = reportKinds.find(k => k === report.kind) ?? 'unknown';
    return { key: `report:${row.fact.id}:${report.id}`,
      pointer: `task=${row.fact.id} agent=${row.assignee} report=${encodeURIComponent(report.id)} kind=${kind}` };
  });
  const open = assigned.filter(row => row.fact.status !== 'closed');
  if (open.length) {
    const observations = await observeTerminals(owner, [], signal);
    for (const row of open) {
      if (row.notice) pending.push({ key: row.notice.key,
        pointer: 'task=' + row.fact.id + ' agent=' + row.assignee + ' report=- kind=' + row.notice.reason });
      const fact = agentFact(observations, row.assignee);
      if (fact === null) continue;
      const issue = await problem(row.history, row.owner, { task: row.task, agent: row.assignee, fact, updated: row.updated });
      if (!issue) continue;
      const pointer = `task=${row.fact.id} agent=${row.assignee} report=- kind=${issue.reason}`;
      if (issue.reason === 'terminal_error' && fact) {
        const count = deliveries(owner).errorCount(issue.key, fact.status + fact.fingerprint);
        pending.push({ key: issue.key, pointer: count ? pointer + ' count=' + count : pointer, error: fact });
      } else pending.push({ key: `${row.fact.id}:${issue.key}`, pointer });
    }
  }
  return { pending, work: pending.length > 0 || rows.some(row => row.fact.status !== 'closed') || !!(await bindingOf(owner))?.settings };
}

async function workerItems(worker: LandingWorker, idle: boolean) {
  const task = await assignedTask(worker);
  if (!task.metadata['review_plan']) throw new CommandError('inbox requires a planned task', 1, '', { error: 'role_denied' });
  const pending: Pending[] = [];
  if (!idle) return { pending, work: true };
  const reviews = await plannedReviews(task);
  const batch = await handOff(worker, task, reviews);
  const results = await Promise.all(reviews.map(async r => {
    const history = (await comments(r.id)).toSorted(byCommentCreation);
    const reports = unreadReports(history, r.assignee, { worker: worker.actor });
    const reported = history.some(c => c.author === r.assignee && parseEvent(c)?.name === 'report');
    return { r, reports, reported };
  }));
  const unread = results.flatMap(({ r, reports }) => reports.map(report => ({ r, report })))
    .sort((a,b) => byCommentCreation(a.report.comment,b.report.comment));
  if (batch) {
    const current = results.filter(({ r }) => r.metadata['review_request'] === batch.request);
    if (!current.some(({ reports }) => reports.some(report => report.kind !== 'done'))
      && batch.names.some(name => !current.some(({ r, reported }) => r.metadata['review_scope'] === name && reported))) {
      return { pending, work: true };
    }
  }
  if (unread.length) {
    try { await slot(worker.owner); }
    catch (error) {
      if (error instanceof CommandError && error.info.error === 'no_slot') return { pending, work: true };
      throw error;
    }
    for (const { r, report } of unread) {
      const term = await namedAgent(r.assignee, worker.owner);
      if (term?.state === 'live' && !['idle', 'done'].includes((await effectiveStatus(term)).status)) continue;
      const kind = reportKinds.find(k => k === report.kind) ?? 'unknown';
      pending.push({ key: `report:${r.id}:${report.id}`, pointer: `task=${r.id} agent=${r.assignee} report=${encodeURIComponent(report.id)} kind=${kind}` });
    }
  }
  return { pending, work: true };
}

function running(pid: number | undefined) {
  if (!pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

async function wait(deliver: string | undefined, deadline: AbortSignal) {
  if (deliver !== undefined && !deliver.trim()) usage('--deliver needs an executable');
  const terminal = hostTerminal();
  const conversation = identity();
  const raw = process.env['ORCH_INBOX_PID'];
  const pid = raw === undefined ? undefined : Number(raw);
  if (pid !== undefined && (!Number.isSafeInteger(pid) || pid < 1)) usage('ORCH_INBOX_PID needs a positive process ID');
  const timeout = Number(process.env['ORCH_INBOX_TIMEOUT_MS'] ?? 30_000);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000) usage('ORCH_INBOX_TIMEOUT_MS must be 1 through 30000');
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, deadline]);
  return withCommandTimeout(timeout, signal, () => listen(deliver, terminal, conversation, pid, controller, signal));
}

async function listen(deliver: string | undefined, terminal: TerminalId, conversation: ReturnType<typeof identity>,
  pid: number | undefined, controller: AbortController, signal: AbortSignal) {
  let owner: TerminalId | undefined;
  let lock: ReturnType<typeof lockWaiter>;
  let wake = new AbortController();
  let stream: Promise<void> | undefined;
  const closed = new Map<BeadId, number>();
  const ended = new Error('harness ended');
  const failures = new Map<string, string>();
  const retry = async (source: string, error: unknown, previous: number) => {
    if (signal.aborted || !(error instanceof CommandError || error instanceof SyntaxError || (error instanceof Error && error.name === 'TimeoutError'))
        || (error instanceof CommandError && error.info.error === 'role_denied')) throw error;
    lock?.failed(true);
    if (![...failures.values()].includes(error.message)) console.error('inbox: ' + error.message);
    failures.set(source, error.message);
    const delay = Math.min(60_000, previous * 2 || 1000);
    await timers.setTimeout(delay, undefined, { signal });
    return delay;
  };
  const recovered = (source: string) => {
    if (failures.delete(source) && !failures.size) lock?.failed(false);
  };
  const checkHost = async () => {
    const host = await maybeTerminal(terminal, { signal });
    if (!host || host.state !== 'live' || (host.labels['orch-owner'] && host.labels['orch-owner'] !== conversation)) throw ended;
    if (Object.hasOwn(host.labels, 'orch') && !host.name.startsWith('w-')) throw new CommandError('inbox requires a lead or worker', 1, '', { error: 'role_denied' });
    return host;
  };
  const monitor = async () => {
    let delay = 0;
    while (true) {
      await timers.setTimeout(2000, undefined, { signal });
      if (!running(pid)) throw ended;
      if (owner && isConversation(owner) && (await bindingOf(owner))?.terminal !== terminal) throw ended;
      try {
        await checkHost();
        recovered('monitor');
        delay = 0;
      } catch (error) { delay = await retry('monitor', error, delay); }
    }
  };
  const subscribe = async () => {
    let delay = 0;
    while (!signal.aborted) {
      try {
        await follow(['--terminal', terminal], () => {
          recovered('events');
          delay = 0;
          wake.abort();
          wake = new AbortController();
        }, signal);
      } catch (error) { delay = await retry('events', error, delay); }
    }
  };
  const lifecycle = monitor().catch(error => controller.abort(error));
  try {
    let backoff = 0;
    while (running(pid)) {
      const binding = conversation && await bindingOf(conversation);
      if (binding && binding.terminal !== terminal) return;
      const recipient = binding && conversation ? conversation : terminal;
      if (recipient !== owner) {
        if (owner && isConversation(owner)) return;
        lock?.release();
        closed.clear();
        owner = recipient;
        lock = lockWaiter(owner);
        for (let attempt = 0; !lock && attempt < 10; attempt++) {
          await timers.setTimeout(250, undefined, { signal });
          lock = lockWaiter(owner);
        }
      }
      if (!lock) { setExitCode(5); return; }
      const event = wake.signal;
      try {
        const host = await checkHost();
        if (host.labels['orch-owner'] && !binding) return;
        const worker = host.labels['orch'] ? landingWorker(await callerTerminal(terminal)) : undefined;
        const { pending, work } = worker ? await workerItems(worker, ['idle', 'done'].includes((await effectiveStatus(host)).status))
          : await items(owner, signal, closed);
        const times = deliveries(owner);
        times.prune(new Set(pending.map(item => item.key)), !!worker);
        if (!deliver && !work) { setExitCode(4); return; }
        let deliveryFailure: unknown;
        let idle: boolean | undefined;
        for (const item of pending) {
          const { key, pointer } = item;
          if (!times.due(key)) continue;
          if (item.error || !times.due(key, false)) {
            idle ??= ['idle', 'done'].includes((await effectiveStatus(await checkHost())).status);
            if (!idle) continue;
          }
          if (item.error) {
            const current = await maybeTerminal(item.error.address, { signal });
            if (!current || current.state !== 'live' || current.createdMs !== item.error.created_ms
              || current.name !== item.error.name || current.labels['orch'] !== owner
              || !['blocked', 'error'].includes(current.status)) continue;
          }
          if (!running(pid) || (isConversation(owner) && (await bindingOf(owner))?.terminal !== terminal)) return;
          if (!deliver) {
            await new Promise<void>((resolve, reject) => process.stdout.write(pointer + '\n', err => err ? reject(err) : resolve()));
            times.record(key);
            return;
          }
          try {
            await run(deliver, [pointer], { signal });
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
            lock.failed(true);
            deliveryFailure ??= error;
            continue;
          }
          times.record(key);
          idle = false; // The callback may have woken the lead. Still deliver new items.
        }
        recovered('events');
        if (deliveryFailure) throw deliveryFailure;
        recovered('poll');
        backoff = 0;
      } catch (error) {
        backoff = await retry('poll', error, backoff);
        continue;
      }
      stream ??= subscribe().catch(error => controller.abort(error));
      await timers.setTimeout(2500, undefined, { signal });
      if (!event.aborted) await timers.setTimeout(2500, undefined, { signal: AbortSignal.any([signal, event]) }).catch(error => {
        if (!event.aborted) throw error;
      });
    }
  } catch (error) {
    if (signal.reason === ended || error === ended) return;
    if (error instanceof CommandError && error.info.error === 'failed') {
      throw new CommandError(error.message, 1, '', error.info);
    }
    throw signal.reason ?? error;
  } finally {
    controller.abort();
    lock?.release();
    await Promise.all([stream, lifecycle]);
  }
}

export const inbox = buildRouteMap({
  docs: { brief: 'Receive reports and terminal problems.' },
  routes: {
    wait: buildCommand({
      func: ({ deliver }: { readonly deliver?: string }) => bounded(undefined, new CommandError('inbox interrupted', 1, '', { error: 'watch_interrupted' }), signal => wait(deliver, signal)),
      parameters: { flags: { deliver: stringFlag('Pass each pointer to this executable.', 'command') } },
      docs: { brief: 'Wait for a pointer or keep delivering pointers.', ...usageLine('[--deliver <command>]') },
    }),
  },
});
