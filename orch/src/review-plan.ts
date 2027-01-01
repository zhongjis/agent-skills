import { field, json, object, type Bead } from './bd.ts';
import { CommandError, usage } from './exec.ts';
import { resolveChoice, reviewType } from './config.ts';
import { selectModel } from './model-selection.ts';
import { efforts, familyOfModel, fixedHarnessFamily } from './models.ts';

export function parseFindings(body: string, source: 'stored' | 'submission' = 'submission') {
  let input: unknown;
  try { input = JSON.parse(body); } catch { usage('submit findings as a JSON array of {id,text,blocking}'); }
  if (!Array.isArray(input)) usage('submit findings as a JSON array of {id,text,blocking}');
  const ids = new Set<string>();
  return input.map((item: unknown) => {
    if (!object(item)) usage('each finding needs id and text');
    const { id, text } = item;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) || ids.has(id)
      || typeof text !== 'string' || !text.trim()) usage('each finding needs a unique ID and nonempty text');
    const blocking = source === 'stored' && item['blocking'] === undefined ? true : item['blocking'];
    if (typeof blocking !== 'boolean') usage('each finding needs a boolean blocking value');
    ids.add(id);
    return { id, text, blocking };
  });
}

type Assignment = { name: string; model: string; harness?: string; effort?: string; focus?: string; confirmSameModelFamily?: boolean };

function assignment(value: unknown): Assignment {
  if (!object(value)) usage('Expected a review scope with name and model');
  const { name, model, harness, effort, focus, confirmSameModelFamily } = value;
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,15}$/.test(name) || typeof model !== 'string'
    || harness !== undefined && typeof harness !== 'string' || effort !== undefined && typeof effort !== 'string'
    || focus !== undefined && typeof focus !== 'string' || confirmSameModelFamily !== undefined && typeof confirmSameModelFamily !== 'boolean') {
    usage('Invalid review scope, model, harness, effort, focus or confirmation');
  }
  selectModel({ harness: harness ?? 'pi', model });
  if (effort !== undefined && !efforts.includes(effort)) usage('Invalid review effort');
  return { name, model, ...(harness && { harness }), ...(effort && { effort }), ...(focus && { focus }),
    ...(confirmSameModelFamily && { confirmSameModelFamily }) };
}

export function parsePlan(input: string) {
  const plan = json(input, '--review-plan');
  if (!object(plan)) usage('--review-plan requires a JSON object');
  const { harness, model, scopes, rounds, focus } = plan;
  if (!Array.isArray(scopes) || !scopes.length || typeof rounds !== 'number' || !Number.isSafeInteger(rounds) || rounds < 1
    || (focus !== undefined && typeof focus !== 'string')) usage('--review-plan needs scopes, positive rounds and optional focus');
  if (scopes.every((s): s is string => typeof s === 'string')) {
    if (typeof harness !== 'string' || typeof model !== 'string' || new Set(scopes).size !== scopes.length) usage('Provide harness, model and unique scope names');
    for (const name of scopes) assignment({ name, harness, model });
    return { harness, model, scopes, rounds, focus };
  }
  if (harness !== undefined || model !== undefined) usage('Set harness and model inside each scope');
  const choices = scopes.map(assignment);
  if (new Set(choices.map(s => s.name)).size !== choices.length) usage('Provide unique scope names');
  return { scopes: choices, rounds, focus };
}

/** Resolve only new plans. Reads of persisted assignments never consult mutable settings. */
export async function pinPlan(input: string) {
  const plan = parsePlan(input);
  if (plan.harness !== undefined) return plan;
  const scopes = await Promise.all(plan.scopes.map(async scope => {
    const { harness, model, effort, allowAuthor } = await resolveChoice(scope, reviewType(scope.name));
    return { ...scope, harness, model, ...(effort && { effort }),
      ...(allowAuthor && { confirmSameModelFamily: true }) };
  }));
  return { ...plan, scopes };
}

export function assignments(plan: ReturnType<typeof parsePlan>): Assignment[] {
  if (plan.harness !== undefined) return plan.scopes.map(name => ({ name, harness: plan.harness, model: plan.model }));
  return plan.scopes;
}

export function checkReviewPlanAuthor(plan: ReturnType<typeof parsePlan>, author: { readonly harness: string; readonly model: string | undefined }) {
  if (author.harness && !['claude', 'codex', 'pi'].includes(author.harness)) {
    throw new CommandError(author.harness + ' lacks a worker inbox; use lead-run reviews without a review plan', 1, '', { error: 'worker_inbox_unsupported' });
  }
  const family = author.model ? familyOfModel(author.model) : fixedHarnessFamily(author.harness);
  for (const scope of assignments(plan)) {
    if (family === familyOfModel(scope.model) && !scope.confirmSameModelFamily) {
      throw new CommandError(`review plan model ${scope.model} is the worker's family ${family}`, 1, '', {
        error: 'same_family', next: 'Choose a different family or confirm the only available family for this scope.',
      });
    }
  }
}

export function recordedReviewAuthor(task: Bead) {
  return { harness: field(task.metadata, 'agent_harness'), model: field(task.metadata, 'model_id') };
}

export function reviewPlan(task: Bead) {
  const raw = task.metadata['review_plan'];
  return raw === undefined ? undefined : parsePlan(typeof raw === 'string' ? raw : JSON.stringify(raw));
}
