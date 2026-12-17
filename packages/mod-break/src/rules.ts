import { hasReturn } from './code-text.js';
import { parseJsonAnswer } from './engines.js';
import { parseInput } from './inputs.js';
import type { InputSpec } from './inputs.js';
import { supportOf } from './languages.js';

export interface RuleModule { readonly as: string; readonly path: string }

export interface RuleStep {
  readonly name: string;
  /** Code for the random values, only for languages whose rules are all code. */
  readonly values: string;
  /** The random values as data, for all other languages. */
  readonly input?: InputSpec;
  readonly when: string;
  readonly run: string;
}

export interface Rule {
  readonly id: string;
  readonly proposer: string;
  readonly kind: 'invariant' | 'no-crash';
  readonly statement: string;
  readonly file: string;
  readonly line: number;
  readonly quote: string;
  readonly modules: readonly RuleModule[];
  readonly setup: string;
  readonly steps: readonly RuleStep[];
  readonly check: string;
  readonly teardown: string;
  /** Only for driver languages. */
  readonly imports?: readonly string[];
  readonly declarations?: string;
  /** Why this rule cannot run although its answer could be read. */
  readonly unsupported?: string;
}

/** Who proposed what, including rules that were dropped, so that nobody judges their own idea. */
export interface ProposedIdea { readonly statement: string; readonly file: string; readonly line: number }

export interface ParsedAnswer {
  /** False when the answer does not follow the required format at all. */
  readonly valid: boolean;
  readonly rules: readonly Omit<Rule, 'id'>[];
  readonly ideas: readonly ProposedIdea[];
  readonly dropped: readonly string[];
  readonly reason: string;
}

const MAX_CODE = 20_000;
const MAX_STEPS = 12;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const RULE_KEYS = new Set(['kind', 'statement', 'file', 'line', 'quote', 'modules', 'setup', 'steps', 'check', 'teardown']);
const DRIVER_KEYS = new Set([...RULE_KEYS, 'imports', 'declarations']);
const STEP_KEYS = new Set(['name', 'values', 'when', 'run']);
const DRIVER_STEP_KEYS = new Set(['name', 'input', 'when', 'run']);

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

function onlyKeys(fields: Fields, allowed: ReadonlySet<string>): void {
  const unknown = Object.keys(fields).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new Error(`unknown fields: ${unknown.join(', ')}`);
}

function text(fields: Fields, key: string, fallback?: string): string {
  const value = fields[key] ?? fallback;
  if (typeof value !== 'string' || value.length > MAX_CODE) throw new Error(`"${key}" must be a text of at most ${MAX_CODE} characters`);
  if (fallback === undefined && !value.trim()) throw new Error(`"${key}" is empty`);
  return value;
}

/** Engines also write a bare expression, whose value a function body would drop. */
function condition(code: string): string {
  const bare = code.trim().replace(/;+$/, '');
  if (!bare) return 'return true;';
  return hasReturn(bare, '//') ? code : `return (${bare}\n);`;
}

function stepName(value: Fields): string {
  const name = text(value, 'name').replace(/[^\w .-]/g, ' ').slice(0, 60);
  if (!name.trim()) throw new Error('a step has no usable name');
  return name;
}

function parseSteps(values: readonly unknown[]): RuleStep[] {
  const steps = values.map(parseStep);
  if (new Set(steps.map(({ name }) => name)).size !== steps.length) throw new Error('two steps have the same name');
  return steps;
}

function parseStep(value: unknown): RuleStep {
  if (!isFields(value)) throw new Error('a step is not an object');
  onlyKeys(value, STEP_KEYS);
  return {
    name: stepName(value), values: text(value, 'values', 'fc.constant(undefined)'),
    when: condition(text(value, 'when', '')), run: text(value, 'run'),
  };
}

/** An input outside the fixed set is kept as a reason, so that the report can name it. */
function parseDriverSteps(values: readonly unknown[]): Pick<Rule, 'steps' | 'unsupported'> {
  const names = new Set(values.flatMap((value) => isFields(value) ? [stepName(value)] : []));
  if (names.size !== values.length) throw new Error('two steps have the same name, or a step is not an object');
  const unsupported: string[] = [];
  const steps = (values as readonly Fields[]).map((value): RuleStep => {
    onlyKeys(value, DRIVER_STEP_KEYS);
    const step = { name: stepName(value), values: '', when: text(value, 'when', ''), run: text(value, 'run') };
    try { return { ...step, input: parseInput(value.input, names) }; } catch (error) {
      unsupported.push(`step "${step.name}": ${error instanceof Error ? error.message : String(error)}`);
      return step;
    }
  });
  return { steps, ...unsupported.length > 0 ? { unsupported: `the fixed set of inputs is too small for this rule: ${unsupported.join('; ')}` } : {} };
}

const IMPORT = /^(?:[A-Za-z_]\w* )?[\w./@~-]+$|^(?:use )?[\w:#]+(?:::(?:\*|\{[\w:#*, {}]+\}))?(?: as \w+)?;?$|^(?:(?:global )?using )?(?:static )?[\w.:]+;?$|^(?:(?:global )?using )?\w+ ?= ?[\w.:<>,?[\] ]+;?$/;

function parseDriverParts(fields: Fields): Pick<Rule, 'imports' | 'declarations'> {
  const imports = fields.imports ?? [];
  if (!Array.isArray(imports) || !imports.every((entry): entry is string => typeof entry === 'string' && IMPORT.test(entry))) throw new Error('"imports" must be a list of names');
  return { imports, declarations: text(fields, 'declarations', '') };
}

function parseModules(value: unknown, changed: ReadonlySet<string>, reserved: ReadonlySet<string>): RuleModule[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('"modules" must name at least one changed module');
  const modules = value.map((entry): RuleModule => {
    if (!isFields(entry)) throw new Error('a module is not an object');
    onlyKeys(entry, new Set(['as', 'path']));
    const module = { as: text(entry, 'as'), path: text(entry, 'path') };
    if (!IDENTIFIER.test(module.as) || reserved.has(module.as)) throw new Error(`module name ${JSON.stringify(module.as)} cannot be used`);
    if (!changed.has(module.path)) throw new Error(`${JSON.stringify(module.path)} is not a changed module`);
    return module;
  });
  if (new Set(modules.map((module) => module.as)).size !== modules.length) throw new Error('two modules have the same name');
  return modules;
}

function findQuote(source: string, line: number, quote: string): number {
  const lines = source.split('\n').map((row) => row.trim());
  const wanted = quote.trim();
  if (lines[line - 1] === wanted) return line;
  const matches = lines.flatMap((row, index) => row === wanted ? [index + 1] : []);
  if (matches.length !== 1) throw new Error('the quoted line does not match the checked-out file');
  return matches[0]!;
}

function parseRule(fields: Fields, proposer: string, sources: ReadonlyMap<string, string>): Omit<Rule, 'id'> {
  if (fields.kind !== 'invariant' && fields.kind !== 'no-crash') throw new Error('"kind" must be invariant or no-crash');
  const file = text(fields, 'file');
  const source = sources.get(file);
  if (source === undefined) throw new Error(`${JSON.stringify(file)} is not a changed module`);
  const language = supportOf(file);
  onlyKeys(fields, language.usesDriver ? DRIVER_KEYS : RULE_KEYS);
  if (!Number.isSafeInteger(fields.line)) throw new Error('"line" must be a whole number');
  const quote = text(fields, 'quote');
  if (!Array.isArray(fields.steps) || fields.steps.length === 0 || fields.steps.length > MAX_STEPS) {
    throw new Error(`"steps" must have 1 to ${MAX_STEPS} entries`);
  }
  return {
    proposer, kind: fields.kind, statement: text(fields, 'statement').replace(/\s+/g, ' ').trim(),
    file, line: findQuote(source, fields.line as number, quote), quote: quote.trim(),
    modules: language.namesModules ? parseModules(fields.modules, new Set([...sources.keys()].filter((path) => supportOf(path) === language)), language.reservedNames) : [{ as: 'target', path: file }],
    setup: text(fields, 'setup', ''), ...language.usesDriver ? { ...parseDriverSteps(fields.steps), ...parseDriverParts(fields) } : { steps: parseSteps(fields.steps) },
    check: text(fields, 'check', ''), teardown: text(fields, 'teardown', ''),
  };
}

export function parseAnswer(answer: string, proposer: string, sources: ReadonlyMap<string, string>, maxRules: number): ParsedAnswer {
  const value = parseJsonAnswer(answer);
  if (!isFields(value) || !Array.isArray(value.rules)) {
    return { valid: false, rules: [], ideas: [], dropped: [], reason: 'the answer is not the required JSON' };
  }
  const rules: Array<Omit<Rule, 'id'>> = [];
  const ideas: ProposedIdea[] = [];
  const dropped: string[] = [];
  for (const [index, entry] of value.rules.entries()) {
    if (isFields(entry)) ideas.push({ statement: String(entry.statement ?? ''), file: String(entry.file ?? ''), line: Number(entry.line) });
    if (rules.length >= maxRules) { dropped.push(`rule ${index + 1}: over the limit of ${maxRules}`); continue; }
    try {
      if (!isFields(entry)) throw new Error('not an object');
      rules.push(parseRule(entry, proposer, sources));
    } catch (error) { dropped.push(`rule ${index + 1}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const reason = typeof value.reason === 'string' ? value.reason : '';
  return { valid: value.rules.length === 0 || rules.length > 0, rules, ideas, dropped, reason };
}

/** `executed` holds entries such as `insert("a")`. Step names cannot contain a parenthesis. */
export function stepsThatNeverRan(rule: Pick<Rule, 'steps'>, executed: readonly string[]): string[] {
  const ran = new Set(executed.map((step) => step.slice(0, step.indexOf('('))));
  return rule.steps.map((step) => step.name).filter((name) => !ran.has(name));
}

const words = (statement: string): string => statement.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export const isSameStatement = (left: ProposedIdea, right: ProposedIdea): boolean => words(left.statement) === words(right.statement);

/** Wider than `isSameStatement` on purpose: it decides who may not judge, not which rule is dropped. */
export function isSameIdea(rule: ProposedIdea, idea: ProposedIdea): boolean {
  return isSameStatement(rule, idea) || (rule.file === idea.file && rule.line === idea.line);
}
