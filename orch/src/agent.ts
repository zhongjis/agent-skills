import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { normalize } from 'node:path';
import timers from 'node:timers/promises';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { startWorker, reportCommand } from './worker.ts';
import { startReviewer, roundCommand, findings, close as closeReview } from './reviewer.ts';
import * as council from './consult.ts';
import { bounded, duration } from './watch.ts';
import { activeEpics, children, comments, show, metadataField, readBeads } from './bd.ts';
import { modelFlag, models } from './models.ts';
import { hasReport, currentReports } from './events.ts';
import { CommandError, executable, hostTerminal, withLocks, readInput, requireOrchestrator, uncertain, usage } from './exec.ts';
import { emit, jsonFlag, requiredFlag, stringFlag, usageLine } from './flags.ts';
import { callerTerminal, hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, fleet, kindOf, maybeTerminal, snapshot, str } from './activity.ts';
import { agentName, roleOf, beadId, bootstrap, recordedModelArgs, confirm, currentBead, designSkills, effectiveStatus, encode, envOf, familyOf, launch, launchGuards, owned, pointer, record, refused, refuseMissingProgram, relaunch, resumeOf, slot, stamp, typeCommand } from './launch.ts';
import type { Launch, Role, Terminal } from './launch.ts';

// orch agent info|read|send|compact|new|interrupt|stop|revive <name> (docs/specs/orch-agent-consolidation.md).

type SendFlags = { readonly json: boolean; readonly file: string; readonly newContext: boolean; readonly ack?: string };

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
  // Self stays terminal-only (no beads); a named agent resolves its assignment once for both family and bead.
  const bead = self || roleOf(term) === 'council' ? undefined : await currentBead(term.name, envOf(term, 'ORCH_BEAD'));
  const common = {
    role: self ? 'self' : roleOf(term),
    name: term.name, address: term.address, kind: kindOf(term) || 'unknown',
    family: await familyOf(term, { bead }) ?? 'unknown', state: term.state, status: status || 'unknown',
  };
  const details = !self && term.labels['orch-consult'] ? await council.identity(term.name)
    : bead && roleOf(term) === 'reviewer' ? { head: str((await show(bead)).metadata['review_head']) } : {};
  const facts = self ? { ...common, model: str(term.labels['model']) } : {
    ...common, ...details, ...bg > 0 ? { bg } : {}, turn: term.turn, bead: bead ?? '', worktree: term.cwd,
  };
  if (json) console.log(JSON.stringify(facts));
  else console.log(Object.entries(facts).map(([key, value]) => `${key}=${encode(String(value))}`).join(' '));
}

async function read({ lines, json }: { readonly lines: string; readonly json: boolean }, target: string): Promise<void> {
  if (!/^[1-9]\d*$/.test(lines)) usage('--lines takes a positive number');
  const term = await readable(target, /^[wrc]-/);
  const text = await hc(['read', term.address, '--lines', String(Math.min(Number(lines), 500))]);
  if (json) emit(true, { name: term.name, text });
  else process.stdout.write(text);
}

const live = (term: Terminal) => term.state === 'live';
const ready = (term: Terminal) => live(term) && (term.status === 'idle' || term.status === 'done');
const blocked = (term: Terminal) => live(term) && (term.status === 'blocked' || term.status === 'error');
const note = (bead: string, name: string, instruction: string) =>
  `Run orch session context agent and follow event=re-instructed comment ${instruction} with agent=${name} for bead ${bead}. Follow it, report on that bead, then end your turn; never hc send to the orchestrator.`;
const savedLabels = (term: Terminal) => Object.entries(term.labels).flatMap(([k, v]) => typeof v === 'string'
  && (!/^(resume(?:\.pid)?|hibernated|hibernate|settled|snoozed|orch\.in|where)$|^herdr\./.test(k) || (k === 'hibernate' && v === 'ok')) ? [[k, v] as const] : []);

async function send(flags: SendFlags, target: string): Promise<void> {
  if (target.startsWith('c-')) {
    if (flags.ack !== undefined || flags.newContext) usage('council follow-ups take only --file and --json');
    return council.ask(flags, target);
  }
  const file = flags.file;
  const owner = await requireOrchestrator();
  const text = await readInput(file);
  if (!text.trim()) usage('empty instruction');
  if (/^\s*\//.test(text)) refused('slash_text: an instruction cannot start with /; use compact or new');
  const anchor = await owned(target, owner, /^[wr]-/);
  const agy = anchor.state === 'finished' && kindOf(anchor) === 'agy';
  await withLocks({ session: owner, ...(agy ? { exclusive: 'agy' } : {}) }, async () => {
    const term = await owned(anchor.address, owner, /^[wr]-/);
    if (term.state === 'finished' && kindOf(term) === 'agy' && !agy) refused('agent state changed; retry agent send', { error: 'agent_state_changed' });
    if (blocked(term)) refused(`blocked: ${term.name} is ${term.status} on a dialog; read it with orch agent read ${term.name}`,
      { error: 'agent_blocked', next: `orch agent read ${term.name}` });
    const name = term.name;
    const current = await assignment(name, owner);
    const bead = current.id;
    const ack = flags.ack;
    if (ack !== undefined && !hasReport(await comments(bead), ack)) refused('--ack must identify a report on the current bead', { error: 'ack_report_mismatch' });
    if (roleOf(term) === 'worker' && envOf(term, 'ORCH_BEAD') !== bead) refused('worker assignment changed', { error: 'not_assigned' });
    const kind = kindOf(term);
    const { design } = current;
    const fresh = Boolean(flags.newContext) || term.state === 'finished';
    const message = (instruction: string) => fresh ? `Load the orchestrate-worker skill, run bd prime, run bd show ${bead}, then: ${note(bead, name, instruction)}` : note(bead, name, instruction);
    if (term.state === 'finished') {
      const resumed = resumeOf(term);
      if (resumed.kind === 'agy' && !agy) refused('resume program changed; retry agent send', { error: 'resume_program_changed' });
      const l: Launch = { name, cwd: await realpath(term.cwd), kind: resumed.kind, bead, session: resumed.session };
      await launchGuards(l, owner);
      const instruction = await record(bead, owner, `event=re-instructed agent=${name} session=${encode(resumed.session)} kind=${resumed.kind} worktree=${encode(l.cwd)}`, text);
      const address = await launch(l, owner, { context: 'orch:worker', labels: [`orch-role=${roleOf(term)}`], prompt: bootstrap(message(instruction), design, l), args: recordedModelArgs(resumed.kind, current.metadata) });
      const result = await confirm(address, l);
      if (result !== 'working') uncertain(`revived ${name} as ${address} but its turn is ${result}; old terminal kept`);
      try { await hc(['rm', term.address]); }
      catch (error) { if (error instanceof CommandError) uncertain(`delivery confirmed but could not remove ${term.address}: ${error.message}`); throw error; }
      if (ack !== undefined) await record(bead, owner, `event=acked report=${encode(ack)}`);
      await stamp(address, 're-instructed');
      console.log(JSON.stringify({ address, result, instruction }));
      return;
    }
    await slot(owner, name);
    const instruction = await record(bead, owner, `event=re-instructed agent=${name} terminal=${term.address}`, text);
    // A Claude reviewer reloads user-only design skills after /new; hc send text never runs a slash command.
    if (flags.newContext && kind === 'claude' && name.startsWith('r-')) {
      for (const skill of designSkills(design)) await typeCommand(term.address, `/${skill.slice(7)}`);
    }
    try { await hc(['send', term.address, flags.newContext && kind === 'pi' ? bootstrap(message(instruction), design, { kind, name }) : message(instruction)]); }
    catch (error) {
      if (error instanceof CommandError) uncertain(`delivery to ${name} failed after recording the instruction: ${error.message}`);
      throw error;
    }
    const result = await confirm(term.address, { name, cwd: term.cwd, kind, bead }, term);
    if (result !== 'working') uncertain(`delivery to ${name} not confirmed: ${result}`);
    if (ack !== undefined) await record(bead, owner, `event=acked report=${encode(ack)}`);
    await stamp(term.address, 're-instructed');
    console.log(JSON.stringify({ address: term.address, result, instruction }));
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
  const row = await show(bead);
  const address = await launch(l, owner, { context: 'orch:worker', prompt: bootstrap(pointer(bead, term.name), row.design, l), args: recordedModelArgs('pi', row.metadata) });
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
    if ((await effectiveStatus(term)).status === 'working') refused(`working: ${term.name} is mid-turn; orch agent interrupt ${term.name} first`);
    if (blocked(term)) refused(`blocked: ${term.name} is ${term.status} on a dialog`,
      { error: 'agent_blocked', next: `orch agent read ${term.name}` });
    const kind = kindOf(term);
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
    const instruction = await record(bead, owner, `event=re-instructed agent=${term.name} terminal=${term.address} handoff=true`, text);
    if (kind === 'pi') {
      const request = `Run orch session context agent and follow event=re-instructed comment ${instruction} with agent=${term.name} for bead ${bead}.`;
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
      await hc(['send', fresh.address, `Read the handoff document at ${document}, then load the orchestrate-worker skill, run bd prime and bd show ${bead}. ${note(bead, term.name, instruction)}`]);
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
  const info = { error: 'uncertain', next: `orch agent info ${term.name}` };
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
  if (anchor.name.startsWith('c-')) refused(`council ${anchor.name} cannot be revived`, { error: 'consultant_cannot_revive' });
  if ((isTerminalId(caller) && caller !== anchor.labels['orch']) || (anchor.address !== target && (!isTerminalId(caller) || anchor.name !== target))) {
    refused('revive by name requires the owning terminal', { error: 'agent_owner_mismatch' });
  }
  const owner = anchor.labels['orch'];
  if (!isTerminalId(owner) || anchor.labels['orch-context'] !== 'orch:worker') refused('not an orchestrated worker or reviewer', { error: 'not_orchestrated_agent' });
  const saved = argvParts(anchor.argv).env.length ? argvParts(anchor.argv).env : argvParts(str(anchor.labels['resume']).trim().split(/\s+/)).env;
  const value = (key: string) => saved.find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1);
  const launchedFor = beadId(value('ORCH_BEAD'));
  // The panel does not inherit the worker's database: use its saved identity for the launch checks.
  for (const key of ['BEADS_DIR', 'BEADS_DOLT_SHARED_SERVER']) {
    const saved = value(key);
    if (saved !== undefined) process.env[key] = saved;
  }
  const agy = resumeOf(anchor).kind === 'agy';
  const [epic] = await activeEpics(owner);
  await withLocks({ session: owner, ...(epic ? { group: { kind: 'epic', id: epic.id } } : {}), ...(agy ? { exclusive: 'agy' } : {}) }, async () => {
    const old = await snapshot(anchor.address);
    if (old.name !== anchor.name || old.labels['orch'] !== owner) refused('revive target changed', { error: 'agent_owner_mismatch' });
    if (old.state !== 'finished') refused('terminal is still running', { error: 'terminal_still_running' });
    const resumed = resumeOf(old);
    if (resumed.kind === 'agy' && !agy) refused('resume program changed; retry revive', { error: 'resume_program_changed' });
    const name = agentName(old.name), cwd = await realpath(old.cwd), savedPath = value('PATH');
    // A reviewer moves to a new bead each round: revive for the current assignment, not the launch bead.
    const bead = await currentBead(name, launchedFor) ?? launchedFor;
    await launchGuards({ name, cwd, kind: resumed.kind, bead, session: resumed.session, program: resumed.program, ...(savedPath === undefined ? {} : { savedPath }) }, owner);
    const resumeArgv = argvParts(str(old.labels['resume']).trim().split(/\s+/)).cmd;
    const flag = modelFlag(resumed.kind);
    const model = resumeArgv.some((word) => word === flag || word.startsWith(`${flag}=`)) ? [] : recordedModelArgs(resumed.kind, (await show(bead)).metadata);
    const env = saved.map((entry) => entry.startsWith('ORCH_BEAD=') ? `ORCH_BEAD=${bead}` : entry);
    const next = await relaunch(old, { cwd, labels: savedLabels(old), argv: [...env, ...resumeArgv, ...model] });
    const replacement = await snapshot(next);
    if (replacement.state !== 'live') {
      await refuseMissingProgram(replacement, resumed.kind);
      uncertain(`replacement ${next} is not live; old terminal kept`);
    }
    await hc(['rm', old.address]);
    console.log(JSON.stringify({ address: next }));
  });
}

const subject = { kind: 'tuple', parameters: [{ placeholder: 'name', brief: 'Agent name or terminal address.', parse: (value: string) => {
  if (['info', 'read', 'steer', 'compact', 'new', 'interrupt', 'stop', 'revive'].includes(value)) usage('expected an agent name or terminal address after the action');
  return value;
} }] } as const;

type Output = { json: boolean };

async function listAgents({ role, json }: Output & { role?: Role }) {
  const owner = hostTerminal();
  const rows: { name: string; role: Role; status: string; address: string | null; head?: string; bead?: string; answer?: string; question?: number }[] = [];
  const terminals = (await fleet(`orch=${owner}`)).filter(t => t.labels['orch'] === owner);
  if (!role || role === 'council') rows.push(...await council.councilList(owner, terminals));
  if (role !== 'council') {
    const terms = terminals.filter(t => /^[wr]-/.test(t.name) && roleOf(t) !== 'council');
    const assigned = (await readBeads(['list', '--status', 'in_progress', '--limit', '0', ...metadataField('session', owner)])).filter(b => b.metadata['review_head']);
    for (const epic of await activeEpics(owner)) {
      const tasks = await children(epic.id);
      assigned.push(...tasks);
      for (const batch of tasks.filter(t => t.metadata['batch'] === true)) assigned.push(...await children(batch.id));
    }
    for (const bead of assigned) {
      const name = bead.assignee;
      if (bead.status !== 'in_progress' || !/^[wr]-/.test(name)) continue;
      const kind = bead.metadata['review_head'] ? 'reviewer' : 'worker';
      if (role && role !== kind) continue;
      const term = terms.find(t => t.name === name);
      rows.push({ name, role: kind, ...(kind === 'reviewer' ? { head: str(bead.metadata['review_head']) } : {}), bead: bead.id, address: term?.address ?? null, status: term?.status || term?.state || 'gone' });
    }
    for (const term of terms) {
      const kind = roleOf(term);
      if ((!role || role === kind) && !rows.some(row => row.address === term.address)) {
        rows.push({ name: term.name, role: kind, address: term.address, status: term.status || term.state });
      }
    }
  }
  const text = rows.map(row => Object.entries(row)
    .map(([key, value]) => `${key}=${encode(String(value ?? '-'))}`).join(' ')).join('\n');
  emit(json, rows, text);
}

async function assignment(name: string, owner: TerminalId) {
  agentName(name);
  const id = await currentBead(name) ?? refused(`no current assignment for ${name}`, { error: 'current_bead_missing' });
  const bead = await show(id);
  if (bead.assignee !== name || bead.status !== 'in_progress') refused('assignment changed', { error: 'not_assigned' });
  // Workers belong to an epic directly or through a single batch. Reviews record their owner directly.
  let root = bead.parents[0] ? await show(bead.parents[0]) : bead;
  if (root.metadata['batch'] === true && root.parents[0]) root = await show(root.parents[0]);
  if (root.metadata['session'] !== owner) refused('assignment belongs to another session', { error: 'agent_owner_mismatch' });
  return bead;
}

async function result({ json }: Output, name: string) {
  if (name.startsWith('c-')) return council.councilResult(name, json);
  const owner = await requireOrchestrator();
  const bead = await assignment(name, owner);
  if (bead.metadata['review_head']) return findings(json, bead.id, owner);
  const report = (await currentReports(bead.id, owner, name)).at(-1);
  if (!report) throw new CommandError('pending: no current report', 6);
  emit(json, { ...Object.fromEntries(report.fields), name, bead: bead.id, report: report.comment.id, body: report.body }, report.comment.text);
}

async function waitAgent(flags: Output & { timeout?: string }, name: string) {
  if (name.startsWith('c-')) return council.wait(flags, name);
  const timeout = flags.timeout === undefined ? undefined : duration(flags.timeout);
  const owner = await requireOrchestrator();
  const bead = await assignment(name, owner);
  const head = str(bead.metadata['review_head']);
  const response = await bounded(timeout, new CommandError(`pending: waiting for ${name}`, 6), async signal => {
    for (;;) {
      const report = (await currentReports(bead.id, owner, name, head, signal)).at(-1);
      if (report) return { name, bead: bead.id, report: report.comment.id, status: report.fields.get('kind') };
      const term = await owned(name, owner, /^[wr]-/);
      if (blocked(term)) refused('agent blocked on a dialog', { error: 'agent_blocked' });
      if (!live(term)) refused('agent stopped without reporting', { error: 'agent_not_live' });
      await timers.setTimeout(1000, undefined, { signal });
      if (await currentBead(name) !== bead.id) refused('assignment changed', { error: 'not_assigned' });
    }
  });
  emit(flags.json, response, `bead=${response.bead} report=${response.report} status=${response.status}`);
}

async function closeAgent(flags: Output, name: string) {
  if (name.startsWith('c-')) return council.close(flags, name);
  if (name.startsWith('r-')) return closeReview(flags, name);
  const owner = await requireOrchestrator();
  const bead = await assignment(name, owner);
  if (bead.metadata['review_head']) refused('worker assignment expected', { error: 'not_assigned' });
  const worker = await owned(name, owner, /^w-/);
  if (envOf(worker, 'ORCH_BEAD') !== bead.id) refused('worker assignment changed', { error: 'not_assigned' });
  return stop(flags, worker.address);
}

export const routes = buildRouteMap({
  docs: { brief: 'Inspect or control an agent terminal.' },
  routes: {
    start: buildRouteMap({
      docs: { brief: 'Start a worker, reviewer or council.' },
      routes: { worker: startWorker, reviewer: startReviewer, council: council.startCouncil },
    }),
    report: reportCommand,
    round: roundCommand,
    list: buildCommand({
      func: listAgents,
      parameters: { flags: { role: { kind: 'enum', values: ['worker', 'reviewer', 'council'], optional: true, brief: 'Filter by role.' }, json: jsonFlag } },
      docs: { brief: 'List owned agents and recoverable assignments.', ...usageLine('[--role <worker|reviewer|council>] [--json]') },
    }),
    wait: buildCommand({
      func: waitAgent,
      parameters: { positional: subject, flags: { timeout: stringFlag('Return pending after this duration.', 'dur'), json: jsonFlag } },
      docs: { brief: 'Wait for a report or answer.', ...usageLine('<name> [--timeout <dur>] [--json]') },
    }),
    result: buildCommand({
      func: result,
      parameters: { positional: subject, flags: { json: jsonFlag } },
      docs: { brief: 'Read evidence without acknowledging reports.', ...usageLine('<name> [--json]') },
    }),
    close: buildCommand({
      func: closeAgent,
      parameters: { positional: subject, flags: { json: jsonFlag } },
      docs: { brief: 'Release the agent. Worker claims, worktrees and branches are retained.', ...usageLine('<name> [--json]') },
    }),
    info: buildCommand({
      func: info,
      parameters: { positional: subject, flags: { json: { kind: 'boolean', default: false, brief: 'Print terminal facts as JSON.' } } },
      docs: { brief: 'Inspect the terminal and its active session.', ...usageLine('<name> [--json]') },
    }),
    read: buildCommand({
      func: read,
      parameters: { positional: subject, flags: { json: jsonFlag, lines: { kind: 'parsed', parse: String, default: '60', placeholder: 'n', brief: 'Read this many lines (maximum = 500).' } } },
      docs: { brief: 'Read the terminal screen.', ...usageLine('<name> [--lines <n>] [--json]') },
    }),
    send: buildCommand({
      func: send,
      parameters: { positional: subject, flags: {
        json: jsonFlag, file: requiredFlag('Read instructions from a file or stdin (-).', 'path|-'),
        newContext: { kind: 'boolean', default: false, brief: 'Deliver instructions for a fresh context.' },
        ack: stringFlag('Acknowledge a report after confirmed delivery.', 'report-id'),
      } },
      docs: { brief: 'Deliver instructions to an agent.', ...usageLine('<name> --file <path|-> [--new-context] [--ack <report-id>] [--json]') },
    }),
    compact: buildCommand({
      func: (flags: { readonly file?: string; readonly json: boolean }, target: string) => context(target, 'compact', flags),
      parameters: { positional: subject, flags: { file: stringFlag('Read one line of keep instructions from a file or stdin (-).', 'path|-'), json: jsonFlag } },
      docs: { brief: 'Compact the active context.', ...usageLine('<name> [--file <path|->] [--json]') },
    }),
    new: buildCommand({
      func: ({ file, json }: { readonly file?: string; readonly json: boolean }, target: string) =>
        context(target, file === undefined ? 'new' : 'handoff', { file: file, json }),
      parameters: { positional: subject, flags: { file: stringFlag('Read handoff instructions from a file or stdin (-).', 'path|-'), json: jsonFlag } },
      docs: { brief: 'Start a fresh context.', ...usageLine('<name> [--file <path|->] [--json]') },
    }),
    interrupt: buildCommand({
      func: interrupt,
      parameters: { positional: subject, flags: { json: jsonFlag } },
      docs: { brief: 'Interrupt the active turn.', ...usageLine('<name> [--json]') },
    }),
    stop: buildCommand({
      func: stop,
      parameters: { positional: subject, flags: { json: jsonFlag } },
      docs: { brief: 'Stop the terminal.', ...usageLine('<name> [--json]') },
    }),
    revive: buildCommand({
      func: (_flags: Record<never, never>, target: string) => revive(target),
      parameters: { positional: subject, flags: { json: jsonFlag } },
      docs: { brief: 'Revive a stopped terminal.', ...usageLine('<name> [--json]') },
    }),
    models,
  },
});
