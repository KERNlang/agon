import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';

import { readContained } from './contained-read.js';
import { isLikelySecret } from './secrets.js';

const MAX_FILES = 8000;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/** Its vendored sources and flags are needed for a build, the login of a registry in it is not. */
const CARGO_SETTINGS = /(?:^|\/)\.cargo\/config(?:\.toml)?$/;
const CARGO_TOKENS = /((?:^|[\s{,.])(["']?)(?:token|secret-key)\2\s*=\s*)(?:"[^"\n]*"|'[^'\n]*')/gm;

/** Paths below the checkout, with their content in base64. One file of a program, because a program has no folders. */
export type SourceFiles = Readonly<Record<string, string>>;

/** Links are left out, because they can lead out of the checkout. */
export function readSourceFiles(root: string, paths: Iterable<string>, replaced: ReadonlyMap<string, string> = new Map()): SourceFiles {
  const files: Record<string, string> = {};
  let total = 0;
  let count = 0;
  for (const path of paths) {
    if (isLikelySecret(path)) continue;
    const found = replaced.has(path) ? Buffer.from(replaced.get(path)!) : readContained(root, path);
    if (found === null) continue;
    const content = CARGO_SETTINGS.test(path) ? Buffer.from(found.toString('utf8').replace(CARGO_TOKENS, '$1""')) : found;
    total += content.length;
    count += 1;
    if (count > MAX_FILES || total > MAX_TOTAL_BYTES) throw new Error(`the source folder is too large to copy (more than ${MAX_FILES} files or ${MAX_TOTAL_BYTES / 1024 / 1024} MB)`);
    files[path] = content.toString('base64');
  }
  return files;
}

export function writeSourceFiles(folder: string, files: SourceFiles): void {
  mkdirSync(folder, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    if (isAbsolute(path) || normalize(path).split(sep).includes('..')) throw new Error(`the saved program has an unsafe path: ${path}`);
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), Buffer.from(content, 'base64'));
  }
}
