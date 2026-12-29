import { buildCommand } from '@stricli/core';
import { effectiveStatus, fleet, refuse } from './activity.ts';
import { activeEpics, comments, isBeadId, metadataField, revisionOf, update, ownsReceipt, previousOwners, readBeads, show, type Bead, type BeadId } from './bd.ts';
import { bindingOf, isConversation, requireOrchestrator, withLocks } from './conversation.ts';
import { CommandError, sha256, usage } from './exec.ts';
import { emit, outputFlags, stringFlag, usageLine } from './flags.ts';
import type { TerminalId } from './hc.ts';

function held(reason: string): never {
  refuse(`takeover prohibited: ${reason}`, 1, { error: 'takeover_blocked' });
}

async function inactiveWork(epic: Bead) {
  const rows: Bead[] = [];
  const pending = [epic.id];
  const seen = new Set(pending);
  while (pending.length) {
    const parent = pending.pop()!;
    for (const child of await readBeads(['list', '--parent', parent, '--all', '--limit', '0'])) {
      if (seen.has(child.id) || child.parents.length !== 1 || child.parents[0] !== parent) held('ambiguous work hierarchy');
      seen.add(child.id);
      pending.push(child.id);
      rows.push(child);
    }
  }
  const reviews = await readBeads(['list', ...metadataField('scoped_epic', epic.id), '--all', '--limit', '0']);
  for (const row of [...rows, ...reviews]) {
    if (row.metadata['cleanup_pending'] || row.metadata['blocked_question']) held(`${row.id} needs cleanup or a decision`);
    if (row.status === 'closed') {
      if (row.issueType === 'epic') continue;
      const review = reviews.includes(row);
      // Earlier rounds keep the same checkout until the final round is reaped.
      if (review && row.metadata['review_agent'] && row.metadata['worktree'] && reviews.some(next => next.metadata['review_previous'] === row.id
        && next.metadata['worktree'] === row.metadata['worktree']
        && next.metadata['review_agent'] === row.metadata['review_agent']
        && Number(next.metadata['round']) === Number(row.metadata['round']) + 1)) continue;
      const pattern = review ? /^event=reaped\b/ : /^event=settled result=succeeded(?:\s|$)/;
      if (!(await comments(row.id)).some(c => ownsReceipt(epic, c.author) && pattern.test(c.text))) {
        held(`${row.id} lacks completion evidence`);
      }
    } else if (reviews.includes(row) || row.assignee || !['open', 'deferred'].includes(row.status) || row.metadata['worktree']) {
      held(`${row.id} is assigned, active or unresolved`);
    }
  }
  if (!rows.some(row => row.status !== 'closed' && row.issueType !== 'epic')) held('no outstanding inactive tasks');
  return [...rows, ...reviews].sort((a, b) => a.id.localeCompare(b.id));
}

async function inspect(id: BeadId, source: TerminalId, destination: TerminalId) {
  const revision = await revisionOf(id);
  const epic = await show(id);
  if (epic.issueType !== 'epic' || epic.status !== 'open' || epic.session !== source || epic.assignee) held('expected an open, unclaimed work epic with unchanged owner');
  if ((await activeEpics(destination)).length) held('destination already has an open epic');
  const target = await bindingOf(destination);
  if (!target?.settings) held('enable destination mode first');
  const work = await inactiveWork(epic);
  const sourceBinding = await bindingOf(source);
  if (!sourceBinding) held('source binding unavailable');
  const terms = await fleet();
  for (const term of terms) {
    if (term.labels['orch-epic'] === id || (term.labels['orch'] === source && !term.name.startsWith('c-'))) {
      held(`close attached agent ${term.name} first`);
    }
    const switched = term.address === target.terminal && term.labels['orch-owner'] === destination;
    if (term.state === 'live' && !switched && (term.address === sourceBinding.terminal || term.labels['orch-owner'] === source)) {
      const activity = await effectiveStatus(term);
      if (sourceBinding.settings || !['idle','done'].includes(activity.status) || Number(term.labels['bg'] ?? '0') !== 0) {
        held('source still supervising or busy');
      }
    }
  }
  const tasks = work.map(row => ({ id: row.id, title: row.title, status: row.status, mode: row.metadata['mode'] ?? null,
    delivery: row.metadata['delivery'] ?? null, target: row.metadata['target'] ?? null }));
  const summary = { epic: id, title: epic.title, source, destination, settings: target.settings, tasks };
  const approval = sha256(JSON.stringify({ summary, revision, work, sourceBinding, target }));
  return { summary, approval, revision, owners: [...new Set([...previousOwners(epic), source])] };
}

export const takeover = buildCommand<{ approve?: string; json: boolean }, readonly [string]>({
  async func({ approve, json }, id) {
    if (!isBeadId(id)) usage('expected an epic ID');
    const destination = await requireOrchestrator();
    const source = (await show(id)).session;
    if (!source || !isConversation(source) || !isConversation(destination) || source === destination) {
      held('requires two different harness conversations');
    }
    await withLocks({ session: destination, transferFrom: source, group: { kind: 'epic', id } }, async () => {
      const { summary, approval, revision, owners } = await inspect(id, source, destination);
      if (approve === undefined) {
        const preview = { ...summary, approval, warning: 'Read the parties, tasks and permissions to the user. Obtain explicit approval before transfer.' };
        return emit(json, preview, [
          `Transfer ${id} · ${summary.title}`, `From  ${source}`, `To    ${destination}`,
          `Mode  ${summary.settings.mode}  Track ${summary.settings.track}  Max ${summary.settings.max ?? 'none'}`,
          ...summary.tasks.map(t => `  ${t.id}  ${t.title}  ${t.status}  ${t.mode ?? '-'}  ${t.delivery ?? '-'}  ${t.target ?? '-'}`),
          preview.warning, `Approval digest  ${approval}`,
        ].join('\n'));
      }
      if (approve !== approval) held('preview changed; request fresh user approval');
      try {
        await update(id, { actor: `o-${destination}`, ifRevision: revision, ifStatus: 'open',
          set: { session: destination, previous_owners: owners.join(',') } });
      } catch (error) {
        if (error instanceof CommandError && error.code === 13) held('revision changed; request fresh user approval');
        throw new CommandError('transfer uncertain; inspect epic ownership before continuing', 3, '', { error: 'takeover_uncertain' });
      }
      emit(json, { ...summary, transferred: true }, `Transferred ${id} from ${source} to ${destination}`);
    });
  },
  parameters: { flags: { approve: stringFlag('Preview digest after explicit user approval.', 'digest'), ...outputFlags },
    positional: { kind: 'tuple', parameters: [{ placeholder: 'epic', brief: 'Inactive work epic.', parse: String }] } },
  docs: { brief: 'Preview or approve transfer of inactive work.', ...usageLine('<epic> [--approve <digest>] [--json | --text]') },
});
