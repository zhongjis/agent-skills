import { config } from './config.ts';
import { inbox } from './inbox.ts';
import { inConversation } from './conversation.ts';
import { ArgumentParseError, buildApplication, buildRouteMap, run, text_en } from '@stricli/core';
import type { CommandContext, RouteMap, StricliProcess } from '@stricli/core';
import { routes as agentRoutes } from './agent.ts';
import { CommandError, envelope, formatEnvelope } from './exec.ts';
import { routes as taskRoutes } from './intake.ts';
import { status, watch } from './gh-wait.ts';
import { modeRoutes, doctorCommand, routes as epicRoutes } from './session.ts';

const documentation = {
  caseStyle: 'convert-camel-to-kebab', onlyRequiredInUsageLine: false, useAliasInUsageLine: false,
} as const;

const root = buildRouteMap({
  docs: { brief: 'Orchestrate agent workers across Git worktrees and beads tasks. Run orch --skill for the command guide.' },
  routes: {
    epic: epicRoutes, mode: modeRoutes, inbox, config,
    task: taskRoutes,
    agent: agentRoutes,
    gh: buildRouteMap({ docs: { brief: 'Observe pull requests and Actions runs.' }, routes: { status, watch } }),
    doctor: doctorCommand,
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
  // `gh status` and `gh watch` keep the Python pr-wait error output; every other verb reports the error envelope.
  const plain = args[0] === 'gh' && (args[1] === 'status' || args[1] === 'watch');
  const json = args.some((arg) => arg === '--json' || /^--json=(?:true|t|yes|y|on|1)$/i.test(arg));
  const parseFailure = (message: string) => json
    ? formatEnvelope(envelope(new CommandError(message, 2), hint.slice(5)), true)
    : `${message}\n${hint}`;
  const app = buildApplication(routes, {
    name: 'orch',
    scanner: { caseStyle: 'allow-kebab-for-camel' },
    documentation: { ...documentation, disableAnsiColor: true },
    determineExitCode: error => error instanceof CommandError ? error.code : 1,
    localization: { text: {
      ...text_en,
      noCommandRegisteredForInput: input => parseFailure(text_en.noCommandRegisteredForInput(input)),
      exceptionWhileParsingArguments(error, ansiColor) {
        if (error instanceof ArgumentParseError && error.exception instanceof CommandError) return parseFailure(error.exception.message);
        return parseFailure(text_en.exceptionWhileParsingArguments(error, ansiColor));
      },
      exceptionWhileRunningCommand(error) {
        if (plain && !json && !(error instanceof CommandError && error.code === 6)) return error instanceof Error ? error.message : String(error);
        return formatEnvelope(envelope(error, hint.replace(/^run: /, '')), json);
      },
    } },
  });
  // Keep the raw code off process.exitCode until after mapping Stricli's negatives.
  const io: StricliProcess = { stdout: streams.stdout, stderr: streams.stderr };
  try { await inConversation(args, () => run(app, args, { process: io })); }
  catch (error) {
    const failure = envelope(error);
    streams.stderr.write(formatEnvelope(failure, json) + '\n');
    return failure.exit;
  }
  const code = Number(io.exitCode);
  return code < 0 ? 2 : code;
}
