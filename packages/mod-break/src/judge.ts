import type { InvocationContext } from '@kernlang/agon-mod-api';
import { isMutationTestFile } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';
import { readContainedText } from './contained-read.js';
import { ask, parseJsonAnswer, untrusted, UNTRUSTED_NOTICE } from './engines.js';
import type { EngineLimits, EnginePort } from './engines.js';
import { supportOf } from './languages.js';
import type { Proposal } from './propose.js';
import type { HarnessResult } from './protocol.js';
import { checkReach } from './reach.js';
import type { Reach } from './reach.js';
import { isSameIdea, stepsThatNeverRan } from './rules.js';
import type { Rule } from './rules.js';
import { isLikelySecret } from './secrets.js';

export type Verdict = 'real-bug' | 'wrong-rule' | 'unclear';

export interface Judgement {
  readonly engine: string;
  readonly verdict: Verdict;
  readonly reason: string;
  readonly assumes: string;
  readonly missingSteps: readonly string[];
  /** `null` together with a problem when no real way for the failing input was shown. */
  readonly reach: Reach | null;
  readonly reachProblem: string;
  readonly cause: string;
  readonly fix: string;
}

const VERDICTS: readonly unknown[] = ['real-bug', 'wrong-rule', 'unclear'] satisfies Verdict[];
const NO_ASSUMPTION = /^(none|nothing|n\/a|-)?\.?$/i;
const CONTEXT_LINES = 150;
const MAX_TEST_CHARS = 30_000;
const MAX_CALLER_CHARS = 30_000;

/** Engines that proposed neither this rule nor an equivalent one, and whose earlier answers could be read. */
export function independentJudges(rule: Rule, proposal: Proposal, safe: readonly string[]): string[] {
  return safe.filter((engine) => {
    const ideas = proposal.ideas.get(engine);
    return engine !== rule.proposer && ideas !== null && !(ideas ?? []).some((idea) => isSameIdea(rule, idea));
  });
}

function existingTests(tree: SourceTree, rule: Rule): string {
  const language = supportOf(rule.file);
  const changed = rule.modules.map((module) => module.path);
  let text = '';
  for (const file of [...tree.files].filter(isMutationTestFile)) {
    const source = isLikelySecret(file) ? null : readContainedText(tree.root, file);
    if (source === null || !language.isTestOf(file, source, changed)) continue;
    text += `// ${file}\n${source}\n`;
    if (text.length > MAX_TEST_CHARS) return `${text.slice(0, MAX_TEST_CHARS)}\n[more tests exist and are not shown]`;
  }
  return text || '(no existing test imports these modules)';
}

function surroundingCode(tree: SourceTree, rule: Rule): string {
  return (readContainedText(tree.root, rule.file) ?? '').split('\n')
    .map((text, index) => `${index + 1}\t${text}`)
    .slice(Math.max(0, rule.line - 1 - CONTEXT_LINES), rule.line + CONTEXT_LINES).join('\n');
}

function callersOfRule(tree: SourceTree, rule: Rule): string {
  const paths = rule.modules.map((module) => module.path);
  return supportOf(rule.file).callersOf(tree, paths, paths.map((path) => readContainedText(tree.root, path) ?? ''), MAX_CALLER_CHARS);
}

function buildPrompt(tree: SourceTree, rule: Rule, failed: HarnessResult, intent: string): string {
  return `Another engine proposed a rule for a code change. A program broke the rule and the failure repeats. Decide whether that shows a real bug.
${UNTRUSTED_NOTICE}

Answer three questions in this order.

1. What should have happened? The failing run below is the shortest one that was found. Go through it in order: "setup" ran once, then only the steps under "ran", each followed by "check". Work out what the code should have returned or done for exactly these steps, and compare that with what the rule expects. The steps under "neverRan" had no effect at all. If the rule expects something that only such a step would have done, the rule is wrong, however plausible its statement is.

2. "verdict":
- "real-bug": the outcome harms or misleads whoever uses this code: something is lost, wrong, reported falsely, or left in a state that contradicts what the caller was told.
- "wrong-rule": you can point to what makes the outcome right: code, a comment, a test or a commit message that shows it is wanted, or a mistake in the rule, such as misuse of the code or a false expectation.
- "unclear": neither.
That a rule is written down nowhere does not make it wrong. Bugs are often found exactly there, so judge the outcome itself. Equally, do not answer "real-bug" only because the rule failed: refusing to act because something changed in between is often deliberate.

3. How does this input or this order of calls get to the code when real people use the program? Rules are tried with random values, and many failures need a value that nothing ever passes in. Find the one line where the failing input comes in or passes through on its way. "reachKind" says what it is:
- "user-input": a line that takes this from a user, for example an argument, an option or typed text
- "file-content": a line that reads it from a file, a process or a service whose content the program does not control
- "caller": a line of other code that calls this with such a value or in such an order
- "documented": a line that offers the code to other programs and allows such input
Give "reachFile", "reachLine", "reachQuote" (the exact text of that line) and "reachHow" (one sentence that follows the input from there to the failure). A program checks the quote. Check on the way whether something rejects, cleans or never produces the value. Set "reachKind" to null if you find no such line, if the value is only possible in theory, or if somebody would have to make it up to get this failure (unless keeping such input out is what the code is for). A type that permits a value is not enough. That is a normal answer and does not change the verdict.

"missingSteps" is required: the names from "neverRan" whose effect the failing expectation needs, or [].
"assumes" is required. Name there every claim about another program, service, library or platform that your verdict needs and that neither the failing steps nor the code and tests below demonstrate, for example that some program accepts a certain option. Use "" only if the verdict needs no such claim. Do not rely on your memory of how other software behaves without naming it here.

Answer with one JSON object and nothing else: {"verdict":"real-bug" or "wrong-rule" or "unclear","reason":"one or two sentences","reachKind":"caller" or another kind or null,"reachFile":"path","reachLine":12,"reachQuote":"exact text","reachHow":"one sentence","assumes":"claims that nothing here demonstrates, or an empty text","missingSteps":[],"cause":"for a real bug: the likely cause, with file and line","fix":"for a real bug: the smallest fix you suggest"}

${untrusted('rule', JSON.stringify({ ...rule, proposer: undefined }, null, 2))}

${untrusted('failing steps and values', JSON.stringify({ ran: failed.executed, neverRan: stepsThatNeverRan(rule, failed.executed), failure: failed.failure }, null, 2))}

${untrusted('commit messages of the change', intent)}

${untrusted(`${rule.file} with line numbers`, surroundingCode(tree, rule))}

${untrusted('how other code uses these modules, with line numbers', callersOfRule(tree, rule))}

${untrusted('existing tests', existingTests(tree, rule))}
`;
}

/** A step name that the rule does not have makes the whole answer unusable, because it could name what speaks against a bug. */
function parseVerdict(tree: SourceTree, answer: string, rule: Rule, neverRan: readonly string[]): Omit<Judgement, 'engine'> | null {
  const value = parseJsonAnswer(answer) as Record<string, unknown> & { verdict?: unknown; reason?: unknown; assumes?: unknown; missingSteps?: unknown; reachKind?: unknown; cause?: unknown; fix?: unknown } | null | undefined;
  if (typeof value !== 'object' || value === null || !VERDICTS.includes(value.verdict) || typeof value.reason !== 'string' || typeof value.assumes !== 'string') return null;
  if (!Array.isArray(value.missingSteps) || !value.missingSteps.every((name) => rule.steps.some((step) => step.name === name)) || value.reachKind === undefined) return null;
  const reach = checkReach(tree, value);
  const missingSteps = neverRan.filter((name) => (value.missingSteps as unknown[]).includes(name));
  const optional = (text: unknown) => typeof text === 'string' ? text.slice(0, 1000) : '';
  return { verdict: value.verdict as Verdict, reason: value.reason.slice(0, 1000), assumes: NO_ASSUMPTION.test(value.assumes.trim()) ? '' : value.assumes.trim().slice(0, 1000), missingSteps, ...typeof reach === 'string' ? { reach: null, reachProblem: reach } : { reach, reachProblem: '' }, cause: optional(value.cause), fix: optional(value.fix) };
}

const VERDICTS_WANTED = 2;

/** A verdict that already keeps the failure from being reported as a bug, without calling the rule wrong. */
const isSettled = (judgement: Judgement): boolean => judgement.verdict === 'unclear' || (judgement.verdict === 'real-bug' && (!judgement.reach || judgement.missingSteps.length > 0));

/** Asks every judge at once, so that one that hangs cannot use up the time of the others. After the first usable verdict the second one gets `secondVerdictMs`. */
export async function judgeFailure(
  engines: EnginePort, judges: readonly string[], tree: SourceTree, rule: Rule, failed: HarnessResult, intent: string,
  context: InvocationContext, limits: EngineLimits | null, secondVerdictMs: number, notes: string[],
): Promise<readonly Judgement[]> {
  if (judges.length === 0) return [];
  if (!limits) { notes.push(`no engine was asked to judge ${rule.id}: out of time`); return []; }
  context.signal.throwIfAborted();
  const prompt = buildPrompt(tree, rule, failed, intent);
  const neverRan = stepsThatNeverRan(rule, failed.executed);
  const stop = new AbortController();
  const signal = AbortSignal.any([context.signal, stop.signal]);
  const judgements: Judgement[] = [];
  let patience: NodeJS.Timeout | undefined;
  await new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
    void Promise.all(judges.map(async (engine) => {
      try {
        const verdict = parseVerdict(tree, await ask(engines, engine, prompt, { ...context, signal }, limits), rule, neverRan);
        if (!verdict) throw new Error('the answer has an unusable form');
        if (signal.aborted) return;
        const judgement = { engine, ...verdict };
        judgements.push(judgement);
        if (judgements.length >= VERDICTS_WANTED || isSettled(judgement)) stop.abort();
        else patience = setTimeout(() => stop.abort(), secondVerdictMs);
      } catch (error) {
        if (!signal.aborted) notes.push(`${engine} could not judge ${rule.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    })).then(() => resolve());
  });
  clearTimeout(patience);
  context.signal.throwIfAborted();
  return judgements;
}
