import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runSandboxed } from '@kernlang/agon-support-worktree';
import type { OsSandbox } from '@kernlang/agon-support-worktree';

import { parseHarnessResult, RESULT_FILE } from './protocol.js';
import type { HarnessParameters, HarnessResult } from './protocol.js';

const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const PROCESS_GRACE_MS = 10_000;

export interface Runner {
  readonly sandbox: OsSandbox;
  readonly root: string;
  readonly memoryMb: number;
  /** Time limit of one process, already including its start. */
  readonly processMs: number;
  readonly deadline: number;
  readonly signal: AbortSignal;
}

export type RunOutcome =
  | { readonly kind: 'result'; readonly result: HarnessResult }
  | { readonly kind: 'no-result'; readonly reason: string; readonly outOfTime: boolean };

export class OutOfTime extends Error {
  constructor() { super('the time limit of the whole run was reached'); }
}

/** The path is under the control of generated code, so it can be a link, a pipe, or far too large. */
function readResult(box: string): HarnessResult {
  const file = openSync(join(box, RESULT_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('the result file is not a regular file');
    if (stat.size > MAX_RESULT_BYTES) throw new Error('the result file is too large');
    const buffer = Buffer.alloc(stat.size);
    return parseHarnessResult(buffer.toString('utf8', 0, readSync(file, buffer, 0, buffer.length, 0)));
  } finally { closeSync(file); }
}

const STOP_REASONS = {
  timeout: 'the process did not finish in time', memory: 'the process used more memory than allowed',
  output: 'the process printed too much', aborted: 'cancelled',
} as const;

let nextBox = 0;

export function writeBundle(runner: Runner, code: string | Uint8Array): string {
  nextBox += 1;
  const path = join(runner.root, `bundle-${nextBox}.mjs`);
  writeFileSync(path, code, { flag: 'wx', mode: 0o600 });
  return path;
}

/** One fresh process with its own empty result folder. */
export async function execute(runner: Runner, script: string, parameters: Omit<HarnessParameters, 'timeLimitMs'>): Promise<RunOutcome> {
  runner.signal.throwIfAborted();
  const remaining = runner.deadline - Date.now();
  if (remaining <= 0) throw new OutOfTime();
  const timeoutMs = Math.min(remaining, runner.processMs);
  nextBox += 1;
  const boxDir = join(runner.root, `box-${nextBox}`);
  mkdirSync(boxDir, { mode: 0o700 });
  const run = await runSandboxed(runner.sandbox, {
    script, boxDir, timeoutMs, memoryMb: runner.memoryMb, signal: runner.signal,
    args: [JSON.stringify({ ...parameters, timeLimitMs: Math.max(500, timeoutMs - Math.min(PROCESS_GRACE_MS, timeoutMs / 2)) } satisfies HarnessParameters)],
  });
  runner.signal.throwIfAborted();
  if (run.stopped) return { kind: 'no-result', reason: STOP_REASONS[run.stopped], outOfTime: run.stopped === 'timeout' };
  try {
    const result = readResult(boxDir);
    if (result.status !== 'started') return { kind: 'result', result };
    return { kind: 'no-result', outOfTime: false, reason: result.blocked.length > 0
      ? `blocked by the sandbox (${result.blocked.join('; ')})` : `the process ended while the rule was running: ${lastLines(run.stderr, run.exitCode)}` };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { kind: 'no-result', outOfTime: false,
      reason: missing ? lastLines(run.stderr, run.exitCode) : `unusable result: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function lastLines(stderr: string, exitCode: number): string {
  const errorLine = stderr.split('\n').find((line) => /^\s*(\w*Error\b|Warning:)/.test(line)) ?? stderr.trim().split('\n').at(-1);
  return errorLine?.trim().slice(0, 500) || `exit code ${exitCode}`;
}
