import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { InvocationContext } from '@kernlang/agon-mod-api';

import { ask, untrusted, UNTRUSTED_NOTICE } from './engines.js';
import type { EngineLimits, EnginePort } from './engines.js';
import { parseAnswer } from './rules.js';
import type { ProposedIdea, Rule } from './rules.js';
import type { BreakTarget } from './target.js';

const WHOLE_FILE_CHARS = 40_000;
const CONTEXT_LINES = 20;

export interface Proposal {
  readonly proposer: string | null;
  readonly rules: readonly Rule[];
  readonly nothingSuitable: string | null;
  /** Per engine. `null` means it answered something unreadable, so its ideas are unknown. */
  readonly ideas: ReadonlyMap<string, readonly ProposedIdea[] | null>;
  readonly notes: readonly string[];
}

export function readModules(checkout: string, target: BreakTarget): Map<string, string> {
  return new Map(Object.keys(target.modules).map((path) => [path, readFileSync(join(checkout, path), 'utf8')]));
}

function numbered(source: string, changed: readonly number[]): string {
  const lines = source.split('\n');
  const near = (line: number) => source.length <= WHOLE_FILE_CHARS || changed.some((other) => Math.abs(other - line) <= CONTEXT_LINES);
  return lines.flatMap((text, index) => near(index + 1) ? [`${index + 1}\t${text}`] : near(index) ? ['...'] : []).join('\n');
}

function buildPrompt(target: BreakTarget, sources: ReadonlyMap<string, string>, intent: string, maxRules: number): string {
  return `You look for real bugs in a code change with property-based and stateful testing.
${UNTRUSTED_NOTICE}

Propose at most ${maxRules} rules that must ALWAYS hold for the changed code below. A program runs each rule with random values and random step orders, and shrinks any failure.
Choose rules that a real user of the code would agree with, that the changed lines could break, and that are not just a copy of the implementation. Prefer sequences of several calls and unusual but legal input: repeated ids, empty or long text, the same call twice, interleaved operations. Do not call documented or clearly intended behaviour a failure.
Decide quickly: one strong rule with short code is better than several elaborate ones.

Answer with one JSON object and nothing else:
{"rules":[{
  "kind": "invariant" or "no-crash",
  "statement": "one sentence that says what must always hold",
  "file": "changed file", "line": 12, "quote": "the exact text of that line, which the rule is about",
  "modules": [{"as":"undo","path":"changed file to import"}],
  "setup": "code", "steps": [{"name":"insert","values":"fc.string()","when":"code","run":"code"}],
  "check": "code", "teardown": "code"
}]}
If nothing in this change can be tested this way, answer {"rules":[],"reason":"why"}.

How the code parts run:
- All code is the body of an async TypeScript function, except "values" (one fast-check expression) and "when" (a synchronous body that returns whether the step may run now; leave it out for always).
- "setup" runs before every example. The other parts see \`state\`, an object that starts empty; setup fills it or returns a new one. Keep expected values in it.
- "run" performs one random step and gets the generated \`value\`. "check" runs after every step. "teardown" runs after every example.
- Report a broken rule only with fail("short-code", expected, actual). In an "invariant" rule any other exception means the rule itself is wrong. In a "no-crash" rule an exception from a step is the failure.
- Available everywhere: fail, fc (fast-check), fs, os, path (Node modules), tmp (an empty folder, new for every example) and the names from "modules". No import statements and no other modules.
- Module-level state survives between examples, so reset it in "setup".
- There is no network, no new process, and no file access outside tmp and the home folder of the test. Code that needs those cannot be tested.
- Do not use the clock, random numbers, or file times in compared values. A failure must repeat exactly.

Changed modules you may import: ${JSON.stringify([...sources.keys()])}

${untrusted('commit messages', intent)}

${untrusted('diff', target.diff)}

${[...sources].map(([path, source]) => untrusted(`${path} with line numbers`, numbered(source, target.modules[path] ?? []))).join('\n\n')}
`;
}

export async function proposeRules(
  engines: EnginePort, candidates: readonly string[], target: BreakTarget, sources: ReadonlyMap<string, string>,
  intent: string, maxRules: number, context: InvocationContext, limits: () => EngineLimits | null,
): Promise<Proposal> {
  const prompt = buildPrompt(target, sources, intent, maxRules);
  const ideas = new Map<string, readonly ProposedIdea[] | null>();
  const notes: string[] = [];
  for (const engine of candidates) {
    context.signal.throwIfAborted();
    const allowed = limits();
    if (!allowed) { notes.push(`${engine} was not asked: out of time`); continue; }
    let answer = '';
    try { answer = await ask(engines, engine, prompt, context, allowed); }
    catch (error) { notes.push(`${engine} failed: ${error instanceof Error ? error.message : String(error)}`); context.signal.throwIfAborted(); continue; }
    context.signal.throwIfAborted();
    if (!answer.trim()) { notes.push(`${engine} gave no answer`); continue; }
    const parsed = parseAnswer(answer, sources, maxRules);
    ideas.set(engine, parsed.valid || parsed.ideas.length > 0 ? parsed.ideas : null);
    notes.push(...parsed.dropped.map((reason) => `${engine}, dropped ${reason}`));
    if (!parsed.valid) { notes.push(`${engine} gave an unusable answer${parsed.reason ? `: ${parsed.reason}` : ''}`); continue; }
    return {
      proposer: engine, rules: parsed.rules, ideas, notes,
      nothingSuitable: parsed.rules.length === 0 ? parsed.reason || 'no reason given' : null,
    };
  }
  return { proposer: null, rules: [], nothingSuitable: null, ideas, notes };
}
