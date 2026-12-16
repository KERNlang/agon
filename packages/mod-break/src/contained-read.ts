import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

const MAX_FILE_BYTES = 4 * 1024 * 1024;

/**
 * Content of a regular file of the repository under test, or `null`. A path that leaves `root` and a link anywhere below it are refused,
 * because they can lead to a file of the host, and what is read here goes to engines and into saved runs.
 */
export function readContained(root: string, path: string): Buffer | null {
  try {
    const base = realpathSync(root);
    const wanted = join(base, path);
    if (!wanted.startsWith(base + sep) || realpathSync(wanted) !== wanted) return null;
    const stat = statSync(wanted);
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? readFileSync(wanted) : null;
  } catch { return null; }
}

export const readContainedText = (root: string, path: string): string | null => readContained(root, path)?.toString('utf8') ?? null;
