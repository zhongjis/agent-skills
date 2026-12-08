import { readFile } from 'node:fs/promises';
import { CommandError } from './exec.ts';
import { agent } from './agent.ts';
import { prWait } from './pr-wait.ts';
import { reviewer } from './reviewer.ts';
import { session } from './session.ts';
import { task } from './intake.ts';
import { worker } from './worker.ts';

async function pr(args: readonly string[]): Promise<void> {
  if (args[0] !== 'wait') throw new CommandError('usage: orch pr wait <pr-or-task> [options]', 2);
  await prWait(args.slice(1));
}

const nouns = { session, task, worker, reviewer, agent, pr } as const;
const usage = `usage: orch <${Object.keys(nouns).join('|')}> <verb> [args] | orch --skill`;

const verbUsage: Readonly<Record<keyof typeof nouns, Readonly<Record<string, string>>>> = {
  session: {
    init: '<slug> (--mode <flags> | --scoped) [--from <handoff>]',
    off: '',
    status: '[--live] [--summary] [--all-sessions]',
    watch: '[--terminal <name>…] [--bead <id>…] [--timeout <dur>] [--after <comment-id>…] [--once]',
    context: 'orchestrator|worker',
    doctor: '',
  },
  task: {
    import: '<tracker-url> --key <slug> [--blocker] [--adopt <epic>]',
    add: '--file <path|-> [--key <slug>]',
    show: '<task>',
    ready: '[--epic <id>]',
    note: '<task> <event> [k=v…] [--file <path|->]',
    ask: '<task> --file <path|->',
    answer: '<task> --question <id> --file <path|-> [--by user|orchestrator]',
    settle: '<task> --result succeeded|failed|blocked|uncertain [--file <evidence.md>]   (then cleans up: full reap after a verified merge, else stops resources; rerun to resume cleanup)',
    'follow-up': '--file <path|->   (file: "# Title" line, then the gap, its size and area)',
    handoff: '--file <path|-> [--task <task>…] [--kind <kind>] [--flags "<flags>"]',
  },
  worker: {
    start: '<task> [--task-file <task.md>] [--kind <kind>] [--resume <session>] [--base <ref>] [--name <name>]',
    report: '--kind ready-local|pushed|pr-opened|blocked|done --head <sha> [--pr <url>] [--replaces <url>] --file <r.md|->',
    reap: '<task> (--keep-agent | --full <branch> [--keep-remote | --ported <checkout>])',
  },
  reviewer: {
    start: '(--task <task> | --target <commit> --brief-file <b.md> [--base <ref>]) [--kind <kind>] [--not <family>] [--model <id>] [--visual]',
    round: '<review> --target <commit> [--repin] [--base <ref>]',
    findings: '<review>',
    close: '<review>',
  },
  agent: {
    info: '',
    read: '[--lines <n>]',
    steer: '--file <instr.md|-> [--new-context] [--ack <comment-id>]',
    compact: '[--file <keep.md>]',
    new: '',
    handoff: '--file <h.md|->',
    interrupt: '',
    stop: '',
    revive: '',
    model: '<model-id>   (Pi: <provider>/<model>)',
  },
  pr: { wait: '<pr-or-task> [--repo <owner/name>] [--until green|ready|any-change] [--interval <sec>] | --once --json' },
};

function isHelp(arg: string): boolean {
  return arg === '--help' || arg === '-h';
}

function help(noun: keyof typeof nouns, command: readonly string[]): string {
  if (noun === 'agent' && command[0] === 'models') return 'usage: orch agent models [kind]';
  const subject = noun === 'agent' ? ' <name>' : '';
  const prefix = `usage: orch ${noun}${subject}`;
  const verbs = verbUsage[noun];
  const verb = command[subject ? 1 : 0];
  const list = `${prefix} ${Object.keys(verbs).join('|')}`;
  if (verb === undefined) return list;
  if (!Object.hasOwn(verbs, verb)) throw new CommandError(`unknown verb: ${verb}\n${list}`, 2);
  const flags = verbs[verb];
  return flags ? `${prefix} ${verb} ${flags}` : `${prefix} ${verb}`;
}

function known(noun: string): noun is keyof typeof nouns {
  return Object.hasOwn(nouns, noun);
}

try {
  const [noun, ...args] = process.argv.slice(2);
  if (!noun) throw new CommandError(usage, 2);
  if (noun === '--skill' && args.length === 0) process.stdout.write(await readFile(new URL('./skill.md', import.meta.url), 'utf8'));
  else if (isHelp(noun)) console.log(usage);
  else {
    if (!known(noun)) throw new CommandError(`unknown noun: ${noun}\n${usage}`, 2);
    const helpAt = args.findIndex(isHelp);
    if (helpAt >= 0) console.log(help(noun, args.slice(0, helpAt)));
    else await nouns[noun](args);
  }
} catch (error) {
  if (!(error instanceof Error)) throw error;
  console.error(error.message);
  process.exitCode = error instanceof CommandError ? error.code
    : error instanceof TypeError && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS_') ? 2 : 1;
}
