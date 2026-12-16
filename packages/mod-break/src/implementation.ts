import type { AgonModFactory, CommandResult, Dispose, InvocationContext, Json, ModServices, OutputEvent, Registrar } from '@kernlang/agon-mod-api';

import { runOnCurrentCode } from './current-code.js';
import { formatReport, printable } from './format-report.js';
import { git } from './git.js';
import { keepAsTest } from './keep.js';
import { cli, inputSchema, parseSlashInput, readCommand } from './options.js';
import type { Command } from './options.js';
import { replaySavedRun } from './replay.js';
import { findFailure } from './saved-runs.js';
import { forgetCommit, memoryKey } from './since.js';
import { testChange } from './test-change.js';
import type { Announce } from './test-change.js';

const CURRENT_EXIT = { passes: 0, 'still-fails': 10, 'fails-differently': 10, unknown: 3 } as const;

async function replay(command: Command, signal: AbortSignal, cwd: string): Promise<{ exitCode: number; details: Json; text: string }> {
  const failure = findFailure(command.value);
  if (command.current) {
    const { state, text } = await runOnCurrentCode(failure, cwd, { signal });
    return { exitCode: CURRENT_EXIT[state], details: { rule: failure.rule.statement, state, text }, text };
  }
  const { steps, failure: repeated } = await replaySavedRun(failure.directory, { signal });
  return {
    exitCode: failure.outcome === 'BUG' ? 10 : 3,
    details: { rule: failure.rule.statement, outcome: failure.outcome, steps: [...steps], failure: { ...repeated } },
    text: [`The saved code failed again in exactly the same way: ${failure.rule.statement}`, `Failure "${repeated.code}" in step ${repeated.step}`,
      `  expected: ${repeated.expected}`, `  actual:   ${repeated.actual}`, ...steps.map((step, index) => `  ${index + 1}. ${step}`),
      "This is the code as it was saved. Add --current to run the rule on today's code."].map(printable).join('\n'),
  };
}

async function runCommand(command: Command, services: ModServices, context: InvocationContext, announce: Announce): Promise<CommandResult> {
  const output = (exitCode: number, details: Json, text: string): CommandResult =>
    ({ exitCode, stdout: command.json ? `${JSON.stringify(details, null, 2)}\n` : `${text.trimEnd()}\n` });
  if (command.action === 'forget') {
    const repoRoot = git(context.cwd, ['rev-parse', '--show-toplevel']).trim();
    const commit = await forgetCommit(services.state, memoryKey(repoRoot), command.value);
    return output(0, { forgotten: commit }, `${commit.slice(0, 12)} is no longer listed as not tested. It was not tested`);
  }
  if (command.action === 'keep') {
    const { path, missing, hint } = await keepAsTest(findFailure(command.value), context.cwd, context.signal);
    return output(0, { path, missing: [...missing], ...hint ? { hint } : {} }, [
      `Wrote ${path}. Nothing was committed. It fails until the bug is fixed.`,
      'Read it before you run it: an engine wrote parts of it, and your test runner does not lock it in a sandbox.',
      ...missing.length > 0 ? [`It also needs ${missing.join(', ')}, which this project does not declare.`] : [],
      ...hint ? [hint] : [],
    ].join('\n'));
  }
  if (command.action === 'replay') {
    const { exitCode, details, text } = await replay(command, context.signal, context.cwd);
    return output(exitCode, details, text);
  }
  const { report, runDir } = await testChange(command, services, context, announce);
  return output(report.exitCode, { ...report, runDir } as unknown as Json, `${formatReport(report)}Full report: ${runDir}/report.json`);
}

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** The command line passes a signal that never aborts. The listeners stay until the clean-up is done, so a second Ctrl+C cannot skip it. */
async function* run(raw: Json, host: InvocationContext, services: ModServices, ownsProcess: boolean): AsyncGenerator<OutputEvent> {
  const stop = new AbortController();
  const onSignal = (): void => stop.abort(new Error('cancelled'));
  if (ownsProcess) for (const name of STOP_SIGNALS) process.on(name, onSignal);
  const context = { ...host, signal: AbortSignal.any([host.signal, stop.signal]) };
  const messages: string[] = [];
  let wake = (): void => {};
  let result: CommandResult | undefined;
  const work = (async () => {
    try { result = await runCommand(readCommand(raw), services, context, (message) => { messages.push(printable(message)); wake(); }); }
    catch (error) {
      result = { exitCode: context.signal.aborted ? 130 : 1, stderr: `${(error instanceof Error ? error.message : String(error)).split('\n').map(printable).join('\n')}\n` };
    }
    wake();
  })();
  try {
    while (!result || messages.length > 0) {
      if (messages.length > 0) { yield { type: 'progress', message: messages.shift()! }; continue; }
      await new Promise<void>((resolve) => { wake = resolve; });
    }
    yield { type: 'result', result };
  } finally {
    if (!result) stop.abort();
    await work;
    if (ownsProcess) for (const name of STOP_SIGNALS) process.removeListener(name, onSignal);
  }
}

export const createMod: AgonModFactory = (services) => Object.freeze({
  apiVersion: '1' as const,
  async activate(registrar: Registrar): Promise<Dispose> {
    const shared = { description: 'Find bugs in changed TypeScript, JavaScript, Python, Go, Rust or C# code: engines propose rules, a locked sandbox runs them, and every failure is shrunk, repeated and judged', inputSchema, cli };
    const disposers = [
      registrar.command('cli', { id: 'physicalCliCommands:break', ...shared, run: (input, context) => run(input, context, services, true) }),
      registrar.command('tui', { id: 'physicalTuiCommands:break', ...shared, parse: parseSlashInput, run: (input, context) => run(input, context, services, false) }),
    ];
    return async () => { for (const dispose of [...disposers].reverse()) await dispose(); };
  },
});

export default createMod;
