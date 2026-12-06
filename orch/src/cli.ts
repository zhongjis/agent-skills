import { CommandError } from './adapters/exec.ts';
import { agent } from './nouns/agent.ts';
import { pr } from './nouns/pr.ts';
import { reviewer } from './nouns/reviewer.ts';
import { session } from './nouns/session.ts';
import { task } from './nouns/task.ts';
import { worker } from './nouns/worker.ts';

const nouns = { session, task, worker, reviewer, agent, pr } as const;
const usage = `usage: orch <${Object.keys(nouns).join('|')}> <verb> [args]   (docs/specs/orch-cli.md)`;

const verbUsage: Readonly<Record<keyof typeof nouns, Readonly<Record<string, string>>>> = {
  session: {
    init: '<slug> --mode <flags> [--from <handoff>]',
    off: '',
    status: '[--live] [--summary] [--all-sessions]',
    watch: '[--terminal <name>…] [--bead <id>…] [--timeout <dur>]',
    context: 'orchestrator|worker',
    doctor: '',
  },
  task: {
    import: '<tracker-url> --key <lowercase-slug> [--blocker] [--adopt <epic>]',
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
    start: '(--task <task> | --target <commit> --brief-file <b.md>) [--kind <kind>] [--not <family>] [--model <id>] [--visual]',
    round: '<review> --target <commit> [--repin]',
    findings: '<review>',
    close: '<review>',
  },
  agent: {
    info: '',
    read: '[--lines <n>]',
    steer: '--file <instr.md|-> [--new-context]',
    compact: '[--file <keep.md>]',
    new: '',
    handoff: '--file <h.md|->',
    interrupt: '',
    stop: '',
    revive: '',
    model: '<model-id>   (Pi: <provider>/<model>)',
  },
  pr: { ready: '[--pr <url>]', released: '[--pr <url>]' },
};

function isHelp(arg: string): boolean {
  return arg === '--help' || arg === '-h';
}

function help(noun: keyof typeof nouns, command: readonly string[]): string {
  const subject = noun === 'agent' ? ' <name>' : noun === 'pr' ? ' <task>' : '';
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
  if (isHelp(noun)) console.log(usage);
  else {
    if (!known(noun)) throw new CommandError(`unknown noun: ${noun}\n${usage}`, 2);
    const helpAt = args.findIndex(isHelp);
    if (helpAt >= 0) console.log(help(noun, args.slice(0, helpAt)));
    else await nouns[noun](args);
  }
} catch (error) {
  if (!(error instanceof Error)) throw error;
  console.error(error.message);
  process.exitCode = error instanceof CommandError ? error.code : 1;
}
