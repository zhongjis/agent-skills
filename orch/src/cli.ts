import { CommandError } from './adapters/exec.ts';
import { agent } from './nouns/agent.ts';
import { pr } from './nouns/pr.ts';
import { reviewer } from './nouns/reviewer.ts';
import { session } from './nouns/session.ts';
import { task } from './nouns/task.ts';
import { worker } from './nouns/worker.ts';

const nouns = { session, task, worker, reviewer, agent, pr } as const;
const usage = `usage: orch <${Object.keys(nouns).join('|')}> <verb> [args]   (docs/specs/orch-cli.md)`;

function known(noun: string): noun is keyof typeof nouns {
  return Object.hasOwn(nouns, noun);
}

try {
  const [noun, ...args] = process.argv.slice(2);
  if (noun === '-h' || noun === '--help') console.log(usage);
  else if (!noun) throw new CommandError(usage, 2);
  else if (known(noun)) await nouns[noun](args);
  else throw new CommandError(`unknown noun: ${noun}\n${usage}`, 2);
} catch (error) {
  if (!(error instanceof Error)) throw error;
  console.error(error.message);
  process.exitCode = error instanceof CommandError ? error.code : 1;
}
