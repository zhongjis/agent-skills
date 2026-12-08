import { CommandError, executable, run } from './exec.ts';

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

export async function models(args: readonly string[]): Promise<void> {
  const [kind, ...extra] = args;
  if (extra.length || (kind !== undefined && !isKind(kind))) throw new CommandError('usage: orch agent models [kind]', 2);
  console.log(JSON.stringify(kind === undefined ? await Promise.all(kinds.map(modelInfo)) : await modelInfo(kind)));
}
