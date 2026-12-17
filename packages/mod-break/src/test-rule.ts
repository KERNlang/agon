import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { SourceTree } from './bundle.js';
import type { RunOutcome, Runner } from './execute.js';
import { supportOf } from './languages.js';
import type { Execute } from './language.js';
import { isSameFailure, proveByPlanting, replayOf, resultOf } from './planted-proof.js';
import { passesSteps } from './protocol.js';
import type { HarnessResult } from './protocol.js';
import { saveReplay } from './replay.js';
import type { Comparison, Outcome, RuleReport } from './report.js';
import { stepsThatNeverRan } from './rules.js';
import type { Rule } from './rules.js';

export interface TestBench {
  readonly runner: Runner;
  readonly tree: SourceTree;
  /** Checks out the base commit on first use. `null` when the change has no base commit. */
  readonly baseTree: () => Promise<SourceTree | null>;
  readonly renamedFrom: ReadonlyMap<string, string>;
  readonly changedLines: Readonly<Record<string, readonly number[]>>;
  readonly sources: ReadonlyMap<string, string>;
  readonly seed: number;
  readonly runs: number;
  readonly runDir: string;
  readonly loadedTargets: Map<string, string | null>;
}

/** Ends a rule early with its final outcome. */
class Finished extends Error {
  constructor(readonly outcome: Outcome, readonly reason: string, readonly facts: Partial<RuleReport> = {}) { super(reason); }
}

const skipped = (reason: string, facts?: Partial<RuleReport>): Finished => new Finished('SKIPPED', reason, facts);

async function assertTargetLoads(bench: TestBench, rule: Rule): Promise<void> {
  const key = rule.modules.map((module) => module.path).sort().join('\n');
  let problem = bench.loadedTargets.get(key);
  if (problem === undefined) {
    const language = supportOf(rule.file);
    const built = await language.buildTarget(bench.tree, rule, bench.runner);
    if (!built.ok) problem = built.reason;
    else {
      const run = await language.prepare(bench.runner, built.program, rule)({ seed: 0, runs: 0 });
      problem = run.kind === 'no-result' ? run.reason
        : run.result.blocked.length > 0 ? `blocked by the sandbox (${run.result.blocked.join('; ')})` : null;
    }
    bench.loadedTargets.set(key, problem);
  }
  if (problem !== null) throw skipped(`the target does not load: ${problem}`);
}

/** A blocked call anywhere makes every result of the rule worthless, also when the code hid the error. */
function usable(run: RunOutcome): HarnessResult {
  if (run.kind === 'no-result') throw skipped(run.outOfTime ? `out of time: ${run.reason}` : run.reason, run.outOfTime ? { outOfTime: true } : {});
  if (run.result.blocked.length > 0) throw skipped(`blocked by the sandbox: ${run.result.blocked.join('; ')}`);
  return run.result;
}

/** A pass says something about a failure only when the code took the same steps. */
function passesSameSteps(run: RunOutcome, failed: HarnessResult): boolean {
  const result = resultOf(run);
  return result !== null && passesSteps(result, failed.executed);
}

async function prove(bench: TestBench, rule: Rule, execute: Execute, green: HarnessResult): Promise<Finished> {
  const { caught, counts, outOfTime } = await proveByPlanting(bench, {
    rule, execute, language: supportOf(rule.file), source: bench.sources.get(rule.file)!, changedLines: bench.changedLines[rule.file] ?? [],
  });
  const facts = { runs: green.runs, steps: green.steps, planted: counts };
  if (caught) return new Finished('HELD', `no failure in ${green.runs} runs and ${green.steps} steps, and the rule caught a planted bug (${caught}). This is not proof of no bugs`, facts);
  const { compiled, ran, crashed, notFinished } = counts;
  const reason = ran === 0 && compiled > 0 ? `none of ${compiled} planted bugs showed whether the rule can fail`
    : ran === 0 ? 'no bug could be planted in this function where the rule runs it, so nothing shows that the rule can fail'
    : crashed > 0 ? `the rule caught ${crashed} of ${ran} planted bugs, but only because the code crashed, which says nothing about a wrong value`
      : `the rule caught none of ${ran} planted bugs`;
  return new Finished('UNPROVEN', `${reason}${notFinished > 0 ? `; ${notFinished} ${ran === 0 ? 'of them' : 'more'} did not finish in time` : ''}`, { ...facts, ...outOfTime ? { outOfTime } : {} });
}

async function compareWithBase(bench: TestBench, rule: Rule, failed: HarnessResult): Promise<Comparison> {
  const base = await bench.baseTree();
  if (!base) return 'not comparable';
  const modules = rule.modules.map((module) => ({ ...module, path: bench.renamedFrom.get(module.path) ?? module.path }));
  if (modules.some((module) => !existsSync(join(base.root, module.path)))) return 'not comparable';
  const language = supportOf(rule.file);
  const built = await language.build(base, { ...rule, modules }, bench.runner);
  if (!built.ok) return 'not comparable';
  const run = await language.prepare(bench.runner, built.program, rule)(replayOf(failed, bench.seed));
  if (passesSameSteps(run, failed)) return 'new in this change';
  const result = resultOf(run);
  return result && isSameFailure(failed, result) ? 'already there' : 'not comparable';
}

export interface ConfirmedFailure { readonly failed: HarnessResult; readonly facts: Partial<RuleReport> }

async function run(bench: TestBench, rule: Rule): Promise<ConfirmedFailure> {
  if (rule.unsupported) throw skipped(rule.unsupported);
  await assertTargetLoads(bench, rule);
  const language = supportOf(rule.file);
  const built = await language.build(bench.tree, rule, bench.runner);
  if (!built.ok) throw skipped(`the rule does not load: ${built.reason}`);
  const execute = language.prepare(bench.runner, built.program, rule);
  const result = usable(await execute({ seed: bench.seed, runs: bench.runs }));
  const counts = { runs: result.runs, steps: result.steps };
  if (result.status === 'error') throw skipped(`the rule is wrong: ${result.message}`, counts);
  if (result.status === 'interrupted') throw skipped(`out of time after ${result.runs} runs`, { ...counts, outOfTime: true });
  if (result.status === 'passed') {
    if (result.steps === 0) throw new Finished('UNPROVEN', `no step could run in ${result.runs} runs: ${result.message}`, counts);
    if (result.notApplicable !== undefined && result.steps < result.runs) {
      throw new Finished('UNPROVEN', `too few steps could run: ${result.steps} in ${result.runs} runs, and ${result.notApplicable} more did not apply`, counts);
    }
    throw await prove(bench, rule, execute, result);
  }
  const failure = { ...counts, failure: result.failure!, executed: result.executed, neverRan: stepsThatNeverRan(rule, result.executed) };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const replayed = usable(await execute(replayOf(result, bench.seed)));
    if (!isSameFailure(result, replayed)) throw skipped('flaky: the failure did not repeat exactly', failure);
  }
  const replay = join(bench.runDir, rule.id);
  saveReplay(replay, language.id, built.program, { ...rule, ...built.imports ? { imports: built.imports } : {} }, bench.seed, result, bench.runner.memoryMb);
  const comparison = await compareWithBase(bench, rule, result).catch((error: unknown): Comparison => {
    if (bench.runner.signal.aborted) throw error;
    return 'not comparable';
  });
  return { failed: result, facts: { ...failure, comparison, replay } };
}

export function reportRule(rule: Rule, outcome: Outcome, reason: string, facts: Partial<RuleReport> = {}): RuleReport {
  return { id: rule.id, proposer: rule.proposer, statement: rule.statement, kind: rule.kind, file: rule.file, line: rule.line, runs: 0, steps: 0, ...facts, outcome, reason };
}

export async function testRule(bench: TestBench, rule: Rule): Promise<RuleReport | ConfirmedFailure> {
  try { return await run(bench, rule); } catch (error) {
    if (error instanceof Finished) return reportRule(rule, error.outcome, error.reason, error.facts);
    throw error;
  }
}
