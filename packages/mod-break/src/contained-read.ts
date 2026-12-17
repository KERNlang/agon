import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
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

/** For a file in a folder that a build could write to. Code of the repository ran there, so it can be a link to anything the user can read, a pipe, or far too large. */
export function readMade(path: string, maxBytes: number): Uint8Array {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile()) throw new Error('the build made no usable program');
    if (stat.size > maxBytes) throw new Error('the build made a program that is too large');
    return readFileSync(file);
  } finally { closeSync(file); }
}

export const readContainedText = (root: string, path: string): string | null => readContained(root, path)?.toString('utf8') ?? null;
