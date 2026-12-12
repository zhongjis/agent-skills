import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { normalize } from 'node:path';
import timers from 'node:timers/promises';
import { buildCommand, buildRouteMap } from '@stricli/core';
import type { BaseArgs, BaseFlags, CommandBuilderArguments, CommandContext } from '@stricli/core';
import { activeEpics, comments, show } from './bd.ts';
import { models } from './models.ts';
import { hasReport } from './events.ts';
import { CommandError, executable, hostTerminal, withLocks, readInput, requireOrchestrator, uncertain, usage } from './exec.ts';
import { emit, jsonFlag, requiredFlag, stringFlag } from './flags.ts';
import { callerTerminal, hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, kindOf, maybeTerminal, snapshot, str } from './activity.ts';
import { agentName, beadId, bootstrap, confirm, currentBead, designSkills, effectiveStatus, encode, envOf, familyOf, launch, launchGuards, owned, pointer, record, refused, refuseMissingProgram, relaunch, resumeOf, slot, stamp, typeCommand } from './launch.ts';
import type { Launch, Terminal } from './launch.ts';

// orch agent <name> info|read|steer|compact|new|interrupt|stop|revive (docs/specs/orch-v3-simplification.md).

type SteerFlags = { readonly file: string; readonly newContext: boolean; readonly ack?: string };

/** Read-only verbs: any caller with hc; an orchestrator sees only its own agents. */
async function readable(target: string, prefixes: RegExp): Promise<Terminal> {
  if (target === 'self') refused('self is only accepted by agent info', { error: 'self_requires_info' });
  if (!executable('hc')) refused('hc not found on PATH', { error: 'hc_missing' });
  const term = await maybeTerminal(target) ?? refused(`agent ${target}: no such terminal`, { error: 'terminal_not_found' });
  if (!prefixes.test(term.name) || !term.labels['orch']) refused(`${target} is not an orchestrated agent`, { error: 'not_orchestrated_agent' });
  const caller = process.env['HC_TERMINAL_ID'];
  if (isTerminalId(caller) && !(await callerTerminal(caller)).isWorker && term.labels['orch'] !== caller) refused(`agent ${target} belongs to ${term.labels['orch']}`, { error: 'agent_owner_mismatch' });
  return term;
}

async function info({ json }: { readonly json: boolean }, target: string): Promise<void> {
  const self = target === 'self';
  const term = self ? await snapshot(hostTerminal()) : await readable(target, /^[wrc]-/);
  const { status, bg } = await effectiveStatus(term);
  const common = {
    name: term.name, address: term.address, kind: kindOf(term) || 'unknown',
    family: await familyOf(term) ?? 'unknown', state: term.state, status: status || 'unknown',
  };
  const facts = self ? { ...common, model: str(term.labels['model']) } : {
    ...common, ...bg > 0 ? { bg } : {}, turn: term.turn,
    bead: term.name.startsWith('c-') ? '' : await currentBead(term.name, envOf(term, 'ORCH_BEAD')) ?? '', worktree: term.cwd,
  };
  if (json) console.log(JSON.stringify(facts));
  else console.log(Object.entries(facts).map(([key, value]) => `${key}=${encode(String(value))}`).join(' '));
}

async function read({ lines }: { readonly lines: string }, target: string): Promise<void> {
  if (!/^[1-9]\d*$/.test(lines)) usage('--lines takes a positive number');
  const term = await readable(target, /^[wrc]-/);
  process.stdout.write(await hc(['read', term.address, '--lines', String(Math.min(Number(lines), 500))]));
}

const live = (term: Terminal) => term.state === 'live';
const ready = (term: Terminal) => live(term) && (term.status === 'idle' || term.status === 'done');
const blocked = (term: Terminal) => live(term) && (term.status === 'blocked' || term.status === 'error');
const note = (bead: string, name: string) =>
  `Read the latest event=re-instructed comment with agent=${name} in bd comments ${bead}. Follow it, report on that bead, then end your turn; never hc send to the orchestrator.`;
const savedLabels = (term: Terminal) => Object.entries(term.labels).flatMap(([k, v]) => typeof v === 'string'
  && (!/^(resume(?:\.pid)?|hibernated|hibernate|settled|snoozed|orch\.in|where)$|^herdr\./.test(k) || (k === 'hibernate' && v === 'ok')) ? [[k, v] as const] : []);

async function steer(flags: SteerFlags, target: string): Promise<void> {
  const file = flags.file;
  const owner = await requireOrchestrator();
  const text = await readInput(file);
  if (!text.trim()) usage('empty instruction');
  if (/^\s*\//.test(text)) refused('slash_text: an instruction cannot start with /; use compact or new');
  const anchor = await owned(target, owner, /^[wr]-/);
  const agy = anchor.state === 'finished' && kindOf(anchor) === 'agy';
  await withLocks({ session: owner, ...(agy ? { exclusive: 'agy' } : {}) }, async () => {
    const term = await owned(anchor.address, owner, /^[wr]-/);
    if (term.state === 'finished' && kindOf(term) === 'agy' && !agy) refused('agent state changed; retry steer', { error: 'agent_state_changed' });
    if (blocked(term)) refused(`blocked: ${term.name} is ${term.status} on a dialog; read it with orch agent ${term.name} read`,
      { error: 'agent_blocked', next: `orch agent ${term.name} read` });
    const name = term.name;
    const bead = await currentBead(name, envOf(term, 'ORCH_BEAD')) ?? refused(`no current bead for ${name}`, { error: 'current_bead_missing' });
    const ack = flags.ack;
    if (ack !== undefined && !hasReport(await comments(bead), ack)) refused('--ack must identify a report on the current bead', { error: 'ack_report_mismatch' });
    const current = await show(bead);
    const kind = kindOf(term);
    if (name.startsWith('r-') && (kind === 'pi' || kind === 'copilot')) {
      if (term.state !== 'live' || current.metadata['model_verified'] !== true || term.labels['model'] !== current.metadata['model_id']) {
        refuseReviewerModel(kind);
      }
    }
    const { design } = current;
    const fresh = Boolean(flags.newContext) || term.state === 'finished';
    const message = fresh ? `Load the orchestrate-worker skill, run bd prime, run bd show ${bead}, then: ${note(bead, name)}` : note(bead, name);
    if (term.state === 'finished') {
      const resumed = resumeOf(term);
      refuseUnverifiedReviewerResume(name, resumed.kind);
      if (resumed.kind === 'agy' && !agy) refused('resume program changed; retry steer', { error: 'resume_program_changed' });
      const l: Launch = { name, cwd: await realpath(term.cwd), kind: resumed.kind, bead, session: resumed.session };
      await launchGuards(l, owner);
      await record(bead, owner, `event=re-instructed agent=${name} session=${encode(resumed.session)} kind=${resumed.kind} worktree=${encode(l.cwd)}`, text);
      const address = await launch(l, owner, { context: 'orch:worker', prompt: bootstrap(message, design, l) });
      const result = await confirm(address, l);
      if (result !== 'working') uncertain(`revived ${name} as ${address} but its turn is ${result}; old terminal kept`);
      try { await hc(['rm', term.address]); }
      catch (error) { if (error instanceof CommandError) uncertain(`delivery confirmed but could not remove ${term.address}: ${error.message}`); throw error; }
      if (ack !== undefined) await record(bead, owner, `event=acked report=${encode(ack)}`);
      await stamp(address, 're-instructed');
      console.log(JSON.stringify({ address, result }));
      return;
    }
    await slot(owner, name);
    await record(bead, owner, `event=re-instructed agent=${name} terminal=${term.address}`, text);
    // A Claude reviewer reloads user-only design skills after /new; hc send text never runs a slash command.
    if (flags.newContext && kind === 'claude' && name.startsWith('r-')) {
      for (const skill of designSkills(design)) await typeCommand(term.address, `/${skill.slice(7)}`);
    }
    try { await hc(['send', term.address, flags.newContext && kind === 'pi' ? bootstrap(message, design, { kind, name }) : message]); }
    catch (error) {
      if (error instanceof CommandError) uncertain(`delivery to ${name} failed after recording the instruction: ${error.message}`);
      throw error;
    }
    const result = await confirm(term.address, { name, cwd: term.cwd, kind, bead }, term);
    if (result !== 'working') uncertain(`delivery to ${name} not confirmed: ${result}`);
    if (ack !== undefined) await record(bead, owner, `event=acked report=${encode(ack)}`);
    await stamp(term.address, 're-instructed');
    console.log(JSON.stringify({ address: term.address, result }));
  });
}

const screen = async (address: TerminalId) => (await hc(['read', address, '--lines', '0'])).split('\n').map((line) => line.trim()).filter(Boolean);
const compacting = (lines: readonly string[]) => lines.some((line) => /\bCompacting\b/.test(line));
function percent(lines: readonly string[]): number | null {
  const found = lines.flatMap((line) => /(?:^|\s)ctx[: ]+(\d+(?:\.\d+)?)\s*%/i.exec(line)?.[1] ?? []);
  return found.length === 1 ? Number(found[0]) : null;
}

/** Waits for a context transition: an idle, non-compacting screen with a new marker line or a lower ctx %. */
async function settle(term: Terminal, before: readonly string[], marker: RegExp): Promise<Terminal | undefined> {
  const prior = percent(before);
  for (let n = 0; n < 90; n++) {
    const now = await maybeTerminal(term.address) ?? uncertain(`agent ${term.name}: terminal vanished`);
    if (now.state === 'finished') return undefined;
    if (ready(now)) {
      const lines = await screen(now.address);
      const next = percent(lines);
      if (!compacting(lines) && (lines.some((line) => !before.includes(line) && marker.test(line)) || (prior !== null && next !== null && next < prior))) return now;
    }
    if (n < 89) await timers.setTimeout(2000);
  }
  return uncertain(`agent ${term.name}: no evidence the context changed`);
}

function temporaryPath(lines: readonly string[]): string {
  const roots = [tmpdir(), '/tmp', '/private/tmp'];
  const paths = new Set(lines.flatMap((line) => line.match(/\/(?:[\w.-]+\/)*[\w.-]+/g) ?? [])
    .filter((path) => normalize(path) === path && roots.some((root) => path.startsWith(`${root}/`))));
  const [path] = paths;
  return paths.size === 1 && path ? path : uncertain('Claude did not print a unique handoff document path');
}

/** Pi's /new can exit Pi: remove the finished terminal and start fresh with the bead bootstrap. */
async function restartPi(term: Terminal, owner: TerminalId): Promise<TerminalId> {
  const bead = await currentBead(term.name, envOf(term, 'ORCH_BEAD')) ?? refused(`no current bead for ${term.name}`, { error: 'current_bead_missing' });
  const l: Launch = { name: term.name, cwd: await realpath(term.cwd), kind: 'pi', bead };
  await hc(['rm', term.address]);
  await launchGuards(l, owner);
  const address = await launch(l, owner, { context: 'orch:worker', prompt: bootstrap(pointer(bead, term.name), (await show(bead)).design, l) });
  if (await confirm(address, l) !== 'working') uncertain(`restarted ${term.name} as ${address} after /new exited Pi, but no turn started`);
  return address;
}

const newMarker = { pi: /\bNew session started\b/, claude: /\b(?:Conversation cleared|Claude Code v\d+\.)/ } as const;

async function context(target: string, verb: 'compact' | 'new' | 'handoff', { file, json }: { readonly file?: string | undefined; readonly json: boolean }): Promise<void> {
  const owner = await requireOrchestrator();
  const text = file ? (await readInput(file)).trim() : '';
  const anchor = await owned(target, owner, /^[wr]-/);
  const [epic] = await activeEpics(owner);
  await withLocks({ session: owner, ...(epic ? { group: { kind: 'epic', id: epic.id } } : {}) }, async () => {
    const term = await owned(anchor.address, owner, /^[wr]-/);
    if (!live(term)) refused(`${term.name} is ${term.state}; revive it first`, { error: 'agent_not_live' });
    if ((await effectiveStatus(term)).status === 'working') refused(`working: ${term.name} is mid-turn; orch agent ${term.name} interrupt first`);
    if (blocked(term)) refused(`blocked: ${term.name} is ${term.status} on a dialog`,
      { error: 'agent_blocked', next: `orch agent ${term.name} read` });
    const kind = kindOf(term);
    if (verb !== 'compact') refuseUnverifiedReviewerResume(term.name, kind);
    if (kind !== 'pi' && kind !== 'claude') refused(`no verified ${verb} flow for ${kind || 'this agent kind'}`, { error: 'context_flow_unverified' });
    const before = await screen(term.address);
    if (!before.length || compacting(before)) refused(`${term.name} has no readable, settled screen`, { error: 'screen_not_settled' });
    if (verb === 'compact') {
      if (/[\r\n]/.test(text)) refused('compact --file must hold one line of keep instructions', { error: 'multiline_compact_instructions' });
      await typeCommand(term.address, text ? `/compact ${text}` : '/compact');
      await settle(term, before, /\b(?:Compacted|Conversation compacted)\b/);
      emit(json, { agent: term.name, context: 'compacted' }, `agent ${term.name}: compacted`);
      return;
    }
    if (verb === 'new') {
      await typeCommand(term.address, '/new');
      const after = await settle(term, before, newMarker[kind]);
      const address = after ? after.address : await restartPi(term, owner);
      emit(json, { agent: term.name, address, context: 'new', handoff: false }, JSON.stringify({ address, context: 'new' }));
      return;
    }
    if (!text) usage('empty handoff file');
    const bead = await currentBead(term.name, envOf(term, 'ORCH_BEAD')) ?? refused(`no current bead for ${term.name}`, { error: 'current_bead_missing' });
    await record(bead, owner, `event=re-instructed agent=${term.name} terminal=${term.address} handoff=true`, text);
    if (kind === 'pi') {
      const request = `Run bd prime and bd show ${bead}. Read bd comments ${bead} and follow the latest event=re-instructed comment with agent=${term.name}.`;
      await typeCommand(term.address, `/handoff ${request} ulw`);
      let preloaded: Terminal | undefined;
      for (let n = 0; n < 90 && !preloaded; n++) {
        const now = await snapshot(term.address);
        const lines = ready(now) ? await screen(now.address) : [];
        if (lines.some((line) => line.includes('Handoff ready. Press Enter to start.'))) preloaded = now;
        else if (n < 89) await timers.setTimeout(2000);
      }
      if (!preloaded) uncertain(`Pi handoff of ${term.name} has no preloaded prompt`);
      await hc(['keys', preloaded.address, 'enter']);
      if (await confirm(preloaded.address, { name: term.name, cwd: term.cwd, kind, bead }, preloaded) !== 'working') uncertain('Pi handoff prompt did not start a turn');
    } else {
      await typeCommand(term.address, `/handoff Summarize work on bead ${bead}`);
      const written = await settle(term, before, /\/(?:private\/)?tmp\/|\.md\b/) ?? uncertain(`${term.name} exited during handoff`);
      const document = temporaryPath((await screen(written.address)).filter((line) => !before.includes(line)));
      const cleared = await screen(written.address);
      await typeCommand(written.address, '/new');
      const fresh = await settle(written, cleared, newMarker.claude) ?? uncertain(`${term.name} exited after /new`);
      await hc(['send', fresh.address, `Read the handoff document at ${document}, then load the orchestrate-worker skill, run bd prime and bd show ${bead}. ${note(bead, term.name)}`]);
      if (await confirm(fresh.address, { name: term.name, cwd: term.cwd, kind, bead }, fresh) !== 'working') uncertain('Claude handoff prompt did not start a turn');
    }
    await stamp(term.address, 're-instructed');
    emit(json, { agent: term.name, address: term.address, context: 'new', handoff: true }, `agent ${term.name}: handed off`);
  });
}

async function interrupt({ json }: { readonly json: boolean }, target: string): Promise<void> {
  const term = await owned(target, await requireOrchestrator(), /^[wrc]-/);
  if (!live(term)) refused(`${term.name} is ${term.state}`, { error: 'agent_not_live' });
  await hc(['interrupt', term.address]);
  emit(json, { agent: term.name, status: 'idle' }, `agent ${term.name}: interrupted`);
}

async function stop({ json }: { readonly json: boolean }, target: string): Promise<void> {
  const term = await owned(target, await requireOrchestrator(), /^[wrc]-/);
  const info = { error: 'uncertain', next: `orch agent ${term.name} info` };
  if (live(term)) {
    try { await hc(['kill', term.address]); }
    catch (error) { if (!(error instanceof CommandError)) throw error; }
    const after = await maybeTerminal(term.address);
    if (after?.state === 'live') uncertain(`stop_unknown: ${term.name} (${term.address}) is still live after hc kill`, info);
  }
  try { await hc(['rm', term.address]); }
  catch (error) { if (!(error instanceof CommandError) || error.code !== 3) uncertain(`stop_unknown: hc rm ${term.address} failed`, info); }
  if (await maybeTerminal(term.address)) uncertain(`stop_unknown: ${term.address} still exists`, info);
  emit(json, { agent: term.name, stopped: true }, `agent ${term.name}: stopped`);
}

/** herdr-app revives an `orch-context=orch:worker` terminal by address and uses the returned address. */
async function revive(target: string): Promise<void> {
  if (target === 'self') refused('self is only accepted by agent info', { error: 'self_requires_info' });
  if (!executable('hc')) refused('hc not found on PATH', { error: 'hc_missing' });
  const caller = process.env['HC_TERMINAL_ID'];
  if (isTerminalId(caller) && (await callerTerminal(caller)).isWorker) refused('role_denied: a worker or reviewer terminal cannot revive agents');
  const anchor = await maybeTerminal(target) ?? refused('finished orchestrated terminal not found', { error: 'terminal_not_found' });
  if (anchor.name.startsWith('c-')) refused(`consultant ${anchor.name} cannot be revived`, { error: 'consultant_cannot_revive' });
  if (anchor.address !== target) refused('revive needs the finished terminal address, not its name', { error: 'revive_requires_address' });
  const owner = anchor.labels['orch'];
  if (!isTerminalId(owner) || anchor.labels['orch-context'] !== 'orch:worker') refused('not an orchestrated worker or reviewer', { error: 'not_orchestrated_agent' });
  const saved = argvParts(anchor.argv).env.length ? argvParts(anchor.argv).env : argvParts(str(anchor.labels['resume']).trim().split(/\s+/)).env;
  const value = (key: string) => saved.find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1);
  const bead = beadId(value('ORCH_BEAD'));
  // The panel does not inherit the worker's database: use its saved identity for the launch checks.
  for (const key of ['BEADS_DIR', 'BEADS_DOLT_SHARED_SERVER']) {
    const saved = value(key);
    if (saved !== undefined) process.env[key] = saved;
  }
  const anchorKind = resumeOf(anchor).kind;
  refuseUnverifiedReviewerResume(anchor.name, anchorKind);
  const agy = anchorKind === 'agy';
  const [epic] = await activeEpics(owner);
  await withLocks({ session: owner, ...(epic ? { group: { kind: 'epic', id: epic.id } } : {}), ...(agy ? { exclusive: 'agy' } : {}) }, async () => {
    const old = await snapshot(target);
    if (old.state !== 'finished') refused('terminal is still running', { error: 'terminal_still_running' });
    const resumed = resumeOf(old);
    refuseUnverifiedReviewerResume(old.name, resumed.kind);
    if (resumed.kind === 'agy' && !agy) refused('resume program changed; retry revive', { error: 'resume_program_changed' });
    const name = agentName(old.name), cwd = await realpath(old.cwd), savedPath = value('PATH');
    await launchGuards({ name, cwd, kind: resumed.kind, bead, session: resumed.session, program: resumed.program, ...(savedPath === undefined ? {} : { savedPath }) }, owner);
    const resumeArgv = argvParts(str(old.labels['resume']).trim().split(/\s+/)).cmd;
    const next = await relaunch(old, { cwd, labels: savedLabels(old), argv: [...saved, ...resumeArgv] });
    const replacement = await snapshot(next);
    if (replacement.state !== 'live') {
      await refuseMissingProgram(replacement, resumed.kind);
      uncertain(`replacement ${next} is not live; old terminal kept`);
    }
    await hc(['rm', old.address]);
    console.log(JSON.stringify({ address: next }));
  });
}

function refuseUnverifiedReviewerResume(name: string, kind: string): void {
  if (name.startsWith('r-') && (kind === 'pi' || kind === 'copilot')) refuseReviewerModel(kind);
}

function refuseReviewerModel(kind: 'pi' | 'copilot'): never {
  return refused(kind === 'pi' ? 'model_unverified: use orch reviewer round to verify the reviewer'
    : 'model_unverified: Copilot reviewers are unsupported; choose an eligible reviewer');
}

const subject = { kind: 'tuple', parameters: [{ placeholder: 'name', brief: 'Agent name or terminal address.', parse: String }] } as const;

// Stricli appends customUsage to its route prefix. Insert the subject before the verb in both help views.
function subjectFirst<const Flags extends BaseFlags, const Args extends BaseArgs>(suffix: string, spec: CommandBuilderArguments<Flags, Args, CommandContext>) {
  const command = buildCommand<Flags, Args>({ ...spec, docs: { ...spec.docs, customUsage: [suffix] } });
  const prefixWithSubject = (prefix: readonly string[]) => [...prefix.slice(0, -1), '<name>', prefix.at(-1)].join(' ');
  return {
    ...command,
    formatUsageLine: args => `${prefixWithSubject(args.prefix)} ${suffix}`.trimEnd(),
    formatHelp: args => command.formatHelp({ ...args, prefix: [prefixWithSubject(args.prefix)] }).replace(/ \n/, '\n'),
  } satisfies typeof command;
}

export const routes = buildRouteMap({
  docs: { brief: 'Inspect or control an agent terminal.' },
  routes: {
    info: subjectFirst('[--json]', {
      func: info,
      parameters: { positional: subject, flags: { json: { kind: 'boolean', default: false, brief: 'Print terminal facts as JSON.' } } },
      docs: { brief: 'Inspect the terminal and its active session.' },
    }),
    read: subjectFirst('[--lines <n>]', {
      func: read,
      parameters: { positional: subject, flags: { lines: { kind: 'parsed', parse: String, default: '60', placeholder: 'n', brief: 'Read this many lines (maximum = 500).' } } },
      docs: { brief: 'Read the terminal screen.' },
    }),
    steer: subjectFirst('--file <path|-> [--new-context] [--ack <report-id>]', {
      func: steer,
      parameters: { positional: subject, flags: {
        file: requiredFlag('Read instructions from a file or stdin (-).', 'path|-'),
        newContext: { kind: 'boolean', default: false, brief: 'Deliver instructions for a fresh context.' },
        ack: stringFlag('Acknowledge a report after confirmed delivery.', 'report-id'),
      } },
      docs: { brief: 'Deliver instructions to an agent.' },
    }),
    compact: subjectFirst('[--file <path|->] [--json]', {
      func: (flags: { readonly file?: string; readonly json: boolean }, target: string) => context(target, 'compact', flags),
      parameters: { positional: subject, flags: { file: stringFlag('Read one line of keep instructions from a file or stdin (-).', 'path|-'), json: jsonFlag } },
      docs: { brief: 'Compact the active context.' },
    }),
    new: subjectFirst('[--handoff-file <path|->] [--json]', {
      func: ({ handoffFile, json }: { readonly handoffFile?: string; readonly json: boolean }, target: string) =>
        context(target, handoffFile === undefined ? 'new' : 'handoff', { file: handoffFile, json }),
      parameters: { positional: subject, flags: { handoffFile: stringFlag('Read handoff instructions from a file or stdin (-).', 'path|-'), json: jsonFlag } },
      docs: { brief: 'Start a fresh context.' },
    }),
    interrupt: subjectFirst('[--json]', {
      func: interrupt,
      parameters: { positional: subject, flags: { json: jsonFlag } },
      docs: { brief: 'Interrupt the active turn.' },
    }),
    stop: subjectFirst('[--json]', {
      func: stop,
      parameters: { positional: subject, flags: { json: jsonFlag } },
      docs: { brief: 'Stop the terminal.' },
    }),
    revive: subjectFirst('', {
      func: (_flags: Record<never, never>, target: string) => revive(target),
      parameters: { positional: subject },
      docs: { brief: 'Revive a stopped terminal.' },
    }),
    models,
  },
});
