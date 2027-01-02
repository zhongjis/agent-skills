import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { ToolResult } from '../../src/exec.ts';

// In-memory model of the bd 1.3.4 argv subset orch and its tests send. Output shapes and guard failures
// (exit codes, stderr) follow real bd; test/contracts/bd-conformance.test.ts runs the same scenarios on both.
// Any argv outside the subset throws, so no test passes on an unmodeled command.

type Issue = {
  readonly id: string;
  readonly seq: number;
  readonly created_at: string;
  readonly created_by: string;
  title: string;
  description: string;
  acceptance_criteria: string;
  design: string;
  notes: string;
  status: string;
  issue_type: string;
  assignee: string;
  updated_at: string;
  closed_at: string;
  close_reason: string;
  external_ref: string;
  metadata: Record<string, unknown>;
  labels: readonly string[];
  children: number;
};
type Dependency = { readonly issue_id: string; readonly depends_on_id: string; readonly type: string; readonly created_at: string; readonly created_by: string };
type Comment = { readonly id: string; readonly issue_id: string; readonly author: string; readonly text: string; readonly created_at: string };
export type BdCall = { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly input?: string | undefined };

export class UnmodeledBd extends Error {}

type Spec = { readonly values?: readonly string[]; readonly repeated?: readonly string[]; readonly switches?: readonly string[] };
type Parsed = { readonly positionals: readonly string[]; readonly one: (name: string) => string | undefined; readonly all: (name: string) => readonly string[]; readonly has: (name: string) => boolean };

function parse(args: readonly string[], spec: Spec): Parsed {
  const values = new Map<string, string[]>();
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? '';
    if (arg === '--') { positionals.push(...args.slice(index + 1)); break; }
    if (!arg.startsWith('-') || arg === '-') { positionals.push(arg); continue; }
    if (spec.switches?.includes(arg)) { values.set(arg, ['']); continue; }
    const repeated = spec.repeated?.includes(arg);
    const value = args[index + 1];
    if ((!repeated && !spec.values?.includes(arg)) || value === undefined) throw new UnmodeledBd(`fake bd: unmodeled flag ${arg} in ${JSON.stringify(args)}`);
    if (!repeated && values.has(arg)) throw new UnmodeledBd(`fake bd: repeated ${arg} in ${JSON.stringify(args)}`);
    values.set(arg, [...values.get(arg) ?? [], value]);
    index++;
  }
  return { positionals, one: (name) => values.get(name)?.[0], all: (name) => values.get(name) ?? [], has: (name) => values.has(name) };
}

const ok = (stdout = ''): ToolResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string, code = 1, stdout = ''): ToolResult => ({ code, stdout, stderr: `${stderr}\n` });
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const notFound = (id: string) => `no issue found matching "${id}"`;

function metadataValue(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'string' ? text : value;
  } catch {
    return text;
  }
}

function metadataText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export class FakeBd {
  readonly #issues = new Map<string, Issue>();
  readonly #deps: Dependency[] = [];
  readonly #comments: Comment[] = [];
  #seq = 0;
  readonly prefix: string;
  readonly path: string;
  readonly #clock: () => Date;

  constructor(prefix: string, path: string, clock = () => new Date()) {
    this.prefix = prefix;
    this.path = path;
    this.#clock = clock;
  }

  #second(): string {
    return this.#clock().toISOString().replace(/\.\d+Z$/, 'Z');
  }

  exec(args: readonly string[], call: BdCall): ToolResult {
    const [command, sub] = args;
    const actor = (parsed: Parsed) => parsed.one('--actor') ?? call.env['BEADS_ACTOR'] ?? 'fixture';
    switch (command) {
      case '--version': return args.length === 1 ? ok('bd version 1.4.2 (dev)\n') : this.#unmodeled(args);
      case 'ping': return args.length === 1 ? ok('✓ bd ping: ok (0ms)\n') : this.#unmodeled(args);
      case 'where': return args.length === 2 && sub === '--json'
        ? ok(json({ database_path: `${this.path}/embeddeddolt`, path: this.path, prefix: this.prefix, schema_version: 1 })) : this.#unmodeled(args);
      case 'config': return this.#configure(args);
      case 'create': return this.#create(args, call, actor);
      case 'show': return this.#show(args);
      case 'list': return this.#list(args);
      case 'update': return this.#update(args, call, actor);
      case 'close': return this.#close(args, actor);
      case 'comments': return sub === 'add' ? this.#comment(args, call, actor) : this.#history(args);
      case 'dep': return this.#dep(args, actor);
      case 'supersede': return this.#supersede(args, actor);
      default: return this.#unmodeled(args);
    }
  }

  #unmodeled(args: readonly string[]): never {
    throw new UnmodeledBd(`fake bd: unmodeled argv ${JSON.stringify(args)}`);
  }

  #requireJson(parsed: Parsed, args: readonly string[]): void {
    if (!parsed.has('--json')) this.#unmodeled(args);
  }

  #configure(args: readonly string[]): ToolResult {
    const parsed = parse(args.slice(1), { switches: ['--json'] });
    const [verb, key, ...rest] = parsed.positionals;
    if (verb === 'get' && key !== undefined && rest.length === 0 && parsed.has('--json')) {
      return ok(json({ key, schema_version: 1, value: '' }));
    }
    return this.#unmodeled(args);
  }

  #text(parsed: Parsed, name: string, call: BdCall): string | undefined {
    const file = parsed.one(`${name}-file`);
    if (file === undefined) return parsed.one(name);
    if (parsed.has(name)) this.#unmodeled([name, `${name}-file`]);
    return file === '-' ? call.input ?? '' : readFileSync(resolve(call.cwd, file), 'utf8');
  }

  #create(args: readonly string[], call: BdCall, actor: (parsed: Parsed) => string): ToolResult {
    const parsed = parse(args.slice(1), {
      values: ['--type', '--parent', '--actor', '--title', '--status', '--labels', '--acceptance', '--design', '--design-file',
        '--metadata', '--deps', '--external-ref', '--body-file', '--assignee'],
      switches: ['--silent', '--allow-empty-description'],
    });
    if (parsed.positionals.length > 1 || (parsed.has('--title') && parsed.positionals.length > 0)) this.#unmodeled(args);
    const title = parsed.one('--title') ?? parsed.positionals[0] ?? '';
    if (!title.trim()) return fail('Error: title cannot be empty or whitespace-only');
    const parent = parsed.one('--parent');
    const owner = parent === undefined ? undefined : this.#issues.get(parent);
    if (parent !== undefined && !owner) return fail(`Error: parent issue ${parent} not found`);
    const links = (parsed.one('--deps') ?? '').split(',').filter(Boolean).map((link) => {
      const [type, target] = link.split(':');
      if (type !== 'discovered-from' || !target) this.#unmodeled(args);
      return target;
    });
    const metadata: unknown = JSON.parse(parsed.one('--metadata') ?? '{}');
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) this.#unmodeled(args);
    const now = this.#second(), by = actor(parsed);
    const seq = ++this.#seq;
    const id = owner ? `${owner.id}.${++owner.children}` : `${this.prefix}-${seq.toString(36).padStart(3, '0')}`;
    const status = parsed.one('--status') ?? 'open';
    this.#issues.set(id, {
      id, seq, created_at: now, created_by: by, updated_at: now, title,
      description: this.#text(parsed, '--body', call) ?? '', acceptance_criteria: parsed.one('--acceptance') ?? '',
      design: this.#text(parsed, '--design', call) ?? '', notes: '', status,
      issue_type: parsed.one('--type') ?? 'task', assignee: parsed.one('--assignee') ?? '', closed_at: '', close_reason: '', external_ref: parsed.one('--external-ref') ?? '',
      metadata: { ...metadata }, labels: (parsed.one('--labels') ?? '').split(',').filter(Boolean), children: 0,
    });
    if (owner) this.#deps.push({ issue_id: id, depends_on_id: owner.id, type: 'parent-child', created_at: now, created_by: by });
    for (const target of links) this.#deps.push({ issue_id: id, depends_on_id: target, type: 'discovered-from', created_at: now, created_by: by });
    return ok(parsed.has('--silent') ? `${id}\n` : `✓ Created issue: ${id} — ${title}\n  Priority: P2\n  Status: ${status}\n`);
  }

  #counts(issue: Issue) {
    return {
      dependent_count: this.#deps.filter((dep) => dep.depends_on_id === issue.id).length,
      dependency_count: this.#deps.filter((dep) => dep.issue_id === issue.id).length,
      comment_count: this.#comments.filter((comment) => comment.issue_id === issue.id).length,
    };
  }

  #row(issue: Issue, brief = false) {
    const text = brief ? {} : {
      ...(issue.description ? { description: issue.description } : {}),
      ...(issue.design ? { design: issue.design } : {}),
      ...(issue.acceptance_criteria ? { acceptance_criteria: issue.acceptance_criteria } : {}),
      ...(issue.notes ? { notes: issue.notes } : {}),
    };
    return {
      id: issue.id, title: issue.title, ...text, status: issue.status, priority: 2, issue_type: issue.issue_type,
      ...(issue.assignee ? { assignee: issue.assignee } : {}),
      created_at: issue.created_at, created_by: issue.created_by, updated_at: issue.updated_at,
      ...(issue.closed_at ? { closed_at: issue.closed_at } : {}), ...(issue.close_reason ? { close_reason: issue.close_reason } : {}),
      ...(issue.external_ref ? { external_ref: issue.external_ref } : {}),
      ...(Object.keys(issue.metadata).length ? { metadata: { ...issue.metadata } } : {}),
      ...(issue.labels.length ? { labels: [...issue.labels] } : {}),
    };
  }

  #parentOf(id: string): string | undefined {
    return this.#deps.find((dep) => dep.issue_id === id && dep.type === 'parent-child')?.depends_on_id;
  }

  #listRow(issue: Issue, brief: boolean) {
    const deps = this.#deps.filter((dep) => dep.issue_id === issue.id).map((dep) => ({ ...dep, metadata: '{}' }));
    const parent = this.#parentOf(issue.id);
    return { ...this.#row(issue, brief), ...(deps.length ? { dependencies: deps } : {}), ...this.#counts(issue), ...(parent ? { parent } : {}) };
  }

  #show(args: readonly string[]): ToolResult {
    const parsed = parse(args.slice(1), { switches: ['--json'] });
    this.#requireJson(parsed, args);
    const [id, ...rest] = parsed.positionals;
    if (id === undefined || rest.length) return this.#unmodeled(args);
    const issue = this.#issues.get(id);
    if (!issue) {
      return fail(`Issue ${id} not found\nHint: this ID may have never existed, or may reference a deleted/purged record with no trace left in the live database — try 'bd history ${id}'`, 1,
        json({ error: 'no issues found matching the provided IDs', hint: "some IDs may reference deleted/purged records with no trace left in the live database — try 'bd history <id>' to check", schema_version: 1 }));
    }
    const dependencies = this.#deps.filter((dep) => dep.issue_id === id).flatMap((dep) => {
      const target = this.#issues.get(dep.depends_on_id);
      return target ? [{ ...this.#row(target, true), dependency_type: dep.type }] : [];
    });
    const parent = this.#parentOf(id);
    return ok(json([{ ...this.#row(issue), ...(dependencies.length ? { dependencies } : {}), ...(parent ? { parent } : {}), ...this.#counts(issue) }]));
  }

  #list(args: readonly string[]): ToolResult {
    const parsed = parse(args.slice(1), {
      values: ['--parent', '--type', '--status', '--assignee', '--limit', '--has-metadata-key', '--external-ref', '--id', '--sort'],
      repeated: ['--metadata-field'],
      switches: ['--json', '--all', '--brief', '--no-parent'],
    });
    this.#requireJson(parsed, args);
    const sort = parsed.one('--sort');
    if (parsed.positionals.length || (sort !== undefined && sort !== 'updated')) return this.#unmodeled(args);
    const statuses = parsed.one('--status')?.split(',');
    const ids = parsed.one('--id')?.split(',');
    const fields = parsed.all('--metadata-field').map((field) => {
      const equals = field.indexOf('=');
      return equals < 1 ? this.#unmodeled(args) : [field.slice(0, equals), field.slice(equals + 1)] as const;
    });
    const key = parsed.one('--has-metadata-key');
    const limit = Number(parsed.one('--limit') ?? 50);
    const rows = [...this.#issues.values()].filter((issue) =>
      (statuses ? statuses.includes(issue.status) : parsed.has('--all') || issue.status !== 'closed')
      && (parsed.one('--parent') === undefined || this.#parentOf(issue.id) === parsed.one('--parent'))
      && (!parsed.has('--no-parent') || this.#parentOf(issue.id) === undefined)
      && (parsed.one('--type') === undefined || issue.issue_type === parsed.one('--type'))
      && (parsed.one('--assignee') === undefined || issue.assignee === parsed.one('--assignee'))
      && (parsed.one('--external-ref') === undefined || issue.external_ref === parsed.one('--external-ref'))
      && (!ids || ids.includes(issue.id))
      && (key === undefined || Object.hasOwn(issue.metadata, key))
      && fields.every(([name, value]) => Object.hasOwn(issue.metadata, name) && metadataText(issue.metadata[name]) === value))
      .toSorted((a, b) => (sort === 'updated' ? b.updated_at.localeCompare(a.updated_at) : 0) || b.seq - a.seq);
    return ok(json((limit > 0 ? rows.slice(0, limit) : rows).map((issue) => this.#listRow(issue, parsed.has('--brief')))));
  }

  #update(args: readonly string[], call: BdCall, actor: (parsed: Parsed) => string): ToolResult {
    const parsed = parse(args.slice(1), {
      values: ['--if-status', '--if-assignee', '--actor', '--status', '--assignee', '--set-labels', '--title', '--description',
        '--acceptance', '--design', '--design-file', '--body-file', '--external-ref', '--notes', '--parent'],
      repeated: ['--set-metadata', '--unset-metadata'],
      switches: ['--claim', '--allow-empty-description', '--force'],
    });
    const [id, ...rest] = parsed.positionals;
    if (id === undefined || rest.length) return this.#unmodeled(args);
    if (parsed.has('--claim') && (parsed.has('--if-status') || parsed.has('--if-assignee'))) {
      return fail('Error: cannot combine --if-assignee/--if-status/--if-revision with --claim (--claim is already an atomic compare-and-set)');
    }
    const issue = this.#issues.get(id);
    const failed = (reason: string, code = 1) =>
      fail(`Error ${reason.startsWith('resolving') ? 'resolving' : 'updating'} ${id}: ${reason.replace(/^(resolving|updating) issue: /, '')}\nError: 1 of 1 issues failed to update\n  ${id}: ${reason}`, code);
    if (!issue) return failed(`resolving issue: ${notFound(id)}`);
    const status = parsed.one('--if-status');
    if (status !== undefined && issue.status !== status) return failed(`updating issue: status mismatch: ${id} has status "${issue.status}", expected "${status}"`, 13);
    const assignee = parsed.one('--if-assignee');
    if (assignee !== undefined && issue.assignee !== assignee) return failed(`updating issue: assignee mismatch: ${id} is held by "${issue.assignee}", expected "${assignee}"`, 13);
    const by = actor(parsed);
    if (parsed.has('--claim') && issue.assignee && issue.assignee !== by) return failed(`updating issue: issue already claimed by ${issue.assignee}`);
    const reassign = parsed.one('--assignee');
    if (reassign !== undefined && issue.status === 'in_progress' && issue.assignee && reassign !== issue.assignee && by !== issue.assignee) {
      const reason = `cannot reassign ${id}: held by "${issue.assignee}" (in_progress); coordinate with the holder (bd mail ${issue.assignee}) — pass --force only if their claim is abandoned (crashed agent, expired lease), or use bd reclaim`;
      return fail(`${reason}\nError: 1 of 1 issues failed to update\n  ${id}: ${reason}`);
    }
    const sets = parsed.all('--set-metadata').map((entry) => {
      const equals = entry.indexOf('=');
      return equals < 1 ? this.#unmodeled(args) : [entry.slice(0, equals), metadataValue(entry.slice(equals + 1))] as const;
    });
    const body = this.#text(parsed, '--body', call) ?? parsed.one('--description');
    const design = this.#text(parsed, '--design', call);
    const parent = parsed.one('--parent');
    if (parent !== undefined && !this.#issues.has(parent)) return failed(`updating issue: issue ${parent} not found`);
    const changes = [parsed.has('--claim'), parsed.one('--status'), parsed.one('--assignee'), parsed.one('--set-labels'), parsed.one('--title'), body,
      parsed.one('--acceptance'), design, parsed.one('--external-ref'), parsed.one('--notes'), parent, sets.length || undefined, parsed.all('--unset-metadata').length || undefined];
    if (changes.every((change) => change === undefined || change === false)) return ok('No updates specified\n');
    if (parsed.has('--claim')) Object.assign(issue, { assignee: by, status: 'in_progress' });
    const next = parsed.one('--status');
    if (next !== undefined) Object.assign(issue, { status: next, closed_at: next === 'closed' ? issue.closed_at || this.#second() : '' });
    issue.assignee = reassign ?? issue.assignee;
    const labels = parsed.one('--set-labels');
    if (labels !== undefined) issue.labels = labels.split(',').filter(Boolean);
    const notesWarning = parsed.has('--force') && parsed.one('--notes') !== undefined && issue.notes
      ? `warning: ${id}: --force replaced existing notes (--append-notes preserves history)\n` : '';
    Object.assign(issue, {
      title: parsed.one('--title') ?? issue.title, description: body ?? issue.description, design: design ?? issue.design,
      acceptance_criteria: parsed.one('--acceptance') ?? issue.acceptance_criteria, external_ref: parsed.one('--external-ref') ?? issue.external_ref,
      notes: parsed.one('--notes') ?? issue.notes,
    });
    for (const [name, value] of sets) issue.metadata[name] = value;
    for (const name of parsed.all('--unset-metadata')) delete issue.metadata[name];
    if (parent !== undefined && parent !== this.#parentOf(id)) {
      const former = this.#deps.findIndex((dep) => dep.issue_id === id && dep.type === 'parent-child');
      if (former !== -1) this.#deps.splice(former, 1);
      this.#deps.push({ issue_id: id, depends_on_id: parent, type: 'parent-child', created_at: this.#second(), created_by: by });
    }
    issue.updated_at = this.#second();
    return { ...ok(`✓ Updated issue: ${id} — ${issue.title}\n`), stderr: notesWarning };
  }

  #close(args: readonly string[], actor: (parsed: Parsed) => string): ToolResult {
    const parsed = parse(args.slice(1), { values: ['--actor', '--reason'], switches: ['--force'] });
    if (!parsed.positionals.length) return this.#unmodeled(args);
    const by = actor(parsed);
    const force = parsed.has('--force');
    const lines: string[] = [];
    const warnings: string[] = [];
    const refused = (message: string) => fail([...warnings, message].join('\n'), 1, lines.join(''));
    const active = (id: string) => {
      const issue = this.#issues.get(id);
      return issue !== undefined && issue.status !== 'closed';
    };
    for (const id of parsed.positionals) {
      const issue = this.#issues.get(id);
      if (!issue) return refused(`Error: resolving ID ${id}: ${notFound(id)}`);
      if (!force && issue.assignee && issue.assignee !== by) {
        return refused(`cannot close ${id}: assignee is "${issue.assignee}", actor is "${by}"; reclaim or use --force to override`);
      }
      const children = this.#deps.filter((dep) => dep.type === 'parent-child' && dep.depends_on_id === id && active(dep.issue_id)).length;
      if (children) {
        if (!force) return refused(`cannot close ${id}: ${children} open child issue(s); close children first or use --force to override`);
        warnings.push(`warning: closing ${id} with ${children} open child issue(s) still active`);
      }
      if (!force) {
        const blockers = this.#deps.filter((dep) => dep.type === 'blocks' && dep.issue_id === id && active(dep.depends_on_id)).map((dep) => dep.depends_on_id);
        if (blockers.length) return refused(`cannot close blocked issue: ${id} is blocked by [${blockers.join(' ')}] (use --force to override)`);
      }
      const reason = parsed.one('--reason') ?? 'Closed';
      const now = this.#second();
      Object.assign(issue, { status: 'closed', closed_at: now, updated_at: now, close_reason: issue.close_reason || reason });
      lines.push(`✓ Closed ${id} — ${issue.title}: ${reason}\n`);
    }
    return { code: 0, stdout: lines.join(''), stderr: warnings.map((line) => `${line}\n`).join('') };
  }

  #comment(args: readonly string[], call: BdCall, actor: (parsed: Parsed) => string): ToolResult {
    const parsed = parse(args.slice(2), { values: ['--actor', '--file'], switches: ['--json'] });
    const [id, text, ...rest] = parsed.positionals;
    const file = parsed.one('--file');
    if (id === undefined || rest.length || (file === undefined) === (text === undefined)) return this.#unmodeled(args);
    if (!this.#issues.has(id)) return fail(`Error: resolving ${id}: ${notFound(id)}`);
    const comment = {
      id: randomUUID(), issue_id: id, author: actor(parsed), created_at: this.#second(),
      text: text ?? readFileSync(resolve(call.cwd, file ?? ''), 'utf8'),
    };
    this.#comments.push(comment);
    if (parsed.has('--json')) {
      const { author, created_at, id: commentId, issue_id, text: body } = comment;
      return ok(json({ author, created_at, id: commentId, issue_id, schema_version: 1, text: body }));
    }
    return ok(`Comment added to ${id}\n`);
  }

  #history(args: readonly string[]): ToolResult {
    const parsed = parse(args.slice(1), { switches: ['--json'] });
    this.#requireJson(parsed, args);
    const [id, ...rest] = parsed.positionals;
    if (id === undefined || rest.length) return this.#unmodeled(args);
    if (!this.#issues.has(id)) return fail('', 1, json({ error: `resolving ${id}: ${notFound(id)}`, schema_version: 1 }));
    return ok(json(this.#comments.filter((comment) => comment.issue_id === id)));
  }

  #dep(args: readonly string[], actor: (parsed: Parsed) => string): ToolResult {
    const verb = args[1];
    const parsed = parse(args.slice(2), { values: ['--type', '--actor', '--direction'], switches: ['--json'] });
    const [id, target, ...rest] = parsed.positionals;
    if (verb === 'list') {
      this.#requireJson(parsed, args);
      const ids = parsed.positionals, type = parsed.one('--type');
      if (!ids.length || parsed.has('--actor')) return this.#unmodeled(args);
      const up = parsed.one('--direction') === 'up';
      const deps = this.#deps.filter((dep) => ids.includes(up ? dep.depends_on_id : dep.issue_id) && (type === undefined || dep.type === type));
      // One subject lists the dependency issues; several list the raw dependency records.
      if (ids.length > 1) return ok(json(deps.map((dep) => ({ ...dep, metadata: '{}' }))));
      return ok(json(deps.flatMap((dep) => {
        const issue = this.#issues.get(up ? dep.issue_id : dep.depends_on_id);
        return issue ? [{ ...this.#row(issue, true), dependency_type: dep.type }] : [];
      })));
    }
    if (id === undefined || target === undefined || rest.length || parsed.has('--json')) return this.#unmodeled(args);
    const source = this.#issues.get(id);
    if (verb === 'add') {
      if (!source) return fail(`Error: resolving issue ID ${id}: ${notFound(id)}`);
      // A target under this database's prefix must exist; other prefixes are external references.
      if (target.startsWith(`${this.prefix}-`) && !this.#issues.has(target)) {
        return fail(`Error: resolving dependency ID ${target}: resolving issue ID ${target}: ${notFound(target)}`);
      }
      const type = parsed.one('--type') ?? 'blocks';
      if (!this.#deps.some((dep) => dep.issue_id === id && dep.depends_on_id === target)) {
        this.#deps.push({ issue_id: id, depends_on_id: target, type, created_at: this.#second(), created_by: actor(parsed) });
      }
      if (!this.#issues.has(target)) return { code: 0, stdout: '', stderr: `warning: dependency target ${target} was not found in this database or through routing; the edge was stored unverified as a cross-repo reference\nIf ${target} is a typo, remove the edge with: bd dep remove ${id} ${target}\n` };
      return ok(`✓ Added dependency: ${id} depends on ${target} (${type})\n`);
    }
    if (verb === 'remove' && !parsed.has('--type')) {
      if (!source) return fail(`Error: resolving issue ID ${id}: ${notFound(id)}`);
      const index = this.#deps.findIndex((dep) => dep.issue_id === id && dep.depends_on_id === target);
      if (index < 0) return fail(`Error: dependency ${id} → ${target} not found`);
      this.#deps.splice(index, 1);
      return ok(`✓ Removed dependency: ${id} → ${target}\n`);
    }
    return this.#unmodeled(args);
  }

  #supersede(args: readonly string[], actor: (parsed: Parsed) => string): ToolResult {
    const parsed = parse(args.slice(1), { values: ['--with', '--actor'] });
    const [id, ...rest] = parsed.positionals;
    const replacement = parsed.one('--with');
    if (id === undefined || replacement === undefined || rest.length) return this.#unmodeled(args);
    const issue = this.#issues.get(id);
    if (!issue) return fail(`Error: resolving ${id}: ${notFound(id)}`);
    if (!this.#issues.has(replacement)) return fail(`Error: resolving ${replacement}: ${notFound(replacement)}`);
    const now = this.#second();
    Object.assign(issue, { status: 'closed', closed_at: now, updated_at: now });
    this.#deps.push({ issue_id: id, depends_on_id: replacement, type: 'supersedes', created_at: now, created_by: actor(parsed) });
    return ok(`✓ Marked ${id} as superseded by ${replacement} (closed)\n`);
  }
}
