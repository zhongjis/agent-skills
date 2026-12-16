import { runOrch } from './app.ts';
import skill from './skill.md' with { type: 'text' };

export function normalizeArgv(args: readonly string[]): readonly string[] {
  const normalized: string[] = [];
  const entries = args.entries();
  for (const [index, arg] of entries) {
    if (arg === '--') return [...normalized, ...args.slice(index)];
    const next = args[index + 1];
    // Only orchestration options may be nested. Leave CLI controls and unknown flags for Stricli.
    if ((arg === '--mode' || arg === '--flags') && next && /^--(?:watch|auto|track|handoff|max|off)(?:[ =]|$)/.test(next) && !/[\r\n]/.test(next)) {
      normalized.push(`${arg}=${next}`);
      entries.next();
    } else normalized.push(arg);
  }
  return normalized;
}

async function runCli(args: readonly string[]): Promise<void> {
  const code = await runOrch(args, process);
  // The PR watcher can set its own result on success.
  process.exitCode = code === 0 ? process.exitCode ?? 0 : code;
}

async function main(args: readonly string[]): Promise<void> {
  const [noun, ...rest] = args;
  if (noun === undefined) {
    await runOrch(['--help'], { stdout: process.stderr, stderr: process.stderr });
    process.exitCode = 2;
    return;
  }
  if (noun === '--skill' && rest.length === 0) {
    process.stdout.write(skill);
    return;
  }
  await runCli(normalizeArgv(args));
}

if (import.meta.main) await main(process.argv.slice(2));
