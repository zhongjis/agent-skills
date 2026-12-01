import { CommandError } from '../adapters/exec.ts';
import type { AnswerByKind, Decision, Definition, FindingDecision, RequestIdentity, RequestKind } from '../state/types.ts';
import { object, strings } from './agent-data.ts';

const kinds = ['define-task', 'context', 'judge-review', 'claims-audit', 'visual-check', 'accept', 'cap-decision', 'abandon',
  'answer', 'unknown-state', 'brief'] as const satisfies readonly RequestKind[];
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const texts = (value: unknown): value is readonly string[] => strings(value) && value.every(nonempty);

export function requestIdentity(raw: unknown): RequestIdentity | undefined {
  if (!object(raw)) return;
  const { id, bead, kind, gen, n, scope } = raw;
  if (typeof bead !== 'string' || typeof kind !== 'string' || typeof gen !== 'number' || typeof n !== 'number' || typeof scope !== 'string') return;
  const match = kinds.find((candidate) => candidate === kind);
  if (!match || !Number.isSafeInteger(gen) || gen < 1 || !Number.isSafeInteger(n) || n < 0) return;
  const expected = `${bead}:${match}:${gen}:${n}` as const;
  if (id === expected) return { id: expected, bead, kind: match, gen, n, scope };
}

export function definitionOf(raw: unknown): Definition | undefined {
  if (!object(raw)) return;
  const { objective, acceptance, design, broadRun, base, resetToOrigin, visual, landing } = raw;
  if (!nonempty(objective) || !texts(acceptance) || !acceptance.length || !nonempty(design) || !nonempty(broadRun) || !nonempty(base)
    || typeof resetToOrigin !== 'boolean' || typeof visual !== 'boolean' || !object(landing)) return;
  const common = { objective, acceptance, design, broadRun, base, resetToOrigin, visual };
  if (landing['kind'] === 'merge' && nonempty(landing['target'])) return { ...common, landing: { kind: 'merge', target: landing['target'] } };
  if (landing['kind'] !== 'non-merge' || !object(landing['reap'])) return;
  const reap = landing['reap'];
  const kind = reap['kind'];
  if (kind === 'full' || kind === 'keep-remote') return { ...common, landing: { kind: 'non-merge', reap: { kind } } };
  if (kind === 'ported' && nonempty(reap['checkout'])) return { ...common, landing: { kind: 'non-merge', reap: { kind, checkout: reap['checkout'] } } };
}

function finding(raw: unknown): FindingDecision | undefined {
  if (!object(raw)) return;
  const { id, action, reason, title } = raw;
  if (!nonempty(id)) return;
  if (action === 'fix' || action === 'list-in-pr-body') return { id, action };
  if (action === 'drop' && nonempty(reason)) return { id, action, reason };
  if (action === 'follow-up' && nonempty(title)) return { id, action, title };
}

function disposition(raw: unknown): AnswerByKind['abandon']['dependents'][number] | undefined {
  if (!object(raw)) return;
  const { bead, action } = raw;
  if (nonempty(bead) && (action === 'drop' || action === 'keep' || action === 'replan')) return { bead, action };
}

function answerObject(text: string): Readonly<Record<string, unknown>> {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return { outcome: trimmed, action: trimmed };
  try {
    const value: unknown = JSON.parse(trimmed);
    if (object(value)) return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new CommandError('answer must be a JSON object or a supported one-word outcome');
}

export function parseAnswer(request: RequestIdentity, text: string, by: Decision['by']): Decision {
  const raw = answerObject(text);
  const { bead, gen, n } = request;
  const identity = { ...request, by };
  const { outcome, action } = raw;
  switch (request.kind) {
    case 'define-task': {
      const answer = definitionOf(raw);
      if (answer) return { ...identity, kind: request.kind, id: `${bead}:define-task:${gen}:${n}`, answer };
      break;
    }
    case 'context': {
      if ((action === 'keep' || action === 'compact' || action === 'handoff' || action === 'new') && nonempty(raw['instruction'])) {
        return { ...identity, kind: request.kind, id: `${bead}:context:${gen}:${n}`, answer: { action, instruction: raw['instruction'] } };
      }
      break;
    }
    case 'judge-review': {
      if ((outcome === 'clean' || outcome === 'fix' || outcome === 'widen') && Array.isArray(raw['findings'])) {
        const findings = raw['findings'].map(finding);
        if (findings.every((item) => item !== undefined) && new Set(findings.map(({ id }) => id)).size === findings.length) {
          return { ...identity, kind: request.kind, id: `${bead}:judge-review:${gen}:${n}`, answer: { outcome, findings } };
        }
      }
      break;
    }
    case 'claims-audit': {
      const answer = outcome === 'clear' ? { outcome } as const : outcome === 'open' && texts(raw['claims']) && raw['claims'].length ? { outcome, claims: raw['claims'] } as const : undefined;
      if (answer) return { ...identity, kind: request.kind, id: `${bead}:claims-audit:${gen}:${n}`, answer };
      break;
    }
    case 'visual-check': {
      const answer = outcome === 'match' ? { outcome } as const : outcome === 'differences' && texts(raw['differences']) && raw['differences'].length ? { outcome, differences: raw['differences'] } as const : undefined;
      if (answer) return { ...identity, kind: request.kind, id: `${bead}:visual-check:${gen}:${n}`, answer };
      break;
    }
    case 'accept': {
      const answer = outcome === 'accepted' ? { outcome } as const : outcome === 'rejected' && texts(raw['reasons']) && raw['reasons'].length ? { outcome, reasons: raw['reasons'] } as const : undefined;
      if (answer) return { ...identity, kind: request.kind, id: `${bead}:accept:${gen}:${n}`, answer };
      break;
    }
    case 'cap-decision':
      if (action === 'restart' || action === 'hold' || action === 'extend' || action === 'proceed') {
        return { ...identity, kind: request.kind, id: `${bead}:cap-decision:${gen}:${n}`, answer: { action } };
      }
      break;
    case 'abandon': {
      if (Array.isArray(raw['dependents'])) {
        const dependents = raw['dependents'].map(disposition);
        if (dependents.every((item) => item !== undefined) && new Set(dependents.map((item) => item.bead)).size === dependents.length) {
          return { ...identity, kind: request.kind, id: `${bead}:abandon:${gen}:${n}`, answer: { dependents } };
        }
      }
      break;
    }
    case 'answer':
      if (outcome === 'acknowledged') return { ...identity, kind: request.kind, id: `${bead}:answer:${gen}:${n}`, answer: { outcome } };
      break;
    case 'unknown-state':
    case 'brief':
      break;
    default: {
      const exhaustive: never = request.kind;
      throw new CommandError(`unknown judgment kind: ${exhaustive}`);
    }
  }
  throw new CommandError(`invalid answer to ${request.id}; use its answerSchema`);
}

// The parsed answer already has unique IDs, so equal length and membership imply exact coverage.
function covers(expected: unknown, supplied: readonly string[]): boolean {
  return Array.isArray(expected) && expected.length === supplied.length && supplied.every((id) => expected.includes(id));
}

export function validateIssuedAnswer(issued: { readonly id: string; readonly body: string }, text: string, by: Decision['by']): void {
  const raw: unknown = JSON.parse(issued.body);
  const request = requestIdentity(raw);
  if (request?.id !== issued.id || !object(raw) || !object(raw['facts']) || !object(raw['answerSchema'])) {
    throw new CommandError(`invalid judgment request ${issued.id}`);
  }
  const decision = parseAnswer(request, text, by);
  const { facts, answerSchema } = raw;
  if (decision.by === 'orchestrator' && (decision.kind === 'abandon' || (decision.kind === 'cap-decision' && facts['mode'] !== 'auto') ||
    (decision.kind === 'judge-review' && decision.answer.outcome === 'widen' && facts['widen'] !== 'auto'))) {
    throw new CommandError(`answer to ${request.id} requires by=user`);
  }
  switch (decision.kind) {
    case 'cap-decision': {
      const properties = answerSchema['properties'];
      const action = object(properties) ? properties['action'] : undefined;
      if (object(action) && strings(action['enum']) && action['enum'].includes(decision.answer.action)) return;
      break;
    }
    case 'judge-review': {
      const findings = facts['findings'];
      const expected = Array.isArray(findings) ? findings.map((item: unknown) => object(item) ? item['id'] : undefined) : undefined;
      if (covers(expected, decision.answer.findings.map(({ id }) => id))) return;
      break;
    }
    case 'abandon':
      if (covers(facts['dependents'], decision.answer.dependents.map(({ bead }) => bead))) return;
      break;
    case 'define-task':
    case 'context':
    case 'claims-audit':
    case 'visual-check':
    case 'accept':
    case 'answer':
      return;
    default: {
      const exhaustive: never = decision;
      throw new CommandError(`unknown judgment decision: ${exhaustive}`);
    }
  }
  throw new CommandError(`invalid answer to ${request.id}; use its answerSchema and facts`);
}
