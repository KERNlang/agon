import type { Mutant } from './mutant-generator.js';
import { scanStatements } from './statement-scan.js';
import type { StatementLanguage, StatementScan } from './statement-scan.js';

export const STRUCTURAL_KINDS = ['statement', 'guard', 'return'] as const;
export type StructuralKind = typeof STRUCTURAL_KINDS[number];
export interface StructuralMutant extends Mutant { readonly kind: StructuralKind }

interface Change { readonly name: string; readonly from: number; readonly to: number; readonly text: string }
type Generate = (scan: StatementScan, index: number) => Change[];

const KEYWORD_FIRST = /^(?:if|for|foreach|while|switch|match|return|throw|raise|yield|function|func|fn|def|class|new|delete|del|super|base|using|with|lock|defer|go|assert|import|export|const|let|var|type|loop|unsafe|panic|goto|break|continue|global|nonlocal|pass|else|try|do)\b/;
const NOT_WORTH_IT = /\b(?:log(?:ger|f|ln)?|console|printf?|println|eprintln|debug|trace|warn(?:ing)?|assert\w*|debug_assert\w*|lock|unlock|rlock|runlock|mutex)\b/i;
const PLACE = String.raw`(?:\*\s*)?[A-Za-z_$][\w$]*(?:\s*(?:\??\.|::|!\.)\s*[A-Za-z_$#][\w$]*|\[[^\]]*\])*`;
const ASSIGNMENT = new RegExp(String.raw`^${PLACE}(?:\s*,\s*${PLACE})*\s*(?:(?:\*\*|\/\/|<<|>>|\?\?|\|\||&&|[-+*/%|&^])?=(?![=>])|\+\+|--)`);
const CALL = new RegExp(String.raw`^(?:await\s+)?${PLACE}(?:::<[^()]*>|<[\w\s,.<>\[\]]*>)?\(`);
const NAMES: Readonly<Record<'false' | 'not', (language: StatementLanguage, condition: string) => string>> = {
  false: (language, condition) => language === 'py' ? `(${condition}) and False` : `(${condition}) && false`,
  not: (language, condition) => language === 'py' ? `not (${condition})` : `!(${condition})`,
};

/** The column after the bracket that closes the one at `open`, or -1 when it is on another line. */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    if ('([{'.includes(text[at]!)) depth += 1;
    else if (')]}'.includes(text[at]!) && (depth -= 1) === 0) return at + 1;
  }
  return -1;
}

const isBalanced = (text: string): boolean => {
  let depth = 0;
  for (const char of text) {
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char) && (depth -= 1) < 0) return false;
  }
  return depth === 0;
};

/** The columns of a statement that starts and ends on this line, without its semicolon. */
function wholeStatement({ language, code, starts }: StatementScan, index: number): readonly [number, number] | null {
  const text = code[index]!;
  if (!starts[index] || !isBalanced(text)) return null;
  const end = text.trimEnd().length;
  const semicolon = text[end - 1] === ';';
  if (!semicolon && (language === 'rs' || language === 'cs')) return null;
  const next = code.slice(index + 1).find((line) => line.trim()) ?? '';
  if (!semicolon && language !== 'py' && (/[=([,.?:+\-*/%&|<>!]\s*$/.test(text) && !/(?:\+\+|--)\s*$/.test(text) || (language !== 'go' && /^\s*[.?:+*/&|,([]/.test(next)))) return null;
  if (language === 'py' && /[\\:]\s*$/.test(text)) return null;
  const from = text.length - text.trimStart().length;
  const to = semicolon ? end - 1 : end;
  return text.slice(from, to).includes(';') ? null : [from, to];
}

const statements: Generate = (scan, index) => {
  const whole = wholeStatement(scan, index);
  if (!whole) return [];
  const text = scan.code[index]!.slice(...whole);
  if (KEYWORD_FIRST.test(text) || NOT_WORTH_IT.test(text.split(/[(=]/)[0]!)) return [];
  const assigns = ASSIGNMENT.test(text);
  if (!assigns && !(CALL.test(text) && /\)(?:\?|\.await\??)?$/.test(text))) return [];
  const empty = { py: 'pass', js: ';', cs: ';', rs: '', go: '' }[scan.language];
  return [{ name: assigns ? 'assignment removed' : 'call removed', from: whole[0], to: scan.code[index]!.trimEnd().length, text: empty }];
};

/** The columns of the condition of an `if` on this line. */
function conditionOf({ language, code }: StatementScan, index: number): readonly [number, number] | null {
  const text = code[index]!;
  const found = /^\s*(?:\}\s*)?(?:else\s+)?(?:el)?if\b\s*/.exec(text);
  if (!found) return null;
  let from = found[0].length;
  let to: number;
  if (language === 'js' || language === 'cs') {
    to = closing(text, from) - 1;
    if (text[from] !== '(' || to < 0) return null;
    from += 1;
  } else {
    to = text.search(language === 'py' ? /:[^:=\]})]*$/ : /\s*\{[^{}]*\}?\s*$/);
    if (to <= from) return null;
    if (language === 'go') from = Math.max(from, text.lastIndexOf(';', to) + 1);
    if (/^\s*let\b|&&\s*let\b/.test(text.slice(from, to))) return null;
  }
  from += text.slice(from, to).length - text.slice(from, to).trimStart().length;
  return to > from && isBalanced(text.slice(from, to)) ? [from, to] : null;
}

const guards: Generate = (scan, index) => {
  const found = conditionOf(scan, index);
  if (!found) return [];
  const condition = scan.lines[index]!.slice(...found);
  return (['false', 'not'] as const).map((name) => ({ name: name === 'not' ? 'condition negated' : 'condition never true', from: found[0], to: found[1], text: NAMES[name](scan.language, condition) }));
};

/** The header of the function around a line, from its keyword or name to its opening brace. */
function headerAbove({ code }: StatementScan, index: number, start: RegExp): string {
  for (let line = index, header = ''; line >= 0 && index - line < 200; line -= 1) {
    const text = code[line]!;
    header = `${text}\n${header}`;
    if (start.test(text)) return header;
  }
  return '';
}

function splitTop(text: string): Array<readonly [number, number]> {
  const parts: Array<readonly [number, number]> = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at <= text.length; at += 1) {
    const char = text[at];
    if (char !== undefined && '([{'.includes(char)) depth += 1;
    else if (char !== undefined && ')]}'.includes(char)) depth -= 1;
    if (at === text.length || (char === ',' && depth === 0)) {
      const part = text.slice(from, at);
      if (part.trim()) parts.push([from + part.length - part.trimStart().length, from + part.trimEnd().length]);
      from = at + 1;
    }
  }
  return parts;
}

/** The zero values of the results of the Go function around a line. Named results get none, because `return` alone says what the function did so far. */
function goDefaults(scan: StatementScan, index: number): string | null {
  const header = headerAbove(scan, index, /\bfunc\b/);
  const at = header.lastIndexOf('func');
  let open = header.indexOf('(', at);
  let after = closing(header, open);
  if (at < 0 || open < 0 || after < 0) return null;
  if (/^func\s*\(/.test(header.slice(at)) && /^\s*\w+(?:\[[^\]]*\])?\s*\(/.test(header.slice(after))) {
    open = header.indexOf('(', after);
    after = closing(header, open);
    if (after < 0) return null;
  }
  const results = header.slice(after).split(/\{\s*(?:\n|$)/)[0]!.trim();
  if (!results) return '';
  const types = results.startsWith('(') ? splitTop(results.slice(1, -1)).map((part) => results.slice(1, -1).slice(...part)) : [results];
  if (types.some((type) => /^\w+\s+\S/.test(type) && !/^(?:chan|map|func|struct|interface)\b/.test(type))) return '';
  return types.map((type) => `*new(${type})`).join(', ');
}

function defaultReturn(scan: StatementScan, index: number): string | null {
  switch (scan.language) {
    case 'js': return 'return undefined;';
    case 'py': return 'return None';
    case 'rs': return 'return Default::default();';
    case 'go': { const values = goDefaults(scan, index); return values === null ? null : `return ${values}`.trimEnd(); }
    case 'cs': {
      const header = headerAbove(scan, index, /^\s*(?:(?:public|private|protected|internal|static|async|override|virtual|sealed|new|partial)\s+)+[^=;]*\(|^\s*(?:(?:private|protected|internal)\s+)*(?:set|init|add|remove|get)\b/).split(/\{|=>|;/)[0]!;
      return /\bvoid\b|\basync\s+(?:\w+\.)*(?:Value)?Task\s+\w|^\s*(?:\w+\s+)*(?:set|init|add|remove)\s*$|^\s*(?:(?:public|private|protected|internal|static)\s+)+\w+\s*\(/.test(header) ? 'return;' : 'return default;';
    }
  }
}

const OPENS_FUNCTION: Readonly<Record<StatementLanguage, RegExp>> = {
  js: /\bfunction\b.*\{\s*$|=>\s*\{\s*$|^(?!\s*(?:\}\s*)?(?:if|for|while|switch|catch|else|do|try|with)\b).*\).*\{\s*$/, py: /^\s*(?:async\s+)?def\b|^\s*\)\s*(?:->.*)?:\s*$/, go: /\bfunc\b.*\{\s*$/, rs: /\bfn\b.*\{\s*$|^\s*\)\s*(?:->.*)?\{\s*$/, cs: /^(?!\s*(?:if|else|for|foreach|while|switch|catch|using|lock|fixed)\b)\s*[\w[].*\)\s*\{?\s*$/,
};

const returns: Generate = (scan, index) => {
  const text = scan.code[index]!;
  const changes: Change[] = [];
  const value = defaultReturn(scan, index);
  if (value === null) return [];
  const whole = wholeStatement(scan, index);
  if (whole && /^return\b\s*[^\s;]/.test(text.slice(...whole)) && value !== 'return;' && value !== 'return') {
    changes.push({ name: 'default returned', from: whole[0], to: text.trimEnd().length, text: value });
  }
  let above = index - 1;
  while (above >= 0 && (!scan.code[above]!.trim() || /^\s*\{\s*$/.test(scan.code[above]!))) above -= 1;
  if (scan.starts[index] && above >= 0 && OPENS_FUNCTION[scan.language].test(scan.code[above]!) && !/^\s*return\b/.test(text)) {
    const at = text.length - text.trimStart().length;
    changes.push({ name: 'early return', from: at, to: at, text: `${value}\n${text.slice(0, at)}` });
  }
  return changes;
};

const GENERATORS: Readonly<Record<StructuralKind, Generate>> = { statement: statements, guard: guards, return: returns };

/**
 * Larger mistakes than the operators of `generateMutants`: work that is left out, a wrong condition, a value that is never computed. They are no
 * part of the mutation score, so they have a generator of their own. Each replaces one line, and nothing says that it compiles.
 */
export function generateStructuralMutants(source: string, lines: readonly number[], file: string, scan: StatementScan | null = scanStatements(source, file)): StructuralMutant[] {
  if (!scan) return [];
  const original = source.split('\n');
  return STRUCTURAL_KINDS.flatMap((kind) => [...new Set(lines)].flatMap((line): StructuralMutant[] => {
    const before = original[line - 1];
    if (before === undefined || !scan.code[line - 1]!.trim()) return [];
    return GENERATORS[kind](scan, line - 1).map(({ name, from, to, text }) => ({
      id: `${file}:${name}@L${line}`, operator: name, line, before, after: before.slice(0, from) + text + before.slice(to), class: 'high-signal', file, origin: 'mechanical', kind,
    }));
  }));
}
