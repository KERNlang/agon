import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { isTestFile } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const CONTEXT_LINES = 6;
const MAX_CHARS = 16_000;
const MAX_CHARS_PER_FILE = 4000;

const withoutExtension = (path: string): string => basename(path).replace(SOURCE_FILE, '');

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

function excerpt(source: string, names: readonly string[]): string {
  const uses = new RegExp(`(?<![\\w$])(?:${names.map((name) => name.replaceAll('$', '\\$')).join('|')})(?![\\w$])`);
  const lines = source.split('\n');
  const used = lines.flatMap((line, index) => uses.test(line) && !/^\s*(?:import|export)\b.*\bfrom\b/.test(line) ? [index] : []);
  return lines.flatMap((line, index) => used.some((at) => Math.abs(at - index) <= CONTEXT_LINES) ? [`${index + 1}\t${line}`] : [])
    .join('\n').slice(0, MAX_CHARS_PER_FILE);
}

/** How unchanged code uses the changed modules, found by its imports and cut to a fixed size. */
export function callersOf(tree: SourceTree, changed: readonly string[], sources: Iterable<string>): string {
  const exported = new Set([...sources].flatMap(exportedNames));
  const modules = new Set(changed.map(withoutExtension));
  let text = '';
  for (const file of [...tree.files].sort()) {
    if (!SOURCE_FILE.test(file) || isTestFile(file) || changed.includes(file)) continue;
    let source: string;
    try { source = readFileSync(join(tree.root, file), 'utf8'); } catch { continue; }
    const names = importedNames(source, modules, exported);
    const shown = names.length > 0 ? excerpt(source, names) : '';
    if (!shown) continue;
    if (text.length + shown.length > MAX_CHARS) return `${text}[more callers exist and are not shown]`;
    text += `// ${file}\n${shown}\n`;
  }
  return text || '(no unchanged file imports these modules)';
}
