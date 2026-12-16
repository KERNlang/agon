const LITERAL = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/;
const COMMENT = { '//': /\/\/.*|\/\*[\s\S]*?\*\//, '#': /#.*/ } as const;

type CommentStyle = keyof typeof COMMENT;

/** Changes code but leaves the content of its texts and comments alone. Regular expression literals of JavaScript are not recognised. */
export function outsideTexts(code: string, comment: CommentStyle, change: (part: string) => string): string {
  const parts = code.split(new RegExp(`(${LITERAL.source}|${COMMENT[comment].source})`));
  return parts.map((part, index) => index % 2 === 1 ? part : change(part)).join('');
}

/** True for a function body, false for a bare expression that only mentions the word. */
export function hasReturn(code: string, comment: CommentStyle): boolean {
  // A quote inside a regular expression can hide the rest of the line, but not a return that starts a statement.
  let found = /(?:^|[;{}\n])\s*return\b/.test(code);
  outsideTexts(code, comment, (part) => { found ||= /\breturn\b/.test(part); return part; });
  return found;
}
