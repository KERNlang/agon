import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { git } from './git.js';
import { onCurrentCode } from './current-code.js';
import { supportOf } from './languages.js';
import { readReplay } from './replay.js';
import type { RuleFailure } from './protocol.js';
import type { SavedFailure } from './saved-runs.js';

/** `missing` names the packages that the test needs and the project does not declare. */
export interface KeptTest { readonly path: string; readonly missing: readonly string[]; readonly hint?: string }

/** What the failure of a test must contain to show the saved failure. A message can hold paths and quotes that a test runner prints in another way. */
function traceOf({ code, actual }: RuleFailure): string {
  if (code !== 'crash') return `${code}: expected`;
  const [longest = ''] = actual.replace(/^[^:]*: /, '').split(/<box>|[^\w .,()-]+/).sort((left, right) => right.length - left.length);
  return longest.trim() || actual;
}

/** Writes one new file next to the tested source, after it failed in the sandbox like the saved run. It never replaces a file and never touches the index. */
export async function keepAsTest({ directory, runId, rule, outcome }: SavedFailure, cwd: string, signal: AbortSignal): Promise<KeptTest> {
  if (outcome !== 'BUG') throw new Error(`Only a confirmed BUG can be kept as a test, and ${rule.id} is ${outcome}`);
  const repoRoot = realpathSync(git(cwd, ['rev-parse', '--show-toplevel']).trim());
  const source = resolve(repoRoot, rule.file);
  if (!existsSync(source)) throw new Error(`This repository has no ${rule.file}`);
  const folder = realpathSync(dirname(source));
  if (folder !== repoRoot && !folder.startsWith(repoRoot + sep)) throw new Error(`${rule.file} is outside this repository`);
  const language = supportOf(rule.file);
  const saved = readReplay(directory);
  const file = language.testFile(rule, saved, repoRoot, folder, `break-${runId.split('-').slice(2).join('-') || runId.slice('break-'.length)}-${rule.id.toLowerCase()}`);
  const path = join(folder, file.name);
  const target = realpathSync(dirname(path));
  if (target !== dirname(path) || (target !== repoRoot && !target.startsWith(repoRoot + sep))) throw new Error(`The test would be written outside this repository: ${path}`);
  if (existsSync(path)) throw new Error(`${relative(repoRoot, path)} exists already`);
  if (language.tryTestFile) {
    const { failure, output } = await onCurrentCode(repoRoot, rule.modules.map((module) => module.path), saved.memoryMb, { signal }, (tree, runner) => language.tryTestFile!(tree, rule, relative(repoRoot, path), file.source, runner))
      .catch((error: unknown) => { throw new Error(`The test was not written, because it does not run on today's code: ${error instanceof Error ? error.message : String(error)}`); });
    if (!failure.includes(traceOf(saved.failure))) throw new Error(`The test was not written, because it does not show the saved failure "${saved.failure.code}" on today's code. It ended with: ${output.trim().slice(-600)}`);
  }
  writeFileSync(path, file.source, { flag: 'wx' });
  return { path: relative(repoRoot, path), missing: file.missing, ...file.hint ? { hint: file.hint } : {} };
}
