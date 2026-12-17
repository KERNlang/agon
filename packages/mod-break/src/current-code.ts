import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { detectSandbox } from '@kernlang/agon-support-worktree';
import type { SandboxHost } from '@kernlang/agon-support-worktree';

import { readSourceTree } from './bundle.js';
import type { SourceTree } from './bundle.js';
import { createWorkspace } from './checkout.js';
import type { Workspace } from './checkout.js';
import type { RunOutcome, Runner } from './execute.js';
import { git, resolveCommit } from './git.js';
import { supportOf, withBuildTools } from './languages.js';
import { DEFAULT_LIMITS } from './project-file.js';
import { passesSteps } from './protocol.js';
import type { HarnessResult } from './protocol.js';
import { readReplay } from './replay.js';
import type { SavedFailure } from './saved-runs.js';
import { isLikelySecret } from './secrets.js';

export interface CurrentResult { readonly state: 'still-fails' | 'fails-differently' | 'passes' | 'unknown'; readonly text: string }

const PROCESS_MS = 60_000;

function usable(run: RunOutcome): HarnessResult {
  if (run.kind === 'no-result') throw new Error(`The rule did not finish: ${run.reason}`);
  if (run.result.blocked.length > 0) throw new Error(`Blocked by the sandbox: ${run.result.blocked.join('; ')}`);
  if (run.result.status === 'error') throw new Error(`The rule no longer fits the code: ${run.result.message}`);
  return run.result;
}

const describe = ({ failure, executed }: HarnessResult): string => `"${failure!.code}" after ${executed.join(', ')}. Expected: ${failure!.expected}. Actual: ${failure!.actual}`;

interface CurrentOptions { readonly signal: AbortSignal; readonly sandboxHost?: SandboxHost }

/** Gives the action a throwaway checkout of HEAD plus local changes, and a sandbox. */
export async function onCurrentCode<T>(repoRoot: string, modules: readonly string[], memoryMb: number, options: CurrentOptions, action: (tree: SourceTree, runner: Runner) => Promise<T>): Promise<T> {
  const available = await detectSandbox(options.sandboxHost);
  if (!available.ok) throw new Error(available.reason);
  const { sandbox } = available;
  let workspace: Workspace | undefined;
  try {
    const { root, checkout } = workspace = createWorkspace(repoRoot);
    const head = resolveCommit(repoRoot, 'HEAD');
    const current = await checkout('current', head, true);
    const untracked = git(repoRoot, ['ls-files', '-z', '--others', '--exclude-standard', '--full-name']).split('\0').filter((path) => path && !isLikelySecret(path));
    const runner = { sandbox, root, memoryMb, processMs: PROCESS_MS, deadline: Date.now() + DEFAULT_LIMITS.minutes * 60_000, signal: options.signal };
    return await withBuildTools(() => action(readSourceTree(repoRoot, current, head, untracked, modules), runner));
  } finally {
    sandbox.close();
    workspace?.cleanup();
  }
}

/** Runs a saved rule on HEAD plus local changes, first with the failing steps and then with random ones. */
export async function runOnCurrentCode({ directory, rule }: SavedFailure, cwd: string, options: CurrentOptions): Promise<CurrentResult> {
  const saved = readReplay(directory);
  const repoRoot = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  const modules = rule.modules.map((module) => module.path);
  const missing = modules.filter((path) => !existsSync(join(repoRoot, path)));
  if (missing.length > 0) throw new Error(`This repository has no ${missing.join(', ')}, so the rule cannot run here`);
  return onCurrentCode(repoRoot, modules, saved.memoryMb, options, async (tree, runner) => {
    const language = supportOf(rule.file);
    const built = await language.build(tree, rule, runner);
    if (!built.ok) throw new Error(`The rule no longer loads: ${built.reason}`);
    const execute = language.prepare(runner, built.program, rule);
    const same = usable(await execute({ seed: saved.seed, runs: 1, path: saved.path, replayPath: saved.replayPath }));
    if (same.status === 'failed') {
      return isDeepStrictEqual(same.failure, saved.failure) && isDeepStrictEqual(same.executed, saved.steps)
        ? { state: 'still-fails', text: `Today's code still fails: ${describe(same)}` }
        : { state: 'fails-differently', text: `Today's code fails in another way: ${describe(same)}` };
    }
    const tookSameSteps = passesSteps(same, saved.steps);
    const random = usable(await execute({ seed: saved.seed, runs: DEFAULT_LIMITS.runs }));
    if (random.status === 'failed') return { state: 'fails-differently', text: `${tookSameSteps ? 'The saved steps pass now' : 'The saved steps can no longer run in this order'}, but other steps break the same rule: ${describe(random)}` };
    if (!tookSameSteps || random.status !== 'passed') return { state: 'unknown', text: 'The saved steps can no longer run in this order, so this does not show whether the bug is fixed' };
    return { state: 'passes', text: `The saved steps pass now, and so do ${random.runs} random runs. This is not proof of no bugs` };
  });
}
