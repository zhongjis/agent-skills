import type { TerminalFact, TerminalObservation } from './activity.ts';
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { comments, field, metadataField, object, ownsReceipt, readBeads, type Bead } from './bd.ts';
import { CommandError, sha256, stateDir, withCommandTimeout } from './exec.ts';
import { flockNonBlocking } from './lock.ts';
import { byCommentCreation, parseEvent, taskPullRequests, unreadReports, wakesLead } from './events.ts';
import { watchingPr } from './gh-pr.ts';
import { publicationPr } from './publication.ts';
import { finishLine } from './delivery.ts';
import type { BeadComment } from './bd.ts';
import type { TerminalId } from './hc.ts';

const reminder = 15 * 60_000;

function base(owner: TerminalId) {
  const directory = join(stateDir(), 'inbox');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return join(directory, sha256(owner));
}

export function lockWaiter(owner: TerminalId) {
  const fd = openSync(base(owner) + '.lock', 'a', 0o600);
  const result = flockNonBlocking(fd);
  if (result === 'acquired') {
    ftruncateSync(fd, 0);
    return {
      release: () => closeSync(fd),
      // Keep the kernel lock during backoff, but mark the listener unavailable.
      failed: (failed: boolean) => ftruncateSync(fd, failed ? 1 : 0),
    };
  }
  closeSync(fd);
  if (result !== 'held') throw new Error(`inbox lock failed (errno ${result})`);
}

export function listener(owner: TerminalId) {
  const lock = lockWaiter(owner);
  lock?.release();
  if (!lock) return statSync(base(owner) + '.lock').size === 0 ? 'active' : 'failed';
  return process.env['ORCH_INBOX_VERIFIED'] === '1' ? 'between waits or stopped' : 'absent';
}

export function resetDeliveries(owner: TerminalId) {
  deliveries(owner).replay();
}

function readTimes(path: string) {
  const times = new Map<string, number>();
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    for (const [key, value] of Object.entries(object(raw) ? raw : {})) {
      if (typeof value === 'number') times.set(key, value);
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  return times;
}

// When hc lacks status_ms, share the first observed idle instant for this terminal turn.
export function idleObservations(owner: TerminalId, observations: readonly TerminalObservation[]) {
  const path = base(owner) + '.idle';
  const previous = readTimes(path);
  const current = new Map<string, number>();
  const result = observations.map(row => {
    const { fact } = row;
    if (!fact?.settled || fact.harness === 'pi' || fact.statusMs) return row;
    const key = [fact.address, fact.created_ms, fact.turn].join(':');
    const statusMs = previous.get(key) ?? Date.now();
    current.set(key, statusMs);
    return { ...row, fact: { ...fact, statusMs } };
  });
  if (previous.size !== current.size || [...current.keys()].some(key => !previous.has(key))) {
    writeFileSync(path, JSON.stringify(Object.fromEntries(current)), { mode: 0o600 });
  }
  return result;
}

const prInterval = 60_000;
const prStates = ['OPEN', 'CLOSED', 'MERGED', 'UNREADABLE', 'READING'] as const;
type PrState = typeof prStates[number];

export function deliveries(owner: TerminalId) {
  const path = base(owner) + '.json';
  // Keep the inode stable. Hold the delivery lock only for local reads and writes,
  // never while calling a tool.
  const access = <T>(action: (times: Map<string, number>, save: () => void) => T) => {
    const fd = openSync(path, 'a', 0o600);
    try {
      let result = flockNonBlocking(fd);
      for (let attempt = 0; result === 'held' && attempt < 250; attempt++) {
        Bun.sleepSync(1);
        result = flockNonBlocking(fd);
      }
      if (result !== 'acquired') throw new Error(`delivery lock failed (${result})`);
      const times = readTimes(path);
      return action(times, () => writeFileSync(path, JSON.stringify(Object.fromEntries(times)), { mode: 0o600 }));
    } finally { closeSync(fd); }
  };
  const due = (last: number | undefined, idle: boolean) => last === undefined || (idle && Date.now() - last >= reminder);
  return {
    replay: () => access((times, save) => {
      for (const key of times.keys()) if (key.startsWith('report:')) times.delete(key);
      save();
    }),
    recover: (facts: readonly TerminalFact[]) => access((times, save) => {
      const before = times.size;
      for (const fact of facts) {
        if (!['working', 'idle', 'done'].includes(fact.status)) continue;
        const key = errorKey(fact);
        times.delete(key);
        for (const k of times.keys()) if (k.startsWith(`pending:${key}:`)) times.delete(k);
      }
      if (times.size !== before) save();
    }),
    errorCount: (key: string, snapshot: string) => access((times, save) => {
      if (times.has(key)) return;
      const prefix = `pending:${key}:`;
      const previous = [...times.keys()].find(k => k.startsWith(prefix));
      const count = previous ? times.get(previous) ?? 0 : 0;
      if (previous === prefix + snapshot) return count;
      if (previous) times.delete(previous);
      times.set(prefix + snapshot, count + 1);
      save();
      return count + 1;
    }),
    prune: (pending: Set<string>, worker = false) => access((times, save) => {
      const before = times.size;
      const now = Date.now();
      for (const [key, time] of times) {
        if (key.startsWith('pending:')) {
          if (!pending.has(key.slice('pending:'.length, key.lastIndexOf(':')))) times.delete(key);
          continue;
        }
        const lifetime = key.startsWith('pr-read:') ? prInterval : worker || /^(error|notice):/.test(key) ? reminder : 0;
        if (!pending.has(key) && now - time >= lifetime) times.delete(key);
      }
      if (times.size < before) save();
    }),
    due: (key: string, idle = true) => access(times => due(times.get(key), idle && !key.startsWith('error:'))),
    record: (key: string) => access((times, save) => {
      times.set(key, Date.now());
      save();
    }),
    takeNotice: (key: string) => access((times, save) => {
      if (!due(times.get(key), true)) return false;
      times.set(key, Date.now());
      save();
      return true;
    }),
    async readPr(url: string, read: () => Promise<Exclude<PrState, 'READING'>>): Promise<PrState> {
      const key = `pr-read:${sha256(url.toLowerCase())}:`;
      const started = Date.now();
      const cached = access((times, save) => {
        for (const state of prStates) {
          const last = times.get(key + state);
          if (last !== undefined && started - last < prInterval) return state;
        }
        for (const state of prStates) times.delete(key + state);
        times.set(key + 'READING', started);
        save();
      });
      if (cached) return cached;
      const state = await read();
      access((times, save) => {
        if (times.get(key + 'READING') !== started) return;
        times.delete(key + 'READING');
        times.set(key + state, started);
        save();
      });
      return state;
    },
  };
}

function errorKey(fact: TerminalFact) {
  return `error:${fact.address}:${fact.created_ms}`;
}

export function terminalError(fact: TerminalFact) {
  if (fact.status === 'blocked' || fact.status === 'error') {
    return errorKey(fact);
  }
}

const launchGrace = 90_000;

export async function prNotice(task: Bead, comments: readonly BeadComment[], options: { readonly owner: TerminalId; readonly signal?: AbortSignal }) {
  if (!task.metadata['review_plan'] || task.status === 'closed' || (finishLine(task, false) !== 'pr-ready' && !(task.metadata['mode_words'] && task.metadata['mode'] !== 'manual'))) return;
  const events = comments.flatMap(comment => {
    const e = parseEvent(comment);
    return e ? [{ ...e, comment }] : [];
  });
  const last = events.findLast(e => e.name === 're-instructed' || e.name === 'dispatched' || e.name === 'report' && e.comment.author === task.assignee);
  if (last?.fields.get('kind') !== 'done') return;
  const notice = (reason: 'pr_unreadable' | 'pr_closed' | 'pr_merged') => ({ reason, key: `notice:${task.id}:${last.comment.id}:${reason}` });
  const { owner, signal } = options;
  try {
    const { urls } = taskPullRequests(task, events);
    if (!urls.length) return;
    const times = deliveries(owner);
    const states = await Promise.all(urls.map(url => times.readPr(url, async () => {
      try {
        const { state } = await withCommandTimeout(5_000, signal ?? new AbortController().signal,
          () => publicationPr(field(task.metadata, 'repo'), url));
        return state === 'OPEN' ? 'OPEN' as const : state === 'CLOSED' ? 'CLOSED' as const : 'MERGED' as const;
      } catch (error) {
        signal?.throwIfAborted();
        if ((error instanceof CommandError && error.code === 3) || (error instanceof Error && error.name === 'TimeoutError')) return 'UNREADABLE' as const;
        throw error;
      }
    })));
    if (states.includes('UNREADABLE')) return notice('pr_unreadable');
    if (states.includes('CLOSED')) return notice('pr_closed');
    if (states.every(state => state === 'MERGED')) return notice('pr_merged');
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof CommandError && ['invalid_pr_metadata', 'invalid_pr_url'].includes(error.info.error ?? ''))) {
      return notice('pr_unreadable');
    }
    throw error;
  }
}

export async function problem(events: readonly BeadComment[], owner: Bead | TerminalId, assignment: { task: Bead; agent: string; fact: TerminalFact | undefined; updated: string }) {
  const { agent, fact, updated } = assignment;
  const error = fact && terminalError(fact);
  if (error) return { reason: 'terminal_error', key: error } as const;
  const instruction = events.findLastIndex(comment => {
    const event = parseEvent(comment);
    return event && ownsReceipt(owner, comment.author) && (event.name === 'review-plan-amended'
      || (event.name === 'dispatched' || event.name === 're-instructed') && event.fields.get('agent') === agent);
  });
  const recent = events.slice(instruction + 1).filter(c => c.author === agent);
  const task = assignment.task;
  const request = task.metadata['review_plan'] && fact?.settled
    ? recent.findLast(c => parseEvent(c)?.name === 'review-request') : undefined;
  if (recent.slice(request ? recent.indexOf(request) : 0).some(c => {
    const event = parseEvent(c);
    return event?.name === 'report' && (!!task.metadata['review_request'] || wakesLead(task, event.fields.get('kind')));
  })) return;
  if (task.metadata['review_plan'] && fact?.settled) {
    if (request) {
      if (Date.now() - Date.parse(request.created_at) < launchGrace) return;
      const reviews = await readBeads(['list', '--all', '--limit', '0', ...metadataField('review_task', task.id)]);
      const batch = reviews.filter(r => r.metadata['review_request'] === request.id);
      const key = 'review:' + request.id;
      if (!batch.length) return listener(fact.address) === 'active'
        ? { reason: 'review_not_launched', key } as const : { reason: 'review_no_waiter', key } as const;
      const states = await Promise.all(batch.map(async review => {
        const history = (await comments(review.id)).toSorted(byCommentCreation);
        const [report] = unreadReports(history, review.assignee, { worker: agent });
        const active = review.status !== 'closed' && !history.some(c => c.author === review.assignee && parseEvent(c)?.name === 'report');
        return { review, report, active };
      }));
      if (states.some(s => s.active)) return;
      const scopes = parseEvent(request)?.fields.get('scopes')?.split(',');
      if (scopes?.some(name => !batch.some(r => r.metadata['review_scope'] === name))) {
        return { reason: 'review_not_launched', key } as const;
      }
      for (const { review, report } of states) {
        if (!report) continue;
        if (Date.now() - Date.parse(report.comment.created_at) < launchGrace) return;
        if (deliveries(fact.address).due('report:' + review.id + ':' + report.id, false)) {
          return { reason: 'review_not_delivered', key: key + ':' + report.id } as const;
        }
      }
    }
    for (const c of recent) {
      const event = parseEvent(c);
      const pr = event?.fields.get('pr');
      if (event?.name === 'report' && pr && await watchingPr(pr)) return;
    }
  }
  const since = Math.max(Date.parse(events[instruction]?.created_at ?? updated) || 0, fact?.statusMs ?? 0);
  const elapsed = Date.now() - since;
  if (elapsed < launchGrace) return;
  const key = `${agent}:${events[instruction]?.id ?? ''}`;
  if (!fact || fact.state !== 'live') return { reason: 'agent_gone_no_report', key: `gone:${key}` } as const;
  if (!fact.settled) return;
  const idle = `idle:${key}:${fact.turn}`;
  if (fact.harness === 'pi') return { reason: 'agent_idle_no_report', key: idle } as const;
  if (fact.statusMs && elapsed >= reminder) return { reason: 'agent_may_have_stopped', key: idle } as const;
}
