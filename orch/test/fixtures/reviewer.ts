import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { actor, agentHarness } from './agent.ts';
import type { Context } from './context.ts';

export function setup(ctx: Context, options?: { readonly real?: boolean }) {
  const f = agentHarness(ctx, options);
  const diff = join(f.dir, 'review-diff');
  if (options?.real) {
    writeFileSync(diff, `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const [worktree] = process.argv.slice(2), arg = (k) => process.argv[process.argv.indexOf(k) + 1];
const from = execFileSync('git', ['-C', worktree, 'rev-parse', arg('--base')], { encoding: 'utf8' }).trim();
console.log(JSON.stringify({ from, head: arg('--head'), mode: 'full', range: from + '..' + arg('--head'), size: { level: 'low', files: 1 } }));
`, { mode: 0o755 });
  } else {
    f.tools.set(diff, (args) => {
      const worktree = args[0] ?? '';
      const arg = (k: string) => args[args.indexOf(k) + 1] ?? '';
      const from = f.git(worktree, 'rev-parse', arg('--base'));
      const head = arg('--head');
      return { code: 0, stdout: `${JSON.stringify({ from, head, mode: 'full', range: `${from}..${head}`, size: { level: 'low', files: 1 } })}\n`, stderr: '' };
    });
  }
  const env = { ORCH_REVIEW_DIFF: diff };
  const codex = ['--harness', 'codex', '--model', 'gpt-6'];
  const task = f.create('w-topic');
  f.bd(['update', task, '--set-metadata', `base=main@${f.git(f.repo, 'rev-parse', 'main')}`, '--set-metadata', 'model_id=claude-fixture']);
  writeFileSync(join(f.wt, 'change.txt'), 'worker change\n');
  f.git(f.wt, 'add', 'change.txt');
  f.git(f.wt, 'commit', '-qm', 'worker change');
  const worker = f.terminal('w-topic', task, { status: { state: 'idle', app: 'claude-code' } });
  f.save(worker);
  const root = join(realpathSync(join(f.dir, 'home')), '.herdr', 'worktrees', 'repo');
  const show = (id: string) => JSON.parse(f.bd(['show', id, '--json']))[0];
  const start = (flags: readonly string[] = [], status = 0) =>
    f.run(['agent', 'start', 'reviewer', ...(status === 0 ? ['--json'] : []), '--task', task, ...(flags.includes('--harness') ? [] : codex), ...flags], env, status);
  return { ...f, env, codex, task, worker, root, show, start };
}

/** An open epic with orchestrator mode off and no open task: standalone reviews join it, and it closes with its last review. */
export function modeOffSetup(ctx: Context, options?: { readonly real?: boolean }) {
  const f = setup(ctx, options);
  f.bd(['close', f.task, '--actor', 'w-topic']);
  f.bd(['comments', 'add', f.epic, 'event=mode flags=--off max=none', '--actor', actor]);
  const startReview = (fault?: string, exit = 0) => f.runIn(f.repo, ['agent', 'start', 'reviewer', ...(exit === 0 ? ['--json'] : []), '--target', f.git(f.repo, 'rev-parse', 'main'),
    '--file', f.input('Review the plan.'), '--author', 'claude', ...f.codex], { ...f.env, ...(fault ? { AGENT_FAULT: fault } : {}) }, exit);
  return { ...f, startReview };
}
