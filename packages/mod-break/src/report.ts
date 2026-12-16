import type { Judgement } from './judge.js';
import type { RuleFailure } from './protocol.js';
import type { Rule } from './rules.js';

/** THEORETICAL: the code misbehaves, but no engine could show how that input reaches it. */
export type Outcome = 'BUG' | 'LIKELY' | 'THEORETICAL' | 'HELD' | 'UNPROVEN' | 'SKIPPED';
export type Comparison = 'new in this change' | 'already there' | 'not comparable';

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
  readonly notes: readonly string[];
}

const OUTCOMES: readonly Outcome[] = ['BUG', 'LIKELY', 'THEORETICAL', 'HELD', 'UNPROVEN', 'SKIPPED'];
const INDEPENDENCE_NOTE = 'Two engine ids of the same model family count as independent, because the host does not expose the family.';

export function exitCodeOf(status: RunStatus, rules: readonly Pick<RuleReport, 'outcome'>[]): number {
  if (status === 'cancelled') return 130;
  if (status === 'could-not-run') return 1;
  if (rules.some((rule) => rule.outcome === 'BUG')) return 10;
  return rules.every((rule) => rule.outcome === 'HELD') ? 0 : 3;
}

const isFinding = (rule: RuleReport): boolean => rule.outcome === 'BUG' || rule.outcome === 'LIKELY' || rule.outcome === 'THEORETICAL';

function strength(rule: RuleReport): number {
  if (rule.outcome === 'BUG') return 0;
  if (rule.outcome === 'LIKELY') return 1;
  if (rule.outcome === 'THEORETICAL') return 2;
  if (rule.outcome === 'UNPROVEN') return rule.failure ? 3 : rule.steps > 0 ? 5 : 6;
  return rule.outcome === 'HELD' ? 4 : 6;
}

export function selectRules(rules: readonly RuleReport[], limit: number): { readonly kept: RuleReport[]; readonly notes: string[] } {
  const sorted = [...rules].sort((left, right) => strength(left) - strength(right));
  const kept = sorted.filter((rule, index) => index < limit || isFinding(rule));
  return { kept, notes: sorted.slice(kept.length).map((rule) => `not reported above: ${rule.outcome} ${rule.id} ${rule.statement} (${rule.reason})`) };
}

export interface ReportFacts extends Pick<BreakReport, 'status' | 'target' | 'proposers' | 'seed' | 'rules' | 'isolation' | 'notes'> {
  readonly reason?: string;
}

export function createReport(facts: ReportFacts): BreakReport {
  const { reason, ...rest } = facts;
  const counts = Object.fromEntries(OUTCOMES.map((outcome) =>
    [outcome, rest.rules.filter((rule) => rule.outcome === outcome).length])) as Record<Outcome, number>;
  const reasons = rest.rules.filter((rule) => ['THEORETICAL', 'UNPROVEN', 'SKIPPED'].includes(rule.outcome)).map((rule) => `${rule.id} ${rule.reason}`);
  const tally = OUTCOMES.map((outcome) => `${counts[outcome]} ${outcome}`).join(', ');
  const headline = {
    completed: `${tally}${reasons.length > 0 ? ` (${reasons.join('; ')})` : ''}`,
    'nothing-to-test': `Nothing to test: ${reason}`, 'could-not-run': `Could not run: ${reason}`,
    cancelled: `Cancelled. Finished before that: ${tally}`,
  }[rest.status];
  return {
    version: 1, exitCode: exitCodeOf(rest.status, rest.rules), headline, counts, ...rest,
    notes: rest.rules.some((rule) => rule.judge) ? [...rest.notes, INDEPENDENCE_NOTE] : rest.notes,
  };
}

/** Parts of the report come from engines and generated code, which must not control the terminal. */
function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => character === '\n' ? ' ' : `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

function ruleLines(rule: RuleReport): string[] {
  const lines = [`${rule.outcome}  ${rule.id}  ${rule.statement}`, `  ${rule.file}:${rule.line}, proposed by ${rule.proposer}`, `  ${rule.reason}`];
  if (rule.failure) {
    lines.push(`  Failure "${rule.failure.code}" in step ${rule.failure.step}`,
      `    expected: ${rule.failure.expected}`, `    actual:   ${rule.failure.actual}`,
      '  Steps:', ...(rule.executed ?? []).map((step, index) => `    ${index + 1}. ${step}`));
  }
  if (rule.neverRan?.length) lines.push(`  Steps of the rule that never ran: ${rule.neverRan.join(', ')}`);
  if (rule.comparison) lines.push(`  Compared with the base commit: ${rule.comparison}`);
  if (rule.judge) lines.push(`  Judge ${rule.judge.engine}: ${rule.judge.verdict}. ${rule.judge.reason}`);
  if (rule.otherJudge) lines.push(`  Judge ${rule.otherJudge.engine}: ${rule.otherJudge.verdict}. ${rule.otherJudge.reason}`);
  if (rule.judge?.reach) lines.push(`  How it happens: ${rule.judge.reach.how} (${rule.judge.reach.kind}, ${rule.judge.reach.file}:${rule.judge.reach.line})`);
  if (isFinding(rule) && rule.judge?.cause) lines.push(`  Likely cause: ${rule.judge.cause}`);
  if (isFinding(rule) && rule.judge?.fix) lines.push(`  Suggested fix: ${rule.judge.fix}`);
  if (rule.replay) lines.push(`  Saved replay: ${rule.replay}`);
  return lines;
}

export function formatReport(report: BreakReport): string {
  const lines = [report.headline];
  if (report.target) lines.push(`Target: ${report.target.label} (${report.target.commit.slice(0, 12)})`, `Seed: ${report.seed}`);
  if (report.proposers.length > 0) lines.push(`Rules proposed by: ${report.proposers.join(', ')}`);
  for (const rule of report.rules) lines.push('', ...ruleLines(rule));
  if (report.isolation.length > 0) lines.push('', 'Isolation of the generated code:', ...report.isolation.map((entry) => `- ${entry}`));
  if (report.notes.length > 0) lines.push('', 'Notes:', ...report.notes.map((entry) => `- ${entry}`));
  return `${lines.map(printable).join('\n')}\n`;
}
