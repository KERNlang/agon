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

/** Settings under which a diff looks like this code expects it. */
const QUIET_CONFIG = [
  ['diff.autoRefreshIndex', 'false'], ['core.fsmonitor', 'false'], ['color.ui', 'false'], ['color.diff', 'false'],
  ['diff.noprefix', 'false'], ['diff.mnemonicPrefix', 'false'], ['diff.srcPrefix', 'a/'], ['diff.dstPrefix', 'b/'],
] as const;

/** Reused helpers call plain `git diff`, which may rewrite the index, start a configured monitor or use a form that cannot be parsed. */
export function withQuietGit<T>(action: () => T): T {
  const overrides: Record<string, string> = {
    GIT_CONFIG_COUNT: String(QUIET_CONFIG.length), GIT_OPTIONAL_LOCKS: '0',
    ...Object.fromEntries(QUIET_CONFIG.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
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
