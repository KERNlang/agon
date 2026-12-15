import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { detectSandbox } from '@kernlang/agon-support-worktree';
import type { SandboxHost } from '@kernlang/agon-support-worktree';

import { execute, writeBundle } from './execute.js';
import type { HarnessResult, RuleFailure } from './protocol.js';

const BUNDLE_FILE = 'bundle.mjs';
const REPLAY_FILE = 'replay.json';

export interface SavedReplay {
  readonly version: 1;
  readonly bundleSha256: string;
  readonly seed: number;
  readonly path: string;
  readonly replayPath: string;
  readonly steps: readonly string[];
  readonly failure: RuleFailure;
  readonly memoryMb: number;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export function saveReplay(directory: string, code: string, seed: number, failed: HarnessResult, memoryMb: number): void {
  mkdirSync(directory, { recursive: true });
  const saved: SavedReplay = {
    version: 1, bundleSha256: sha256(code), seed, path: failed.path, replayPath: failed.replayPath,
    steps: failed.executed, failure: failed.failure!, memoryMb,
  };
  writeFileSync(join(directory, BUNDLE_FILE), code);
  writeFileSync(join(directory, REPLAY_FILE), `${JSON.stringify(saved, null, 2)}\n`);
}

export interface ReplayResult {
  readonly steps: readonly string[];
  readonly failure: RuleFailure;
}

/** Runs the saved bundle, not today's code. Throws when it no longer does exactly what was saved. */
export async function replaySavedRun(
  directory: string, options: { readonly signal: AbortSignal; readonly sandboxHost?: SandboxHost; readonly timeoutMs?: number },
): Promise<ReplayResult> {
  const saved = JSON.parse(readFileSync(join(directory, REPLAY_FILE), 'utf8')) as SavedReplay;
  const code = readFileSync(join(directory, BUNDLE_FILE), 'utf8');
  if (saved.version !== 1) throw new Error('This replay was saved by another version of agon break.');
  if (sha256(code) !== saved.bundleSha256) throw new Error('The saved bundle was changed after the run, so it cannot be replayed.');
  const available = await detectSandbox(options.sandboxHost);
  if (!available.ok) throw new Error(available.reason);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agon-break-replay-')));
  try {
    const runner = {
      sandbox: available.sandbox, root, memoryMb: saved.memoryMb, processMs: timeoutMs, deadline: Date.now() + timeoutMs, signal: options.signal,
    };
    const run = await execute(runner, writeBundle(runner, code), { seed: saved.seed, runs: 1, path: saved.path, replayPath: saved.replayPath });
    if (run.kind === 'no-result') throw new Error(`The replay did not finish: ${run.reason}`);
    const { result } = run;
    if (result.status !== 'failed' || !isDeepStrictEqual(result.executed, saved.steps)) {
      throw new Error(`The replay does not match the saved run.\nSaved steps: ${saved.steps.join(', ')}\nReplayed:    ${result.executed.join(', ') || `(status ${result.status})`}`);
    }
    if (!isDeepStrictEqual(result.failure, saved.failure)) throw new Error('The replay took the saved steps but failed in another way.');
    return { steps: result.executed, failure: result.failure! };
  } finally {
    available.sandbox.close();
    rmSync(root, { recursive: true, force: true });
  }
}
