import type { LexerSyntax, QuoteSpec } from './mutation-lexer.js';
import { lexSource } from './mutation-lexer.js';
import { JS_PROFILE, profileFor } from './mutation-languages.js';

export type StatementLanguage = 'js' | 'py' | 'go' | 'rs' | 'cs';

interface Shape {
  /** The text before a `{` that opens a list of statements. */
  readonly block: RegExp;
  /** Wins over `block`. */
  readonly noBlock: RegExp;
  /** A line end finishes a statement when nothing is open and no operator waits for more. */
  readonly endsAtLine: boolean;
  /** A semicolon after such a text does not finish a statement. */
  readonly clauses?: RegExp;
  readonly neverFirst: RegExp;
}

const quote = (open: string, multiline: boolean): QuoteSpec => ({ open, close: open, escape: true, multiline });
/** `JS_PROFILE` has none, because its operators work on whole lines. */
const JS_SYNTAX: LexerSyntax = { lineComments: ['//'], blockComment: { open: '/*', close: '*/', nested: false }, quotes: [quote('"', false), quote("'", false), quote('`', true)] };

/** Comments and strings come first, so that a slash in them starts no pattern. A pattern stands only where a division cannot. Without its quotes it cannot end a string by mistake. */
const JS_PATTERN = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|(?<=(?:[=(,:!&|?{;[]|\breturn|^)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/gm;
const NEVER_FIRST = /^\s*(?:[}\])?:.,*/&|<>=%;]|-(?!-)|\+(?!\+)|(?:else|catch|finally|case|default|where|elif|except)\b)/;
/** Here a star or an ampersand can start a write through a pointer. */
const NEVER_FIRST_BEFORE_POINTERS = new RegExp(NEVER_FIRST.source.replace('*/&', '/'));

const SHAPES: Readonly<Record<Exclude<StatementLanguage, 'py'>, Shape>> = {
  js: { block: /\)\s*(?::[^;]*[^\s<|&,(=:?])?\s*$|=>\s*$|\b(?:else|try|finally|do)\s*$|\b(?:case\b.*|default\s*):\s*$/, noBlock: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:declare\s+)?(?:class|interface|enum|namespace|type)\b/, endsAtLine: true, neverFirst: NEVER_FIRST },
  go: { block: /\bfunc\b|^\s*(?:\}\s*)?(?:\w+:\s*)?(?:if|else|for|switch|select)\b|:\s*$|^\s*$/, noBlock: /\b(?:struct|interface)\s*$/, endsAtLine: true, clauses: /^\s*(?:\}\s*)?(?:\w+:\s*)?(?:else\s+)?(?:if|for|switch)\b/, neverFirst: NEVER_FIRST_BEFORE_POINTERS },
  rs: { block: /\b(?:fn|if|else|while|for|loop|unsafe|async)\b|=>\s*$|\|[^|]*\|\s*(?:->[^|]*)?$|^\s*$/, noBlock: /\bmatch\b|\bconst\s+fn\b|^(?:\s*#\[[^\n]*\n)*\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:impl|trait|struct|enum|union|mod|extern)\b/, endsAtLine: false, neverFirst: NEVER_FIRST_BEFORE_POINTERS },
  cs: { block: /\)\s*(?:where\b[^;]*)?$|=>\s*$|^\s*(?:else|try|finally|do|checked|unchecked|unsafe|(?:(?:private|protected|internal)\s+)?(?:get|set|init|add|remove))\s*$|\b(?:case\b.*|default\s*):\s*$|^\s*$/, noBlock: /\b(?:class|struct|interface|record|enum|namespace)\s+\w|^(?!\s*(?:if|for|foreach|while|using|lock|catch)\b)[\s\S]*\bnew\b[^()]*(?:\([^{}]*\))?\s*$|\bswitch\s*$/, endsAtLine: false, neverFirst: NEVER_FIRST_BEFORE_POINTERS },
};

const LABEL = /^\s*(?:case\b.*|default\s*):\s*$/;
const CONTINUES = /^[\s})\]]*(?:else|elif|except|catch|finally|case|default)\b/;
const WITHOUT_BRACES = /^\s*(?:\}\s*)?(?:else\s+)?(?:if|for|foreach|while)\b.*\)\s*$|\belse\s*$|\bdo\s*$/;
const WAITS = /[=([,.?:+\-*/%&|<>!~^]\s*$|=>\s*$|\b(?:return|throw|await|typeof|new|in|of|instanceof|extends|case|const|let|var)\s*$/;
const ENDS_ANYWAY = /(?:\+\+|--)\s*$/;

/** Where the statements of a source start. All arrays have one entry per line, from line 1 at index 0. */
export interface StatementScan {
  readonly language: StatementLanguage;
  readonly lines: readonly string[];
  /** Comments are spaces and the characters of literals are NUL, at their old columns. */
  readonly code: readonly string[];
  /** True where another statement could be inserted above the line. */
  readonly starts: readonly boolean[];
  /** Open brackets before the line. */
  readonly depth: readonly number[];
}

export function statementLanguage(file: string): StatementLanguage | null {
  const id = profileFor(file)?.id;
  return id === 'js' || id === 'py' || id === 'go' || id === 'rs' || id === 'cs' ? id : null;
}

function codeLines(lines: readonly string[], source: string, syntax: LexerSyntax): { code: string[]; inString: boolean[] } {
  const openers = [...syntax.lineComments, ...syntax.blockComment ? [syntax.blockComment.open] : []];
  const inString: boolean[] = [];
  let carried = ' ';
  const code = lexSource(source, syntax).map(({ code: spans, inside }, index) => {
    const line = lines[index]!;
    let text = '';
    if (inside) carried = inside === 'string' ? '\0' : ' ';
    const gap = (to: number): void => {
      const hidden = line.slice(text.length, to);
      const opened = hidden.trimStart();
      if (!opened) { text += hidden; return; }
      if (text.length === 0 && inside) { /* what was open goes on */ }
      else if (openers.some((opener) => opened.startsWith(opener))) carried = ' ';
      else carried = '\0';
      text += carried.repeat(hidden.length);
    };
    for (const [from, to] of spans) { gap(from); text += line.slice(from, to); }
    gap(line.length);
    inString.push(inside === 'string');
    return text;
  });
  return { code, inString };
}

function scanPython(code: readonly string[], inString: readonly boolean[]): { starts: boolean[]; depth: number[] } {
  const starts: boolean[] = [];
  const depth: number[] = [];
  let open = 0;
  let before = '';
  code.forEach((text, index) => {
    depth.push(open);
    starts.push(open === 0 && /^\s+\S/.test(text) && !inString[index] && !/\\\s*$/.test(before) && !/^\s*@/.test(before) && !NEVER_FIRST.test(text));
    for (const char of text) { if ('([{'.includes(char)) open += 1; else if (')]}'.includes(char)) open = Math.max(0, open - 1); }
    if (text.trim()) before = text;
  });
  return { starts, depth };
}

function scanBraces(code: readonly string[], inString: readonly boolean[], shape: Shape): { starts: boolean[]; depth: number[] } {
  const starts: boolean[] = [];
  const depth: number[] = [];
  const open: Array<'block' | 'other'> = [];
  let header = '';
  let before = '';
  code.forEach((text, index) => {
    depth.push(open.length);
    const finished = /[{};]\s*$/.test(before) || LABEL.test(before) || (shape.endsAtLine && (!WAITS.test(before) || ENDS_ANYWAY.test(before)) && !WITHOUT_BRACES.test(before));
    starts.push(open.at(-1) === 'block' && text.trim() !== '' && !inString[index] && finished && !shape.neverFirst.test(text));
    for (const char of text) {
      if (char === '{') { open.push(shape.block.test(header) && !shape.noBlock.test(header) ? 'block' : 'other'); header = ''; }
      else if (char === '(' || char === '[') { open.push('other'); header += char; }
      else if (char === ')' || char === ']') { open.pop(); header += char; }
      else if (char === '}') header = open.pop() === 'other' && shape.endsAtLine ? `${header}}` : '';
      else header = char === ';' && !shape.clauses?.test(header) ? '' : header + char;
    }
    if (shape.endsAtLine && text.trim() && !WAITS.test(text) && open.at(-1) !== 'other') header = '';
    else header += '\n';
    if (text.trim()) before = text;
  });
  return { starts, depth };
}

export function scanStatements(source: string, file: string): StatementScan | null {
  const language = statementLanguage(file);
  if (!language) return null;
  const syntax = language === JS_PROFILE.id ? JS_SYNTAX : profileFor(file)!.syntax!;
  const lines = source.split('\n').map((line) => line.replace(/\r$/, ''));
  const readable = language === 'js' ? source.replace(JS_PATTERN, (text) => /^(?:\/[/*]|["'`])/.test(text) ? text : '_'.repeat(text.length)) : source;
  const { code, inString } = codeLines(readable.split('\n').map((line) => line.replace(/\r$/, '')), readable, syntax);
  return { language, lines, code, ...language === 'py' ? scanPython(code, inString) : scanBraces(code, inString, SHAPES[language]) };
}

/** The line where the statement around a line starts. `null` when that is not known, as for the condition of an `else if`. */
export function statementAt({ starts, depth, code }: StatementScan, line: number): number | null {
  const text = code[line - 1] ?? '';
  if (CONTINUES.test(text)) return null;
  let lowest = (depth[line - 1] ?? 0) - /^[\s})\]]*/.exec(text)![0].replace(/\s/g, '').length;
  for (let index = line - 1; index >= 0; index -= 1) {
    lowest = Math.min(lowest, depth[index]!);
    if (starts[index]) return lowest >= depth[index]! ? index + 1 : null;
  }
  return null;
}
