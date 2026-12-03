import { parseArgs } from 'node:util';
import { addComment, bd } from '../adapters/bd.ts';
import { CommandError } from '../adapters/exec.ts';
import { readBeads, show } from '../commands/intake-data.ts';
import { taskFacts, observeTaskPr, releaseStatus } from '../commands/pr-facts.ts';
import { readInput, requireOrchestrator, usage } from './common.ts';

export async function settle(args: readonly string[]): Promise<void> {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, options: { result: { type: 'string' }, file: { type: 'string' } } });
  const [id] = positionals;
  if (!id || positionals.length !== 1 || !['succeeded', 'failed', 'blocked', 'uncertain'].includes(values.result ?? '')) usage('usage: settle <task> --result succeeded|failed|blocked|uncertain [--file <evidence.md>]');
  const actor = `o-${await requireOrchestrator()}`;
  const evidence = values.file ? await readInput(values.file) : '';
  const { task, events, urls } = await taskFacts(id);
  const verified: { readonly url: string; readonly sha: string }[] = [];
  if (values.result === 'succeeded') {
    const published = events.some(e => e.name === 'report' && e.comment.author === task.assignee && ['pushed', 'pr-opened'].includes(e.fields.get('kind') ?? ''));
    if (!urls.length && published) throw new CommandError('refused: the worker published work but no PR is recorded; dependents stay blocked');
    for (const url of urls) {
      const observation = await observeTaskPr(task, url);
      const status = await releaseStatus(task, observation);
      if (status !== 'released' || !observation.pr.mergeSha) throw new CommandError(`refused: release not verified on ${observation.pr.mergeSha ?? url} (${status}); dependents stay blocked`);
      verified.push({ url, sha: observation.pr.mergeSha });
    }
  }
  for (const { url, sha } of verified) {
    await addComment(task.id, actor, `event=merged sha=${sha} merged_sha=${sha} pr=${url}`);
    await addComment(task.id, actor, `event=released sha=${sha} merged_sha=${sha} pr=${url}`);
  }
  await addComment(task.id, actor, `event=settled result=${values.result}${evidence ? `\n\n${evidence}` : ''}`);
  if (values.result !== 'succeeded') return;
  await bd(['close', task.id, '--actor', actor]);
  for (const id of task.parents) {
    const parent = await show(id);
    if (parent.metadata['batch'] !== true) continue;
    const children = await readBeads(['list', '--parent', id, '--all', '--limit', '0']);
    if (children.length && children.every(child => child.status === 'closed')) await bd(['close', id, '--actor', actor]);
  }
}
