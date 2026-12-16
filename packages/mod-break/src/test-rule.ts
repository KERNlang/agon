import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { bundle } from './bundle.js';
import type { SourceTree } from './bundle.js';
import { execute, writeBundle } from './execute.js';
import type { RunOutcome, Runner } from './execute.js';
import type { HarnessResult } from './protocol.js';
import { plantBugs } from './prove.js';
import { saveReplay } from './replay.js';
import type { Comparison, Outcome, RuleReport } from './report.js';
import { RULE_ENTRY, ruleSource, targetEntry } from './rule-source.js';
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
    const bundled = await bundle(bench.tree, targetEntry(rule), null);
    if (!bundled.ok) problem = bundled.reason;
    else {
      const run = await execute(bench.runner, writeBundle(bench.runner, bundled.code), { seed: 0, runs: 0 });
      problem = run.kind === 'no-result' ? run.reason
        : run.result.blocked.length > 0 ? `blocked by the sandbox (${run.result.blocked.join('; ')})` : null;
    }
    bench.loadedTargets.set(key, problem);
  }
  if (problem !== null) throw skipped(`the target does not load: ${problem}`);
}

/** A blocked call anywhere makes every result of the rule worthless, also when the code hid the error. */
function usable(run: RunOutcome): HarnessResult {
  if (run.kind === 'no-result') throw skipped(run.outOfTime ? `out of time: ${run.reason}` : run.reason);
  if (run.result.blocked.length > 0) throw skipped(`blocked by the sandbox: ${run.result.blocked.join('; ')}`);
  return run.result;
}

const replayOf = (failed: HarnessResult, seed: number) => ({ seed, runs: 1, path: failed.path, replayPath: failed.replayPath });

const isSameFailure = (left: HarnessResult, right: HarnessResult): boolean =>
  right.status === 'failed' && isDeepStrictEqual(left.failure, right.failure) && isDeepStrictEqual(left.executed, right.executed);

async function prove(bench: TestBench, rule: Rule, script: string, green: HarnessResult): Promise<string> {
  const planted = plantBugs(rule, bench.sources.get(rule.file)!, bench.changedLines[rule.file] ?? [], MAX_PLANTED_BUGS);
  let tried = 0;
  for (const bug of planted) {
    const bundled = await bundle(bench.tree, RULE_ENTRY, ruleSource(rule), new Map([[rule.file, bug.source]]));
    if (!bundled.ok) continue;
    const plantedScript = writeBundle(bench.runner, bundled.code);
    const run = await execute(bench.runner, plantedScript, { seed: bench.seed, runs: bench.runs });
    tried += 1;
    if (run.kind === 'no-result' && run.outOfTime) continue;
    const caught = run.kind === 'no-result' ? null : usable(run);
    if (caught?.status !== 'failed') continue;
    const replay = replayOf(caught, bench.seed);
    const repeated = usable(await execute(bench.runner, plantedScript, replay));
    const unplanted = usable(await execute(bench.runner, script, replay));
    if (isSameFailure(caught, repeated) && unplanted.status === 'passed' && unplanted.steps > 0) {
      return `no failure in ${green.runs} runs and ${green.steps} steps, and the rule caught a planted bug (${bug.description}). This is not proof of no bugs`;
    }
  }
  throw new Finished('UNPROVEN', tried === 0
    ? 'no bug could be planted in the changed lines of this function, so nothing shows that the rule can fail'
    : `the rule caught none of ${tried} planted bugs`, { runs: green.runs, steps: green.steps });
}

async function compareWithBase(bench: TestBench, rule: Rule, failed: HarnessResult): Promise<Comparison> {
  const base = await bench.baseTree();
  if (!base) return 'not comparable';
  const modules = rule.modules.map((module) => ({ ...module, path: bench.renamedFrom.get(module.path) ?? module.path }));
  if (modules.some((module) => !existsSync(join(base.root, module.path)))) return 'not comparable';
  const bundled = await bundle(base, RULE_ENTRY, ruleSource({ ...rule, modules }));
  if (!bundled.ok) return 'not comparable';
  const run = await execute(bench.runner, writeBundle(bench.runner, bundled.code), replayOf(failed, bench.seed));
  if (run.kind === 'no-result' || run.result.blocked.length > 0) return 'not comparable';
  if (run.result.status === 'passed' && run.result.steps > 0) return 'new in this change';
  return isSameFailure(failed, run.result) ? 'already there' : 'not comparable';
}

export interface ConfirmedFailure { readonly failed: HarnessResult; readonly facts: Partial<RuleReport> }

async function run(bench: TestBench, rule: Rule): Promise<ConfirmedFailure> {
  await assertTargetLoads(bench, rule);
  const bundled = await bundle(bench.tree, RULE_ENTRY, ruleSource(rule));
  if (!bundled.ok) throw skipped(`the rule does not load: ${bundled.reason}`);
  const script = writeBundle(bench.runner, bundled.code);
  const result = usable(await execute(bench.runner, script, { seed: bench.seed, runs: bench.runs }));
  const counts = { runs: result.runs, steps: result.steps };
  if (result.status === 'error') throw skipped(`the rule is wrong: ${result.message}`, counts);
  if (result.status === 'interrupted') throw skipped(`out of time after ${result.runs} runs`, counts);
  if (result.status === 'passed') {
    if (result.steps === 0) throw new Finished('UNPROVEN', `no step could run in ${result.runs} runs: ${result.message}`, counts);
    throw new Finished('HELD', await prove(bench, rule, script, result), counts);
  }
  const failure = { ...counts, failure: result.failure!, executed: result.executed, neverRan: stepsThatNeverRan(rule, result.executed) };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const replayed = usable(await execute(bench.runner, script, replayOf(result, bench.seed)));
    if (!isSameFailure(result, replayed)) throw skipped('flaky: the failure did not repeat exactly', failure);
  }
  const comparison = await compareWithBase(bench, rule, result);
  const replay = join(bench.runDir, rule.id);
  saveReplay(replay, bundled.code, bench.seed, result, bench.runner.memoryMb);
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
