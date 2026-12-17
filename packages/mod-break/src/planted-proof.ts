import { readdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import type { SourceTree } from './bundle.js';
import { OutOfTime } from './execute.js';
import type { RunOutcome, Runner } from './execute.js';
import type { Execute, LanguageSupport } from './language.js';
import { passesSteps } from './protocol.js';
import type { HarnessResult } from './protocol.js';
import { insertAt, plantsFor, REACH_PREFIX } from './prove.js';
import type { Plant } from './prove.js';
import type { PlantedCounts } from './report.js';
import type { Rule } from './rules.js';

const MAX_RUNS = 20;
const MAX_BUILDS = 32;
/** Ways to turn a crash into a value, in the code of a rule. */
const HANDLES_CRASHES = /\bcatch\b|\bexcept\b|\brecover\s*\(|\bcatch_unwind\b|\ballSettled\b|\.then\s*\(|\bsuppress\b|\bassertRaises\b|\bthrows\b|\brejects\b/;

export interface ProofBench { readonly runner: Runner; readonly tree: SourceTree; readonly seed: number; readonly runs: number }

export interface Subject {
  readonly language: LanguageSupport;
  readonly rule: Rule;
  readonly source: string;
  readonly changedLines: readonly number[];
  /** Runs the rule without any planted bug. */
  readonly execute: Execute;
}

export interface Proof { readonly caught: string | null; readonly counts: PlantedCounts; readonly outOfTime: boolean }

export const replayOf = (failed: HarnessResult, seed: number) => ({ seed, runs: 1, path: failed.path, replayPath: failed.replayPath });

export const isSameFailure = (left: HarnessResult, right: HarnessResult): boolean =>
  right.status === 'failed' && isDeepStrictEqual(left.failure, right.failure) && isDeepStrictEqual(left.executed, right.executed);

export const resultOf = (run: RunOutcome): HarnessResult | null => run.kind === 'result' && run.result.blocked.length === 0 ? run.result : null;

async function buildWith(bench: ProofBench, { language, rule }: Subject, source: string): Promise<Execute | null> {
  const built = await language.build(bench.tree, rule, bench.runner, new Map([[rule.file, source]]));
  return built.ok ? language.prepare(bench.runner, built.program, rule) : null;
}

/** The lines that the steps of the rule run, out of those where a statement starts. `null` when that cannot be found out. */
export async function reachedLines(bench: ProofBench, subject: Subject, starts: readonly number[]): Promise<ReadonlySet<number> | null> {
  if (starts.length === 0) return null;
  const marked = insertAt(subject.source, new Map(starts.map((line) => [line, subject.language.planting.reach(line)])));
  const execute = await buildWith(bench, subject, marked);
  const run = await execute?.({ seed: bench.seed, runs: bench.runs });
  if (run?.kind !== 'result' || resultOf(run)?.status !== 'passed' || run.result.steps === 0) return null;
  return new Set(readdirSync(run.boxDir).flatMap((name) => name.startsWith(REACH_PREFIX) ? [Number(name.slice(REACH_PREFIX.length))] : []));
}

/**
 * An invariant is about a value, so a crash shows nothing about it. Such a rule can still fail on one when it catches exceptions itself.
 * This crashes the same statement instead and lets the same steps run: the same complaint means that any crash there would have done.
 * `null` when that run says nothing.
 */
async function anyCrashWouldDo(bench: ProofBench, subject: Subject, plant: Plant, caught: HarnessResult): Promise<boolean | null> {
  const { rule, language, source } = subject;
  if (rule.kind !== 'invariant') return false;
  const handles = [rule.declarations, rule.setup, rule.check, ...rule.steps.map((step) => step.run)].some((code) => HANDLES_CRASHES.test(code ?? ''));
  const execute = plant.start === null ? null : await buildWith(bench, subject, insertAt(source, new Map([[plant.start, language.planting.crash]])));
  if (!execute) return handles;
  const result = resultOf(await execute(replayOf(caught, bench.seed)));
  return result && result.status === 'failed' && result.failure?.code === caught.failure?.code;
}

/** `inconclusive` says nothing about the rule: no usable result, or a failure that does not repeat or that comes without the planted bug. */
export type PlantResult = 'not-built' | 'not-finished' | 'inconclusive' | 'missed' | 'crash' | 'caught';

export async function tryPlant(bench: ProofBench, subject: Subject, plant: Plant): Promise<PlantResult> {
  const execute = await buildWith(bench, subject, plant.source);
  if (!execute) return 'not-built';
  const run = await execute({ seed: bench.seed, runs: bench.runs });
  if (run.kind === 'no-result' && run.outOfTime) return 'not-finished';
  const caught = resultOf(run);
  if (!caught) return 'inconclusive';
  if (caught.status === 'interrupted') return 'not-finished';
  if (caught.status !== 'failed') return 'missed';
  const replay = replayOf(caught, bench.seed);
  const repeated = resultOf(await execute(replay));
  const unplanted = resultOf(await subject.execute(replay));
  if (!repeated || !isSameFailure(caught, repeated) || !unplanted || !passesSteps(unplanted, caught.executed)) return 'inconclusive';
  const crash = await anyCrashWouldDo(bench, subject, plant, caught);
  return crash === null ? 'inconclusive' : crash ? 'crash' : 'caught';
}

/** Shows that the rule can fail. Only a bug in code that the rule surely ran counts as missed. */
export async function proveByPlanting(bench: ProofBench, subject: Subject): Promise<Proof> {
  const plants = plantsFor(subject.rule, subject.source, subject.changedLines, subject.language.planting.functionAt);
  const starts = [...new Set(plants.flatMap(({ start }) => start ?? []))];
  const counts = { made: plants.length, compiled: 0, ran: 0, notFinished: 0, crashed: 0 };
  try {
    const reached = plants.length > 0 ? await reachedLines(bench, subject, starts) : null;
    for (let built = 0, index = 0; index < plants.length && built < MAX_BUILDS && counts.ran < MAX_RUNS; index += 1) {
      const plant = plants[index]!;
      const ran = plant.start !== null && reached ? reached.has(plant.start) : null;
      if (ran === false) continue;
      built += 1;
      const result = await tryPlant(bench, subject, plant);
      if (result === 'not-built') continue;
      counts.compiled += 1;
      if (result === 'not-finished') counts.notFinished += 1;
      if (result === 'not-finished' || result === 'inconclusive') continue;
      if (ran || result !== 'missed') counts.ran += 1;
      if (result === 'crash') counts.crashed += 1;
      if (result === 'caught') return { caught: plant.changed ? plant.description : `${plant.description}, in a line that did not change`, counts, outOfTime: false };
    }
  } catch (error) {
    if (!(error instanceof OutOfTime)) throw error;
    return { caught: null, counts, outOfTime: true };
  }
  return { caught: null, counts, outOfTime: Date.now() >= bench.runner.deadline };
}
