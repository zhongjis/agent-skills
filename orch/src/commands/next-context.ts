import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addComment, beads, comments } from '../adapters/bd.ts';
import type { BeadId } from '../adapters/bd.ts';
import { CommandError, run, sha256, stateDir, withLocks } from '../adapters/exec.ts';
import { hc, isTerminalId } from '../adapters/hc.ts';
import type { TerminalId } from '../adapters/hc.ts';
import type { AnswerByKind } from '../state/types.ts';
import { argvParts, available, caller, clearIntent, complete, intent, key, kindOf, maybeTerminal, object, pending, refuse, scope, sent, strings, task } from './agent-data.ts';
import type { Task, Terminal } from './agent-data.ts';
import { confirm, stamp } from './agent-launch.ts';
import { type as typeCommand } from './agent.ts';

type Context = { readonly owner: TerminalId; readonly agent: string; readonly bead: BeadId; readonly op: string };
type BoundContext = Context & { readonly generation: number };
type Answer = AnswerByKind['context'];
type Plan = { readonly kind: 'send'; readonly instruction: string; readonly fresh: boolean } | { readonly kind: 'delivered' };
type Before = { readonly address: TerminalId; readonly cwd: string; readonly lines: readonly string[]; readonly percent: number | null };
type Step = { readonly before: Before; readonly term: Terminal };
const hold = (message: string): never => refuse(`unknown-state: ${message}`, 2);
const outbound = (instruction: string, fresh: boolean): Plan => ({ kind: 'send', instruction, fresh });
const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
const ready = (term: Terminal) => term.state === 'live' && ['idle', 'done'].includes(term.status);
const compacting = (lines: readonly string[]) => lines.some((line) => /\bCompacting\b/.test(line));
const percent = (lines: readonly string[]) => {
  const value = lines.flatMap((line) => /(?:^|\s)ctx[: ]+(\d+(?:\.\d+)?)\s*%/i.exec(line)?.[1] ?? []);
  return value.length === 1 ? Number(value[0]) : null;
};
const observed = (before: Before, lines: readonly string[]) => lines.filter((line) => !before.lines.includes(sha256(line)));
const visible = (term: Terminal) => hc(['read', term.address, '--lines', '0']);
const screen = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);

async function bound(ctx: Context, target = ctx.agent): Promise<Terminal> {
  const term = await maybeTerminal(target);
  if (!term || term.name !== ctx.agent || term.labels['orch'] !== ctx.owner) return hold(`context terminal for ${ctx.agent} is missing or changed`);
  return term;
}

async function readTask(ctx: BoundContext): Promise<Task> {
  const current = await task(ctx.bead);
  if (current.assignee !== ctx.agent || current.generation !== ctx.generation) return hold('context bead assignment or generation changed');
  return current;
}

async function saved(file: string): Promise<unknown> {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) return hold('invalid context checkpoint');
    throw error;
  }
}

async function saveOnce(file: string, value: unknown): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(dir, '.write-'));
  try {
    const staged = join(scratch, 'checkpoint');
    await writeFile(staged, JSON.stringify(value), { mode: 0o600 });
    try { await link(staged, file); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

async function beforeCommand(ctx: Context, path: string, signature: string): Promise<Before> {
  let prior = await saved(path);
  if (prior === undefined) {
    const term = await bound(ctx);
    if (!ready(term)) return hold('context command needs an idle live agent');
    const lines = screen(await visible(term));
    if (!lines.length || compacting(lines)) return hold('context command needs a readable, non-compacting screen');
    await saveOnce(path, { signature, address: term.address, cwd: term.cwd, lines: lines.map(sha256), percent: percent(lines) });
    prior = await saved(path);
  }
  if (!object(prior) || prior['signature'] !== signature || !isTerminalId(prior['address']) || typeof prior['cwd'] !== 'string' ||
      !strings(prior['lines']) || !(prior['percent'] === null || typeof prior['percent'] === 'number')) return hold('context checkpoint inputs changed');
  return { address: prior['address'], cwd: prior['cwd'], lines: prior['lines'], percent: prior['percent'] };
}

async function command(ctx: BoundContext, step: { readonly file: string; readonly signature: string; readonly text: string; readonly op: string }): Promise<Step> {
  const before = await beforeCommand(ctx, step.file, step.signature);
  const current = await readTask(ctx);
  const receipt = key(current, 'type', ctx.agent, [step.text, step.op]);
  if (!sent(current, receipt) || current.pendingReceipt === receipt) {
    const term = await bound(ctx);
    if (term.address !== before.address || (!sent(current, receipt) && !ready(term))) return hold('context command target changed or is not idle');
    const [active] = await beads(['list', '--assignee', ctx.agent, '--status', 'in_progress', '--sort', 'updated', '--brief', '--limit', '1', '--json']);
    const launchedFor = argvParts(term.argv).env.find((entry) => entry.startsWith('ORCH_BEAD='))?.slice('ORCH_BEAD='.length);
    if ((active?.id ?? launchedFor) !== ctx.bead) return hold('agent now owns a different active bead');
    // Existing type owns the keypress receipt and refuses an unresolved keypress intent.
    try { await typeCommand([ctx.agent, step.text, '--op', step.op]); }
    catch (error) {
      if (error instanceof CommandError && error.code === 1) return hold(error.message);
      throw error;
    }
    const updated = await readTask(ctx);
    if (!sent(updated, receipt)) return hold('context command has no receipt on this bead and generation');
  }
  return { before, term: await bound(ctx, before.address) };
}

async function freshLines(step: Step): Promise<readonly string[]> {
  if (!ready(step.term)) return hold('waiting for the context transition to become idle');
  const lines = screen(await visible(step.term));
  if (!lines.length || compacting(lines)) return hold('waiting for compaction or a readable context screen');
  return lines;
}

async function confirmReset(step: Step, marker: RegExp): Promise<void> {
  const lines = await freshLines(step);
  const next = percent(lines);
  if (!observed(step.before, lines).some((line) => marker.test(line)) &&
      !(step.before.percent !== null && next !== null && next < step.before.percent)) hold('no evidence of a context transition');
}

function temporaryPath(lines: readonly string[]): string {
  const paths = new Set(lines.flatMap((line) => line.match(/\/(?:[\w.-]+\/)*[\w.-]+/g) ?? [])
    .filter((path) => normalize(path) === path && [tmpdir(), '/tmp', '/private/tmp'].some((root) => path.startsWith(`${root}/`))));
  const [path] = paths;
  return paths.size === 1 && path ? path : hold('Claude did not print a unique fresh handoff document path');
}

async function recordPiInstruction(ctx: Context, target: { readonly task: Task; readonly term: Terminal }, input: { readonly instruction: string; readonly anchor: string; readonly receipt: string }) {
  const { task: current, term } = target;
  const { instruction, anchor, receipt } = input;
  const header = `event=re-instructed receipt=${receipt} agent=${ctx.agent} terminal=${term.address} handoff-id=${anchor}`;
  const signature = sha256(JSON.stringify([instruction, '', true, term.cwd]));
  const text = `${header}\n\nsend-inputs=${signature}\n\n${instruction}`;
  const prior = (await comments(current.id)).find(({ author, text }) => author === `o-${ctx.owner}` && text.startsWith(`event=re-instructed receipt=${receipt} `));
  if (prior && prior.text !== text) return hold('context operation was used with different re-instruction inputs');
  if (!prior) await addComment(current.id, `o-${ctx.owner}`, text);
}

type Relay = { readonly instruction: string; readonly anchor: string };

async function piHandoff(ctx: BoundContext, step: Step, relay: Relay): Promise<Plan> {
  return withLocks(await scope(ctx.owner, step.term.cwd), async (signal) => {
    const current = await readTask(ctx);
    const receipt = key(current, 'send', ctx.agent, [ctx.op]);
    if (sent(current, receipt)) {
      if (current.pendingReceipt === receipt) await clearIntent(current);
      return { kind: 'delivered' };
    }
    if (pending(current, receipt)) return hold('Pi handoff submission has no completion proof');
    const term = await bound(ctx, step.before.address);
    const fresh = observed(step.before, await freshLines({ before: step.before, term }));
    if (!fresh.some((line) => line.includes('Handoff ready. Press Enter to start.')) || !fresh.some((line) => line.includes(relay.anchor))) {
      return hold('Pi handoff has no verified preloaded prompt');
    }
    await available(ctx.owner, ctx.agent);
    await recordPiInstruction(ctx, { task: current, term }, { ...relay, receipt });
    await intent(current, { owner: ctx.owner, receipt }, term);
    try { await hc(['keys', term.address, 'enter']); }
    catch (error) {
      if (error instanceof CommandError) return hold('Pi handoff submission response was lost');
      throw error;
    }
    if (await confirm(term.address, { name: ctx.agent, cwd: term.cwd, kind: 'pi', session: '' }, { signal, previous: term.turn }) !== 'working') {
      return hold('Pi handoff submission did not start a turn');
    }
    await complete(current, receipt);
    await stamp(term.address, 're-instructed');
    return { kind: 'delivered' };
  });
}

const restartOp = (op: string) => `context-restart:${op}`;

async function piRestart(ctx: BoundContext, step: Step, input: Relay): Promise<Plan> {
  const op = restartOp(ctx.op);
  await withLocks(await scope(ctx.owner, step.term.cwd), async () => {
    const current = await readTask(ctx);
    const receipt = key(current, 'send', ctx.agent, [ctx.op]);
    if (current.pendingReceipt && current.pendingReceipt !== key(current, 'start', ctx.agent, [op])) {
      return hold('Pi restart has an unrelated pending operation');
    }
    await recordPiInstruction(ctx, { task: current, term: step.term }, { ...input, receipt });
  });
  // A finished /new terminal is not a fresh session. Start with the bead bootstrap;
  // it points to the re-instruction just recorded, so do not send a second turn.
  const result: unknown = JSON.parse(await run(process.execPath, [cli, 'start', ctx.agent, step.term.cwd, ctx.bead, '--kind', 'pi', '--op', op]));
  if (!object(result) || !isTerminalId(result['address']) || result['address'] === step.before.address) return hold('Pi cold restart has no replacement address');
  const replacement = await bound(ctx, result['address']);
  return withLocks(await scope(ctx.owner, replacement.cwd), async () => {
    const current = await readTask(ctx);
    const receipt = key(current, 'send', ctx.agent, [ctx.op]);
    if (replacement.state !== 'live' || replacement.labels['orch.receipt'] !== key(current, 'start', ctx.agent, [op]) || pending(current, receipt)) {
      return hold('Pi restart has no settled launch receipt');
    }
    if (!sent(current, receipt)) await complete(current, receipt);
    if ((await maybeTerminal(step.before.address))?.state === 'finished') await hc(['rm', step.before.address]);
    return { kind: 'delivered' };
  });
}

export async function executeContext(context: Context, answer: Answer): Promise<Plan> {
  const { action, instruction } = answer;
  if (action === 'keep') return outbound(instruction, false);
  if (await caller() !== context.owner) return hold('context operation does not belong to the caller');
  const current = await task(context.bead);
  if (current.assignee !== context.agent) return hold('context bead assignee changed');
  const ctx = { ...context, generation: current.generation };
  const receipt = key(current, 'send', ctx.agent, [ctx.op]);
  const anchor = sha256(receipt).slice(0, 16);
  const dir = join(stateDir(), sha256(ctx.owner), 'context', sha256(receipt));
  const signature = sha256(JSON.stringify(answer));
  if (sent(current, receipt) && current.pendingReceipt !== receipt) {
    if (action === 'new' && (await comments(ctx.bead)).some(({ author, text }) => author === `o-${ctx.owner}` &&
      text.startsWith(`event=dispatched receipt=${key(current, 'start', ctx.agent, [restartOp(ctx.op)])} `))) {
      const before = await beforeCommand(ctx, join(dir, 'new'), signature);
      await withLocks(await scope(ctx.owner, before.cwd), async () => {
        const old = await maybeTerminal(before.address);
        if (old?.state === 'finished' && old.labels['orch'] === ctx.owner && old.name === ctx.agent) {
          await hc(['rm', old.address]);
        }
      });
    }
    return { kind: 'delivered' };
  }
  const terminal = await bound(ctx);
  const kind = kindOf(terminal);
  if (kind !== 'pi' && kind !== 'claude') return hold(`${action} has no verified context flow for ${kind || 'this agent'}`);
  const typeStep = (stage: string, text: string) => command(ctx, { file: join(dir, stage), signature, text, op: `context:${ctx.op}:${stage}` });
  const newMarker = kind === 'pi' ? /\bNew session started\b/ : /\b(?:Conversation cleared|Claude Code v\d+\.)/;
  switch (action) {
    case 'compact': {
      if (current.pendingReceipt === receipt) return outbound(instruction, false);
      await confirmReset(await typeStep('compact', '/compact'), /\b(?:Compacted|Conversation compacted)\b/);
      return outbound(instruction, false);
    }
    case 'new': {
      if (current.pendingReceipt === receipt) return outbound(instruction, true);
      const step = await typeStep('new', '/new');
      if (kind === 'pi' && step.term.state === 'finished') return piRestart(ctx, step, { instruction, anchor });
      await confirmReset(step, newMarker);
      return outbound(instruction, true);
    }
    case 'handoff': {
      if (kind === 'pi') {
        const request = `Run bd prime and bd show ${ctx.bead}. Read bd comments ${ctx.bead} and follow the re-instruction with handoff-id=${anchor}.`;
        return piHandoff(ctx, await typeStep('handoff', `/handoff ${request} ulw`), { instruction, anchor });
      }
      const pathFile = join(dir, 'document');
      let document = await saved(pathFile);
      if (document === undefined) {
        const step = await typeStep('handoff', `/handoff Summarize work on bead ${ctx.bead}`);
        const path = temporaryPath(observed(step.before, await freshLines(step)));
        await saveOnce(pathFile, { signature, path });
        document = await saved(pathFile);
      }
      if (!object(document) || document['signature'] !== signature || typeof document['path'] !== 'string') {
        return hold('Claude handoff document checkpoint inputs changed');
      }
      if (current.pendingReceipt !== receipt) await confirmReset(await typeStep('new', '/new'), newMarker);
      return outbound(`Read the handoff document at ${document['path']}, then continue with this instruction:\n\n${instruction}`, true);
    }
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}
