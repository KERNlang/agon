import { execFileSync } from 'node:child_process';

import { spawnWithTimeout } from '@kernlang/agon-support-engine-runtime';

// Hooks and the file monitor are programs the repository can configure. Nothing from it may run on the host.
const SAFE_CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

export function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...SAFE_CONFIG, ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
}

export function resolveCommit(cwd: string, ref: string): string {
  if (!ref || ref.startsWith('-') || /[\0\r\n]/.test(ref)) throw new Error(`Unsafe Git reference: ${JSON.stringify(ref)}`);
  try { return git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).trim(); }
  catch { throw new Error(`"${ref}" is not a commit in this repository.`); }
}

export function firstParent(cwd: string, commit: string): string | null {
  const [, parent] = git(cwd, ['rev-list', '--parents', '-n', '1', commit]).trim().split(' ');
  return parent ?? null;
}

/** Runs in its own process group, so Ctrl+C in the terminal cannot stop Git halfway through a checkout. */
export async function gitUninterrupted(cwd: string, args: readonly string[]): Promise<void> {
  const result = await spawnWithTimeout({ command: 'git', args: [...SAFE_CONFIG, ...args], cwd, timeout: 300_000 });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim().slice(0, 500)}`);
}

/** Reused helpers call plain `git diff`, which may rewrite the index and start a repository-configured monitor. */
export function withQuietGit<T>(action: () => T): T {
  const overrides: Record<string, string> = {
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'diff.autoRefreshIndex', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false', GIT_OPTIONAL_LOCKS: '0',
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try { return action(); } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
