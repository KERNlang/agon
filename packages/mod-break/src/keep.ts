import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { git } from './git.js';
import { supportOf } from './languages.js';
import { readReplay } from './replay.js';
import type { SavedFailure } from './saved-runs.js';

/** `missing` names the packages that the test needs and the project does not declare. */
export interface KeptTest { readonly path: string; readonly missing: readonly string[]; readonly hint?: string }

/** Writes one new file next to the tested source. It never replaces a file and never touches the index. */
export function keepAsTest({ directory, runId, rule, outcome }: SavedFailure, cwd: string): KeptTest {
  if (outcome !== 'BUG') throw new Error(`Only a confirmed BUG can be kept as a test, and ${rule.id} is ${outcome}`);
  const repoRoot = realpathSync(git(cwd, ['rev-parse', '--show-toplevel']).trim());
  const source = resolve(repoRoot, rule.file);
  if (!existsSync(source)) throw new Error(`This repository has no ${rule.file}`);
  const folder = realpathSync(dirname(source));
  if (folder !== repoRoot && !folder.startsWith(repoRoot + sep)) throw new Error(`${rule.file} is outside this repository`);
  const file = supportOf(rule.file).testFile(rule, readReplay(directory), repoRoot, folder, `break-${runId.split('-')[2] ?? 'run'}-${rule.id.toLowerCase()}`);
  const path = join(folder, file.name);
  writeFileSync(path, file.source, { flag: 'wx' });
  return { path: relative(repoRoot, path), missing: file.missing, ...file.hint ? { hint: file.hint } : {} };
}
