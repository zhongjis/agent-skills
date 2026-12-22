import { runOrch } from './app.ts';
import { swarm } from './playbook.ts';
import skill from './skill.md' with { type: 'text' };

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
    process.stdout.write(skill + '\nSwarm mind: ' + swarm + '/SKILL.md\n');
    return;
  }
  await runCli(args);
}

if (import.meta.main) await main(process.argv.slice(2));
