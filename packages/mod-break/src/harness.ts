import { blockedCalls, recordBlocked } from './harness-guard.js';
import fc from 'fast-check';
import type { Arbitrary, AsyncCommand } from 'fast-check';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { replayPathOf, RESULT_FILE, sameProblem } from './protocol.js';
import type { HarnessParameters, HarnessResult, RuleFailure } from './protocol.js';

const MAX_STEPS_PER_RUN = 30;
const MAX_TEXT = 2000;

export interface RuleContext {
  state: unknown;
  readonly fail: (code: string, expected?: unknown, actual?: unknown) => never;
  readonly fc: typeof fc;
  readonly fs: typeof fs;
  readonly os: typeof os;
  readonly path: typeof path;
  readonly tmp: string;
}

export interface ExecutableRule {
  readonly kind: 'invariant' | 'no-crash';
  readonly setup: (context: RuleContext) => unknown;
  readonly steps: ReadonlyArray<{
    readonly name: string;
    readonly values: () => Arbitrary<unknown>;
    readonly when: (context: RuleContext) => unknown;
    readonly run: (context: RuleContext, value: unknown) => unknown;
  }>;
  readonly check: (context: RuleContext) => unknown;
  readonly teardown: (context: RuleContext) => unknown;
}

const { closeSync, mkdirSync, openSync, rmSync, writeFileSync, writeSync, constants } = fs;
const { exit } = process;
const box = process.cwd();
const exampleDir = path.join(box, 'tmp', 'example');
const resultPath = path.join(box, RESULT_FILE);

const reached = new Set<string>();

/** Called by the statements that show which lines a rule runs. */
Object.defineProperty(globalThis, 'agonReach', { value: (name: string): void => {
  if (reached.has(name)) return;
  reached.add(name);
  writeFileSync(path.join(box, name), '');
} });

class RuleFailed extends Error {
  constructor(readonly code: string, readonly expected: string, readonly actual: string) { super(`rule failed: ${code}`); }
}

function normalise(value: unknown): string {
  const text = typeof value === 'string' ? value : fc.stringify(value);
  return text.replaceAll(box, '<box>').slice(0, MAX_TEXT);
}

function describeError(error: unknown): string {
  return normalise(error instanceof Error ? `${error.name}: ${error.message}` : error);
}

/** File access is refused by the operating system, so the template only learns about it from the error. */
function isSandboxError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, path: target } = error as NodeJS.ErrnoException;
  const outsideBox = target === undefined || !path.resolve(String(target)).startsWith(box + path.sep);
  return code === 'ERR_SYSTEM_ERROR' || ((code === 'EPERM' || code === 'EACCES' || code === 'EROFS') && outsideBox)
    || (code === 'ENOENT' && target !== undefined && outsideBox);
}

function writeResult(result: Partial<HarnessResult> & Pick<HarnessResult, 'status'>): void {
  const complete: HarnessResult = {
    version: 1, runs: 0, steps: 0, path: '', replayPath: '', failure: null, executed: [], message: '', ...result, blocked: blockedCalls,
  };
  const file = openSync(resultPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  writeSync(file, JSON.stringify(complete));
  closeSync(file);
}

export function reportLoaded(..._modules: unknown[]): void {
  writeResult({ status: 'loaded' });
  exit(0);
}

class Execution {
  examples = 0;
  steps = 0;
  error: string | null = null;
  failure: RuleFailure | null = null;
  executed: string[] = [];

  constructor(private readonly rule: ExecutableRule, private readonly onlyFirst: boolean) {}

  async runExample(commands: Iterable<AsyncCommand<Example, Example>>): Promise<void> {
    if (this.error !== null || (this.onlyFirst && this.examples > 0)) return;
    this.examples += 1;
    let problem: string | null = null;
    rmSync(exampleDir, { recursive: true, force: true });
    mkdirSync(exampleDir, { recursive: true });
    const example = new Example(this.rule);
    let failure: RuleFailure | null = null;
    try {
      const state = await this.rule.setup(example.context);
      if (state !== undefined) example.context.state = state;
      await fc.asyncModelRun(() => ({ model: example, real: example }), commands);
    } catch (error) {
      if (!example.failure && !example.crash) problem = `setup or when threw ${describeError(error)}`;
      if (isSandboxError(error)) recordBlocked(`file: ${describeError(error)}`);
    }
    if (example.failure) failure = example.failure;
    else if (example.crash) {
      if (this.rule.kind === 'no-crash') failure = example.crash;
      else problem = `step ${example.crash.step} threw ${example.crash.actual}`;
    }
    this.steps += example.executed.length;
    if (this.onlyFirst) this.executed = example.executed;
    try { await this.rule.teardown(example.context); }
    catch (error) { problem ??= `teardown threw ${describeError(error)}`; }
    // While a failure is being shrunk, a smaller case with an error is only another case that does not fail.
    if (problem !== null && !this.failure) this.error = problem;
    if (!failure || problem !== null) return;
    if (this.failure && !sameProblem(this.failure, failure)) return;
    this.failure = failure;
    this.executed = example.executed;
    throw new Error(failure.code);
  }
}

class Example {
  readonly executed: string[] = [];
  failure: RuleFailure | null = null;
  crash: RuleFailure | null = null;
  private currentStep = 'setup';
  readonly context: RuleContext;

  constructor(private readonly rule: ExecutableRule) {
    const fail = (code: string, expected?: unknown, actual?: unknown): never => {
      const failed = new RuleFailed(normalise(code), normalise(expected), normalise(actual));
      this.failure ??= { code: failed.code, step: this.currentStep, expected: failed.expected, actual: failed.actual };
      throw failed;
    };
    this.context = { state: {}, fail, fc, fs, os, path, tmp: exampleDir };
  }

  async step(name: string, text: string, action: () => unknown): Promise<void> {
    this.currentStep = name;
    this.executed.push(text);
    try {
      await action();
      await this.rule.check(this.context);
    } catch (error) {
      if (isSandboxError(error)) recordBlocked(`file: ${describeError(error)}`);
      if (!this.failure) this.crash = { code: 'crash', step: name, expected: 'no exception', actual: describeError(error) };
      throw error;
    }
    if (this.failure) throw new Error('the code under test swallowed a rule failure');
  }
}

function copyOf(value: unknown): unknown {
  try { return structuredClone(value); } catch { return value; }
}

function commandArbitrary(step: ExecutableRule['steps'][number], silent: Set<string>): Arbitrary<AsyncCommand<Example, Example>> {
  return step.values().map((value) => {
    const text = `${step.name}(${value === undefined ? '' : normalise(fc.stringify(value))})`;
    return {
      check: (example: Readonly<Example>) => {
        const allowed = step.when(example.context);
        if (allowed !== undefined) silent.delete(step.name);
        return Boolean(allowed);
      },
      run: (_model: Example, example: Example) => example.step(step.name, text, () => step.run(example.context, copyOf(value))),
      toString: () => text,
    };
  });
}

export async function runHarness(rule: ExecutableRule): Promise<void> {
  const parameters = JSON.parse(process.argv[2]!) as HarnessParameters;
  const stray: string[] = [];
  process.on('uncaughtException', (error) => stray.push(describeError(error)));
  process.on('unhandledRejection', (error) => stray.push(describeError(error)));
  writeResult({ status: 'started' });

  const execution = new Execution(rule, parameters.path !== undefined);
  const silent = new Set(rule.steps.map((step) => step.name));
  let details;
  try {
    details = await fc.check(
      fc.asyncProperty(
        fc.commands(rule.steps.map((step) => commandArbitrary(step, silent)), {
          maxCommands: MAX_STEPS_PER_RUN, ...parameters.replayPath ? { replayPath: parameters.replayPath } : {},
        }),
        (commands) => execution.runExample(commands),
      ),
      {
        seed: parameters.seed, numRuns: parameters.runs, interruptAfterTimeLimit: parameters.timeLimitMs,
        // With a path, fast-check continues with later cases when the replayed one passes, so `onlyFirst` ignores those.
        ...parameters.path !== undefined ? { path: parameters.path, endOnFailure: true } : {},
      },
    );
  } catch (error) {
    execution.error ??= `the rule could not be run: ${describeError(error)}`;
  }
  if (details?.failed && !details.interrupted && !execution.failure) execution.error ??= `the rule could not be run: ${describeError(details.errorInstance)}`;
  await new Promise((resolve) => setImmediate(resolve));

  const common = { runs: execution.examples, steps: execution.steps, executed: execution.executed };
  const error = execution.error ?? (stray.length > 0 ? `error outside a step: ${stray[0]}` : null);
  if (error !== null) writeResult({ ...common, status: 'error', message: error });
  else if (execution.failure) {
    writeResult({
      ...common, status: 'failed', failure: execution.failure,
      path: details?.counterexamplePath ?? '', replayPath: replayPathOf(details?.counterexample?.[0]),
    });
  } else {
    const message = execution.steps > 0 ? '' : rule.steps
      .map(({ name }) => `the condition of "${name}" ${silent.has(name) ? 'returned nothing' : 'was never true'}`).join('; ');
    writeResult({ ...common, status: details?.interrupted ? 'interrupted' : 'passed', message });
  }
  exit(0);
}
