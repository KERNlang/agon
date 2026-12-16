import { basename } from 'node:path';

import { isMutationTestFile } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';
import { readContainedText } from './contained-read.js';
import { isLikelySecret } from './secrets.js';

/** How one language names and imports things. */
export interface ImportSyntax {
  readonly file: RegExp;
  readonly importLine: RegExp;
  exportedNames(source: string): string[];
  /** Local names in `source` that stand for a changed module or something from it. */
  importedNames(source: string, modules: ReadonlySet<string>, exported: ReadonlySet<string>): string[];
}

const CONTEXT_LINES = 6;
const MAX_CHARS_PER_FILE = 4000;

const withoutExtension = (path: string): string => basename(path).replace(/\.\w+$/, '');

function exportedNames(source: string): string[] {
  return [...source.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class|enum)\s+([\w$]+)/gm)].map(([, name]) => name!);
}

/** A relative import counts by its file, a package import only for names that a changed module exports. */
function importedNames(source: string, modules: ReadonlySet<string>, exported: ReadonlySet<string>): string[] {
  return [...source.matchAll(/import\s+([^'";]+?)\s+from\s+['"]([^'"]+)['"]/g)].flatMap(([, clause, from]) => {
    const names = clause!.replace(/\btype\b/g, '').match(/[\w$]+(?=\s*(?:[,}]|$))/g) ?? [];
    if (from!.startsWith('.')) return modules.has(withoutExtension(from!)) ? names : [];
    return names.filter((name) => exported.has(name));
  });
}

const JS_SYNTAX: ImportSyntax = { file: /\.[cm]?[jt]sx?$/, importLine: /^\s*(?:import|export)\b.*\bfrom\b/, exportedNames, importedNames };

function excerpt(source: string, names: readonly string[], importLine: RegExp): string {
  const uses = new RegExp(`(?<![\\w$])(?:${names.map((name) => name.replaceAll('$', '\\$')).join('|')})(?![\\w$])`);
  const lines = source.split('\n');
  const used = lines.flatMap((line, index) => uses.test(line) && !importLine.test(line) ? [index] : []);
  return lines.flatMap((line, index) => used.some((at) => Math.abs(at - index) <= CONTEXT_LINES) ? [`${index + 1}\t${line}`] : [])
    .join('\n').slice(0, MAX_CHARS_PER_FILE);
}

/** How unchanged code uses the changed modules, found by its imports and cut to a fixed size. */
export function callersIn(syntax: ImportSyntax, tree: SourceTree, changed: readonly string[], sources: Iterable<string>, maxChars = 16_000): string {
  const exported = new Set([...sources].flatMap(syntax.exportedNames));
  const modules = new Set(changed.map(withoutExtension));
  let text = '';
  for (const file of [...tree.files].sort()) {
    if (!syntax.file.test(file) || isMutationTestFile(file) || isLikelySecret(file) || changed.includes(file)) continue;
    const source = readContainedText(tree.root, file);
    if (source === null) continue;
    const names = syntax.importedNames(source, modules, exported);
    const shown = names.length > 0 ? excerpt(source, names, syntax.importLine) : '';
    if (!shown) continue;
    if (text.length + shown.length > maxChars) return `${text}[more callers exist and are not shown]`;
    text += `// ${file}\n${shown}\n`;
  }
  return text || '(no unchanged file imports these modules)';
}

export const callersOf = (tree: SourceTree, changed: readonly string[], sources: Iterable<string>, maxChars?: number): string =>
  callersIn(JS_SYNTAX, tree, changed, sources, maxChars);
