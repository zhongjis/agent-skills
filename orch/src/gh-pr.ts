import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import timers from 'node:timers/promises';
import { isBeadId, object } from './bd.ts';
import { taskFacts } from './events.ts';
import { CommandError, gh, home, sha256 } from './exec.ts';
import { flockNonBlocking, tryLockFd } from './lock.ts';

export const BOT_WINDOW = 900;
const STALE_STATE_SECONDS = 6 * 3600;
const MAX_FAILED_POLLS = 10;
const TRANSIENT = /HTTP (5\d\d|429)|rate limit|timed? ?out|connection (reset|refused)|EOF|temporar|could not resolve host|TLS handshake|Something went wrong/i;
const BOTS = ['codex', 'coderabbit'] as const;
const STATUS_BOTS = ['github-actions', 'vercel', 'netlify', 'railway', 'cloudflare'] as const;
const RANK = { fail: 4, cancel: 3, pending: 2, pass: 1, skipping: 0 } as const;
const ONCE_EXIT = { ready: 0, merged: 0, blocked: 1, closed: 1, bot_timeout: 3, waiting: 4 } as const;

type Bot = typeof BOTS[number];
type BotStatus = 'pending' | 'done' | 'skipped';
type Bucket = keyof typeof RANK;
export const conditions = ['checks', 'ready', 'merged', 'next-event'] as const;
export type Until = typeof conditions[number];
export type Target = { readonly repo: string; readonly number: number; readonly signal?: AbortSignal | undefined; readonly cwd?: string };
type Json = Readonly<Record<string, unknown>>;

export class WaitError extends CommandError {
  readonly transient: boolean;

  constructor(message: string, transient = false) {
    super(message, 2);
    this.transient = transient;
  }
}

const PR_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url state headRefOid baseRefName mergeStateStatus mergeCommit { oid }
      author { login }
      baseRef { target { oid } }
      comments(last: 100) { nodes { id url createdAt body author { login __typename } } }
      reviews(last: 100) {
        nodes { id url state body commit { oid } author { login __typename } }
      }
      reviewThreads(last: 100) {
        pageInfo { hasPreviousPage }
        nodes {
          isResolved path line
          comments(first: 100) { nodes { id url body author { login __typename } } }
        }
      }
    }
  }
}`;
const ONCE_QUERY = PR_QUERY.replace('      author { login }',
  '      mergeQueueEntry { state }\n      author { login }');
const CHECK_QUERY = `
query($owner: String!, $name: String!, $head: GitObjectID!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    object(oid: $head) {
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(first: 100, after: $endCursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun {
                name status conclusion startedAt detailsUrl
                checkSuite { app { slug } workflowRun { event workflow { name } } }
              }
              ... on StatusContext { context state createdAt targetUrl }
            }
          }
        }
      }
    }
  }
}`;

function log(message: string): void { console.error(`gh watch: ${message}`); }
function repoArgs(repo: string): readonly string[] {
  const [owner, name] = repo.split('/');
  return ['-f', `owner=${owner}`, '-f', `name=${name}`];
}
function targetLabel({ repo, number }: Target): string { return `${repo}#${number}`; }
function stateRoot(): string { return join(home(), '.local', 'state', 'pr-wait'); }
function stem({ repo, number }: Target): string { return join(stateRoot(), `${repo.replace('/', '__')}__${number}`); }
function fsError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export async function github(args: readonly string[], signal?: AbortSignal, cwd?: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await gh(args, { signal, ...(cwd ? { cwd } : {}) });
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      const transient = TRANSIENT.test(error.message);
      const message = error.message.split('\n').at(-1) || `gh exited ${error.code}`;
      if (!transient || attempt === 4) throw new WaitError(message, transient);
      const seconds = 2 ** (attempt + 1);
      log(`gh ${args.slice(0, 2).join(' ')}: ${message}; retry in ${seconds}s`);
      await timers.setTimeout(seconds * 1000, undefined, { signal });
    }
  }
}

const PR_URL = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#]\S*)?$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
export async function resolveTarget(raw: string, givenRepo: string | undefined, signal: AbortSignal, task: boolean): Promise<Target> {
  const input = raw.trim();
  if (!input) throw new WaitError('missing PR number. Did a variable expand to nothing? Usage: orch gh status pr <pr> [--repo owner/name]');
  let url = PR_URL.exec(input);
  let spelling = /^#?(\d+)$/.exec(input)?.[1] ?? url?.[2];
  if (task) {
    if (!isBeadId(input)) throw new WaitError('expected a task bead ID');
    const { urls } = await taskFacts(input);
    // A report and metadata can name the same PR through equivalent URLs.
    const active = new Map<string, string>();
    for (const candidate of urls) {
      const match = PR_URL.exec(candidate.trim());
      if (!match?.[1] || !match[2] || !REPO.test(match[1])) throw new WaitError(`invalid PR URL on ${input}: ${candidate}`);
      const key = `${match[1].toLowerCase()}#${Number(match[2])}`;
      if (!active.has(key)) active.set(key, candidate.trim());
    }
    const [only] = active.values();
    if (active.size !== 1 || only === undefined) {
      throw new WaitError(`${input} has ${active.size} active PRs: ${[...active.values()].join(', ') || 'none'}`);
    }
    url = PR_URL.exec(only);
    spelling = url?.[2];
    if (givenRepo && givenRepo.toLowerCase() !== url?.[1]?.toLowerCase()) {
      throw new WaitError(`--repo disagrees with ${input}'s PR: ${only}`);
    }
  }
  if (spelling === undefined) throw new WaitError(`'${input}' is not a PR number or URL`);
  const number = Number(spelling);
  if (number <= 0 || number > 2_147_483_647) throw new WaitError(`'${input}' is not a valid PR number`);
  if (url && givenRepo && givenRepo.toLowerCase() !== url[1]?.toLowerCase()) throw new WaitError('--repo disagrees with the PR URL');
  return { repo: await resolveRepo(givenRepo ?? url?.[1], signal), number, signal };
}

export async function resolveRepo(givenRepo: string | undefined, signal: AbortSignal): Promise<string> {
  let repo = givenRepo;
  if (!repo) {
    try {
      repo = (await github(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], signal)).trim();
    } catch (error) {
      if (!(error instanceof WaitError)) throw error;
      throw new WaitError(`no --repo given and the current directory has no GitHub repo (${error.message})`);
    }
  }
  if (!REPO.test(repo) || repo.split('/').some(part => part === '.' || part === '..')) throw new WaitError(`'${repo}' is not owner/name`);
  return repo;
}

export async function watchingPr(url: string) {
  const match = PR_URL.exec(url);
  if (!match?.[1] || !REPO.test(match[1])) return false;
  const path = stem({ repo: match[1], number: Number(match[2]) }) + '.lock';
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!handle) return false;
  try { return flockNonBlocking(handle.fd) === 'held'; }
  finally { await handle.close(); }
}

export async function withWatcherLock(target: Target, watch: () => Promise<void>): Promise<void> {
  await mkdir(stateRoot(), { recursive: true });
  // Open without truncation: the current holder's PID is part of the protocol.
  const handle = await open(`${stem(target)}.lock`, 'a+', 0o600);
  try {
    let result = tryLockFd(handle.fd, process.pid);
    // A status probe can briefly hold this lock without being a watcher.
    for (let attempt = 0; result.kind === 'held' && attempt < 10; attempt++) {
      await timers.setTimeout(25, undefined, { signal: target.signal });
      result = tryLockFd(handle.fd, process.pid);
    }
    switch (result.kind) {
      case 'acquired': break;
      case 'held':
        throw new WaitError(`pid ${result.holder} already watches ${targetLabel(target)}, so this watcher exits to avoid duplicate events. ` +
          'The worker watches a planned task’s PR; otherwise the lead watches. ' +
          `If no events reach you from it, run \`kill ${result.holder}\` and start again.`);
      case 'failed': throw new WaitError(`could not lock ${targetLabel(target)}: ${result.reason}`);
      default: throw new Error(`unhandled lock result: ${result satisfies never}`);
    }
    await watch();
  } finally {
    await handle.close();
  }
}

function record(value: unknown, field: string): Json {
  if (!object(value)) throw new WaitError(`expected an object for ${field}`);
  return value;
}
function nullable(value: unknown, field: string): Json {
  return value === null || value === undefined ? {} : record(value, field);
}
function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new WaitError(`expected text for ${field}`);
  return value;
}
function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new WaitError(`expected a boolean for ${field}`);
  return value;
}
function nodes(connection: unknown): readonly Json[] {
  const list = record(connection, 'connection')['nodes'];
  if (!Array.isArray(list) || !list.every(object)) throw new WaitError('expected a connection with object nodes');
  return list;
}
function decode(output: string): unknown { return JSON.parse(output); }
function repository(value: unknown): Json {
  return record(record(record(value, 'response')['data'], 'data')['repository'], 'repository');
}

type Activity = {
  readonly created: number;
  readonly id: string; readonly url: string; readonly body: string; readonly login: string; readonly isBot: boolean;
};
type Review = Activity & { readonly state: string; readonly commit: string | null };
type Thread = { readonly resolved: boolean; readonly where: string; readonly comments: readonly Activity[] };
function activity(row: Json): Activity {
  const author = row['author'] === null ? null : record(row['author'], 'review author');
  return { created: Date.parse(String(row['createdAt'] ?? '')), id: text(row['id'], 'review activity id'), body: text(row['body'], 'review activity body'),
    url: text(row['url'] ?? '', 'review activity URL'), login: author ? text(author['login'], 'review author login') : 'ghost',
    isBot: author !== null && text(author['__typename'], 'review author type') === 'Bot' };
}
function oid(value: unknown, field: string): string | null {
  return value == null ? null : text(record(value, field)['oid'], `${field}.oid`);
}

async function readPr(target: Target, once: boolean) {
  const output = await github(['api', 'graphql', '-f', `query=${once ? ONCE_QUERY : PR_QUERY}`,
    ...repoArgs(target.repo), '-F', `number=${target.number}`], target.signal);
  try {
    const payload = decode(output);
    const pr = record(repository(payload)['pullRequest'], 'pull request');
    const viewer = record(record(record(payload, 'response')['data'], 'data')['viewer'], 'viewer');
    const threads = record(pr['reviewThreads'], 'reviewThreads');
    const state = text(pr['state'], 'state');
    if (state !== 'OPEN' && state !== 'MERGED' && state !== 'CLOSED') throw new WaitError(`unexpected PR state: ${state}`);
    const url = text(pr['url'], 'pull request URL');
    const head = text(pr['headRefOid'], 'headRefOid');
    if (url.toLowerCase() !== `https://github.com/${target.repo}/pull/${target.number}`.toLowerCase() || !/^[0-9a-f]{40}$/.test(head)) {
      throw new WaitError('unexpected pull request URL or head SHA');
    }
    const mergeCommit = oid(pr['mergeCommit'], 'mergeCommit');
    if (state === 'MERGED' && (!mergeCommit || !/^[0-9a-f]{40}$/.test(mergeCommit))) throw new WaitError('missing or invalid merge SHA');
    return {
      state, url, head,
      base: text(pr['baseRefName'], 'baseRefName'), mergeState: text(pr['mergeStateStatus'], 'mergeStateStatus'),
      baseOid: oid(nullable(pr['baseRef'], 'baseRef')['target'], 'base target'),
      author: text(nullable(pr['author'], 'author')['login'] ?? 'ghost', 'author login'), viewer: text(viewer['login'], 'viewer login'),
      mergeCommit,
      mergeQueue: pr['mergeQueueEntry'] == null ? null : text(record(pr['mergeQueueEntry'], 'mergeQueueEntry')['state'], 'merge queue state'),
      truncated: flag(record(threads['pageInfo'], 'reviewThreads.pageInfo')['hasPreviousPage'], 'reviewThreads.pageInfo.hasPreviousPage'),
      comments: nodes(pr['comments']).map(activity),
      reviews: nodes(pr['reviews']).map((row): Review => ({ ...activity(row), state: text(row['state'], 'review state'), commit: oid(row['commit'], 'review commit') })),
      threads: nodes(threads).map((row): Thread => ({ resolved: flag(row['isResolved'], 'review thread resolution'),
        where: `${row['path'] ?? ''}${row['line'] ? `:${row['line']}` : ''}`, comments: nodes(row['comments']).map(activity) })),
    };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof WaitError)) throw error;
    throw new WaitError(`invalid pull request response for ${targetLabel(target)}: ${error.message}`);
  }
}
type Pr = Awaited<ReturnType<typeof readPr>>;

function botApp(login: string): Bot | undefined {
  switch (login) {
    case 'chatgpt-codex-connector': return 'codex';
    case 'coderabbitai': return 'coderabbit';
    default: return undefined;
  }
}
function verifiedBot({ login, isBot }: Activity): Bot | undefined {
  return isBot ? botApp(login.toLowerCase().replace(/\[bot\]$/, '')) : undefined;
}
// Continuous-mode event and gate semantics predate app provenance in --once.
function watchBot(name: string): Bot | undefined {
  return BOTS.find(bot => name.toLowerCase().includes(bot));
}
function bucket(state: string | null): Bucket {
  switch (state) {
    case 'SUCCESS': return 'pass';
    case 'SKIPPED': case 'NEUTRAL': return 'skipping';
    case 'CANCELLED': return 'cancel';
    case 'ERROR': case 'FAILURE': case 'TIMED_OUT': case 'ACTION_REQUIRED': return 'fail';
    default: return 'pending';
  }
}
function failed(bucket: Bucket): boolean { return bucket === 'fail' || bucket === 'cancel'; }
function passed(bucket: Bucket): boolean { return bucket === 'pass' || bucket === 'skipping'; }

type Check = {
  readonly name: string; readonly bucket: Bucket; readonly link: string;
  readonly bot: Bot | undefined; readonly source: string; readonly at: string;
};
function checkObservation(row: Json): Check {
  switch (row['__typename']) {
    case 'CheckRun': {
      const suite = row['checkSuite'] === null ? {} : record(row['checkSuite'], 'checkSuite');
      const app = nullable(suite['app'], 'checkSuite.app');
      const slug = text(app['slug'] ?? '', 'app slug');
      const run = nullable(suite['workflowRun'], 'checkSuite.workflowRun');
      const workflow = nullable(run['workflow'], 'workflowRun.workflow');
      const status = text(row['status'], 'check run status');
      const state = status === 'COMPLETED' ? row['conclusion'] : status;
      return { name: text(row['name'], 'check run name'), bucket: bucket(state === null ? null : text(state, 'check state')),
        bot: botApp(slug), source: JSON.stringify(['run', slug, workflow['name'] ?? null, run['event'] ?? null]),
        at: row['startedAt'] === null ? '' : text(row['startedAt'], 'check start time'), link: text(row['detailsUrl'] ?? '', 'check URL') };
    }
    case 'StatusContext':
      return { name: text(row['context'], 'status context name'), bucket: bucket(text(row['state'], 'status context state')),
        bot: undefined, source: 'context', at: text(row['createdAt'], 'status context creation time'),
        link: text(row['targetUrl'] ?? '', 'status context URL') };
    default: throw new WaitError('unexpected check context from GitHub');
  }
}
function newer(check: Check, current: Check): boolean {
  const queued = (row: Check) => row.at === '' && row.bucket === 'pending';
  if (queued(check) !== queued(current)) return queued(check);
  return check.at === current.at ? RANK[check.bucket] > RANK[current.bucket] : check.at > current.at;
}
function keepWorst(checks: Map<string, Check>, check: Check): void {
  const current = checks.get(check.name);
  if (!current || RANK[current.bucket] < RANK[check.bucket]) checks.set(check.name, check);
}

async function readHeadChecks(target: Target, head: string) {
  const output = await github(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${CHECK_QUERY}`,
    ...repoArgs(target.repo), '-f', `head=${head}`], target.signal);
  let firstStart = Infinity;
  const latest = new Map<string, Check>();
  try {
    const pages = decode(output);
    if (!Array.isArray(pages) || !pages.length) throw new WaitError('expected check rollup response pages');
    let more = false;
    for (const page of pages) {
      const commit = record(repository(page)['object'], 'check commit');
      if (commit['oid'] !== head) throw new WaitError(`check data did not match head ${head}`);
      const rollup = commit['statusCheckRollup'];
      if (rollup === null) {
        if (more) throw new WaitError(`incomplete check rollup for head ${head}`);
        continue;
      }
      const contexts = record(record(rollup, 'rollup')['contexts'], 'check contexts');
      more = flag(record(contexts['pageInfo'], 'check contexts pageInfo')['hasNextPage'], 'check contexts pageInfo.hasNextPage');
      for (const row of nodes(contexts)) {
        const check = checkObservation(row);
        const started = Date.parse(check.at);
        if (started < firstStart) firstStart = started;
        const key = JSON.stringify([check.source, check.name]);
        const current = latest.get(key);
        if (!current || newer(check, current)) latest.set(key, check);
      }
    }
    if (more) throw new WaitError(`incomplete check rollup for head ${head}`);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof WaitError)) throw error;
    throw new WaitError(`invalid check response for head ${head}: ${error.message}`);
  }
  const all = new Map<string, Check>();
  const byBot = { codex: new Map<string, Check>(), coderabbit: new Map<string, Check>() };
  const ci = new Set<string>();
  for (const check of latest.values()) {
    keepWorst(all, check);
    if (check.bot) keepWorst(byBot[check.bot], check);
    else ci.add(check.name);
  }
  return { all, byBot, ci, firstStart };
}
type HeadChecks = Awaited<ReturnType<typeof readHeadChecks>>;

/** Required approving reviews from the target's rules and branch protection; 404 protection means none. */
function requiredApprovals(rules: readonly unknown[], protection: unknown): number {
  const counts = [0];
  for (const rule of rules) {
    if (!object(rule) || typeof rule['type'] !== 'string') throw new WaitError('unexpected branch rule from GitHub');
    if (rule['type'] === 'pull_request') {
      const count = object(rule['parameters']) ? rule['parameters']['required_approving_review_count'] : undefined;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new WaitError('unexpected pull_request rule from GitHub');
      counts.push(count);
    }
  }
  if (protection !== null) {
    if (!object(protection)) throw new WaitError('unexpected branch protection from GitHub');
    const count = protection['required_approving_review_count'];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new WaitError('unexpected branch protection from GitHub');
    counts.push(count);
  }
  return Math.max(...counts);
}

async function branchFacts(target: Target, base: string, strict: boolean) {
  const { repo, signal, cwd } = target;
  const branch = encodeURIComponent(base).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const names = new Set<string>();
  let rules: unknown[] = [];
  const protection = `repos/${repo}/branches/${branch}/protection`;
  const path = `repos/${repo}/rules/branches/${branch}`;
  try {
    const data = decode(await github(['api', path], signal, cwd));
    if (!Array.isArray(data)) throw new WaitError('unexpected branch rules from GitHub');
    rules = data;
    for (const rule of rules) {
      if (!object(rule) || rule['type'] !== 'required_status_checks') continue;
      const checks = record(rule['parameters'], 'rule parameters')['required_status_checks'];
      if (!Array.isArray(checks)) throw new WaitError('unexpected required checks');
      for (const check of checks) names.add(text(record(check, 'check')['context'], 'context'));
    }
  } catch (error) {
    if (!(error instanceof WaitError)) throw error;
    if (strict) throw new WaitError(`could not read required checks from ${path}: ${error.message}`, error.transient);
    log(`could not read required checks from ${path}: ${error.message}`);
  }
  try {
    const contexts = await github(['api', protection + '/required_status_checks', '--jq', '.contexts[]?, .checks[]?.context'], signal, cwd);
    for (const line of contexts.split(/\r?\n/)) if (line) names.add(line);
  } catch (error) {
    if (!(error instanceof WaitError)) throw error;
    if (!error.message.includes('HTTP 404')) {
      if (strict) throw error;
      log(error.message);
    }
  }
  let reviews: unknown = null;
  if (strict) {
    try {
      reviews = decode(await github(['api', protection + '/required_pull_request_reviews'], signal, cwd));
      if (!object(reviews)) throw new WaitError('unexpected branch protection from GitHub');
    } catch (error) {
      if (!(error instanceof WaitError && error.message.includes('HTTP 404'))) throw error;
    }
  }
  return { names, required_approvals: requiredApprovals(rules, reviews),
    method: rules.some(rule => object(rule) && rule['type'] === 'merge_queue') ? 'queue' : 'squash' };
}

function codexReviewed(summaries: readonly Activity[], head: string): boolean {
  return summaries.some(({ body }) => {
    const marker = /<!-- codex-review-state:v1 (.*?) -->/s.exec(body)?.[1];
    if (marker === undefined) return false;
    try {
      const value = decode(marker);
      const review = object(value) ? value['code_review'] : undefined;
      return object(review) && review['commit_sha'] === head && review['status'] === 'completed';
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return false;
    }
  });
}
function skippedBot(checks: HeadChecks, name: string) {
  return !failed(checks.all.get(name)?.bucket ?? 'pending') && BOTS.some(bot => checks.byBot[bot].get(name)?.bucket === 'skipping');
}

const limitNotice = /^\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*)*[*#!⚠️\s]*(?:(?:codex usage limits have been reached for code reviews|the account paying for this security review has reached its codex usage limits)(?=[.!:\r\n]|$)|(?:usage|rate|review)[ -]limits? (?:reached|exceeded|exhausted)(?=[ \t]*(?:[.!:*\r\n]|$))|(?:you|we)(?: have|'ve)? (?:reached|exceeded|hit) (?:your |the |our )?(?:codex )?(?:usage|rate)[ -]limits?|rate[ -]limited(?=[.!]?\s*$))\b/i;

function botReviews(pr: Pr, checks: HeadChecks) {
  return BOTS.map(bot => {
    const own = checks.byBot[bot];
    const summaries = pr.comments.filter(comment => verifiedBot(comment) === bot);
    const reviews = pr.reviews.filter(review => verifiedBot(review) === bot);
    let status: BotStatus | undefined;
    if (own.size) {
      const rows = [...own.values()];
      status = rows.every(row => row.bucket === 'skipping') ? 'skipped' : rows.some(row => row.bucket === 'pending') ? 'pending' : 'done';
    } else if (summaries.length || reviews.length) {
      const done = reviews.some(row => row.commit === pr.head) || (bot === 'codex' ? codexReviewed(summaries, pr.head) :
        summaries.some(row => row.body.includes(pr.head.slice(0, 7))));
      status = done ? 'done' : 'pending';
    }
    if (!(own.size && status === 'pending') && summaries.some(row => row.created > checks.firstStart && limitNotice.test(row.body))) status = 'skipped';
    return { bot, status, own, summaries, reviews };
  });
}

// Python's json.dumps uses ensure_ascii=True, including surrogate pairs.
function ascii(json: string): string {
  return json.replace(/[\u007f-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
function pythonOrder(a: readonly string[], b: readonly string[]): number {
  for (const [index, part] of a.entries()) {
    const other = b[index];
    if (other === undefined) return 1;
    const order = Buffer.compare(Buffer.from(part), Buffer.from(other));
    if (order) return order;
  }
  return a.length - b.length;
}
function botSnapshot(pr: Pr, reviews: ReturnType<typeof botReviews>) {
  const bots: Partial<Record<Bot, BotStatus>> = {};
  const entries: string[][] = [];
  for (const { bot, status, own, summaries, reviews: rows } of reviews) {
    if (status) bots[bot] = status;
    for (const { name, bucket } of own.values()) entries.push(['check', bot, name, bucket]);
    for (const row of summaries) entries.push(['summary', bot, row.id, row.body]);
    for (const row of rows) entries.push(['review', bot, row.id, row.state, row.commit ?? '', row.body]);
  }
  for (const thread of pr.threads) {
    for (const row of thread.comments) {
      const bot = verifiedBot(row);
      if (bot) entries.push(['thread', bot, row.id, row.body, thread.resolved ? 'True' : 'False']);
    }
  }
  return { bots, bot_state_hash: sha256(ascii(JSON.stringify([Object.entries(bots).sort(pythonOrder), entries.sort(pythonOrder)]))) };
}

async function botStart(target: Target, head: string, green: boolean): Promise<number | null> {
  const repo = target.repo.toLowerCase().replace('/', '#');
  const path = join(process.env['PR_WAIT_STATE_DIR'] || stateRoot(), 'bot-windows', `${repo}#${target.number}#${sha256(head)}`);
  if (green) {
    await mkdir(dirname(path), { recursive: true });
    try {
      await (await open(path, 'wx')).close();
    } catch (error) {
      if (!fsError(error, 'EEXIST')) throw error;
    }
  }
  try {
    const { mtimeNs } = await stat(path, { bigint: true });
    return Number(mtimeNs / 1_000_000_000n) + Number(mtimeNs % 1_000_000_000n) / 1e9;
  } catch (error) {
    if (!fsError(error, 'ENOENT')) throw error;
    return null;
  }
}

export async function evaluateOnce(target: Target, options: { readonly fullRunPassed?: (head: string) => boolean; readonly prReady?: boolean } = {}) {
  const pr = await readPr(target, true);
  const common = { state: pr.state, head_sha: pr.head, merge_commit_sha: pr.mergeCommit, base: pr.base, pr: pr.url };
  if (pr.state === 'MERGED') return { ...common, phase: 'post_merge' as const, sha: pr.mergeCommit, status: 'merged', exit_code: 0 };
  if (pr.state === 'CLOSED') return { ...common, phase: 'closed' as const, sha: pr.head, status: 'closed', exit_code: 1 };
  if (pr.truncated) throw new WaitError(`review threads for ${targetLabel(target)} exceed the single-shot limit`);
  const checks = await readHeadChecks(target, pr.head);
  const { names: required, required_approvals, method } = await branchFacts(target, pr.base, true);
  const view = record(decode(await github(['pr', 'view', pr.url, '--json',
    'url,state,baseRefName,headRefOid,isDraft,mergeable,reviewDecision,autoMergeRequest,latestReviews'], target.signal, target.cwd)), 'gh pr view');
  if (view['headRefOid'] !== pr.head || view['url'] !== pr.url || view['state'] !== pr.state || view['baseRefName'] !== pr.base) {
    throw new WaitError('the snapshot and gh pr view disagree about the PR; the head or base may have moved');
  }
  const reviews = view['latestReviews'];
  if (!Array.isArray(reviews) || !('autoMergeRequest' in view)) throw new WaitError('unexpected gh pr view output');
  const approvals = reviews.filter(review => text(record(review, 'review')['state'], 'review state') === 'APPROVED').length;
  const decision = view['reviewDecision'] === null ? null : text(view['reviewDecision'], 'reviewDecision');
  const bots = botSnapshot(pr, botReviews(pr, checks));
  const gating = Object.values(bots.bots);
  const buckets = new Map([...checks.all]
    .filter(([name]) => !options.prReady || checks.ci.has(name) || required.has(name))
    .map(([name, row]) => [name, required.has(name) && skippedBot(checks, name) ? 'pending' : row.bucket] as const));
  for (const name of required) if (!buckets.has(name)) buckets.set(name, 'pending');
  const unresolved = pr.threads.filter(thread => !thread.resolved).length;
  const gate = required.size ? required : checks.ci;
  const ciPresent = checks.ci.size > 0 || [...required].some(name => !checks.all.get(name)?.bot);
  const localChecks = !ciPresent && options.fullRunPassed?.(pr.head) === true;
  const green = (localChecks || gate.size > 0) && [...gate].every(name => passed(buckets.get(name) ?? 'pending'));
  const started = await botStart(target, pr.head, green);
  const expired = green && started !== null && Date.now() / 1000 - started >= BOT_WINDOW;
  for (const [name, check] of checks.all) {
    if (check.bot && !checks.ci.has(name) && !required.has(name) && buckets.get(name) === 'pending'
      && (expired || bots.bots[check.bot] === 'skipped')) buckets.set(name, 'skipping');
  }
  const values = [...buckets.values()];
  const evidence = options.fullRunPassed ? ciPresent || localChecks : values.length > 0;
  const checkStatus = values.some(failed) ? 'failed' : evidence && values.every(passed) ? 'green' : 'pending';
  let status: keyof typeof ONCE_EXIT = 'waiting';
  if (checkStatus === 'failed' || pr.mergeState === 'DIRTY' || pr.mergeState === 'BEHIND' || unresolved) status = 'blocked';
  else if (expired && (!gating.length || gating.includes('pending'))) status = 'bot_timeout';
  else if (green && checkStatus === 'green' && gating.length && !gating.includes('pending')) status = 'ready';
  return { ...common, phase: 'pre_merge' as const, sha: pr.head, draft: flag(view['isDraft'], 'isDraft'),
    mergeable: text(view['mergeable'], 'mergeable'), review_decision: decision, approvals, required_approvals, method,
    auto_merge: view['autoMergeRequest'] !== null,
    merge_queue_state: pr.mergeQueue, merge_state: pr.mergeState, checks: { status: checkStatus, buckets: Object.fromEntries(buckets), ...(options.fullRunPassed && { ci_present: ciPresent }) },
    ...bots, unresolved_threads: unresolved, bot_window_started_at: started, status, exit_code: ONCE_EXIT[status] };
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', euro: '\u20ac',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', copy: '\u00a9', reg: '\u00ae',
  trade: '\u2122', times: '\u00d7', rarr: '\u2192', larr: '\u2190',
};
const plainCache = new Map<string, string>();

function decodeNumeric(raw: string, base: number, value: string): string {
  const code = Number.parseInt(value, base);
  if (!Number.isSafeInteger(code) || code <= 0 || code > 0x10ffff) return raw;
  return String.fromCodePoint(code);
}

function plain(body: string): string {
  const cached = plainCache.get(body);
  if (cached !== undefined) return cached;
  const stripped = body.replace(/<!--.*?-->/gs, ' ').replace(/<[^>]+>/g, ' ');
  let decoded = stripped.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));/gi, (raw, hex?: string, dec?: string, name?: string) => {
    if (hex) return decodeNumeric(raw, 16, hex);
    if (dec) return decodeNumeric(raw, 10, dec);
    return (name && NAMED_ENTITIES[name.toLowerCase()]) ?? raw;
  });
  if (/&[a-z][a-z0-9]{1,31};/i.test(decoded)) {
    const py = spawnSync('python3', ['-I', '-c', 'import html, sys; sys.stdout.buffer.write(html.unescape(sys.stdin.buffer.read().decode()).encode())'],
      { input: decoded, encoding: 'utf8', timeout: 3_000 });
    if (py.status === 0) decoded = py.stdout;
  }
  if (plainCache.size > 512) plainCache.clear();
  plainCache.set(body, decoded);
  return decoded;
}

const collapseSpace = (text: string) => text.replace(/[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/gu, ' ');

function snippet(body: string, limit = 100): string {
  const short = [...collapseSpace(plain(body)).replace(/^ | $/g, '')];
  return short.length <= limit ? short.join('') : `${short.slice(0, limit - 3).join('')}...`;
}
function verdict(body: string): string {
  const line = plain(body).split(/\r?\n/).find(line => /verdict|confidence score/i.test(line));
  return line ? snippet(line.replaceAll('*', ''), 80) : '';
}
function digest(body: string): string {
  return createHash('sha1').update(collapseSpace(plain(body))).digest('hex').slice(0, 12);
}

export async function loadCache(target: Target) {
  const path = `${stem(target)}.json`;
  try {
    if (Date.now() / 1000 - (await stat(path)).mtimeMs / 1000 > STALE_STATE_SECONDS) return null;
    const data = record(decode(await readFile(path, 'utf8')), 'watch cache');
    const reported = data['reported'];
    if (!Array.isArray(reported) || !reported.every((id): id is string => typeof id === 'string')) return null;
    return { reported: new Set(reported), summaries: new Map(Object.entries(record(data['summaries'], 'watch summaries'))
      .map(([id, hash]) => [id, text(hash, 'watch summary hash')] as const)),
      baseOid: data['base_oid'] === null ? null : text(data['base_oid'], 'watch base OID'),
      mergeState: data['merge_state'] === null ? null : text(data['merge_state'], 'watch merge state') };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof WaitError) && !fsError(error, 'ENOENT')) throw error;
    return null;
  }
}

export class Watcher {
  private latest?: Pr;
  private readonly json: boolean;
  private failed = false;
  private readonly target: Target;
  private readonly until: Until;
  private baseline: boolean;
  private readonly reported: Set<string>;
  private readonly summaries: Map<string, string>;
  private baseOid: string | null;
  private mergeState: string | null;
  private readonly printed = new Set<string>();
  private readonly prFiles = new Map<string, ReadonlySet<string>>();
  private events = 0;
  private required: { readonly base: string; readonly names: ReadonlySet<string> } | undefined;
  private previous: string | undefined;

  constructor(target: Target, until: Until, cache: Awaited<ReturnType<typeof loadCache>>, json: boolean) {
    this.json = json;
    this.target = target;
    this.until = until;
    this.baseline = cache === null;
    this.reported = cache?.reported ?? new Set();
    this.summaries = cache?.summaries ?? new Map();
    this.baseOid = cache?.baseOid ?? null;
    this.mergeState = cache?.mergeState ?? null;
  }

  private async save(): Promise<void> {
    const path = stem(this.target);
    const reported = [...this.reported].sort((a, b) => pythonOrder([a], [b]));
    // Match Python's cache fields and JSON string escaping. Format separators outside strings.
    const cache = JSON.stringify({ reported, summaries: Object.fromEntries(this.summaries), base_oid: this.baseOid, merge_state: this.mergeState });
    await writeFile(`${path}.tmp`, ascii(cache).replace(/"(?:[^"\\]|\\.)*"|[:,]/g, token => token.length === 1 ? `${token} ` : token));
    await rename(`${path}.tmp`, `${path}.json`);
  }

  private say(line: string): void {
    if (this.printed.has(line)) return;
    this.printed.add(line);
    if (!this.json) console.log(`#${this.target.number} ${line}`);
  }

  private emit(key: string, line: string | (() => string)): void {
    if (this.reported.has(key)) return;
    this.reported.add(key);
    if (!this.baseline) {
      this.events++;
      this.say(typeof line === 'function' ? line() : line);
    }
  }

  private async baseOverlap(pr: Pr, old: string, current: string): Promise<readonly string[]> {
    const { repo, number } = this.target;
    try {
      let files = this.prFiles.get(pr.head);
      if (!files) {
        files = new Set((await github(['pr', 'diff', String(number), '-R', repo, '--name-only'], this.target.signal)).split(/\r?\n/).filter(Boolean));
        this.prFiles.set(pr.head, files);
      }
      const moved = await github(['api', `repos/${repo}/compare/${encodeURIComponent(old)}...${encodeURIComponent(current)}`, '--jq', '.files[].filename'], this.target.signal);
      return moved.split(/\r?\n/).filter(file => files.has(file)).sort();
    } catch (error) {
      if (!(error instanceof WaitError)) throw error;
      log(`could not compare base commits: ${error.message}`);
      return [];
    }
  }

  private async behind(pr: Pr): Promise<string> {
    if (!pr.baseOid) return '';
    try {
      const count = (await github(['api', `repos/${this.target.repo}/compare/${encodeURIComponent(pr.baseOid)}...${encodeURIComponent(pr.head)}`, '--jq', '.behind_by'], this.target.signal)).trim();
      return `; ${count} commit${count === '1' ? '' : 's'} behind ${pr.base}`;
    } catch (error) {
      if (!(error instanceof WaitError)) throw error;
      return '';
    }
  }

  private activity(pr: Pr): readonly string[] {
    const mine = new Set([pr.author, pr.viewer]);
    for (const row of pr.comments) {
      if (mine.has(row.login) || watchBot(row.login) || (row.isBot && STATUS_BOTS.some(bot => row.login.includes(bot)))) continue;
      this.emit(`c:${row.id}`, () => `comment from ${row.login}: ${snippet(row.body)} ${row.url}`);
    }
    for (const row of pr.reviews) {
      if (mine.has(row.login) || row.isBot) continue;
      if (row.state === 'APPROVED' || row.state === 'CHANGES_REQUESTED' || row.body.trim()) {
        this.emit(`c:${row.id}`, () => `review from ${row.login} (${row.state.toLowerCase().replaceAll('_', ' ')}): ${snippet(row.body)} ${row.url}`);
      }
    }
    const unresolved: string[] = [];
    for (const thread of pr.threads) {
      const [first] = thread.comments;
      if (!thread.resolved && first) unresolved.push(first.url);
      for (const [index, row] of thread.comments.entries()) {
        if (!mine.has(row.login)) this.emit(`c:${row.id}`, () => `${index ? 'thread reply' : 'new thread'} from ${row.login} on ${thread.where}: ${snippet(row.body)} ${row.url}`);
      }
    }
    return unresolved;
  }

  private bots(pr: Pr, checks: HeadChecks) {
    const short = pr.head.slice(0, 7);
    const statusLines: string[] = [];
    const unavailable = new Set<Bot>();
    let waiting = false;
    for (const { bot, status, own, summaries } of botReviews(pr, checks)) {
      if (status) statusLines.push(`${bot} ${status}`);
      if (status === 'skipped') unavailable.add(bot);
      if (status === 'skipped') this.emit(`skip:${bot}:${pr.head}`, () => `${bot} skipped ${short} without reviewing it`);
      if (status === 'pending') waiting = true;
      const key = `bot:${bot}:${pr.head}`;
      const wasDone = this.reported.has(key);
      if (status === 'done') {

        this.emit(key, () => {
          const failures = [...own.values()].filter(row => failed(row.bucket)).map(row => row.name);
          const detail = [summaries.map(row => verdict(row.body)).find(Boolean), failures.length && `failed: ${failures.join(', ')}`].filter(Boolean).join('; ');
          return `${bot} finished on ${short}${detail ? `: ${detail}` : ''}`;
        });
      }
      for (const row of summaries) {
        const hash = digest(row.body);
        const old = this.summaries.get(row.id);
        this.summaries.set(row.id, hash);
        if (wasDone && old && old !== hash) {
          this.emit(`summary:${row.id}:${hash}`, () => `${bot} summary changed on ${short}: ${verdict(row.body) || snippet(row.body)} ${row.url}`);
        }
      }
    }
    return { unavailable, waiting, statusLines };
  }

  private async baseMoved(pr: Pr): Promise<void> {
    if (pr.baseOid && this.baseOid && pr.baseOid !== this.baseOid && !this.baseline) {
      const touched = await this.baseOverlap(pr, this.baseOid, pr.baseOid);
      if (touched.length) {
        const more = touched.length > 5 ? ` and ${touched.length - 5} more` : '';
        this.emit(`base:${pr.baseOid}`, `${pr.base} moved to ${pr.baseOid.slice(0, 7)} and touches files in this PR: ${touched.slice(0, 5).join(', ')}${more}`);
      }
    }
    if (pr.baseOid) this.baseOid = pr.baseOid;
  }

  private async poll(): Promise<number | undefined> {
    const pr = await readPr(this.target, false);
    this.latest = pr;
    if (pr.state === 'MERGED') {
      this.say(`merged: ${pr.url} sha=${pr.mergeCommit}`);
      return 0;
    }
    if (pr.state === 'CLOSED') { this.say(`closed without merging: ${pr.url}`); return 1; }
    if (pr.truncated && this.until === 'ready') throw new WaitError('review threads exceed the observation limit');
    const head = pr.head, short = head.slice(0, 7);
    if (this.required?.base !== pr.base) {
      const { names } = await branchFacts(this.target, pr.base, this.until === 'checks' || this.until === 'ready');
      this.required = { base: pr.base, names };
      if (!this.json) log(`watching ${targetLabel(this.target)} until ${this.until}; required checks: ${[...names].sort().join(', ') || 'none set, so every CI check gates'}`);
    }
    const checks = await readHeadChecks(this.target, head);
    const required = this.required.names;
    const gate = required.size ? required : checks.ci;
    const at = (name: string) => {
      if (required.has(name) && skippedBot(checks, name)) return 'pending';
      return checks.all.get(name)?.bucket ?? 'pending';
    };
    this.events = 0;
    const failures: string[] = [];
    const watched = this.until === 'checks' ? gate : new Set([...gate, ...checks.all.keys()]);
    for (const name of [...watched].sort()) {
      const check = checks.all.get(name);
      if (!check || !failed(check.bucket)) continue;
      const line = `${required.has(name) ? 'required check' : 'check'} failed: ${name} ${check.link}`;
      failures.push(line);
      this.emit(`fail:${head}:${name}:${check.link}`, line);
    }
    const gateGreen = gate.size > 0 && [...gate].every(name => passed(at(name)));
    // A review bot can report through a check or status; its pending state must not hide green CI.
    const ciNames = [...new Set([...gate, ...checks.ci])].filter(name => !watchBot(name));
    const ciGreen = ciNames.length > 0 && ciNames.every(name => passed(at(name)));

    // A push or retarget invalidates even an identical set of check names and buckets.
    const snapshot = JSON.stringify([head, pr.base, [...gate].sort(), [...checks.all.keys()].sort().map(name => [name, at(name)])]);
    const stable = snapshot === this.previous;
    this.previous = snapshot;
    const started = await botStart(this.target, head, gateGreen || ciGreen);
    const unresolved = this.activity(pr);
    const bots = this.bots(pr, checks);
    const allDone = gateGreen && [...checks.all.values()].every(row => row.bucket !== 'pending'
      || (row.bot && !gate.has(row.name) && !checks.ci.has(row.name) && bots.unavailable.has(row.bot)));
    await this.baseMoved(pr);
    const dirty = `merge state is DIRTY: the branch conflicts with ${pr.base}, rebase it`;
    const behind = `merge state is BEHIND: update the branch from ${pr.base} before merging`;
    if (pr.mergeState !== 'UNKNOWN') {
      if ((pr.mergeState === 'DIRTY' || pr.mergeState === 'BEHIND') && this.mergeState !== pr.mergeState) {
        this.emit(`merge:${pr.mergeState}:${head}:${pr.baseOid ?? 'None'}`, pr.mergeState === 'DIRTY' ? dirty : behind);
      }
      this.mergeState = pr.mergeState;
    }
    const counts = new Map<Bucket, number>();
    for (const row of checks.all.values()) counts.set(row.bucket, (counts.get(row.bucket) ?? 0) + 1);
    const failedNames = [...checks.all.values()].filter(row => failed(row.bucket)).map(row => row.name).sort();
    const summary = [
      [...counts.keys()].sort().map(key => `${counts.get(key)} ${key}`).join(', ') + (failedNames.length ? ` (${failedNames.join(', ')})` : ''),
      required.size ? `required ${[...required].filter(name => passed(at(name))).length}/${required.size} green` : '',
      bots.statusLines.join(', ') || 'no review bot yet', `${unresolved.length} unresolved threads`, `merge state ${pr.mergeState}`,
    ].filter(Boolean).join('; ');
    const key = `checks:${head}`;
    if (this.until === 'checks' || this.until === 'ready') {
      if (this.until === 'ready' && pr.mergeState === 'DIRTY') { this.say(dirty); return 1; }
      if (failures.length) { failures.forEach(line => this.say(line)); return 1; }
      if (stable && (gateGreen || ciGreen)) {
        const waited = started === null ? 0 : Date.now() / 1000 - started;
        const botsLate = (bots.waiting || !bots.statusLines.length) && waited >= BOT_WINDOW;
        const ready = this.until === 'ready' && allDone && bots.statusLines.length && !bots.waiting;
        if (this.until === 'ready' && unresolved.length && (ciGreen || allDone || botsLate)) {
          this.say(`blocked by ${unresolved.length} unresolved threads on ${short}: ${unresolved.join(' ')}`);
          return 1;
        }
        if (ready && pr.mergeState === 'BEHIND') { this.say(behind); return 1; }
        if ((this.until === 'checks' && gateGreen) || ready) {
          if (allDone) this.reported.add(key);
          this.say(`${this.until} on ${short}: ${summary}${await this.behind(pr)}`);
          return 0;
        }
        if (this.until === 'ready' && botsLate) {
          this.say(`bots silent on ${short} after ${Math.floor(waited / 60)}m: ${summary}`);
          return 3;
        }
      }
    }
    if (allDone && (stable || this.baseline)) this.emit(key, `checks finished on ${short}: ${summary}`);
    return this.until === 'next-event' && this.events > 0 ? 0 : undefined;
  }

  result(code: number) {
    const pr = this.latest;
    const merged = pr?.state === 'MERGED';
    const status = this.failed ? 'error' : merged ? 'merged' : pr?.state === 'CLOSED' ? 'closed'
      : code === 1 ? 'blocked' : code === 3 ? 'bot_timeout' : this.until;
    return { phase: merged ? 'post_merge' : pr?.state === 'CLOSED' ? 'closed' : 'pre_merge',
      pr: pr?.url, state: pr?.state, head_sha: pr?.head, sha: merged ? pr.mergeCommit : pr?.head,
      merge_commit_sha: pr?.mergeCommit, status, exit_code: code, events: [...this.printed] };
  }

  async run(interval: number): Promise<number> {
    let failures = 0;
    for (;;) {
      try {
        const result = await this.poll();
        await this.save();
        if (result !== undefined) return result;
        failures = 0;
        if (!this.json && this.baseline) log(`baseline recorded for ${targetLabel(this.target)}; reporting only new events`);
        this.baseline = false;
      } catch (error) {
        if (!(error instanceof WaitError)) throw error;
        if (!error.transient) {
          this.failed = true;
          this.say(`pr-wait stopped: ${error.message}`);
          await this.save();
          return 1;
        }
        this.previous = undefined;
        failures++;
        if (!this.json) log(`poll failed (${failures}/${MAX_FAILED_POLLS}): ${error.message}`);
        if (failures >= MAX_FAILED_POLLS) {
          this.failed = true;
          this.say(`pr-wait stopped: GitHub unreachable for ${failures} polls: ${error.message}`);
          await this.save();
          return 1;
        }
      }
      await timers.setTimeout(interval * 1000, undefined, { signal: this.target.signal });
    }
  }
}
