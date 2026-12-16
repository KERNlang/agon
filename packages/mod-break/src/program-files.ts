import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';

import { isLikelySecret } from './secrets.js';

const MAX_FILES = 8000;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Paths below the checkout, with their content in base64. One file of a program, because a program has no folders. */
export type SourceFiles = Readonly<Record<string, string>>;

/** Links are left out, because they can lead out of the checkout. */
export function readSourceFiles(root: string, paths: Iterable<string>, replaced: ReadonlyMap<string, string> = new Map()): SourceFiles {
  const files: Record<string, string> = {};
  let total = 0;
  let count = 0;
  for (const path of paths) {
    if (isLikelySecret(path)) continue;
    let content: Buffer;
    if (replaced.has(path)) content = Buffer.from(replaced.get(path)!);
    else {
      try {
        const stat = lstatSync(join(root, path));
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
        content = readFileSync(join(root, path));
      } catch { continue; }
    }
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
