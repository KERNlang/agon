import { existsSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { SourceTree } from './bundle.js';
import type { Runner } from './execute.js';
import { readSourceFiles, writeSourceFiles } from './program-files.js';
import type { SourceFiles } from './program-files.js';

/**
 * The sources that a rule, a planted bug and the driver are added to. The build cannot write to them. All builds of a run
 * share one folder, also those of the base version, so that a build tool compiles only what changed.
 */
export interface BuildCopy {
  readonly folder: string;
  readonly target: string;
  /** The files in the folder right now, in base64. */
  readonly current: Map<string, string>;
}

/** No base64, so a file whose write failed is written or removed the next time. */
const UNKNOWN = '?';

const copies = new Map<string, BuildCopy>();
const originals = new WeakMap<SourceTree, SourceFiles>();

export function copyFor(runner: Runner, language: string): BuildCopy {
  for (const path of copies.keys()) if (!existsSync(path)) copies.delete(path);
  const source = join(runner.root, `${language}-source`);
  let copy = copies.get(source);
  if (!copy) {
    const [folder, target] = [source, join(runner.root, `${language}-target`)].map((path) => {
      mkdirSync(path, { mode: 0o700 });
      return realpathSync(path);
    }) as [string, string];
    copies.set(source, copy = { folder, target, current: new Map() });
  }
  return copy;
}

export function filesOf(tree: SourceTree): SourceFiles {
  let files = originals.get(tree);
  if (!files) originals.set(tree, files = readSourceFiles(tree.root, tree.files));
  return files;
}

export const textOf = (files: SourceFiles, path: string): string => Buffer.from(files[path] ?? '', 'base64').toString('utf8');

/** Writes only what differs from the last build, because build tools compare the times of files. */
export function applyFiles(copy: BuildCopy, tree: SourceTree, changed: ReadonlyMap<string, string> = new Map()): void {
  const wanted: SourceFiles = { ...filesOf(tree), ...Object.fromEntries([...changed].map(([path, content]) => [path, Buffer.from(content).toString('base64')])) };
  for (const path of [...copy.current.keys()].filter((known) => !Object.hasOwn(wanted, known))) {
    copy.current.delete(path);
    if (!existsSync(join(copy.folder, path))) continue;
    rmSync(join(copy.folder, path));
    for (let folder = dirname(path); folder !== '.' && readdirSync(join(copy.folder, folder)).length === 0; folder = dirname(folder)) rmdirSync(join(copy.folder, folder));
  }
  for (const [path, content] of Object.entries(wanted)) {
    if (copy.current.get(path) === content) continue;
    copy.current.set(path, UNKNOWN);
    writeSourceFiles(copy.folder, { [path]: content });
    copy.current.set(path, content);
  }
}
