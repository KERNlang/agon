import type { Judgement } from './judge.js';
import type { Outcome, RuleReport } from './report.js';
import type { Rule } from './rules.js';
import { reportRule } from './test-rule.js';

interface Decision { readonly outcome: Outcome; readonly reason: string }

const CAREFUL_FIRST: readonly Outcome[] = ['SKIPPED', 'UNPROVEN', 'THEORETICAL', 'LIKELY', 'BUG'];

function decisionOf(judge: Judgement): Decision {
  if (judge.verdict === 'wrong-rule') return { outcome: 'SKIPPED', reason: 'the judge says the rule is wrong' };
  if (judge.verdict === 'unclear') return { outcome: 'UNPROVEN', reason: 'the judge could not decide' };
  if (judge.missingSteps.length > 0) return { outcome: 'UNPROVEN', reason: `the failure depends on a step that never ran: ${judge.missingSteps.join(', ')}` };
  if (!judge.reach) return { outcome: 'THEORETICAL', reason: `the code misbehaves, but nothing shows that this can happen: ${judge.reachProblem}` };
  if (judge.assumes) return { outcome: 'LIKELY', reason: `check this first: ${judge.assumes}` };
  return { outcome: 'BUG', reason: 'the failure repeated twice and an independent engine judged it real' };
}

/** Two verdicts count as the more careful one, because a false alarm costs more than a bug with a lower rank. */
export function decideOutcome(rule: Rule, facts: Partial<RuleReport>, asked: number, judgements: readonly Judgement[]): RuleReport {
  const [first, second] = judgements.map((judge) => ({ judge, ...decisionOf(judge) }))
    .sort((left, right) => CAREFUL_FIRST.indexOf(left.outcome) - CAREFUL_FIRST.indexOf(right.outcome));
  if (!first) {
    return reportRule(rule, 'UNPROVEN', asked === 0
      ? 'the failure repeats, but there is no independent engine to judge it' : 'the failure repeats, but no judge gave a usable answer', facts);
  }
  const decided = { ...facts, judge: first.judge, ...second ? { otherJudge: second.judge } : {} };
  if (first.outcome === 'SKIPPED' && second && second.outcome !== 'SKIPPED') return reportRule(rule, 'UNPROVEN', 'one judge says the rule is wrong, the other one does not', decided);
  return reportRule(rule, first.outcome, first.reason, decided);
}
