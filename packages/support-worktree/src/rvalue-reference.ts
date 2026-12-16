const TYPE_KEYWORD = /\b(?:auto|void|bool|char|wchar_t|char8_t|char16_t|char32_t|short|int|long|float|double|signed|unsigned|const|volatile)$/;
const EXPRESSION_WORD = /\b(?:return|if|while|for|switch|case|throw|else|do|new|delete|requires|co_return|co_yield|co_await)\b/;
const EXPRESSION_CALL = /^(?:constexpr|noexcept|explicit|decltype|sizeof|alignof|defined|bool|int|and|or|not|[A-Z][A-Z0-9_]+)$/;
const CHECK_CALL = /assert|check|expect|verify|require/i;
const OPERATOR_NAME = /\boperator\s*(?:\(\s*\)|\[\s*\]|[^\w\s()]{1,3})$/;
const ACCESS_LABEL = /\b(?:public|protected|private|signals|slots)\s*$/;

type Place = 'statement' | 'parameter';

/**
 * Index of the first character at or after `from` that is neither whitespace nor a comment. Comments and literals are both NUL in `masked`; only `original` tells them apart.
 */
function skipTrivia(masked: string, original: string, from: number): number {
  let i = from;
  while (i < original.length) {
    if (/\s/.test(original[i])) { i += 1; continue; }
    if (masked[i] !== '\0' || original[i] !== '/') return i;
    const close = original[i + 1] === '*' ? original.indexOf('*/', i + 2) : -1;
    if (close < 0) return original.length;
    i = close + 2;
  }
  return i;
}

function isUneven(code: string, at: number): boolean {
  const blank = (ch: string | undefined): boolean => ch === undefined || ch === '\0' || /\s/.test(ch);
  return blank(code[at - 1]) !== blank(code[at + 2]);
}

function isLambdaIntro(code: string, close: number): boolean {
  const open = code.lastIndexOf('[', close);
  return open >= 0 && !/[\w)\]]$/.test(code.slice(0, open).trimEnd());
}

/**
 * Where a declaration could stand whose type ends at `end`, or undefined when the text before it reads as an expression. Scans back once, from the type out through at most one parameter list to the start of the statement.
 */
function declarationPlace(code: string, end: number): Place | undefined {
  let place: Place = 'statement';
  let segmentEnd = end;
  let depth = 0;
  let angles = 0;
  let onlyBrackets = false;
  let afterComma = false;
  const readsAsType = (from: number): boolean => {
    const text = code.slice(from, segmentEnd).trim();
    return angles === 0 && !EXPRESSION_WORD.test(text) && (place === 'parameter' || /^(?:::|\[\[)?\s*\w/.test(text));
  };
  for (let i = end - 1; i >= 0; i -= 1) {
    const ch = code[i];
    if (ch === ')' || ch === ']') { depth += 1; continue; }
    if (depth > 0) { if (ch === '(' || ch === '[') depth -= 1; continue; }
    if (ch === '{' || ch === '}') return !afterComma && (onlyBrackets || readsAsType(i + 1)) ? place : undefined;
    if (ch === '(') {
      if (place === 'parameter' || (!onlyBrackets && !readsAsType(i + 1))) return undefined;
      const head = code.slice(0, i).trimEnd();
      if (head.endsWith(']') && isLambdaIntro(head, head.length - 1)) return 'parameter';
      const operator = OPERATOR_NAME.exec(head);
      const name = operator ? operator[0] : /\w+$/.exec(head)?.[0];
      if (!name || (!operator && (EXPRESSION_CALL.test(name) || CHECK_CALL.test(name)))) return undefined;
      place = 'parameter';
      segmentEnd = head.length;
      i = head.length - name.length;
      angles = 0;
      onlyBrackets = false;
      afterComma = false;
      continue;
    }
    if (onlyBrackets) continue;
    if (ch === '>' && code[i - 1] !== '-') { angles += 1; continue; }
    if (ch === '<' && angles > 0) { angles -= 1; continue; }
    if (angles > 0 && ch !== ';') continue;
    if (ch === ';' || (ch === ',' && place === 'statement')) {
      if (!readsAsType(i + 1)) return undefined;
      onlyBrackets = true;
      afterComma = ch === ',';
      continue;
    }
    if (ch === ':') {
      if (code[i - 1] === ':') { i -= 1; continue; }
      return ACCESS_LABEL.test(code.slice(Math.max(0, i - 20), i)) && readsAsType(i + 1) ? place : undefined;
    }
    if (ch === '&' && code[i - 1] === '&') {
      if (place === 'statement' || !isUneven(code, i - 1)) return undefined;
      i -= 1;
      continue;
    }
    if (!/[\w\s\0*&~]/.test(ch)) return undefined;
  }
  return !afterComma && (onlyBrackets || readsAsType(0)) ? place : undefined;
}

/**
 * True when the `&&` at `at` in `code` is clearly an rvalue reference or a ref-qualifier. `code` is masked source from the start of the statement to the end of the line, `original` the same text unmasked. When both readings fit it answers false, because a mutant that does not compile is graded invalid while a skipped one is lost; the exception is `f(A&& x)`, whose uneven spacing is taken as a reference.
 */
export function isRvalueReference(code: string, at: number, original: string): boolean {
  const next = skipTrivia(code, original, at + 2);
  const after = code.slice(next);
  if (/^(?:[),>;{]|=(?!=)|->)/.test(after)) return true;
  if (/^\.\.\.\s*[A-Za-z_]/.test(after)) return true;
  const before = code.slice(0, at).trimEnd();
  if (TYPE_KEYWORD.test(before.slice(-12))) return true;
  if (before.endsWith(')')) return /^(?:noexcept|override|final)\b(?!\s*\()/.test(after) && declarationPlace(code, at) === 'statement';
  if (!/[\w>*]$/.test(before) || !isUneven(code, at)) return false;
  const name = /^[A-Za-z_]\w*(?:\s*::\s*~?\w+)*/.exec(after);
  if (!name) return false;
  const place = declarationPlace(code, before.length);
  if (!place) return false;
  const follower = after.slice(name[0].length).replace(/^[\s\0]+/, '');
  if (/^(?:[,);{]|=(?!=)|$)/.test(follower)) return true;
  return place === 'statement' && (follower.startsWith('(') || /\boperator$/.test(name[0]));
}
