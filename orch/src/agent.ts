import { priorRounds } from './findings.ts';
import { callerId, currentOwner, addressOf, hostTerminal, withLocks, requireOrchestrator } from './conversation.ts';
import { mkdir, realpath, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import timers from 'node:timers/promises';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { checkoutIdentity, worktreeRoot } from './git-repo.ts';
import { startWorker, reportCommand, notesCommand } from './worker.ts';
import { requestReview, startReviewer, roundCommand, closedReview, findings, reviewReportNotes, close as closeReview } from './reviewer.ts';
import { parseFindings } from './review-plan.ts';
import { assignedReport, landingWorker, requireReviewRecipient } from './records.ts';
import * as council from './consult.ts';
import { agentContextCommand } from './session.ts';
import { bounded, duration } from './watch.ts';
import type { Bead, BeadId } from './bd.ts';
import { activeEpics, workRoot, children, field, show, metadataField, readBeads, update } from './bd.ts';
import { modelFlag, models } from './models.ts';
import { currentReports, wakesLead } from './events.ts';
import { CommandError, executable, readInput, uncertain, usage } from './exec.ts';
import { emit, outputFlags, requiredFlag, skillFlag, stringFlag, usageLine } from './flags.ts';
import { callerTerminal, hc, isTerminalId } from './hc.ts';
import type { TerminalId } from './hc.ts';
import { argvParts, fleet, kindOf, maybeTerminal, namedAgent, snapshot, str } from './activity.ts';
import { agentName, publicName, roleOf, beadId, bootstrap, recordedModelArgs, confirm, currentBead, effectiveStatus, encode, envOf, familyOf, launch, launchGuards, owned, record, refused, refuseMissingProgram, relaunch, resumeOf, saveSession, savedSession, slot, stamp, typeCommand, sendPointer, requireEmptyPrompt } from './launch.ts';
import type { Launch, Role, Terminal } from './launch.ts';

// orch agent status|screen|send|compact|interrupt|kill|revive <name> (docs/specs/orch-epic-and-entity-naming.md).

type SendFlags = { readonly skill?: string; readonly json: boolean; readonly file: string; readonly clear: boolean; readonly handoff: boolean; readonly ack?: string };

/** Read-only verbs: any caller with hc; an orchestrator sees only its own agents. */
async function readable(target: string) {
  publicName(target);
  if (!executable('hc')) refused('hc not found on PATH', { error: 'hc_missing' });
  const caller = callerId();
  const owner = isTerminalId(caller) && !(await callerTerminal(addressOf(caller))).isWorker ? caller : undefined;
  if (!owner && isTerminalId(caller) && target.startsWith('r-')) {
    const term = await namedAgent(target);
    const id = await currentBead(target, term && envOf(term, 'ORCH_BEAD'));
    const review = id && await show(id);
    if (review && review.metadata['review_request']) {
      const worker = landingWorker(await callerTerminal(caller));
      await requireReviewRecipient(review, worker);
      return namedAgent(target, worker.owner);
    }
    return term;
  }
  return namedAgent(target, owner);
}

async function reportState(bead: Bead, name: string, owner: TerminalId) {
  const head = str(bead.metadata['review_head']);
  const report = (await currentReports(bead.id, name, await workRoot(bead), head)).at(-1);
  const kind = report?.fields.get('kind');
  const available = report && (!head || bead.notes.trim() || report.body.trim());
  const needsAttention = kind === 'blocked' || kind === 'question' || kind === 'failed';
  return { ...(head ? { head } : {}), result: needsAttention ? 'blocked' : available ? 'available' : 'pending',
    ...(report ? { report: report.comment.id, report_kind: kind } : {}) };
}

async function statusOfAgent({ json }: Output, target: string): Promise<void> {
  const self = target === 'self';
  const term = self ? await snapshot(hostTerminal()) : await readable(target);
  if (!term) {
    const owner = currentOwner() ?? hostTerminal();
    const assigned = target.startsWith('c-') ? undefined : await assignment(target, owner);
    const evidence = assigned ? await reportState(assigned, target, owner) : await council.identity(target);
    const role = !assigned ? 'council' : assigned.metadata['review_head'] ? 'reviewer' : 'worker';
    const facts = { name: target, role, bead: assigned?.id ?? '', address: null, state: 'gone', status: 'gone', ...evidence };
    emit(json, facts, `name=${target} status=gone result=${evidence.result}`);
    return;
  }
  const { status, bg } = await effectiveStatus(term);
  // Self stays terminal-only (no beads); a named agent resolves its assignment once for both family and bead.
  const bead = self || roleOf(term) === 'council' ? undefined : await currentBead(term.name, envOf(term, 'ORCH_BEAD'));
  const common = {
    role: self ? 'self' : roleOf(term),
    name: term.name, address: term.address, harness: kindOf(term) || 'unknown',
    family: await familyOf(term, { bead }) ?? 'unknown', state: term.state, status: term.state === 'finished' ? 'finished' : status || 'unknown',
  };
  const owner = term.labels['orch'];
  const details = !self && roleOf(term) === 'council' ? await council.identity(term.name, term)
    : bead && isTerminalId(owner) && owner === callerId() ? await reportState(await show(bead), term.name, owner) : {};
  const facts = self ? { ...common, model: str(term.labels['model']) } : {
    ...common, ...details, ...bg > 0 ? { bg } : {}, turn: term.turn, bead: bead ?? '', worktree: term.cwd,
  };
  if (json) console.log(JSON.stringify(facts));
  else console.log(Object.entries(facts).filter(([key]) => key !== 'address').map(([key, value]) => `${key}=${encode(String(value))}`).join(' '));
}

async function readScreen({ lines }: { readonly lines: string }, target: string): Promise<void> {
  if (!/^[1-9]\d*$/.test(lines)) usage('--lines takes a positive number');
  const term = await readable(target) ?? refused(`agent ${target} not found`, { error: 'agent_not_found' });
  const text = await hc(['read', term.address, '--lines', String(Math.min(Number(lines), 500))]);
  process.stdout.write(text);
}

const live = (term: Terminal) => term.state === 'live';
const ready = (term: Terminal) => live(term) && (term.status === 'idle' || term.status === 'done');
const blocked = (term: Terminal) => live(term) && (term.status === 'blocked' || term.status === 'error');
const note = (bead: string, name: string, instruction: string) =>
  `Run orch agent context and follow event=re-instructed comment ${instruction} with agent=${name} for bead ${bead}. Follow it, report on that bead, then end your turn; never hc send to the orchestrator.`;
const savedLabels = (term: Terminal) => Object.entries(term.labels).flatMap(([k, v]) => typeof v === 'string'
  && (!/^(resume(?:\.pid)?|hibernated|hibernate|settled|snoozed|orch\.in|where)$|^herdr\./.test(k) || (k === 'hibernate' && v === 'ok')) ? [[k, v] as const] : []);

async function send(flags: SendFlags, target: string): Promise<void> {
  if (flags.skill && flags.handoff) usage('--skill cannot accompany --handoff');
  if (flags.clear && flags.handoff) usage('--clear and --handoff are mutually exclusive');
  if (target.startsWith('c-')) {
    if (flags.ack !== undefined || flags.skill || flags.clear || flags.handoff) usage('council follow-ups take only --file and output flags');
    return council.ask(flags, target);
  }
  const file = flags.file;
  const owner = await requireOrchestrator();
  const text = await readInput(file);
  if (!text.trim()) usage('empty instruction');
  if (/^\s*\//.test(text)) refused('slash_text: an instruction cannot start with /; use compact or send --clear');
  // A closed worker keeps its assignment and checkout; send resumes its saved session.
  const closed = !await namedAgent(publicName(target), owner);
  if (closed && (flags.clear || flags.handoff)) usage(`${target} is closed; send without --clear or --handoff to resume it`);
  const anchor = closed ? undefined : await owned(target, owner, /^[wr]-/);
  const [epic] = flags.clear || flags.handoff || closed ? await activeEpics(owner) : [];
  const saved = closed ? savedSession((await assignment(target, owner, true)).metadata) : undefined;
  const agy = anchor ? anchor.state === 'finished' && kindOf(anchor) === 'agy' : saved?.kind === 'agy';
  await withLocks({ session: owner, ...(epic ? { group: { kind: 'epic', id: epic.id } } : {}), ...(agy ? { exclusive: 'agy' } : {}) }, async () => {
    let term = anchor && await owned(target, owner, /^[wr]-/);
    if (anchor ? term?.address !== anchor.address : await namedAgent(publicName(target), owner)) refused('agent changed', { error: 'agent_state_changed' });
    if (term?.state === 'finished' && kindOf(term) === 'agy' && !agy) refused('agent state changed; retry agent send', { error: 'agent_state_changed' });
    if (term && blocked(term)) refused(`blocked: ${term.name} is ${term.status} on a dialog`,
      { error: 'agent_blocked', next: `orch agent screen ${term.name}` });
    const name = term?.name ?? target;
    const current = await assignment(name, owner, !flags.clear && !flags.handoff);
    const reviewer = name.startsWith('r-');
    if (reviewer && !term && current.status !== 'closed') refused('review still open', { error: 'review_assignment_changed' });
    if (term && (term.labels['orch-conversation'] || (reviewer && current.status === 'closed'))) {
      await checkConversation(term, current);
    }
    const inactive = current.status !== 'in_progress';
    if (inactive) {
      if (flags.ack) refused('cannot acknowledge a report on an inactive assignment', { error: 'not_assigned' });
      console.error(`warning: bead ${current.id} is ${current.status}; resuming conversation only, without write authority`);
    }
    const bead = current.id;
    const ack = flags.ack;
    if (ack && current.metadata['review_request']) refused('review_ack_denied: only the requesting worker can acknowledge this review');
    if (ack !== undefined && !await assignedReport(current, ack)) refused('--ack must identify a report on the current bead by its assigned agent', { error: 'ack_report_mismatch' });
    if (term && roleOf(term) === 'worker' && envOf(term, 'ORCH_BEAD') !== bead) refused('worker assignment changed', { error: 'not_assigned' });
    const delivered = async (address: TerminalId, instruction: string) => {
      if (ack !== undefined) await record(bead, owner, `event=acked report=${encode(ack)}`);
      await stamp(address, 're-instructed');
      const result = { address, result: 'working', instruction };
      emit(flags.json, result, flags.handoff ? `agent ${name}: handed off` : `Sent to ${name} at ${address} (instruction ${instruction})`);
    };
    // A question about completed work must not supersede its report.
    const event = inactive ? 'conversation' : 're-instructed';
    const skillField = flags.skill ? ' skill=' + flags.skill : '';
    const message = (instruction: string) => inactive
      ? `Bead ${bead} is ${current.status}. Answer in this conversation only. Read orch agent context for comment ${instruction}. Do not modify files, report, or reopen the bead.`
      : note(bead, name, instruction);
    if (!term || (term.state === 'finished' && !flags.clear && !flags.handoff)) {
      const resumed = term ? resumeOf(term) : savedSession(current.metadata)
        ?? refused(`${name} saved no resumable session; ${reviewer ? 'start a new review round' : `restart it with orch agent start worker --task ${bead}`}`, { error: 'resume_session_missing' });
      if (resumed.kind === 'agy' && !agy) refused('resume program changed; retry agent send', { error: 'resume_program_changed' });
      if (!term && (resumed.kind !== saved?.kind || resumed.session !== saved.session)) refused('saved session changed; retry agent send', { error: 'agent_state_changed' });
      const project = field(current.metadata, 'worktree');
      const checkout = term?.cwd || project;
      if (!checkout) refused(`${bead} records no worktree`, { error: 'worktree_missing' });
      const retained = await realpath(checkout).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' || !inactive) throw error;
        return undefined;
      });
      // Pi and Claude resolve saved sessions by project. Restore only the original empty directory.
      const cwd = retained ?? checkout;
      let scratch = str(term?.labels['orch-conversation']);
      if (reviewer && inactive && retained && !term) {
        refused('unexpected review conversation directory', { error: 'worktree_mismatch' });
      }
      const identity = current.metadata['checkout_identity'];
      if (!reviewer && retained && identity !== undefined && await checkoutIdentity(retained, bead).catch(() => undefined) !== identity) {
        refused('replacement worktree: checkout identity changed', { error: 'worktree_replaced' });
      }
      if (!retained) {
        const repo = field(current.metadata, 'repo');
        if (!repo || cwd !== join(await worktreeRoot(repo), name)) refused('invalid conversation directory', { error: 'worktree_mismatch' });
        await mkdir(cwd, { mode: 0o700 });
        scratch = await directoryId(cwd);
      }
      const l: Launch = { name, cwd, kind: resumed.kind, bead, session: resumed.session, conversation: inactive };
      const labels = [`orch-role=${term ? roleOf(term) : reviewer ? 'reviewer' : 'worker'}`];
      if (scratch) labels.push(`orch-conversation=${scratch}`);
      let instruction: string;
      let address: TerminalId;
      try {
        await launchGuards(l, owner);
        instruction = await record(bead, owner, `event=${event} agent=${name} session=${encode(resumed.session)} kind=${resumed.kind} worktree=${encode(l.cwd)}${skillField}`, text);
        address = await launch(l, owner, { context: 'orch:worker', labels, prompt: bootstrap(message(instruction), l, flags.skill), args: recordedModelArgs(resumed.kind, current.metadata) });
      } catch (error) {
        if (!retained && scratch && error instanceof CommandError && error.code !== 3) await removeConversationDir(cwd, scratch);
        throw error;
      }
      const result = await confirm(address, l);
      if (result !== 'working') uncertain(`revived ${name} as ${address} but its turn is ${result}; previous agent kept`);
      // After a confirmed resume the new terminal owns the session until its next close.
      if (!term) await update(bead, { actor: `o-${owner}`, ifAssignee: name, unset: ['resume_kind', 'resume_session'] });
      await record(bead, owner, `event=rebound agent=${name} terminal=${address}`);
      if (term) {
        try { await hc(['rm', term.address]); }
        catch (error) { if (error instanceof CommandError) uncertain(`delivery confirmed but could not remove ${term.address}: ${error.message}`); throw error; }
      }
      return delivered(address, instruction);
    }
    const kind = kindOf(term);
    if (flags.clear || flags.handoff) {
      const before = await contextScreen(term, flags.clear ? 'clear' : 'handoff');
      await slot(owner, name);
      if (flags.handoff) {
        const instruction = await handoff(term, owner, bead, kind, before, text);
        return delivered(term.address, instruction);
      }
      if (flags.skill) await requireEmptyPrompt(term);
      await typeCommand(term.address, '/new');
      const after = await settle(term, before, kind === 'pi' ? newMarker.pi : newMarker.claude);
      if (!after && kind !== 'pi') uncertain(`${name} exited after /new`);
      if (!after) {
        const { address, instruction } = await restartPi(term, owner, bead, { text, skill: flags.skill });
        return delivered(address, instruction);
      }
      term = after;
    }
    if (!flags.clear) await slot(owner, name);
    const instruction = await record(bead, owner, `event=${event} agent=${name} terminal=${term.address}${skillField}`, text);
    const prompt = flags.clear ? bootstrap(message(instruction), { kind }) : message(instruction);
    try { await sendPointer(term, prompt, flags.skill); }
    catch (error) {
      if (error instanceof CommandError && error.info.error === 'prompt_not_empty') throw error;
      if (error instanceof CommandError) uncertain(`delivery to ${name} failed after recording the instruction: ${error.message}`);
      throw error;
    }
    const result = await confirm(term.address, { name, cwd: term.cwd, kind, bead }, term);
    if (result !== 'working') uncertain(`delivery to ${name} not confirmed: ${result}`);
    await delivered(term.address, instruction);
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
    const now = await maybeTerminal(term.address) ?? uncertain(`agent ${term.name}: process vanished`);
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
async function restartPi(term: Terminal, owner: TerminalId, bead: BeadId, { text, skill }: { text: string; skill: string | undefined }) {
  const l: Launch = { name: term.name, cwd: await realpath(term.cwd), kind: 'pi', bead };
  await launchGuards(l, owner);
  const row = await show(bead);
  const instruction = await record(bead, owner, `event=re-instructed agent=${term.name} terminal=${term.address}${skill ? ' skill=' + skill : ''}`, text);
  const address = await launch(l, owner, { context: 'orch:worker', labels: [`orch-role=${roleOf(term)}`], prompt: bootstrap(note(bead, term.name, instruction), l, skill), args: recordedModelArgs('pi', row.metadata) });
  if (await confirm(address, l) !== 'working') uncertain(`restarted ${term.name} as ${address} after /new exited Pi, but no turn started`);
  await hc(['rm', term.address]).catch(() => uncertain(`delivery confirmed but could not remove ${term.address}`));
  return { address, instruction };
}

const newMarker = { pi: /\bNew session started\b/, claude: /\b(?:Conversation cleared|Claude Code v\d+\.)/ } as const;

async function contextScreen(term: Terminal, verb: string) {
  if (!live(term)) refused(`${term.name} is ${term.state}; revive it first`, { error: 'agent_not_live' });
  if ((await effectiveStatus(term)).status === 'working') refused(`working: ${term.name} is mid-turn; orch agent interrupt ${term.name} first`);
  if (blocked(term)) refused(`blocked: ${term.name} is ${term.status} on a dialog`,
    { error: 'agent_blocked', next: `orch agent screen ${term.name}` });
  const kind = kindOf(term);
  if (!ready(term)) refused(`${term.name} is not idle`, { error: 'agent_not_idle' });
  if (kind !== 'pi' && kind !== 'claude') refused(`no verified ${verb} flow for ${kind || 'this agent kind'}`, { error: 'context_flow_unverified' });
  const before = await screen(term.address);
  if (!before.length || compacting(before)) refused(`${term.name} has no readable, settled screen`, { error: 'screen_not_settled' });
  return before;
}

async function compact({ file, json }: { readonly file?: string; readonly json: boolean }, target: string) {
  if (target.startsWith('c-')) refused('council does not support compaction', { error: 'context_flow_unverified' });
  const owner = await requireOrchestrator();
  const text = file ? (await readInput(file)).trim() : '';
  const [epic] = await activeEpics(owner);
  await withLocks({ session: owner, ...(epic ? { group: { kind: 'epic', id: epic.id } } : {}) }, async () => {
    const term = await owned(target, owner, /^[wr]-/);
    const before = await contextScreen(term, 'compact');
    if (/[\r\n]/.test(text)) refused('compact --file must hold a one-line compaction prompt', { error: 'multiline_compact_instructions' });
    await typeCommand(term.address, text ? `/compact ${text}` : '/compact');
    await settle(term, before, /\b(?:Compacted|Conversation compacted)\b/);
    emit(json, { agent: term.name, context: 'compacted' }, `agent ${term.name}: compacted`);
  });
}

async function handoff(term: Terminal, owner: TerminalId, bead: BeadId, kind: string, before: readonly string[], text: string) {
  const instruction = await record(bead, owner, `event=re-instructed agent=${term.name} terminal=${term.address} handoff=true`, text);
  if (kind === 'pi') {
    const request = `Run orch agent context and follow event=re-instructed comment ${instruction} with agent=${term.name} for bead ${bead}.`;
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
    await hc(['send', fresh.address, `Read the handoff document at ${document}, then follow your assignment. ${note(bead, term.name, instruction)}`]);
    if (await confirm(fresh.address, { name: term.name, cwd: term.cwd, kind, bead }, fresh) !== 'working') uncertain('Claude handoff prompt did not start a turn');
  }
  return instruction;
}

async function interrupt({ json }: { readonly json: boolean }, target: string): Promise<void> {
  const term = await owned(target, await requireOrchestrator(), /^[wrc]-/);
  if (!live(term)) refused(`${term.name} is ${term.state}`, { error: 'agent_not_live' });
  await hc(['interrupt', term.address]);
  emit(json, { agent: term.name, status: 'idle' }, `agent ${term.name}: interrupted`);
}

async function checkConversation(term: Terminal, bead: Bead) {
  const id = str(term.labels['orch-conversation']);
  if (!id || envOf(term, 'ORCH_BEAD') !== bead.id || bead.status === 'in_progress') {
    refused('conversation assignment changed', { error: 'not_assigned' });
  }
  if (term.cwd !== field(bead.metadata, 'worktree') || await realpath(term.cwd) !== term.cwd || await directoryId(term.cwd) !== id) {
    refused('conversation directory changed', { error: 'worktree_mismatch' });
  }
}

async function directoryId(path: string) {
  const { dev, ino } = await stat(path, { bigint: true });
  return `${dev}:${ino}`;
}

async function removeConversationDir(path: string, id: string) {
  try {
    if (await directoryId(path) === id) await rmdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`warning: retained conversation directory ${path}`);
  }
}

async function kill({ json }: Output, term: Terminal): Promise<void> {
  const info = { error: 'uncertain', next: `orch agent status ${term.name}` };
  if (live(term)) {
    try { await hc(['kill', term.address]); }
    catch (error) { if (!(error instanceof CommandError)) throw error; }
    const after = await maybeTerminal(term.address);
    if (after?.state === 'live') uncertain(`stop_unknown: ${term.name} (${term.address}) is still live after hc kill`, info);
  }
  try { await hc(['rm', term.address]); }
  catch (error) { if (!(error instanceof CommandError) || error.code !== 3) uncertain(`stop_unknown: hc rm ${term.address} failed`, info); }
  if (await maybeTerminal(term.address)) uncertain(`stop_unknown: ${term.address} still exists`, info);
  const scratch = str(term.labels['orch-conversation']);
  if (scratch) await removeConversationDir(term.cwd, scratch);
  emit(json, { agent: term.name, stopped: true }, `agent ${term.name}: stopped`);
}

/** herdr-app revives an `orch-context=orch:worker` terminal by address and uses the returned address. */
async function revive({ json }: Output, target: string): Promise<void> {
  if (target === 'self') refused('self is only accepted by agent status', { error: 'self_requires_status' });
  if (!executable('hc')) refused('hc not found on PATH', { error: 'hc_missing' });
  const caller = callerId();
  if (isTerminalId(caller) && (await callerTerminal(addressOf(caller))).isWorker) refused('role_denied: a worker or reviewer cannot revive agents');
  const anchor = (/^[wrc]-/.test(target) ? await namedAgent(publicName(target), isTerminalId(caller) ? caller : undefined) : await maybeTerminal(target))
    ?? refused('finished agent not found', { error: 'agent_not_found' });
  if (anchor.name.startsWith('c-')) refused(`council ${anchor.name} cannot be revived`, { error: 'consultant_cannot_revive' });
  if ((isTerminalId(caller) && caller !== anchor.labels['orch']) || (anchor.address !== target && (!isTerminalId(caller) || anchor.name !== target))) {
    refused('revive by name requires the owning orchestrator', { error: 'agent_owner_mismatch' });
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
    if (old.state !== 'finished') refused('agent is still running', { error: 'agent_still_running' });
    const resumed = resumeOf(old);
    if (resumed.kind === 'agy' && !agy) refused('resume program changed; retry revive', { error: 'resume_program_changed' });
    const name = agentName(old.name), cwd = await realpath(old.cwd), savedPath = value('PATH');
    // A reviewer moves to a new bead each round: revive for the current assignment, not the launch bead.
    const bead = await currentBead(name, launchedFor) ?? launchedFor;
    const row = await show(bead);
    if (old.labels['orch-conversation']) await checkConversation(old, row);
    const { status, metadata } = row;
    if (status !== 'in_progress') console.error(`warning: bead ${bead} is ${status}; resuming conversation only, without write authority`);
    await launchGuards({ name, cwd, kind: resumed.kind, bead, session: resumed.session, conversation: !!old.labels['orch-conversation'], program: resumed.program, ...(savedPath === undefined ? {} : { savedPath }) }, owner);
    const resumeArgv = argvParts(str(old.labels['resume']).trim().split(/\s+/)).cmd;
    const flag = modelFlag(resumed.kind);
    const model = resumeArgv.some((word) => word === flag || word.startsWith(`${flag}=`)) ? [] : recordedModelArgs(resumed.kind, metadata);
    const env = saved.map((entry) => entry.startsWith('ORCH_BEAD=') ? `ORCH_BEAD=${bead}` : entry);
    const next = await relaunch(old, { cwd, labels: savedLabels(old), argv: [...env, ...resumeArgv, ...model] });
    const replacement = await snapshot(next);
    if (replacement.state !== 'live') {
      await refuseMissingProgram(replacement, resumed.kind);
      uncertain(`replacement ${next} is not live; previous agent kept`);
    }
    await record(bead, owner, `event=rebound agent=${name} terminal=${next}`);
    await hc(['rm', old.address]);
    emit(json, { address: next }, `Revived ${name} at ${next}`);
  });
}

const subject = { kind: 'tuple', parameters: [{ placeholder: 'name', brief: 'Agent name.', parse: (name: string) => name === 'self' ? name : publicName(name) }] } as const;

type Output = { json: boolean };

async function agentActivity(term: Terminal) {
  return live(term) ? (await effectiveStatus(term)).status || 'unknown' : term.state;
}

async function listAgents({ role, json }: Output & { role?: Role }) {
  const owner = currentOwner() ?? hostTerminal();
  const rows: { name: string; role: Role; status: string; address: string | null; head?: string; bead?: string; answer?: string; question?: number; same_family?: boolean | 'unknown' }[] = [];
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
      const same = bead.metadata['same_family'];
      rows.push({ name, role: kind, ...(kind === 'reviewer' ? { head: str(bead.metadata['review_head']), same_family: typeof same === 'boolean' ? same : 'unknown' } : {}), bead: bead.id, address: term?.address ?? null, status: term ? await agentActivity(term) : 'gone' });
    }
    for (const term of terms) {
      const kind = roleOf(term);
      if ((!role || role === kind) && !rows.some(row => row.address === term.address)) {
        rows.push({ name: term.name, role: kind, address: term.address, status: await agentActivity(term), ...(kind === 'reviewer' ? { same_family: 'unknown' } : {}) });
      }
    }
  }
  const text = rows.map(row => Object.entries(row).filter(([key]) => key !== 'address')
    .map(([key, value]) => `${key}=${encode(String(value ?? '-'))}`).join(' ')).join('\n');
  emit(json, rows, text);
}

async function assignment(name: string, owner: TerminalId, allowInactive = false) {
  return (await assignedWork(name, owner, allowInactive)).bead;
}

async function assignedWork(name: string, owner: TerminalId, allowInactive = false) {
  agentName(name);
  let id = await currentBead(name);
  if (!id && allowInactive && name.startsWith('r-')) {
    const { bead } = await closedReview(name, owner);
    if (bead.assignee !== name || bead.status !== 'closed') refused('review assignment changed', { error: 'review_assignment_changed' });
    return { bead, root: await workRoot(bead) };
  }
  const resume = allowInactive && name.startsWith('w-');
  if (!id && resume) {
    const [found, other] = await readBeads(['list', '--assignee', name, '--all', '--brief', '--limit', '2']);
    if (other) refused(`multiple assignments for ${name}`, { error: 'ambiguous_assignment' });
    id = found?.id;
  }
  const bead = await show(id ?? refused(`no current assignment for ${name}`, { error: 'current_bead_missing' }));
  if (bead.assignee !== name || (!resume && bead.status !== 'in_progress')) refused('assignment changed', { error: 'not_assigned' });
  // Workers belong to an epic directly or through a single batch. Reviews record their owner directly.
  const root = await workRoot(bead);
  if (root.metadata['session'] !== owner) refused('assignment belongs to another session', { error: 'agent_owner_mismatch' });
  return { bead, root };
}

async function result({ json, report: id }: Output & { readonly report?: string }, name: string) {
  if (name.startsWith('c-')) {
    if (id !== undefined) usage('council answers do not take --report');
    return council.councilResult(name, json);
  }
  const caller = await callerTerminal();
  const worker = caller.isWorker ? landingWorker(caller) : undefined;
  const owner = worker?.owner ?? await requireOrchestrator();
  const { bead, root } = await assignedWork(name, owner, true);
  if (worker) await requireReviewRecipient(bead, worker);
  const review = Boolean(bead.metadata['review_head']);
  if (id === undefined && review && !bead.metadata['review_request']) return findings(json, bead.id, owner);
  let source = bead.id;
  let report = id === undefined ? (await currentReports(bead.id, name, root)).at(-1) : await assignedReport(bead, id);
  if (!report && id !== undefined && review) {
    for (const round of await priorRounds(bead, owner)) {
      if (worker && round.metadata['review_task'] !== bead.metadata['review_task']) continue;
      report = await assignedReport(round, id);
      if (report) {
        source = round.id;
        break;
      }
    }
  }
  if (!report) {
    if (id !== undefined) refused('--report must identify a report by the assigned agent on this assignment or a linked prior review round', { error: 'report_mismatch' });
    throw new CommandError('pending: no current report', 6);
  }
  const { notes64, ...fields } = Object.fromEntries(report.fields);
  const notes = review ? reviewReportNotes(notes64) : undefined;
  const text = notes === undefined ? report.comment.text : report.comment.text.replace(/ notes64=[A-Za-z0-9+/=]*(?=\n|$)/, '')
    + (notes ? `\n\nReview notes:\n${notes}` : '');
  emit(json, { ...fields, name, bead: source, report: report.comment.id, body: report.body, ...(!!bead.metadata['review_request'] && fields['kind'] === 'done' && { findings: parseFindings(report.body, 'stored') }), ...(notes === undefined ? {} : { notes }) }, text);
}

async function watchAgent(flags: Output & { timeout?: string }, name: string) {
  if (name.startsWith('c-')) return council.watch(flags, name);
  const timeout = flags.timeout === undefined ? undefined : duration(flags.timeout);
  const response = await bounded(timeout, new CommandError(`watch timed out for ${name}`, 6, '', { error: 'timeout' }), async signal => {
    const owner = await requireOrchestrator();
    const { bead, root } = await assignedWork(name, owner);
    const head = str(bead.metadata['review_head']);
    for (;;) {
      const report = (await currentReports(bead.id, name, root, head, signal)).findLast(e => head || wakesLead(bead, e.fields.get('kind')));
      if (report) {
        if (await currentBead(name, undefined, signal) !== bead.id) refused('assignment changed', { error: 'not_assigned' });
        return { name, bead: bead.id, report: report.comment.id, status: report.fields.get('kind') };
      }
      const term = await owned(name, owner, /^[wr]-/, signal);
      if (blocked(term)) refused('agent blocked on a dialog', { error: 'agent_blocked' });
      if (!live(term)) refused('agent stopped without reporting', { error: 'agent_not_live' });
      await timers.setTimeout(1000, undefined, { signal });
      if (await currentBead(name, undefined, signal) !== bead.id) refused('assignment changed', { error: 'not_assigned' });
    }
  });
  emit(flags.json, response, `bead=${response.bead} report=${response.report} status=${response.status}`);
}

async function closeAgent(flags: Output, name: string) {
  if (name.startsWith('c-')) return council.close(flags, name);
  if (name.startsWith('r-')) {
    const owner = await requireOrchestrator();
    if (await currentBead(name)) return closeReview(flags, name);
    return withLocks({ session: owner }, async () => {
      const bead = await assignment(name, owner, true);
      const term = await owned(name, owner, /^r-/);
      if (bead.status !== 'closed' || !term.labels['orch-conversation'] || envOf(term, 'ORCH_BEAD') !== bead.id) {
        refused('review conversation changed', { error: 'review_assignment_changed' });
      }
      await saveSession(bead.id, `o-${owner}`, term);
      await kill(flags, term);
    });
  }
  const owner = await requireOrchestrator();
  const bead = await assignment(name, owner, true);
  if (bead.metadata['review_head']) refused('worker assignment expected', { error: 'not_assigned' });
  const worker = await owned(name, owner, /^w-/);
  if (envOf(worker, 'ORCH_BEAD') !== bead.id) refused('worker assignment changed', { error: 'not_assigned' });
  await saveSession(bead.id, `o-${owner}`, worker);
  return kill(flags, worker);
}

export const routes = buildRouteMap({
  docs: { brief: 'Inspect or control an agent.' },
  routes: {
    start: buildRouteMap({
      docs: { brief: 'Start a worker, reviewer or council.' },
      routes: { worker: startWorker, reviewer: startReviewer, council: council.startCouncil },
    }),
    context: agentContextCommand,
    'request-review': requestReview,
    report: reportCommand,
    notes: notesCommand,
    round: roundCommand,
    ls: buildCommand({
      func: listAgents,
      parameters: { flags: { role: { kind: 'enum', values: ['worker', 'reviewer', 'council'], optional: true, brief: 'Filter by role.' }, ...outputFlags } },
      docs: { brief: 'List owned agents and recoverable assignments.', ...usageLine('[--role <worker|reviewer|council>] [--json | --text]') },
    }),
    watch: buildCommand({
      func: watchAgent,
      parameters: { positional: subject, flags: { timeout: stringFlag('Return pending after this duration.', 'dur'), ...outputFlags } },
      docs: { brief: 'Wait for a report or answer.', ...usageLine('<name> [--timeout <dur>] [--json | --text]') },
    }),
    result: buildCommand({
      func: result,
      parameters: { positional: subject, flags: { report: stringFlag('Read the report with this exact ID.', 'report-id'), ...outputFlags } },
      docs: { brief: 'Read evidence without acknowledging reports.', ...usageLine('<name> [--report <report-id>] [--json | --text]') },
    }),
    close: buildCommand({
      func: closeAgent,
      parameters: { positional: subject, flags: { ...outputFlags } },
      docs: { brief: 'Release the agent and save its harness session; agent send or agent round resumes it. Worker claims, worktrees and branches are retained.', ...usageLine('<name> [--json | --text]') },
    }),
    status: buildCommand({
      func: statusOfAgent,
      parameters: { positional: subject, flags: { ...outputFlags } },
      docs: { brief: 'Inspect activity and result availability. Use self for the caller.', ...usageLine('<name> [--json | --text]') },
    }),
    screen: buildCommand({
      func: readScreen,
      parameters: { positional: subject, flags: { lines: { kind: 'parsed', parse: String, default: '60', placeholder: 'n', brief: 'Read this many lines (maximum = 500).' } } },
      docs: { brief: 'Read the agent screen.', ...usageLine('<name> [--lines <n>]') },
    }),
    send: buildCommand({
      func: send,
      parameters: { positional: subject, flags: {
        ...outputFlags, file: requiredFlag('Read instructions from a file or stdin (-).', 'path|-'),
        skill: skillFlag,
        clear: { kind: 'boolean', default: false, brief: 'Clear history before sending.' },
        handoff: { kind: 'boolean', default: false, brief: 'Summarize history and send in a fresh context.' },
        ack: stringFlag('Acknowledge a report after confirmed delivery.', 'report-id'),
      } },
      docs: { brief: 'Send instructions or resume a saved conversation. Inactive assignments remain read-only.', ...usageLine('<name> --file <path|-> [--skill <name>] [--clear | --handoff] [--ack <report-id>] [--json | --text]') },
    }),
    compact: buildCommand({
      func: compact,
      parameters: { positional: subject, flags: { file: stringFlag('Read the one-line compaction prompt (what the summary must preserve) from a file or stdin (-).', 'path|-'), ...outputFlags } },
      docs: { brief: 'Compact the active context.', ...usageLine('<name> [--file <path|->] [--json | --text]') },
    }),
    interrupt: buildCommand({
      func: interrupt,
      parameters: { positional: subject, flags: { ...outputFlags } },
      docs: { brief: 'Interrupt the active turn.', ...usageLine('<name> [--json | --text]') },
    }),
    kill: buildCommand({
      func: async (flags: Output, name: string) => kill(flags, await owned(name, await requireOrchestrator(), /^[wrc]-/)),
      parameters: { positional: subject, flags: { ...outputFlags } },
      docs: { brief: 'Remove the process and resume data. Keep the assignment and checkout.', ...usageLine('<name> [--json | --text]') },
    }),
    revive: buildCommand({
      func: revive,
      parameters: { positional: { kind: 'tuple', parameters: [{ placeholder: 'name', brief: 'Agent name.', parse: String }] }, flags: { ...outputFlags } },
      docs: { brief: 'Resume a finished agent with saved resume data.', ...usageLine('<name> [--json | --text]') },
    }),
    models,
  },
});
