import { JS_PROFILE } from './mutation-languages.js';
import type { LanguageProfile } from './mutation-languages.js';
import { lexSource, maskToCode } from './mutation-lexer.js';
import type { LexedLine, LexerSyntax } from './mutation-lexer.js';
import type { OperatorSpec } from './mutation-operators.js';

/**
 * A single canonical mutation applied to one line. id/operator/line/before/after/class are the goal-era shape; file/origin/engine/rationale are OPTIONAL additions used by `agon mutate` (multi-file + AI-semantic mutants) and left undefined by the goal loop.
 */
export interface Mutant {
  id: string;
  operator: string;
  line: number;
  before: string;
  after: string;
  class: 'high-signal'|'equiv-prone';
  file?: string;
  origin?: 'mechanical'|'semantic';
  engine?: string;
  rationale?: string;
  lens?: string;
}

/**
 * One flag per line: TRUE when the line carries no executable code — a line comment, a line inside a block comment, or a block-comment continuation. A cheap single-pass state machine that is string-aware (a comment opener inside a quoted literal does not open a comment) so it cannot mistake data for a comment. BOTH multi-line states persist across lines: the block comment AND the backtick template literal — a `/*` inside a multi-line template used to leak block-comment state and silently drop every executable line after it from the mutant pool. Lines with code AND a trailing comment are FALSE — they still hold mutable code. Pure; exported for testing.
 */
export function commentOnlyLines(source: string): boolean[] {
  const lines = String(source ?? '').split('\n');
  const flags: boolean[] = [];
  let inBlock = false;
  // A TEMPLATE LITERAL legally spans lines, so its quote state must persist
  // across them exactly as `inBlock` does. It used to reset every line, which
  // meant a backtick string containing `/*` opened a block comment that was
  // never closed — every executable line after it was flagged comment-only
  // and silently dropped from the mutant pool. Only the backtick survives a
  // line break: an unterminated ' or " is a syntax error, not a state.
  let inTemplate: boolean = false;
  for (const line of lines) {
    const trimmed = line.trim();
    // The verdict is taken at the START of the line: a line that opens a
    // block comment after real code is code, and the block only swallows the
    // lines that FOLLOW it.
    const startedInBlock = inBlock;
    const startedInTemplate = inTemplate;
    let sawCode = false;
    let quote: string = inTemplate ? '`' : '';
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      const next = i + 1 < line.length ? line[i + 1] : '';
      if (inBlock) {
        if (ch === '*' && next === '/') { inBlock = false; i += 2; continue; }
        i += 1;
        continue;
      }
      if (quote) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) quote = '';
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; sawCode = true; i += 1; continue; }
      if (ch === '/' && next === '/') break; // rest of the line is a comment
      if (ch === '/' && next === '*') { inBlock = true; i += 2; continue; }
      if (!/\s/.test(ch)) sawCode = true;
      i += 1;
    }
    // Carry the TEMPLATE state into the next line (and only that one: an
    // unterminated ' or " is a syntax error, not a state).
    inTemplate = quote === '`';
    // A line that CONTINUES a template literal is data inside a code
    // statement, never a comment — its content may legitimately start with
    // `//`, `*` or `/*` without any of that meaning anything.
    const commentOnly = startedInTemplate
      ? false
      : (startedInBlock
        ? !sawCode
        : (trimmed.length === 0 ? false : (trimmed.startsWith('//') || trimmed.startsWith('*') || (trimmed.startsWith('/*') && !sawCode))));
    flags.push(commentOnly);
  }
  return flags;
}

/**
 * Canonical mutants on the changed lines only (one per applicable operator/line). COMMENT-ONLY lines are skipped: an operator swap inside a comment is an equivalent mutant BY CONSTRUCTION (nothing executes it), so it can only ever survive and depress the score with noise no assertion could kill. For the default JS/TS profile, lines that mix code with a trailing comment are still mutated as a whole line and the operator set is unchanged; any other profile matches its own operator table only inside code spans (never inside a string, char literal or trailing comment). When `file` is given each mutant carries it (and the id is namespaced by it) so mutants from several files can be pooled.
 */
export function generateMutants(source: string, changedLines: number[], file?: string, profile: LanguageProfile = JS_PROFILE): Mutant[] {
  if (profile.syntax && profile.operators) return generateProfiledMutants(source, changedLines, file, profile.syntax, profile.operators);
  const ops: Array<{ name: string; class: 'high-signal' | 'equiv-prone'; apply: (s: string) => string | null }> = [
    { name: 'arith:+→-', class: 'high-signal', apply: (s) => { const m = s.replace(/(?<!\+)\+(?![+=])/, '-'); return m !== s ? m : null; } },
    { name: 'arith:-→+', class: 'high-signal', apply: (s) => { const m = s.replace(/(?<![-\w])-(?![-=>])/, '+'); return m !== s ? m : null; } },
    { name: 'eq:===→!==', class: 'high-signal', apply: (s) => { const m = s.replace('===', '!=='); return m !== s ? m : null; } },
    { name: 'eq:!==→===', class: 'high-signal', apply: (s) => { const m = s.replace('!==', '==='); return m !== s ? m : null; } },
    { name: 'logic:&&→||', class: 'high-signal', apply: (s) => { const m = s.replace('&&', '||'); return m !== s ? m : null; } },
    { name: 'logic:||→&&', class: 'high-signal', apply: (s) => { const m = s.replace('||', '&&'); return m !== s ? m : null; } },
    // Relational swaps are EQUIV-PRONE, not high-signal: although < → >= is a
    // logical negation (killable in principle), in practice these survive on
    // CORRECT code far more than value/logic mutations — guards on a never-hit
    // boundary, comparisons on a value the test doesn't drive across the edge.
    // The dogfood that motivated this gate had 40 surviving boundary flips on a
    // verifiably-correct contract; treating them as high-signal would re-park
    // exactly the work this calibration exists to land. (Promoting rel:* to
    // high-signal becomes safe once survivors are coverage-gated — phase 2.)
    { name: 'rel:<→>=', class: 'equiv-prone', apply: (s) => { const m = s.replace(/(?<![<>=])<(?![<=])/, '>='); return m !== s ? m : null; } },
    { name: 'rel:>→<=', class: 'equiv-prone', apply: (s) => { const m = s.replace(/(?<![<>=-])>(?![>=])/, '<='); return m !== s ? m : null; } },
    { name: 'bool:true→false', class: 'high-signal', apply: (s) => { const m = s.replace(/\btrue\b/, 'false'); return m !== s ? m : null; } },
    { name: 'bool:false→true', class: 'high-signal', apply: (s) => { const m = s.replace(/\bfalse\b/, 'true'); return m !== s ? m : null; } },
    { name: 'ret:→undefined', class: 'equiv-prone', apply: (s) => { const m = s.replace(/\breturn\s+[^;]+;/, 'return undefined;'); return m !== s ? m : null; } },
    { name: 'arr:[]→[0]', class: 'equiv-prone', apply: (s) => { const m = s.replace(/(?<![\w\]])\[\](?!\])/, '[0]'); return m !== s ? m : null; } },
  ];
  const lines = source.split('\n');
  const commentOnly = commentOnlyLines(source);
  const mutants: Mutant[] = [];
  // Overlapping diff hunks can hand the same line in twice; without this the
  // pool carries duplicate mutants sharing one id.
  for (const ln of [...new Set(changedLines)]) {
    const idx = ln - 1;
    if (idx < 0 || idx >= lines.length) continue;
    // A comment line has no executable form: every operator swap on it is an
    // equivalent mutant, guaranteed to survive and guaranteed to be noise.
    if (commentOnly[idx]) continue;
    const original = lines[idx];
    for (const op of ops) {
      const mutated = op.apply(original);
      if (mutated == null || mutated === original) continue;
      const base: Mutant = { id: `${op.name}@L${ln}`, operator: op.name, line: ln, before: original, after: mutated, class: op.class };
      mutants.push(file ? { ...base, id: `${file}:${op.name}@L${ln}`, file, origin: 'mechanical' } : base);
    }
  }
  return mutants;
}

const MAX_STATEMENT_LINES = 40;

interface SourceText { readonly code: string; readonly original: string }

/**
 * The lines before `idx` that can belong to its statement, ending in a newline, masked and unmasked.
 */
function statementStart(lines: readonly string[], lexed: readonly LexedLine[], idx: number): SourceText {
  let code = '';
  let original = '';
  for (let n = idx - 1; n >= 0 && idx - n <= MAX_STATEMENT_LINES; n -= 1) {
    const masked = maskToCode(lines[n], lexed[n].code);
    if (/^\s*#/.test(masked) || /[{}][\s\0]*$/.test(masked)) break;
    code = `${masked}\n${code}`;
    original = `${lines[n]}\n${original}`;
  }
  return { code, original };
}

function findMutable(op: OperatorSpec, masked: string, original: string, start: () => SourceText): RegExpExecArray | undefined {
  if (!op.skip) return op.find.exec(masked) ?? undefined;
  let context: SourceText | undefined;
  for (const match of masked.matchAll(new RegExp(op.find.source, 'g'))) {
    context ??= start();
    if (!op.skip(context.code + masked, context.code.length + match.index, context.original + original)) return match;
  }
  return undefined;
}

function generateProfiledMutants(source: string, changedLines: number[], file: string | undefined, syntax: LexerSyntax, operators: readonly OperatorSpec[]): Mutant[] {
  const lines = source.split('\n');
  const lexed = lexSource(source, syntax);
  const mutants: Mutant[] = [];
  for (const ln of [...new Set(changedLines)]) {
    const idx = ln - 1;
    if (idx < 0 || idx >= lines.length) continue;
    const { code, skip } = lexed[idx];
    if (skip || code.length === 0) continue;
    const original = lines[idx];
    const masked = maskToCode(original, code);
    for (const op of operators) {
      const match = findMutable(op, masked, original, () => statementStart(lines, lexed, idx));
      if (!match) continue;
      const mutated = original.slice(0, match.index) + op.replace + original.slice(match.index + match[0].length);
      if (mutated === original) continue;
      const base: Mutant = { id: `${op.name}@L${ln}`, operator: op.name, line: ln, before: original, after: mutated, class: op.class };
      mutants.push(file ? { ...base, id: `${file}:${op.name}@L${ln}`, file, origin: 'mechanical' } : base);
    }
  }
  return mutants;
}

/**
 * Return source with the mutant's single line swapped in.
 */
export function applyMutantToSource(source: string, mutant: Mutant): string {
  const lines = source.split('\n');
  const idx = mutant.line - 1;
  if (idx < 0 || idx >= lines.length) return source;
  lines[idx] = mutant.after;
  return lines.join('\n');
}
