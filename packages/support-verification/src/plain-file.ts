import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_PLAIN_FILE_BYTES = 64 * 1024;

/** `null` when there is no such file. Never follows a link to another file. */
export function readPlainFile(folder: string, name: string): string | null {
  let file: number;
  try { file = openSync(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new Error(`${name} cannot be read: ${code}`);
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PLAIN_FILE_BYTES) throw new Error(`${name} must be a regular file of at most ${MAX_PLAIN_FILE_BYTES} bytes`);
    const buffer = Buffer.alloc(stat.size);
    return buffer.toString('utf8', 0, readSync(file, buffer, 0, buffer.length, 0));
  } finally { closeSync(file); }
}
