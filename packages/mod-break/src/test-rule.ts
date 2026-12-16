import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { SourceTree } from './bundle.js';
import type { RunOutcome, Runner } from './execute.js';
import { supportOf } from './languages.js';
import type { Execute } from './language.js';
import { passesSteps } from './protocol.js';
import type { HarnessResult } from './protocol.js';
import { saveReplay } from './replay.js';
import type { Comparison, Outcome, RuleReport } from './report.js';
import { stepsThatNeverRan } from './rules.js';
import type { Rule } from './rules.js';

const MAX_PLANTED_BUGS = 12;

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

const replayOf = (failed: HarnessResult, seed: number) => ({ seed, runs: 1, path: failed.path, replayPath: failed.replayPath });

const isSameFailure = (left: HarnessResult, right: HarnessResult): boolean =>
  right.status === 'failed' && isDeepStrictEqual(left.failure, right.failure) && isDeepStrictEqual(left.executed, right.executed);

const resultOf = (run: RunOutcome): HarnessResult | null => run.kind === 'result' && run.result.blocked.length === 0 ? run.result : null;

/** A pass says something about a failure only when the code took the same steps. */
function passesSameSteps(run: RunOutcome, failed: HarnessResult): boolean {
  const result = resultOf(run);
  return result !== null && passesSteps(result, failed.executed);
}

async function prove(bench: TestBench, rule: Rule, execute: Execute, green: HarnessResult): Promise<string> {
  const language = supportOf(rule.file);
  const planted = language.plantBugs(rule, bench.sources.get(rule.file)!, bench.changedLines[rule.file] ?? [], MAX_PLANTED_BUGS);
  let tried = 0;
  let slow = 0;
  for (const bug of planted) {
    const built = await language.build(bench.tree, rule, bench.runner, new Map([[rule.file, bug.source]]));
    if (!built.ok) continue;
    const executePlanted = language.prepare(bench.runner, built.program, rule);
    const run = await executePlanted({ seed: bench.seed, runs: bench.runs });
    if (run.kind === 'no-result' && run.outOfTime) { slow += 1; continue; }
    tried += 1;
    const caught = resultOf(run);
    if (caught?.status !== 'failed') continue;
    const replay = replayOf(caught, bench.seed);
    const repeated = resultOf(await executePlanted(replay));
    if (repeated && isSameFailure(caught, repeated) && passesSameSteps(await execute(replay), caught)) {
      return `no failure in ${green.runs} runs and ${green.steps} steps, and the rule caught a planted bug (${bug.description}). This is not proof of no bugs`;
    }
  }
  const facts = { runs: green.runs, steps: green.steps, ...Date.now() >= bench.runner.deadline ? { outOfTime: true as const } : {} };
  if (tried + slow === 0) throw new Finished('UNPROVEN', 'no bug could be planted in the changed lines of this function, so nothing shows that the rule can fail', facts);
  throw new Finished('UNPROVEN', `the rule caught none of ${tried} planted bugs${slow > 0 ? `, and ${slow} more did not finish in time` : ''}`, facts);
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
    throw new Finished('HELD', await prove(bench, rule, execute, result), counts);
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
