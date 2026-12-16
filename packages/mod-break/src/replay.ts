import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { detectSandbox } from '@kernlang/agon-support-worktree';
import type { SandboxHost } from '@kernlang/agon-support-worktree';

import { removeTree } from './checkout.js';
import type { DriverRule } from './driver-run.js';
import type { Program } from './language.js';
import { supportById } from './languages.js';
import type { DriverCall, HarnessResult, RuleFailure } from './protocol.js';

const REPLAY_FILE = 'replay.json';

export interface SavedReplay {
  readonly version: 2;
  /** Id of the language profile that built the program. */
  readonly language: string;
  /** Files of the program in this folder, with their SHA-256. */
  readonly program: Readonly<Record<string, string>>;
  readonly seed: number;
  readonly path: string;
  readonly replayPath: string;
  readonly steps: readonly string[];
  readonly failure: RuleFailure;
  readonly memoryMb: number;
  readonly rule: DriverRule;
  /** Only from drivers: the steps with their values. */
  readonly calls?: readonly DriverCall[];
}

const sha256 = (content: string | Uint8Array): string => createHash('sha256').update(content).digest('hex');

export function saveReplay(directory: string, language: string, program: Program, rule: DriverRule, seed: number, failed: HarnessResult, memoryMb: number): void {
  mkdirSync(directory, { recursive: true });
  const saved: SavedReplay = {
    version: 2, language, program: Object.fromEntries(Object.entries(program).map(([name, content]) => [name, sha256(content)])), seed, path: failed.path, replayPath: failed.replayPath,
    steps: failed.executed, failure: failed.failure!, memoryMb, rule: { kind: rule.kind, steps: rule.steps, ...rule.imports ? { imports: rule.imports } : {} }, ...failed.calls ? { calls: failed.calls } : {},
  };
  for (const [name, content] of Object.entries(program)) writeFileSync(join(directory, name), content);
  writeFileSync(join(directory, REPLAY_FILE), `${JSON.stringify(saved, null, 2)}\n`);
}

export interface ReplayResult {
  readonly steps: readonly string[];
  readonly failure: RuleFailure;
}

export function readReplay(directory: string): SavedReplay {
  const saved = JSON.parse(readFileSync(join(directory, REPLAY_FILE), 'utf8')) as SavedReplay;
  if (saved.version !== 2) throw new Error('This replay was saved by another version of agon break.');
  return saved;
}

function readProgram(directory: string, saved: SavedReplay): Program {
  return Object.fromEntries(Object.entries(saved.program).map(([name, expected]) => {
    if (basename(name) !== name) throw new Error(`The saved program has a file with an unsafe name: ${JSON.stringify(name)}`);
    const content = readFileSync(join(directory, name));
    if (sha256(content) !== expected) throw new Error('The saved program was changed after the run, so it cannot be replayed.');
    return [name, content];
  }));
}

/** Runs the saved program, not today's code. Throws when it no longer does exactly what was saved. */
export async function replaySavedRun(
  directory: string, options: { readonly signal: AbortSignal; readonly sandboxHost?: SandboxHost; readonly timeoutMs?: number },
): Promise<ReplayResult> {
  const saved = readReplay(directory);
  const program = readProgram(directory, saved);
  const language = supportById(saved.language);
  const available = await detectSandbox(options.sandboxHost);
  if (!available.ok) throw new Error(available.reason);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agon-break-replay-')));
  try {
    const runner = {
      sandbox: available.sandbox, root, memoryMb: saved.memoryMb, processMs: timeoutMs, deadline: Date.now() + timeoutMs, signal: options.signal,
    };
    const run = await language.prepare(runner, program, saved.rule)({ seed: saved.seed, runs: 1, path: saved.path, replayPath: saved.replayPath });
    if (run.kind === 'no-result') throw new Error(`The replay did not finish: ${run.reason}`);
    const { result } = run;
    if (result.blocked.length > 0) throw new Error(`The replay was blocked by the sandbox, so it shows nothing: ${result.blocked.join('; ')}`);
    if (result.status !== 'failed' || !isDeepStrictEqual(result.executed, saved.steps)) {
      throw new Error(`The replay does not match the saved run.\nSaved steps: ${saved.steps.join(', ')}\nReplayed:    ${result.executed.join(', ')} (${result.status})`);
    }
    if (!isDeepStrictEqual(result.failure, saved.failure)) throw new Error('The replay took the saved steps but failed in another way.');
    return { steps: result.executed, failure: result.failure! };
  } finally {
    available.sandbox.close();
    if (!removeTree(root)) console.warn(`[agon] break: could not remove ${root}`);
  }
}
