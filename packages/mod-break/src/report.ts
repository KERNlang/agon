import type { Judgement } from './judge.js';
import type { RuleFailure } from './protocol.js';
import type { Rule } from './rules.js';
import type { Untested } from './target.js';

/** THEORETICAL: the code misbehaves, but no engine could show how that input reaches it. */
export type Outcome = 'BUG' | 'LIKELY' | 'THEORETICAL' | 'HELD' | 'UNPROVEN' | 'SKIPPED';
export type Comparison = 'new in this change' | 'already there' | 'not comparable';

/** Bugs that were planted to see whether the rule can fail. The search ends with the first one that it catches. */
export interface PlantedCounts {
  readonly made: number;
  readonly compiled: number;
  /** Surely run by the steps of the rule, and to the end. */
  readonly ran: number;
  readonly notFinished: number;
  /** Caught only because the code crashed, which shows nothing about the value that the rule is about. */
  readonly crashed: number;
}

export interface RuleReport {
  readonly id: string;
  readonly proposer: string;
  readonly statement: string;
  readonly kind: Rule['kind'];
  readonly file: string;
  readonly line: number;
  readonly outcome: Outcome;
  readonly reason: string;
  readonly runs: number;
  readonly steps: number;
  readonly failure?: RuleFailure;
  readonly executed?: readonly string[];
  readonly neverRan?: readonly string[];
  readonly comparison?: Comparison;
  /** The verdict that decided, which is the more careful one of two. */
  readonly judge?: Judgement;
  readonly otherJudge?: Judgement;
  readonly replay?: string;
  readonly outOfTime?: true;
  readonly planted?: PlantedCounts;
}

export type RunStatus = 'completed' | 'nothing-to-test' | 'could-not-run' | 'cancelled';

export interface BreakReport {
  readonly version: 1;
  readonly status: RunStatus;
  readonly exitCode: number;
  readonly headline: string;
  readonly target: { readonly label: string; readonly commit: string; readonly base: string | null } | null;
  readonly proposers: readonly string[];
  readonly seed: number;
  readonly counts: Readonly<Record<Outcome, number>>;
  readonly rules: readonly RuleReport[];
  readonly isolation: readonly string[];
  /** Engines that were not asked, with the reason. */
  readonly leftOut: readonly string[];
  /** Changed code that this run says nothing about. */
  readonly untested: readonly Untested[];
  readonly guessed: readonly string[];
  /** False when an engine failure, a limit or Ctrl+C kept the target from being tested. */
  readonly complete: boolean;
  readonly memory?: MemoryReport;
  readonly notes: readonly string[];
}

export interface MemoryReport {
  /** Every commit up to this one is tested or listed in `notTested`. */
  readonly testedUpTo: string | null;
  readonly newerCommits: number;
  readonly notTested: ReadonlyArray<{ readonly commit: string; readonly reason: string }>;
}

const OUTCOMES: readonly Outcome[] = ['BUG', 'LIKELY', 'THEORETICAL', 'HELD', 'UNPROVEN', 'SKIPPED'];
export const LEGEND: Readonly<Record<Outcome, string>> = {
  BUG: 'failed the same way every time, and another engine judged it real without assuming anything',
  LIKELY: 'as BUG, but the verdict rests on a claim that nothing here shows. Check that claim first',
  THEORETICAL: 'the code misbehaves, but nothing shows how such input gets there',
  HELD: 'no failure was found, and the rule did catch a planted bug. It never means that the code has no bugs',
  UNPROVEN: 'nothing can be said: the rule caught no planted bug, or no independent engine could judge the failure',
  SKIPPED: 'the rule could not be tested, or a judge found that the rule is wrong',
};
const INDEPENDENCE_NOTE = 'Two engine ids of the same model family count as independent, because the host does not expose the family.';

export function exitCodeOf(status: RunStatus, rules: readonly Pick<RuleReport, 'outcome'>[], untested: number): number {
  if (status === 'cancelled') return 130;
  if (status === 'could-not-run') return 1;
  if (rules.some((rule) => rule.outcome === 'BUG')) return 10;
  return untested === 0 && rules.every((rule) => rule.outcome === 'HELD') ? 0 : 3;
}

export const isFinding = (rule: RuleReport): boolean => rule.outcome === 'BUG' || rule.outcome === 'LIKELY' || rule.outcome === 'THEORETICAL';

function strength(rule: RuleReport): number {
  if (rule.outcome === 'BUG') return 0;
  if (rule.outcome === 'LIKELY') return 1;
  if (rule.outcome === 'THEORETICAL') return 2;
  if (rule.outcome === 'UNPROVEN') return rule.failure ? 3 : rule.steps > 0 ? 5 : 6;
  return rule.outcome === 'HELD' ? 4 : 6;
}

export const mostSevereFirst = (rules: readonly RuleReport[]): RuleReport[] => [...rules].sort((left, right) => strength(left) - strength(right));

export interface ReportFacts extends Pick<BreakReport, 'status' | 'target' | 'proposers' | 'seed' | 'rules' | 'isolation' | 'leftOut' | 'untested' | 'guessed' | 'complete' | 'notes'> {
  readonly reason?: string;
}

export function createReport(facts: ReportFacts): BreakReport {
  const { reason, ...rest } = facts;
  const counts = Object.fromEntries(OUTCOMES.map((outcome) =>
    [outcome, rest.rules.filter((rule) => rule.outcome === outcome).length])) as Record<Outcome, number>;
  const tally = OUTCOMES.map((outcome) => `${counts[outcome]} ${outcome}`).join(', ');
  const gap = rest.untested.length > 0 ? `NOT TESTED: ${rest.untested.length} changed ${rest.untested.length === 1 ? 'file' : 'files'}, see below. ` : '';
  const headline = gap + {
    completed: tally, 'nothing-to-test': `Nothing to test: ${reason}`, 'could-not-run': `Could not run: ${reason}`,
    cancelled: `Cancelled. Finished before that: ${tally}`,
  }[rest.status];
  return {
    version: 1, exitCode: exitCodeOf(rest.status, rest.rules, rest.untested.length), headline, counts, ...rest,
    notes: rest.rules.some((rule) => rule.judge) ? [...rest.notes, INDEPENDENCE_NOTE] : rest.notes,
  };
}
