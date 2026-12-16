import { ArgumentParseError, buildApplication, buildRouteMap, run, text_en } from '@stricli/core';
import type { CommandContext, RouteMap, StricliProcess } from '@stricli/core';
import { routes as agentRoutes } from './agent.ts';
import { routes as consultRoutes } from './consult.ts';
import { CommandError, envelope, formatEnvelope } from './exec.ts';
import { routes as taskRoutes } from './intake.ts';
import { gate } from './pr-gate.ts';
import { wait } from './pr-wait.ts';
import { routes as releaseRoutes } from './release.ts';
import { routes as reviewerRoutes } from './reviewer.ts';
import { routes as sessionRoutes } from './session.ts';
import { routes as workerRoutes } from './worker.ts';

const documentation = {
  caseStyle: 'convert-camel-to-kebab', onlyRequiredInUsageLine: false, useAliasInUsageLine: false,
} as const;

const root = buildRouteMap({
  docs: { brief: 'Orchestrate agent workers across Git worktrees and beads tasks. Run orch --skill for the command guide.' },
  routes: {
    session: sessionRoutes,
    task: taskRoutes,
    worker: workerRoutes,
    reviewer: reviewerRoutes,
    consult: consultRoutes,
    release: releaseRoutes,
    agent: agentRoutes,
    pr: buildRouteMap({ docs: { brief: 'Inspect GitHub pull requests.' }, routes: { wait, gate } }),
  },
});

function helpHint(root: RouteMap<CommandContext>, args: readonly string[]): string {
  const prefix = ['orch'];
  let target = root;
  // Stricli's error callbacks do not receive the resolved route prefix.
  for (const input of args) {
    const entry = target.getAllEntries().find(({ name, aliases }) =>
      input === name.original || input === name['convert-camel-to-kebab'] || aliases.includes(input));
    if (!entry) break;
    prefix.push(entry.name['convert-camel-to-kebab']);
    if (!('getAllEntries' in entry.target)) break;
    target = entry.target;
  }
  return `run: ${prefix.join(' ')} --help`;
}

export async function runOrch(args: readonly string[], streams: CommandContext['process'], routes = root): Promise<number> {
  const hint = helpHint(routes, args);
  // `pr wait` keeps the Python pr-wait error output; every other verb reports the error envelope.
  const plain = args[0] === 'pr' && args[1] === 'wait';
  const json = args.some((arg) => arg === '--json' || /^--json=(?:true|t|yes|y|on|1)$/i.test(arg));
  const app = buildApplication(routes, {
    name: 'orch',
    scanner: { caseStyle: 'allow-kebab-for-camel' },
    documentation: { ...documentation, disableAnsiColor: true },
    determineExitCode: error => error instanceof CommandError ? error.code : 1,
    localization: { text: {
      ...text_en,
      noCommandRegisteredForInput: input => `${text_en.noCommandRegisteredForInput(input)}\n${hint}`,
      exceptionWhileParsingArguments(error, ansiColor) {
        if (error instanceof ArgumentParseError && error.exception instanceof CommandError) return error.exception.message;
        return `${text_en.exceptionWhileParsingArguments(error, ansiColor)}\n${hint}`;
      },
      exceptionWhileRunningCommand(error) {
        if (plain) return error instanceof Error ? error.message : String(error);
        return formatEnvelope(envelope(error, hint.replace(/^run: /, '')), json);
      },
    } },
  });
  // Keep the raw code off process.exitCode until after mapping Stricli's negatives.
  const io: StricliProcess = { stdout: streams.stdout, stderr: streams.stderr };
  await run(app, args, { process: io });
  const code = Number(io.exitCode);
  return code < 0 ? 2 : code;
}
