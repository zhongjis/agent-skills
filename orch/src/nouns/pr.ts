import { parseArgs } from 'node:util';
import { gh } from '../adapters/gh.ts';
import { deploymentBusy } from '../commands/github-target.ts';
import { history, orchestrator } from '../commands/events.ts';
import { json, object } from '../commands/intake-data.ts';
import { evaluateReadyGates } from '../state/gates.ts';
import type { Gate } from '../state/gates.ts';
import { taskFacts, observeTaskPr, releaseStatus, unreleasedPeers, latest } from '../commands/pr-facts.ts';
import { usage } from './common.ts';

export async function pr(args: readonly string[]): Promise<void> {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, options: { pr: { type: 'string' } } });
  const [id, verb] = positionals;
  if (!id || positionals.length !== 2 || !['ready', 'released'].includes(verb ?? '')) usage('usage: orch pr <task> ready|released [--pr <url>]');
  const { task, events, urls, workers } = await taskFacts(id);
  const url = values.pr ?? (urls.length === 1 ? urls[0] : undefined);
  if (!url || !urls.includes(url)) usage('select an active PR with --pr <url>');
  const observation = await observeTaskPr(task, url);
  if (verb === 'released') { console.log(await releaseStatus(task, observation)); return; }
  const { pr: current, parent, cwd } = observation;
  const head = current.head;
  const scoped = events.filter(e => !e.fields.has('pr') || e.fields.get('pr') === url);
  const mode = task.metadata['mode'] ?? parent.metadata['mode'] ?? (await history(parent.id)).findLast(e => orchestrator(e) && e.name === 'mode')?.fields.get('flags') ?? '';
  const authority = typeof mode === 'string' && mode.split(/\s+/).includes('--auto') ? 'auto' : 'user';
  const report = scoped.findLast(e => e.name === 'report' && workers.has(e.comment.author));
  const ready = latest(scoped, 'ready', head);
  // pr-wait reports each review bot that appeared on the PR; an empty map means none is installed.
  const botsDone = Object.values(current.bots ?? {}).every(state => state === 'done' || state === 'skipped');
  const pending = Object.values(current.buckets).filter(v => v !== 'pass' && v !== 'skipping');
  const question = scoped.findLast(e => orchestrator(e) && e.name === 'blocked' && e.fields.get('reason') === 'needs-user');
  const answered = question && scoped.some(e => orchestrator(e) && e.name === 'decided' && e.fields.get('question') === (question.fields.get('question') ?? question.comment.id));
  const raw = task.metadata['infra_plan'];
  const plan: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const prerequisites = await Promise.all(task.deps.filter(d => d.type === 'blocks').map(async dep => ({ id: dep.id, succeeded: (await history(dep.id)).findLast(e => orchestrator(e) && e.name === 'settled')?.fields.get('result') === 'succeeded' })));
  const failures = evaluateReadyGates({
    claims: latest(scoped, 'claims', head)?.fields.get('result') === 'clear',
    head: report?.fields.get('head') === head,
    ready: Boolean(ready && (ready.fields.get('fallback') === 'local' || botsDone)),
    mergeable: current.state === 'OPEN' && !current.draft && current.mergeable,
    checks: current.checks === 'green' && pending.length === 0,
    noHold: task.metadata['blocked_reason'] !== 'needs-user' && (!question || Boolean(answered)),
    approvals: current.approvals && current.threads === 0,
    releaseWindow: !await deploymentBusy(current, { cwd }) && (await unreleasedPeers(task, current)).length === 0,
    infraPlan: task.metadata['infra_required'] !== true && plan === undefined || object(plan) && plan['head'] === head && plan['destructive'] === false,
    prerequisites: prerequisites.every(dep => dep.succeeded),
  });
  const reasons: Readonly<Record<Gate, string>> = {
    G1: 'claims: no clear audit for this head', G2: 'authority: advisory',
    G3: 'head: PR head differs from the worker\'s latest reported head', G4: 'ready: no ready event for this head after its bot round or local fallback',
    G5: 'mergeable: PR must be open, non-draft and mergeable', G6: `checks: ${pending.length} pending or failed`,
    G7: 'no hold: open needs-user question', G8: 'approvals: required approvals or resolved review threads missing',
    G9: 'release window: target deploy running or another task awaiting release', G10: 'infra plan: current non-destructive plan required',
    G11: `prerequisites: ${prerequisites.filter(dep => !dep.succeeded).map(dep => dep.id).join(', ')} not settled succeeded`,
  };
  if (failures.length) { console.log(JSON.stringify({ ready: false, hold: failures.map(gate => `${gate} ${reasons[gate]}`) })); return; }
  const [owner, name] = current.repo.split('/');
  const policy = json(await gh(['api', 'graphql', '-f', 'query=query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){configuration{mergeMethod}}}}', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `branch=${current.branch}`]), 'merge policy');
  if (!object(policy) || !object(policy['data']) || !object(policy['data']['repository'])) usage('cannot read merge policy');
  const queue = policy['data']['repository']['mergeQueue'];
  const number = url.split('/').filter(Boolean).at(-1);
  console.log(JSON.stringify({ ready: true, head, merge_authority: authority, merge: ['GH_PROMPT_DISABLED=1', 'gh', 'pr', 'merge', number, '--repo', current.repo, ...(queue ? [] : ['--squash']), '--match-head-commit', head].join(' ') }));
}
