import { buildCommand } from '@stricli/core';
import { CommandError, executable, run, usage } from './exec.ts';
import { emit, outputFlags, stringFlag, usageLine } from './flags.ts';

export type Family = 'claude' | 'gpt' | 'gemini' | 'grok';
export const kinds = ['pi', 'claude', 'codex', 'agy', 'copilot', 'grok'] as const;
export type Kind = (typeof kinds)[number];
const families: readonly Family[] = ['claude', 'gpt', 'gemini', 'grok'];
const excludedProviders = new Set(['opencode', 'opencode-go', 'llama-swap']);

export function isFamily(value: unknown): value is Family { return families.some((family) => family === value); }
export function isKind(value: unknown): value is Kind { return kinds.some((kind) => kind === value); }

export function fixedHarnessFamily(kind: string): Family | undefined {
  switch (kind) {
    case 'claude': return 'claude';
    case 'codex': return 'gpt';
    case 'agy': return 'gemini';
    default: return undefined;
  }
}

export function familyOfModel(model: string): Family {
  const [provider = '', id = model] = model.toLowerCase().split(/\/(.*)/);
  return id.startsWith('grok-') ? 'grok' : id.includes('gpt') ? 'gpt' : id.includes('gemini') || provider.startsWith('google') ? 'gemini' : 'claude';
}

/** The launch flag that selects a model, per agent kind. */
export const modelFlag = (kind: string) => kind === 'codex' ? '-m' : '--model';

export const efforts = ['low', 'medium', 'high', 'xhigh'];

export function modelArgs(kind: string, model?: string, effort?: string): string[] {
  const args = model ? [modelFlag(kind), model] : [];
  if (effort === undefined) return args;
  if (!efforts.includes(effort)) usage('Use --effort low, medium, high or xhigh');
  switch (kind) {
    case 'pi': return [...args, '--thinking', effort];
    case 'codex': return [...args, '-c', 'model_reasoning_effort="' + effort + '"'];
    case 'grok': return [...args, '--reasoning-effort', effort];
    case 'claude': return [...args, '--effort', effort];
    case 'agy': if (model === 'gemini-4-neon-' + effort) return args;
  }
  return usage('Unsupported effort for ' + kind + ' and ' + model);
}

type Model = { readonly id: string; readonly family: Family; readonly name?: string };
type Models = { readonly harness: Kind; readonly installed: boolean; readonly listable: boolean; readonly models: readonly Model[]; readonly unavailable?: boolean; readonly hint?: string };

const model = (id: string, name?: string): Model => ({ id, family: familyOfModel(id), ...(name ? { name } : {}) });
const interactive = (kind: Kind, alias = '') =>
  `${kind} has no model list command: open ${kind} and run /model to see its models, then pass the model ID${alias} with --model`;

/** Each listable kind's own non-interactive command and parser; a parser returns undefined when the output does not parse. */
const listers: Readonly<Partial<Record<Kind, { readonly args: readonly string[]; readonly parse: (out: string) => readonly Model[] | undefined; readonly hint: string }>>> = {
  pi: {
    args: ['--list-models'],
    // A table under a `provider model context …` header; every row fills each column with a size such as 200K
    // under context, else the output is unreadable.
    parse: (out) => {
      const rows = out.split('\n').map((row) => row.trim().split(/\s+/)).filter(([first]) => first);
      const header = rows.findIndex(([provider, id, context]) => provider === 'provider' && id === 'model' && context === 'context');
      const columns = rows[header]?.length;
      const body = rows.slice(header + 1);
      if (header < 0 || body.some((row) => row.length !== columns || !/^\d+(?:\.\d+)?[KM]?$/.test(row[2] ?? ''))) return undefined;
      const found = body.flatMap(([provider = '', id = '']) => excludedProviders.has(provider) ? [] : [model(`${provider}/${id}`)]);
      return found.length ? found : undefined;
    },
    hint: 'pi --list-models failed: open pi and run /model to see its models, then pass the provider/model ID with --model',
  },
  codex: {
    args: ['debug', 'models'],
    parse: (out) => {
      let parsed: unknown;
      try { parsed = JSON.parse(out); } catch { return undefined; }
      const rows: unknown = typeof parsed === 'object' && parsed !== null && 'models' in parsed ? parsed.models : undefined;
      if (!Array.isArray(rows)) return undefined;
      // An empty list or hidden rows are a valid answer; a row without a string slug and visibility is not.
      const found: Model[] = [];
      for (const row of rows as unknown[]) {
        if (typeof row !== 'object' || row === null || !('slug' in row) || typeof row.slug !== 'string' || !row.slug
          || !('visibility' in row) || (row.visibility !== 'list' && row.visibility !== 'hide')) return undefined;
        if (row.visibility === 'list') found.push(model(row.slug, 'display_name' in row && typeof row.display_name === 'string' ? row.display_name : undefined));
      }
      return found;
    },
    hint: 'codex debug models (experimental) failed or returned unreadable output: open codex and run /model to see its models, then pass the model ID with --model',
  },
  grok: {
    args: ['models'],
    parse: (out) => {
      const rows = out.split('Available models:')[1]?.split('\n') ?? [];
      const found = rows.flatMap(line => {
        const id = /^\s*[-*]\s+((?:gemini|claude|gpt|grok)-[\w.-]+)(?:\s|$)/.exec(line)?.[1];
        return id ? [model(id)] : [];
      });
      return found.length ? found : undefined;
    },
    hint: 'Check grok models or /model and sign in. Listing a model does not confirm quota.',
  },
  agy: {
    args: ['models'],
    // Signed in, one model per line: `<id> <friendly name>`; skip blank lines and the progress line.
    parse: (out) => {
      const found = out.split('\n').flatMap((row) => {
        const line = row.trim();
        if (!line || /^Fetching available models/.test(line)) return [];
        const [, id = '', name = ''] = /^(\S+)\s*(.*)$/.exec(line) ?? [];
        return /^[a-z0-9]+(?:[-._:/][a-z0-9]+)+$/.test(id) ? [model(id, name.trim())] : [undefined];
      });
      return found.length && found.every((row) => row !== undefined) ? found : undefined;
    },
    hint: 'agy models failed (it needs a sign-in): launch agy to sign in, then use /model to see its models and pass the model ID with --model',
  },
};

export async function listModels(harness: Kind): Promise<Models> {
  const installed = executable(harness);
  const lister = listers[harness];
  if (!lister) return { harness, installed, listable: false, models: [], hint: interactive(harness, harness === 'claude' ? ' or a documented alias' : '') };
  if (!installed) return { harness, installed, listable: false, models: [], hint: `${harness} is not installed on PATH` };
  let out: string;
  try { out = await run(harness, lister.args); }
  catch (error) {
    if (error instanceof CommandError) {
      if (/invalid_grant|authentication failed|please sign in|not logged in|quota exceeded|rate limit exceeded|not included in your weekly usage/i.test(error.message)) {
        return { harness, installed, listable: false, models: [], hint: lister.hint, unavailable: true };
      }
      return { harness, installed, listable: false, models: [], hint: lister.hint };
    }
    throw error;
  }
  const models = lister.parse(out);
  return models ? { harness, installed, listable: true, models } : { harness, installed, listable: false, models: [], hint: lister.hint };
}

async function modelsCommand({ harness: kind, json }: { harness?: string; json: boolean }): Promise<void> {
  if (kind !== undefined && !isKind(kind)) usage('usage: orch agent models [--harness <harness>]');
  const result = kind === undefined ? await Promise.all(kinds.map(listModels)) : await listModels(kind);
  if (json) return emit(true, result);
  const groups = Array.isArray(result) ? result : [result];
  emit(false, null, groups.map(group => {
    const title = group.harness + (group.installed ? '' : ' (not installed)');
    if (!group.models.length) return title + '\n  ' + (group.hint ?? 'No models available');
    const width = Math.max(...group.models.map(m => m.id.length), 5);
    return [title, '  ' + 'Model'.padEnd(width) + '  Family',
      ...group.models.map(m => '  ' + m.id.padEnd(width) + '  ' + m.family + (m.name ? '  ' + m.name : ''))].join('\n');
  }).join('\n\n'));
}

export const models = buildCommand({
  func: modelsCommand,
  parameters: { flags: { harness: stringFlag('Filter by agent harness.', 'harness'), ...outputFlags } },
  docs: { brief: 'List the models each agent harness can start with.', ...usageLine('[--harness <harness>] [--json | --text]') },
});
