import { isMutationTestFile } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';
import { readContainedText } from './contained-read.js';
import { isLikelySecret } from './secrets.js';

const KINDS = ['documented', 'user-input', 'file-content', 'caller'] as const;

/** The place from which the failing input gets to the code. */
export interface Reach {
  readonly kind: (typeof KINDS)[number];
  readonly file: string;
  readonly line: number;
  readonly how: string;
}

const MIN_QUOTE_CHARS = 8;
const LINE_TOLERANCE = 3;

const squeezed = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Checks a claimed place against the checked-out files, so that an invented one does not count. */
export function checkReach(tree: SourceTree, claim: Readonly<Record<string, unknown>>): Reach | string {
  const { reachKind: kind, reachFile: file, reachLine: line, reachQuote: quote, reachHow: how } = claim;
  if (kind === null) return 'the judge names no way in which this input gets there';
  const known = KINDS.find((candidate) => candidate === kind);
  if (!known || typeof file !== 'string' || typeof line !== 'number' || typeof quote !== 'string' || typeof how !== 'string') return 'the judge names the way in which this input gets there incompletely';
  const place = `${file}:${line}`;
  if (!tree.files.has(file)) return `the judge says that this input comes from ${place}, but that file does not exist`;
  if (isMutationTestFile(file)) return `the judge says that this input comes from ${place}, but that is a test`;
  const wanted = squeezed(quote);
  if (wanted.length < MIN_QUOTE_CHARS) return `the judge does not quote ${place}`;
  const source = isLikelySecret(file) ? null : readContainedText(tree.root, file);
  if (source === null) return `the judge says that this input comes from ${place}, but that file cannot be read inside the repository`;
  const lines = source.split('\n').map(squeezed);
  const found = lines.flatMap((text, index) => text.includes(wanted) && Math.abs(index + 1 - line) <= LINE_TOLERANCE ? [index + 1] : [])
    .sort((left, right) => Math.abs(left - line) - Math.abs(right - line))[0];
  return found === undefined ? `the judge says that this input comes from ${place}, but that line does not say what the judge quotes`
    : { kind: known, file, line: found, how: how.slice(0, 1000) };
}
