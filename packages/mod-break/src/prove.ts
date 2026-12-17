import { applyMutantToSource, generateMechanicalMutants, generateStructuralMutants, scanStatements, statementAt, STRUCTURAL_KINDS } from '@kernlang/agon-support-worktree';
import type { MutationCandidate, StatementScan, StructuralKind } from '@kernlang/agon-support-worktree';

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

/** The last line, from 0, of the body of the function whose header starts at `start`. `null` when it has none. */
export function lastLineOf({ code }: StatementScan, start: number): number | null {
  let depth = 0;
  let isExpression = false;
  for (let index = start; index < code.length; index += 1) {
    const text = code[index]!;
    for (let at = 0; at < text.length; at += 1) {
      if ('([{'.includes(text[at]!)) depth += 1;
      else if (')]}'.includes(text[at]!)) {
        depth -= 1;
        if (depth < 0) return null;
        if (depth === 0 && text[at] === '}' && !isExpression) return index;
      } else if (depth === 0 && text.startsWith('=>', at)) isExpression = true;
      else if (depth === 0 && text[at] === ';') return isExpression ? index : null;
    }
  }
  return null;
}

export type FunctionFinder = (source: string, line: number) => readonly [number, number];

/** What planting bugs needs from a language besides its mutants. Both statements fit on one line and end themselves. */
export interface Planting {
  readonly functionAt: FunctionFinder;
  /** Leaves an empty file with the name `REACH_PREFIX` and this line in the working folder. */
  readonly reach: (line: number) => string;
  readonly crash: string;
}

export const REACH_PREFIX = 'agon-at-';

export interface Plant {
  readonly description: string;
  readonly source: string;
  readonly kind: StructuralKind | 'operator';
  readonly changed: boolean;
  /** The line where its statement starts, if known. Other statements can be inserted there. */
  readonly start: number | null;
}

const KIND_ORDER: readonly Plant['kind'][] = ['operator', ...STRUCTURAL_KINDS];

/** One plant of every kind in turn, so that a long condition or one kind does not use up the limit. */
function inTurns(plants: readonly Plant[]): Plant[] {
  const before = new Map<Plant['kind'], number>();
  return plants.map((plant) => {
    const round = before.get(plant.kind) ?? 0;
    before.set(plant.kind, round + 1);
    return { plant, round };
  }).sort((left, right) => left.round - right.round || KIND_ORDER.indexOf(left.plant.kind) - KIND_ORDER.indexOf(right.plant.kind)).map(({ plant }) => plant);
}

/** Bugs in the function that the rule is about, those in changed lines first. */
export function plantsFor(rule: Pick<Rule, 'file' | 'line'>, source: string, changedLines: readonly number[], functionAt: FunctionFinder): Plant[] {
  const [first, last] = functionAt(source, rule.line);
  const lines = Array.from({ length: last - first + 1 }, (_, index) => first + index);
  const changed = new Set(changedLines);
  const scan = scanStatements(source, rule.file);
  const signal = (candidate: MutationCandidate) => candidate.class === 'high-signal' ? 0 : 1;
  const operators = generateMechanicalMutants(source, rule.file, lines).sort((left, right) => signal(left) - signal(right)).map((mutant) => ({ ...mutant, kind: 'operator' as const }));
  const sources = new Set([source]);
  const plants = [...operators, ...generateStructuralMutants(source, lines, rule.file, scan)].flatMap((mutant): Plant[] => {
    const planted = applyMutantToSource(source, mutant);
    if (sources.has(planted)) return [];
    sources.add(planted);
    return [{ description: `${rule.file}:${mutant.line} ${mutant.operator}`, source: planted, kind: mutant.kind, changed: changed.has(mutant.line), start: scan && statementAt(scan, mutant.line) }];
  });
  return [true, false].flatMap((inChange) => inTurns(plants.filter((plant) => plant.changed === inChange)));
}

/** Puts each statement above its line. */
export function insertAt(source: string, statements: ReadonlyMap<number, string>): string {
  return source.split('\n').flatMap((line, index) => {
    const statement = statements.get(index + 1);
    return statement === undefined ? [line] : [/^\s*/.exec(line)![0] + statement, line];
  }).join('\n');
}
