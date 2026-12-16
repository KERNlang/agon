import type { InvocationContext } from '@kernlang/agon-mod-api';

import { readContainedText } from './contained-read.js';
import { ask, untrusted, UNTRUSTED_NOTICE } from './engines.js';
import type { EngineLimits, EnginePort } from './engines.js';
import type { LanguageSupport } from './language.js';
import { profileExtensions } from './languages.js';
import { isSameStatement, parseAnswer } from './rules.js';
import type { ParsedAnswer, ProposedIdea, Rule } from './rules.js';
import type { ProjectFile } from './project-file.js';
import type { BreakTarget } from './target.js';

const WHOLE_FILE_CHARS = 40_000;
const CONTEXT_LINES = 20;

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

/** Leaves out files that cannot be read inside the checkout. */
export function readModules(checkout: string, paths: readonly string[]): Map<string, string> {
  return new Map(paths.flatMap((path) => {
    const source = readContainedText(checkout, path);
    return source === null ? [] : [[path, source] as const];
  }));
}

function numbered(source: string, changed: readonly number[]): string {
  const lines = source.split('\n');
  const shown = new Set(changed.flatMap((line) => Array.from({ length: 2 * CONTEXT_LINES + 1 }, (_, index) => line - CONTEXT_LINES + index)));
  const near = (line: number) => source.length <= WHOLE_FILE_CHARS || shown.has(line);
  return lines.flatMap((text, index) => near(index + 1) ? [`${index + 1}\t${text}`] : near(index) ? ['...'] : []).join('\n');
}

/** Quoted as data: the file comes from the repository under test. */
function projectKnowledge(project: ProjectFile | null): string {
  const parts = [
    ...project?.rules.length ? [untrusted('what the project says must always hold. Test it where the change could break it', project.rules.map((rule) => `- ${rule}`).join('\n'))] : [],
    ...project?.compare ? [untrusted('how the project says state should be compared', project.compare)] : [],
  ];
  return parts.map((part) => `${part}\n\n`).join('');
}

const filesOf = (language: LanguageSupport): string => profileExtensions(language.id).join(', ');

function answerFormat(languages: readonly LanguageSupport[]): string {
  const [only, ...others] = languages;
  if (others.length === 0) return `{"rules":[${only!.ruleFormat}]}`;
  return `{"rules":[...]}, where a rule looks like this:\n${languages.map((language) => `For ${filesOf(language)} files:\n${language.ruleFormat}`).join('\n')}`;
}

function howRulesRun(languages: readonly LanguageSupport[], hasGit: boolean): string {
  return languages.map((language) => `How the code parts run${languages.length > 1 ? ` for ${filesOf(language)} files` : ''}:\n${language.instructions(hasGit)}`).join('\n\n');
}

function buildPrompt(
  target: BreakTarget, sources: ReadonlyMap<string, string>, intent: string, maxRules: number, languages: readonly LanguageSupport[], hasGit: boolean, callers: string, project: ProjectFile | null, focus: string,
): string {
  return `You look for real bugs in a code change with property-based and stateful testing.
${UNTRUSTED_NOTICE}

Propose at most ${maxRules} rules that must ALWAYS hold for the changed code below. A program runs each rule with random values and random step orders, and shrinks any failure.
The author already checked what the commit message says, so look where it is silent. Your focus: ${focus}. Start there; your first rule must be about it. At most one rule may be about what the commit message states.
Choose rules that a real user of the code would agree with, that the changed lines could break, and that are not just a copy of the implementation. Prefer sequences of several calls and unusual but legal input: repeated ids, empty or long text, the same call twice, interleaved operations. Do not call documented or clearly intended behaviour a failure.
Prefer rules whose failure shows the problem by itself, through what the code returns, throws or writes. Avoid rules that are only right if another program, service or platform behaves in a way that the rule does not observe.
Decide quickly: take the first promising idea and write it down. One strong rule with short code is better than several elaborate ones.

Answer with one JSON object and nothing else:
${answerFormat(languages)}
If nothing in this change can be tested this way, answer {"rules":[],"reason":"why"}.

${howRulesRun(languages, hasGit)}

Changed modules you may import: ${JSON.stringify([...sources.keys()])}

${projectKnowledge(project)}${untrusted('commit messages', intent)}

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
  context.signal.throwIfAborted();
  if (candidates.length === 0) return [];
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
  intent: string, maxRules: number, languages: readonly LanguageSupport[], hasGit: boolean, callers: string, seed: number, project: ProjectFile | null, context: InvocationContext, limits: EngineLimits | null,
): Promise<Proposal> {
  const notes: string[] = [];
  if (!limits) return { proposers: [], rules: [], nothingSuitable: null, ideas: new Map(), answers: new Map(), notes: ['no engine was asked: out of time'] };
  const answered = await collectAnswers(engines, candidates,
    (index) => buildPrompt(target, sources, intent, maxRules, languages, hasGit, callers, project, FOCUSES[(Math.abs(seed) + index) % FOCUSES.length]!),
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
      const same = rules.find((other) => rule.file === other.file && isSameStatement(rule, other));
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
