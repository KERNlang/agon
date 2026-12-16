import { applyMutantToSource, generateMechanicalMutants } from '@kernlang/agon-support-worktree';
import type { MutationCandidate } from '@kernlang/agon-support-worktree';

import type { Rule } from './rules.js';

const FUNCTION_START = [
  /\bfunction\b/,
  /^\s*(?:export\s+)?(?:(?:const|let|var|private|public|static|readonly)\s+)*[\w$]+\s*(?::[^=]+)?[=:].*=>/,
  /^\s*(?:(?:public|private|protected|static|async|override|get|set)\s+|[*#])*[\w$]+\s*(?:<[^>]*>)?\(.*\)\s*(?::[^{]+)?\{/,
];
const CONTROL = /^\s*(?:\}\s*)?(?:if|for|while|switch|catch|else|do|try|return|await|throw)\b/;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** Found by indentation, because a wrong guess here only makes a proof harder, never easier. */
export function enclosingFunction(source: string, line: number): readonly [number, number] {
  const lines = source.split('\n');
  let start = line - 1;
  let indent = Number.POSITIVE_INFINITY;
  for (; start >= 0; start -= 1) {
    const text = lines[start]!;
    if (!text.trim() || indentOf(text) >= indent) continue;
    indent = indentOf(text);
    if (FUNCTION_START.some((pattern) => pattern.test(text)) && !CONTROL.test(text)) break;
    if (indent === 0) return [line, line];
  }
  if (start < 0) return [line, line];
  let end = start;
  if (/[{(,]\s*$/.test(lines[start]!)) {
    end = lines.findIndex((text, index) => index > start && text.trim() !== '' && indentOf(text) <= indent && /^\s*[})\]]/.test(text) && !/[{(]\s*$/.test(text));
    if (end < 0) end = lines.length - 1;
  }
  return [start + 1, Math.max(end + 1, line)];
}

export interface PlantedBug { readonly description: string; readonly source: string }

export type FunctionFinder = (source: string, line: number) => readonly [number, number];

export function plantBugs(rule: Rule, source: string, changedLines: readonly number[], limit: number, functionAt: FunctionFinder = enclosingFunction): PlantedBug[] {
  const [first, last] = functionAt(source, rule.line);
  const candidates = generateMechanicalMutants(source, rule.file, changedLines.filter((line) => line >= first && line <= last));
  const signal = (candidate: MutationCandidate) => candidate.class === 'high-signal' ? 0 : 1;
  return candidates.sort((left, right) => signal(left) - signal(right)).slice(0, limit).map((candidate) => ({
    description: `${rule.file}:${candidate.line} ${candidate.operator}`, source: applyMutantToSource(source, candidate),
  }));
}
