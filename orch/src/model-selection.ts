import { addressOf } from './conversation.ts';
import { maybeTerminal, namedAgent, snapshot } from './activity.ts';
import type { Bead } from './bd.ts';
import { field } from './bd.ts';
import { usage } from './exec.ts';
import type { TerminalId } from './hc.ts';
import { familyOf, refused } from './launch.ts';
import { familyOfModel, fixedHarnessFamily, isFamily, isKind } from './models.ts';
import type { Family, Kind } from './models.ts';

type FamilyInput = {
  readonly role: 'reviewer' | 'council';
  readonly owner: TerminalId;
  readonly author?: string;
  readonly confirmSameModelFamily: boolean;
  readonly task?: Bead | undefined;
  readonly excluded?: Family | undefined;
};

type WorkerModel = { readonly kind: Kind; readonly model: string | undefined };
type PendingModel = { readonly kind: Kind; readonly model: string; readonly reviewAgainst: (input: FamilyInput) => Promise<ReviewModel> };
export type ReviewModel = {
  readonly kind: Kind;
  readonly model: string;
  readonly family: Family;
  readonly excluded: Family;
  readonly sameFamily: boolean;
  readonly warning: string | undefined;
};

/** Validate before looking up a host or taking locks; review-like launches resolve family once their context is available. */
export function selectModel(flags: { readonly harness: string; readonly model: string }): PendingModel;
export function selectModel(flags: { readonly harness: string; readonly model?: string }): WorkerModel;
export function selectModel({ harness: kind, model }: { readonly harness: string; readonly model?: string }): WorkerModel | PendingModel {
  if (!isKind(kind)) usage(`unknown agent kind ${kind}`);
  if (model === undefined) return { kind, model };
  if (!model.trim() || model.startsWith('-')) usage(`invalid model ${model}`);
  return { kind, model, reviewAgainst: (input: FamilyInput) => reviewModel({ kind, model }, input) };
}

async function taskWorkerFamily(task: Bead, owner: TerminalId): Promise<Family | undefined> {
  const worker = task.assignee ? await maybeTerminal(task.assignee) : undefined;
  const family = worker?.labels['orch'] === owner ? await familyOf(worker, { bead: undefined }) : undefined;
  return family ?? fixedHarnessFamily(field(task.metadata, 'agent_harness'));
}

async function reviewModel({ kind, model }: { readonly kind: Kind; readonly model: string }, input: FamilyInput): Promise<ReviewModel> {
  const { role, owner, author, task } = input;
  const recorded = task && field(task.metadata, 'model_id');
  const taskFamily = recorded ? familyOfModel(recorded) : undefined;
  let explicit: Family | undefined;
  if (isFamily(author)) explicit = author;
  else if (author !== undefined) {
    const agent = await namedAgent(author, owner) ?? refused(`author agent ${author} not found`, { error: 'author_agent_not_found' });
    explicit = await familyOf(agent, role === 'council' ? { bead: undefined } : undefined) ?? refused(`cannot read the family of author agent ${author}`, {
      error: 'author_family_unknown', next: 'Pass --author <family>.',
    });
  }
  if (task && taskFamily && explicit && explicit !== taskFamily) {
    refused(`--author ${author} conflicts with ${task.id}'s recorded model ${recorded} (family ${taskFamily})`, { error: 'author_family_conflict' });
  }
  const subject = role === 'reviewer' || author !== undefined ? 'author' : 'caller';
  const excluded = taskFamily ?? explicit ?? input.excluded ?? (task && await taskWorkerFamily(task, owner)) ?? await familyOf(await snapshot(addressOf(owner)), { bead: undefined });
  if (!excluded) refused(`cannot read the ${subject} family`, { error: 'model_family_unknown', next: 'Pass --author <agent|family>.' });
  const family = familyOfModel(model);
  const sameFamily = family === excluded;
  if (sameFamily && !input.confirmSameModelFamily) {
    refused(`model ${model} is the ${subject}'s family ${excluded}`, {
      error: 'same_family', next: 'Choose another family or retry with --confirm-same-model-family.',
    });
  }
  return { kind, model, family, excluded, sameFamily,
    warning: sameFamily ? `warning=same_family ${subject}=${excluded} ${role}=${family}` : undefined };
}
