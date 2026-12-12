import { buildCommand } from '@stricli/core';
import { executable, run, usage } from './exec.ts';
import { usageLine } from './flags.ts';

export type Family = 'claude' | 'gpt' | 'gemini';
export const kinds = ['pi', 'claude', 'codex', 'agy', 'copilot'] as const;
export type Kind = (typeof kinds)[number];
const families: readonly Family[] = ['claude', 'gpt', 'gemini'];
const fixed = { claude: 'claude', codex: 'gpt', agy: 'gemini' } as const;
const excludedProviders = new Set(['opencode', 'opencode-go', 'llama-swap']);

export function isFamily(value: unknown): value is Family { return families.some((family) => family === value); }
export function isKind(value: unknown): value is Kind { return kinds.some((kind) => kind === value); }
export function fixedFamily(kind: string): Family | undefined {
  if (kind === 'claude' || kind === 'codex' || kind === 'agy') return fixed[kind];
}

export function familyOfModel(model: string): Family {
  const [provider = '', id = model] = model.toLowerCase().split(/\/(.*)/);
  return id.includes('gpt') ? 'gpt' : id.includes('gemini') || provider.startsWith('google') ? 'gemini' : 'claude';
}

export async function piModels() {
  return (await run('pi', ['--list-models'])).split('\n').flatMap((row) => {
    const [provider, model] = row.trim().split(/\s+/);
    if (!provider || !model || provider === 'provider' || excludedProviders.has(provider)) return [];
    const id = `${provider}/${model}`;
    return [{ id, family: familyOfModel(id) }];
  });
}

async function modelInfo(kind: Kind) {
  const installed = executable(kind);
  if (kind === 'copilot') return { kind, family: 'any', defaultFamily: 'unknown', modelLabelSupported: false, installed, models: [] };
  if (kind === 'pi') return { kind, family: 'any', defaultFamily: 'unknown', modelLabelSupported: true, installed, models: installed ? await piModels() : [] };
  return { kind, family: fixed[kind], defaultFamily: fixed[kind], installed, models: [] };
}

async function listModels(_flags: Record<never, never>, kind?: string): Promise<void> {
  if (kind !== undefined && !isKind(kind)) usage('usage: orch agent models [kind]');
  console.log(JSON.stringify(kind === undefined ? await Promise.all(kinds.map(modelInfo)) : await modelInfo(kind)));
}

export const models = buildCommand({
  func: listModels,
  parameters: { positional: { kind: 'tuple', parameters: [{ placeholder: 'kind', brief: 'Agent kind (default = all kinds).', parse: String, optional: true }] } },
  docs: { brief: 'List agent models.', ...usageLine('[<kind>]') },
});
