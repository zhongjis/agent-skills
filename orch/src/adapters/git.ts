import { run } from './exec.ts';
import type { RunOptions } from './exec.ts';

export function git(args: readonly string[], options?: RunOptions): Promise<string> {
  return run('git', args, options);
}
