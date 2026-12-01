import { CommandError } from './adapters/exec.ts';
import { modelFamily, reap, report, revive, send, slot, start, type } from './commands/agent.ts';
import { decide, event } from './commands/decide.ts';
import { handoff, importTicket, task } from './commands/intake.ts';
import { context, detect, doctor, init, off, status } from './commands/session.ts';

const commands = {
  detect, doctor, init, off, status, context, decide, event, import: importTicket, task, handoff,
  start, send, type, reap, revive, report, slot, 'model-family': modelFamily,
} as const;
const planned = ['next', 'watch', 'wait-until'] as const;
const usage = `usage: orch <${Object.keys(commands).join('|')}> [args]`;

function implemented(command: string): command is keyof typeof commands {
  return Object.hasOwn(commands, command);
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === '-h' || command === '--help') console.log(usage);
  else if (!command) throw new CommandError(usage);
  else if (implemented(command)) await commands[command](args);
  else if (planned.some((name) => name === command)) throw new CommandError(`orch ${command}: not implemented`);
  else throw new CommandError(`unknown command: ${command}\n${usage}`);
} catch (error) {
  if (!(error instanceof Error)) throw error;
  console.error(error.message);
  process.exitCode = error instanceof CommandError ? error.code : 1;
}
