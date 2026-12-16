import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { InvocationContext } from '@kernlang/agon-mod-api';
import fc from 'fast-check';

import { ask, untrusted, UNTRUSTED_NOTICE } from './engines.js';
import type { EngineLimits, EnginePort } from './engines.js';
import { isSameStatement, parseAnswer } from './rules.js';
import type { ParsedAnswer, ProposedIdea, Rule } from './rules.js';
import type { BreakTarget } from './target.js';

const WHOLE_FILE_CHARS = 40_000;
const CONTEXT_LINES = 20;
const FAST_CHECK_FUNCTIONS = Object.entries(fc).flatMap(([name, value]) => typeof value === 'function' && /^[a-z]/.test(name) ? [name] : []).join(', ');

/** One per engine: a single question is answered in time, a long checklist is not. */
const FOCUSES = [
  'calls that are refused, fail or return early. What did the change make them alter, lose or reset although they should leave everything as it was?',
  'what the code returns or tells its user, such as a name, a count, a limit or an advised next step. Is it true, and does it work when it is used in the next call? Try values at and next to each limit and unusual characters',
  'input that is similar to what the change is for but must be treated as before, and callers that the message does not name. What does the new code now catch, skip or alter by mistake?',
] as const;

export interface Proposal {
  readonly proposers: readonly string[];
  readonly rules: readonly Rule[];
  readonly nothingSuitable: string | null;
  /** Per engine. `null` means it answered something unreadable, so its ideas are unknown. */
  readonly ideas: ReadonlyMap<string, readonly ProposedIdea[] | null>;
  readonly notes: readonly string[];
  /** Per engine, word for word. */
  readonly answers: ReadonlyMap<string, { readonly seconds: number; readonly answer: string }>;
}

export function readModules(checkout: string, target: BreakTarget): Map<string, string> {
  return new Map(Object.keys(target.modules).map((path) => [path, readFileSync(join(checkout, path), 'utf8')]));
}

function numbered(source: string, changed: readonly number[]): string {
  const lines = source.split('\n');
  const near = (line: number) => source.length <= WHOLE_FILE_CHARS || changed.some((other) => Math.abs(other - line) <= CONTEXT_LINES);
  return lines.flatMap((text, index) => near(index + 1) ? [`${index + 1}\t${text}`] : near(index) ? ['...'] : []).join('\n');
}

function buildPrompt(target: BreakTarget, sources: ReadonlyMap<string, string>, intent: string, maxRules: number, git: boolean, callers: string, focus: string): string {
  return `You look for real bugs in a code change with property-based and stateful testing.
${UNTRUSTED_NOTICE}

Propose at most ${maxRules} rules that must ALWAYS hold for the changed code below. A program runs each rule with random values and random step orders, and shrinks any failure.
The author already checked what the commit message says, so look where it is silent. Your focus: ${focus}. Start there; your first rule must be about it. At most one rule may be about what the commit message states.
Choose rules that a real user of the code would agree with, that the changed lines could break, and that are not just a copy of the implementation. Prefer sequences of several calls and unusual but legal input: repeated ids, empty or long text, the same call twice, interleaved operations. Do not call documented or clearly intended behaviour a failure.
Prefer rules whose failure shows the problem by itself, through what the code returns, throws or writes. Avoid rules that are only right if another program, service or platform behaves in a way that the rule does not observe.
Decide quickly: take the first promising idea and write it down. One strong rule with short code is better than several elaborate ones.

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
- "setup" runs before every example. The other parts see \`state\`, an object that starts empty; setup fills it or returns a new one. Keep expected values in it. Other parts change its fields and never assign \`state\` itself.
- "run" performs one random step and gets the generated \`value\`. "check" runs after every step. "teardown" runs after every example.
- Report a broken rule only with fail("short-code", expected, actual). In an "invariant" rule any other exception means the rule itself is wrong. In a "no-crash" rule an exception from a step is the failure.
- Available everywhere: fail, fc (fast-check), fs, os, path (Node modules), tmp (an empty folder, new for every example) and the names from "modules". Call the code under test through that name, for example undo.undoLastTurn(). No import statements and no other modules.
- Functions of this fast-check version, and no others: ${FAST_CHECK_FUNCTIONS}.
- Module-level state survives between examples, so reset it in "setup".
- There is no network and no file access outside tmp and the home folder of the test. ${git
    ? 'The only program that can start is git, called by name without a shell; repositories must be created inside tmp, and git hooks and aliases cannot start programs.'
    : 'No new process can start.'} Code that needs more cannot be tested.
- Do not use the clock, random numbers, or file times in compared values. A failure must repeat exactly.

Changed modules you may import: ${JSON.stringify([...sources.keys()])}

${untrusted('commit messages', intent)}

${untrusted('diff', target.diff)}

${untrusted('how other code uses the changed modules, with line numbers', callers)}

${[...sources].map(([path, source]) => untrusted(`${path} with line numbers`, numbered(source, target.modules[path] ?? []))).join('\n\n')}
`;
}

const USABLE_ANSWERS_WANTED = 2;

interface Answered { readonly engine: string; readonly answer: string; readonly seconds: number; readonly parsed: ParsedAnswer }

async function collectAnswers(
  engines: EnginePort, candidates: readonly string[], promptFor: (index: number) => string, read: (engine: string, answer: string) => ParsedAnswer,
  context: InvocationContext, limits: EngineLimits, notes: string[],
): Promise<Answered[]> {
  const stop = new AbortController();
  const signal = AbortSignal.any([context.signal, stop.signal]);
  const answered: Answered[] = [];
  const waiting = new Set(candidates);
  const started = Date.now();
  await new Promise<void>((resolve) => {
    const finish = (): void => { clearTimeout(timer); context.signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, limits.timeoutSeconds * 1000);
    context.signal.addEventListener('abort', finish, { once: true });
    for (const [index, engine] of candidates.entries()) {
      void (async () => {
        let note: string | null = null;
        try {
          const answer = await ask(engines, engine, promptFor(index), { ...context, signal }, limits);
          if (!waiting.has(engine)) return;
          if (answer.trim()) answered.push({ engine, answer, seconds: Math.round((Date.now() - started) / 1000), parsed: read(engine, answer) });
          else note = `${engine} gave no answer`;
        } catch (error) { note = `${engine} failed: ${error instanceof Error ? error.message : String(error)}`; }
        if (!waiting.delete(engine)) return;
        if (note !== null) notes.push(note);
        if (waiting.size === 0 || answered.filter(({ parsed }) => parsed.valid).length >= USABLE_ANSWERS_WANTED) finish();
      })();
    }
  });
  const enough = answered.filter(({ parsed }) => parsed.valid).length >= USABLE_ANSWERS_WANTED;
  for (const engine of waiting) notes.push(enough ? `${engine} was stopped: two usable answers had arrived` : `${engine} failed: no answer within ${limits.timeoutSeconds} s`);
  waiting.clear();
  stop.abort();
  context.signal.throwIfAborted();
  return answered;
}

export async function proposeRules(
  engines: EnginePort, candidates: readonly string[], target: BreakTarget, sources: ReadonlyMap<string, string>,
  intent: string, maxRules: number, git: boolean, callers: string, seed: number, context: InvocationContext, limits: EngineLimits | null,
): Promise<Proposal> {
  const notes: string[] = [];
  if (!limits) return { proposers: [], rules: [], nothingSuitable: null, ideas: new Map(), answers: new Map(), notes: ['no engine was asked: out of time'] };
  const answered = await collectAnswers(engines, candidates,
    (index) => buildPrompt(target, sources, intent, maxRules, git, callers, FOCUSES[(seed + index) % FOCUSES.length]!),
    (engine, answer) => parseAnswer(answer, engine, sources, maxRules), context, limits, notes);
  const ideas = new Map<string, readonly ProposedIdea[] | null>();
  for (const { engine, parsed } of answered) {
    ideas.set(engine, parsed.valid || parsed.ideas.length > 0 ? parsed.ideas : null);
    notes.push(...parsed.dropped.map((reason) => `${engine}, dropped ${reason}`));
    if (!parsed.valid) notes.push(`${engine} gave an unusable answer${parsed.reason ? `: ${parsed.reason}` : ''}`);
  }
  const usable = answered.filter(({ parsed }) => parsed.valid);
  const rules: Rule[] = [];
  // Every engine's first rule runs before any second one, because engines put their best rule first and time can run out.
  for (let index = 0; index < maxRules; index += 1) {
    for (const { engine, parsed } of usable) {
      const rule = parsed.rules[index];
      if (!rule) continue;
      const same = rules.find((other) => isSameStatement(rule, other));
      if (same) notes.push(`${engine}, dropped a rule that says the same as ${same.id}`);
      else rules.push({ ...rule, id: `R${rules.length + 1}` });
    }
  }
  return {
    answers: new Map(answered.map(({ engine, answer, seconds }) => [engine, { seconds, answer }])),
    proposers: usable.map(({ engine }) => engine), rules, ideas, notes,
    nothingSuitable: usable.length > 0 && rules.length === 0
      ? usable.map(({ engine, parsed }) => `${engine}: ${parsed.reason || 'no reason given'}`).join('; ') : null,
  };
}
