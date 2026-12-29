import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOML } from 'bun';
import { buildCommand, buildRouteMap } from '@stricli/core';
import { object } from './bd.ts';
import { executable, home, usage } from './exec.ts';
import { emit, outputFlags, usageLine } from './flags.ts';
import { agyActive, refused } from './launch.ts';
import { efforts, familyOfModel, fixedHarnessFamily, isFamily, isKind, listModels, modelArgs, type Family, type Kind } from './models.ts';

type Choice = { harness?: string; model?: string; effort?: string; resume?: string };
type Target = { harness: Kind; model: string; effort?: string };
type Review = 'main' | 'visual';
type Alias = Target & { enabled?: boolean; review?: Partial<Record<Review, Choice>>; fallback?: Target[] };
type Policy = { order: Family[]; allow_author: boolean; optional?: boolean };
type Settings = Partial<Record<Family, Alias>> & { worker?: { default?: Choice }; review?: Partial<Record<Review, Policy>> };

function table(value: unknown, keys: string[], name: string) {
  if (!object(value) || Object.keys(value).some(k => !keys.includes(k))) usage(`Invalid [${name}] in orch/config.toml. Expected ${keys.join(', ')}`);
  return value;
}

function validate(choice: Choice, family?: Family) {
  const { harness, model, effort } = choice;
  if (harness !== undefined && !isKind(harness)) usage('unknown agent kind ' + harness);
  if (effort !== undefined && !efforts.includes(effort)) usage('Invalid effort in orch/config.toml');
  if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.startsWith('-'))) usage('invalid model ' + model);
  if (family && (!harness || !model || isFamily(model) || familyOfModel(model) !== family
    || (fixedHarnessFamily(harness) ?? family) !== family)) usage(`Provide a compatible harness and exact ${family} model in orch/config.toml`);
}

function readSettings() {
  const path = join(process.env['XDG_CONFIG_HOME'] || join(home(), '.config'), 'orch/config.toml');
  let raw: unknown, text: string;
  try { text = readFileSync(path, 'utf8'); raw = TOML.parse(text); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { settings: {} as Settings, text: `# No config at ${path}. Workers default to Pi.` };
    return usage(`Cannot read ${path}: ${String(error)}`);
  }
  if (!object(raw)) usage(`Invalid ${path}`);
  const fields = ['harness', 'model', 'effort'];
  const worker = table(raw['worker'] ?? {}, ['default'], 'worker');
  validate(table(worker['default'] ?? {}, fields, 'worker.default'));
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'worker' || key === 'review') continue;
    if (!isFamily(key)) usage('Unknown model alias ' + key);
    const alias = table(value, [...fields, 'enabled', 'review', 'fallback'], key);
    validate(alias, key);
    if (alias['enabled'] !== undefined && typeof alias['enabled'] !== 'boolean') usage(`Invalid ${key}.enabled`);
    const overrides = table(alias['review'] ?? {}, ['main', 'visual'], key + '.review');
    for (const [type, override] of Object.entries(overrides)) {
      validate({ ...alias, ...table(override, fields, key + '.review.' + type) }, key);
    }
    const alternatives = alias['fallback'] ?? [];
    if (!Array.isArray(alternatives)) usage(`Use [[${key}.fallback]] for alternatives`);
    for (const alt of alternatives) validate(table(alt, fields, key + '.fallback'), key);
  }
  const review = table(raw['review'] ?? {}, ['main', 'visual'], 'review');
  for (const [type, value] of Object.entries(review)) {
    const policy = table(value, ['order', 'allow_author', 'optional'], 'review.' + type);
    const { order, allow_author, optional } = policy;
    if (!Array.isArray(order) || !order.length || new Set(order).size !== order.length || !order.every(k => isFamily(k) && raw[k])
      || typeof allow_author !== 'boolean' || (optional !== undefined && typeof optional !== 'boolean')) usage('Invalid review.' + type + ' policy');
  }
  return { settings: raw as Settings, text };
}

export const config = buildRouteMap({
  docs: { brief: 'Inspect model settings.' },
  routes: { show: buildCommand({
    func: ({ json }: { json: boolean }) => {
      const { settings, text } = readSettings();
      emit(json, settings, text);
    },
    parameters: { flags: { ...outputFlags } },
    docs: { brief: 'Show configured aliases, worker defaults and review preferences.', ...usageLine('[--json | --text]') },
  }) },
});

type Role = 'worker' | 'council' | Review;
export const reviewType = (scope?: string): Review => scope === 'visual' ? 'visual' : 'main';

function nativeChoice({ harness, model, effort }: Choice) {
  if (!isKind(harness)) usage('unknown agent kind ' + harness);
  const fixed = fixedHarnessFamily(harness);
  if (model && fixed && fixed !== familyOfModel(model) && /gpt|gemini|claude|grok/i.test(model)) usage(`${harness} cannot run ${model}`);
  if (model && harness !== 'pi' && model.startsWith('openai/gpt-')) model = model.slice(7);
  if (harness === 'agy' && model === 'gemini-4-neon') model += '-' + (effort ?? 'xhigh');
  if (harness === 'grok' && model && !/^(gemini-|gpt-|claude-|grok-)/.test(model)) usage('Use an exact supported Grok model ID');
  modelArgs(harness, model, effort);
  return { harness, ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) };
}

type Resolved = { harness: Kind; model?: string; effort?: string; allowAuthor?: boolean };
export async function resolveChoice(input: Choice & { model: string }, role: Review | 'council'): Promise<Resolved & Target>;
export async function resolveChoice(input: Choice, role: 'worker'): Promise<Resolved>;
export async function resolveChoice(input: Choice, role: Role): Promise<Resolved> {
  const { settings: cfg } = readSettings();
  const defaults = role === 'worker' ? cfg.worker?.default : undefined;
  const review = role === 'main' || role === 'visual' ? role : undefined;
  const allowAuthor = review && cfg.review?.[review]?.allow_author;
  const alias = isFamily(input.model) ? cfg[input.model] : undefined;
  if (input.model && !input.harness && !isFamily(input.model) && /^[a-z]+$/.test(input.model) && !['opus', 'sonnet', 'haiku'].includes(input.model)) usage('Unknown model alias ' + input.model);
  if (isFamily(input.model) && !alias) usage('Unknown model alias ' + input.model);
  if (alias?.enabled === false) refused('Disabled model alias ' + input.model, { error: 'alias_disabled' });
  const model = input.model ?? defaults?.model;
  if (!input.harness && model && !alias && cfg[familyOfModel(model)]?.enabled === false) {
    refused('Disabled family route for ' + model, { error: 'alias_disabled' });
  }
  const inherited = input.model === undefined ? defaults : undefined;
  const primary = alias ? { ...alias, ...(review && alias.review?.[review]) } : {
    model, effort: inherited?.effort,
    harness: inherited?.harness ?? (model && cfg[familyOfModel(model)]?.harness) ?? (role === 'worker' ? 'pi' : undefined),
  };
  const alternatives = alias?.fallback ?? [];
  const candidates = input.harness || input.resume
    ? [alternatives.find(alt => alt.harness === input.harness && alt.harness !== primary.harness) ?? primary]
    : [primary, ...alternatives];
  for (const target of candidates) {
    const harness = input.harness ?? target.harness;
    if (!harness) usage('Pass --harness or configure a model alias');
    const effort = input.effort ?? target.effort ?? primary.effort;
    const choice = nativeChoice({ harness, ...(target.model !== undefined && { model: target.model }), ...(effort !== undefined && { effort }) });
    if (alias && !input.harness && !input.resume) {
      if (!executable(harness) || harness === 'agy' && await agyActive()) continue;
      const catalog = await listModels(choice.harness);
      if (catalog.unavailable || catalog.listable && !catalog.models.some(row => row.id === choice.model)) continue;
    }
    return { ...choice, ...(allowAuthor && { allowAuthor }) };
  }
  return refused('No available harness for ' + model, { error: 'harness_unavailable' });
}
