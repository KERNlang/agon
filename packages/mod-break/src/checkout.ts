import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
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
      try { execFileSync('git', ['worktree', 'remove', '--force', '--force', path], { cwd: repoRoot, stdio: 'ignore' }); }
      catch { if (registered(path)) left.push(path); }
    }
    rmSync(root, { recursive: true, force: true });
    if (left.length > 0 || existsSync(root)) console.warn(`[agon] break: could not remove ${[...left, ...existsSync(root) ? [root] : []].join(', ')}`);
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
