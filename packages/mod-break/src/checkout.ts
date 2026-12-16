import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hydrateAmbientChanges } from '@kernlang/agon-support-worktree';

import { git, gitUninterrupted, withQuietGit } from './git.js';

/** One temporary folder that holds every checkout, bundle and result box of a run. */
export interface Workspace {
  readonly root: string;
  checkout(name: string, commit: string, includeLocalWork: boolean): Promise<string>;
  cleanup(): void;
}

function unlock(folder: string): void {
  chmodSync(folder, 0o700);
  for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(folder, entry.name));
}

/** Generated code can take away the permissions of its own folders. Returns false when something is left. */
export function removeTree(root: string): boolean {
  try { rmSync(root, { recursive: true, force: true }); }
  catch {
    try {
      unlock(root);
      rmSync(root, { recursive: true, force: true });
    } catch { return false; }
  }
  return true;
}

export function createWorkspace(repoRoot: string): Workspace {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agon-break-')));
  const checkouts: string[] = [];
  let closed = false;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    process.removeListener('exit', cleanup);
    const left: string[] = [];
    for (const path of checkouts) {
      // Forced twice, because an interrupted `worktree add` leaves the entry locked.
      try { git(repoRoot, ['worktree', 'remove', '--force', '--force', path]); }
      catch { if (registered(path)) left.push(path); }
    }
    if (!removeTree(root)) left.push(root);
    if (left.length > 0) console.warn(`[agon] break: could not remove ${left.join(', ')}`);
  };
  const registered = (path: string): boolean => {
    try { return git(repoRoot, ['worktree', 'list', '--porcelain', '-z']).split('\0').includes(`worktree ${path}`); }
    catch { return true; }
  };
  process.once('exit', cleanup);

  return {
    root,
    async checkout(name, commit, includeLocalWork) {
      const path = join(root, name);
      checkouts.push(path);
      await gitUninterrupted(repoRoot, ['worktree', 'add', '--detach', '--quiet', path, commit]);
      if (includeLocalWork) withQuietGit(() => hydrateAmbientChanges(repoRoot, path, []));
      return path;
    },
    cleanup,
  };
}
