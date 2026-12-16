import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import fc from 'fast-check';
import type { Arbitrary, AsyncCommand } from 'fast-check';

import { runProgramSandboxed } from '@kernlang/agon-support-worktree';
import type { ProgramInvocation } from '@kernlang/agon-support-worktree';

import { DriverChannel, DriverLost } from './driver-channel.js';
import type { DriverAnswer, DriverRequest } from './driver-channel.js';
import { lastLines, nextBoxName, processLimits, STOP_REASONS } from './execute.js';
import type { RunOutcome, Runner } from './execute.js';
import { arbitraryOf, showValue } from './inputs.js';
import type { Encoded } from './inputs.js';
import { replayPathOf, sameProblem } from './protocol.js';
import type { DriverCall, HarnessParameters, HarnessResult, RuleFailure } from './protocol.js';
import type { Rule } from './rules.js';

const MAX_STEPS_PER_RUN = 30;
const MAX_TEXT = 2000;
const MAX_BLOCKED = 20;
const REFUSED = /operation not permitted|permission denied|read-only file system/i;

export interface DriverStart {
  readonly program: (boxDir: string) => ProgramInvocation;
  /** Code that cannot be watched from inside only shows a refusal in its error texts. */
  readonly refusalsInText?: boolean;
}

export type DriverRule = Pick<Rule, 'kind' | 'steps' | 'imports'>;

type Asks = (request: DriverRequest) => Promise<DriverAnswer>;

class Execution {
  examples = 0;
  steps = 0;
  notApplicable = 0;
  error: string | null = null;
  lost: DriverLost | null = null;
  failure: RuleFailure | null = null;
  executed: readonly string[] = [];
  calls: readonly DriverCall[] = [];
  readonly blocked: string[] = [];

  constructor(private readonly rule: DriverRule, private readonly channel: DriverChannel, private readonly box: string, private readonly onlyFirst: boolean, private readonly refusalsInText: boolean) {}

  text = (value: string): string => value.replaceAll(this.box, '<box>').replace(/\b0x[0-9a-f]{6,16}\b/gi, '0x…').slice(0, MAX_TEXT);

  ask: Asks = async (request) => {
    try {
      const answer = await this.channel.ask(request);
      this.note(answer);
      return answer;
    } catch (error) {
      if (error instanceof DriverLost) this.lost = error;
      throw error;
    }
  };

  note({ blocked, actual, message }: DriverAnswer): void {
    const refused = [actual, message].filter((text) => this.refusalsInText && REFUSED.test(text)).map((text) => `refused: ${text}`);
    for (const entry of [...blocked, ...refused].map(this.text)) if (this.blocked.length < MAX_BLOCKED && !this.blocked.includes(entry)) this.blocked.push(entry);
  }

  async runExample(commands: Iterable<AsyncCommand<Example, Example, true>>): Promise<void> {
    if (this.error !== null || this.lost || (this.onlyFirst && this.examples > 0)) return;
    this.examples += 1;
    const example = new Example(this);
    const reset = await this.ask({ do: 'reset' });
    if (reset.is === 'error') example.problem = `setup threw ${this.text(reset.message)}`;
    else {
      try { await fc.asyncModelRun(() => ({ model: example, real: example }), commands); }
      catch (error) { if (!example.failure && example.problem === null) throw error; }
    }
    this.steps += example.calls.length;
    if (this.onlyFirst) this.executed = example.executed;
    const end = await this.ask({ do: 'end' });
    if (end.is === 'error') example.problem ??= `teardown threw ${this.text(end.message)}`;
    const { failure } = example;
    if (example.crashed && this.rule.kind !== 'no-crash') example.problem ??= `step ${failure!.step} threw ${failure!.actual}`;
    // While a failure is being shrunk, a smaller case with an error is only another case that does not fail.
    if (example.problem !== null && !this.failure) this.error = example.problem;
    if (!failure || example.problem !== null || (this.failure && !sameProblem(this.failure, failure))) return;
    Object.assign(this, { failure, executed: example.executed, calls: example.calls });
    throw new Error(failure.code);
  }
}

class Example {
  readonly executed: string[] = [];
  readonly calls: DriverCall[] = [];
  failure: RuleFailure | null = null;
  crashed = false;
  problem: string | null = null;

  constructor(private readonly execution: Execution) {}

  async canRun(step: number, name: string, value: Encoded): Promise<boolean> {
    const { is, message } = await this.execution.ask({ do: 'when', step, value });
    if (is === 'error') {
      this.problem = `the condition of "${name}" threw ${this.execution.text(message)}`;
      throw new Error(is);
    }
    if (is !== 'yes') this.execution.notApplicable += 1;
    return is === 'yes';
  }

  async run(step: number, name: string, value: Encoded, shown: string): Promise<void> {
    this.executed.push(shown);
    this.calls.push({ step, value });
    const { is, code, expected, actual, message } = await this.execution.ask({ do: 'run', step, value });
    if (is === 'done') return;
    const { text } = this.execution;
    this.crashed = is === 'crash';
    if (is === 'error') this.problem = `step "${name}": ${text(message)}`;
    else this.failure = is === 'crash' ? { code: 'crash', step: name, expected: 'no exception', actual: text(message) } : { code: text(code), step: name, expected: text(expected), actual: text(actual) };
    throw new Error(is);
  }
}

function commandsOf(rule: DriverRule): Array<Arbitrary<AsyncCommand<Example, Example, true>>> {
  return rule.steps.map(({ name, input = { type: 'none' } }, step) => arbitraryOf(input).map((value) => {
    const shown = `${name}(${value === null && input.type === 'none' ? '' : showValue(value)})`.slice(0, MAX_TEXT);
    return {
      check: (example: Readonly<Example>) => (example as Example).canRun(step, name, value),
      run: (_model: Example, example: Example) => example.run(step, name, value, shown), toString: () => shown,
    };
  }));
}

async function explore(rule: DriverRule, execution: Execution, parameters: Omit<HarnessParameters, 'timeLimitMs'>, timeLimitMs: number): Promise<HarnessResult> {
  const details = await fc.check(
    fc.asyncProperty(
      fc.commands(commandsOf(rule), { maxCommands: MAX_STEPS_PER_RUN, ...parameters.replayPath ? { replayPath: parameters.replayPath } : {} }),
      (commands) => execution.runExample(commands),
    ),
    {
      seed: parameters.seed, numRuns: parameters.runs, interruptAfterTimeLimit: timeLimitMs,
      ...parameters.path !== undefined ? { path: parameters.path, endOnFailure: true } : {},
    },
  );
  if (execution.lost) throw execution.lost;
  const common = { ...emptyResult(execution), runs: execution.examples, steps: execution.steps, executed: execution.executed, notApplicable: execution.notApplicable };
  if (details.failed && !details.interrupted && !execution.failure) execution.error ??= `the rule could not be run: ${execution.text(String(details.errorInstance))}`;
  if (execution.error !== null) return { ...common, status: 'error', message: execution.error };
  if (execution.failure) {
    return { ...common, status: 'failed', failure: execution.failure, calls: execution.calls,
      path: details.counterexamplePath ?? '', replayPath: replayPathOf(details.counterexample?.[0]) };
  }
  const message = execution.steps > 0 ? '' : rule.steps.map(({ name }) => `the condition of "${name}" was never true`).join('; ');
  return { ...common, status: details.interrupted ? 'interrupted' : 'passed', message };
}

const emptyResult = ({ blocked }: Pick<Execution, 'blocked'>): HarnessResult =>
  ({ version: 1, status: 'loaded', runs: 0, steps: 0, path: '', replayPath: '', failure: null, executed: [], blocked, message: '' });

/** One fresh driver process for all examples of one execution. The random choices are made here, outside of the sandbox, from checked data. */
export async function runDriver(
  runner: Runner, rule: DriverRule, { program, refusalsInText = false }: DriverStart, parameters: Omit<HarnessParameters, 'timeLimitMs'>,
): Promise<RunOutcome> {
  const { timeoutMs, timeLimitMs } = processLimits(runner);
  const boxDir = join(runner.root, nextBoxName());
  mkdirSync(boxDir, { mode: 0o700 });
  const finished = new AbortController();
  let connect = (_channel: DriverChannel): void => {};
  const connected = new Promise<DriverChannel>((resolve) => { connect = resolve; });
  const ended = runProgramSandboxed(runner.sandbox, program(boxDir), {
    timeoutMs, memoryMb: runner.memoryMb, signal: AbortSignal.any([runner.signal, finished.signal]),
  }, (stdin, stdout) => { connect(new DriverChannel(stdin, stdout)); });
  void Promise.allSettled([ended]);
  let outcome: RunOutcome | null = null;
  let lost: DriverLost | null = null;
  try {
    const channel = await Promise.race([connected, ended.then(() => null)]);
    if (!channel) throw new DriverLost('the process did not start', false);
    const execution = new Execution(rule, channel, boxDir, parameters.path !== undefined, refusalsInText);
    const hello = await channel.hello();
    execution.note(hello);
    if (hello.is === 'error') outcome = { kind: 'no-result', outOfTime: false, reason: execution.text(execution.blocked.length > 0 ? `blocked by the sandbox (${execution.blocked.join('; ')})` : hello.message) };
    else outcome = { kind: 'result', boxDir, result: parameters.runs === 0 ? emptyResult(execution) : await explore(rule, execution, parameters, timeLimitMs) };
  } catch (error) {
    if (!(error instanceof DriverLost)) throw error;
    lost = error;
  } finally {
    if (!lost) finished.abort();
    else setTimeout(() => finished.abort(), 1000).unref();
  }
  const run = await ended;
  runner.signal.throwIfAborted();
  if (outcome) return outcome;
  if (run.stopped && run.stopped !== 'aborted') return { kind: 'no-result', reason: STOP_REASONS[run.stopped], outOfTime: run.stopped === 'timeout' };
  const detail = lost!.malformed ? '' : `: ${lastLines(run.stderr, run.exitCode)}`;
  return { kind: 'no-result', reason: `could not run: ${lost!.message}${detail}`, outOfTime: false };
}
