import { field, json, object, type Bead } from './bd.ts';
import { CommandError, usage } from './exec.ts';
import { selectModel } from './model-selection.ts';
import { familyOfModel, fixedHarnessFamily } from './models.ts';

export function parseFindings(body: string) {
  let input: unknown;
  try { input = JSON.parse(body); } catch { usage('submit findings as a JSON array of {id,text}'); }
  if (!Array.isArray(input)) usage('submit findings as a JSON array of {id,text}');
  const ids = new Set<string>();
  return input.map((item: unknown) => {
    if (!object(item)) usage('each finding needs id and text');
    const { id, text } = item;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) || ids.has(id)
      || typeof text !== 'string' || !text.trim()) usage('each finding needs a unique ID and nonempty text');
    ids.add(id);
    return { id, text };
  });
}

export function parsePlan(input: string) {
  const plan = json(input, '--review-plan');
  if (!object(plan)) usage('--review-plan requires a JSON object');
  const { harness, model, scopes, rounds, focus } = plan;
  if (typeof harness !== 'string' || typeof model !== 'string' || !Array.isArray(scopes) || !scopes.length
    || !scopes.every((s): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{0,15}$/.test(s))
    || new Set(scopes).size !== scopes.length || typeof rounds !== 'number' || !Number.isSafeInteger(rounds) || rounds < 1
    || (focus !== undefined && typeof focus !== 'string')) usage('--review-plan needs harness, model, unique scope names in scopes, positive rounds and optional focus');
  selectModel({ harness, model });
  return { harness, model, scopes, rounds, focus };
}

export function checkReviewPlanAuthor(plan: ReturnType<typeof parsePlan>, author: { readonly harness: string; readonly model: string | undefined }) {
  const family = author.model ? familyOfModel(author.model) : fixedHarnessFamily(author.harness);
  if (family === familyOfModel(plan.model)) {
    throw new CommandError(`review plan model ${plan.model} is the worker's family ${family}`, 1, '', {
      error: 'same_family', next: 'Choose a reviewer model from a different family.',
    });
  }
}

export function recordedReviewAuthor(task: Bead) {
  return { harness: field(task.metadata, 'agent_harness'), model: field(task.metadata, 'model_id') };
}

export function reviewPlan(task: Bead) {
  const raw = task.metadata['review_plan'];
  return raw === undefined ? undefined : parsePlan(typeof raw === 'string' ? raw : JSON.stringify(raw));
}
