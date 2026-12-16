import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DispatchOptions, DispatchResult, EngineDefinition } from '@kernlang/agon-core';
import { checkCliLockdown, decodeEventStreamOutput, hooksFailed, loadConfig, runHooks, runLockedCli } from '@kernlang/agon-core';

import { applyNonAgenticFraming, recordDispatchHealth, resolveEffort, resolveModel } from './adapter-helpers.js';

const refused = (stderr: string): DispatchResult => ({ exitCode: 1, stdout: '', stderr, durationMs: 0, timedOut: false });

/** For dispatch methods that have no locked form. */
export function refuseLockdown({ engine, lockdown }: DispatchOptions): void {
  if (lockdown) throw new Error(`${engine.id} cannot run locked: only a dispatch for one text answer can`);
}

/** Also honours a configured model of an engine whose definition has no `model` section. */
function modelFor(options: DispatchOptions): string | undefined {
  const { engineModels } = loadConfig(options.cwd) as { engineModels?: Record<string, string> };
  return options.model ?? resolveModel(options.engine, options.cwd) ?? engineModels?.[options.engine.id];
}

function effortArguments(engine: EngineDefinition, cwd: string): string[] {
  const level = resolveEffort(engine, cwd);
  if (!level || !engine.effort) return [];
  return engine.effort.flag ? [engine.effort.flag, level] : engine.effort.configKey ? ['-c', `${engine.effort.configKey}=${level}`] : [];
}

/** One text answer from a CLI that runs in an operating system sandbox. Never falls back to an unlocked run. */
export async function dispatchLocked(options: DispatchOptions, program: string | null): Promise<DispatchResult> {
  const { engine, systemPrompt } = options;
  const { lockdown } = engine;
  const state = await checkCliLockdown(lockdown, program);
  if (!lockdown || !state.ok || program === null) return refused(`${engine.id} cannot run locked: ${state.ok ? 'no lockdown' : state.reason}`);
  if (options.images?.length || options.tools?.length || options.messages?.length) return refused(`${engine.id} cannot run locked with images, tools or earlier messages`);
  const before = runHooks('pre_dispatch', { AGON_ENGINE: engine.id, AGON_MODE: options.mode });
  if (hooksFailed(before)) return refused(`pre_dispatch hook blocked: ${before.find((hook) => !hook.ok)?.stderr ?? 'unknown'}`);

  const text = applyNonAgenticFraming(engine, options.mode, systemPrompt ? `[System Instructions]\n${systemPrompt}\n\n[User Message]\n${options.prompt}` : options.prompt);
  const model = modelFor(options);
  const args = [
    ...lockdown.args.map((arg) => arg.replaceAll('{timeout}', String(Math.ceil(options.timeout)))),
    ...model ? [lockdown.modelFlag, model] : [], ...effortArguments(engine, options.cwd),
  ];
  const stream = lockdown.envelope === 'event-stream';
  const result: DispatchResult = await runLockedCli({
    lockdown, program, args, timeoutMs: options.timeout * 1000, ...options.signal ? { signal: options.signal } : {},
    stdin: stream ? `${JSON.stringify({ event: 'user', message: { role: 'user', content: text } })}\n` : text,
  });
  const answered = stream ? { ...result, stdout: decodeEventStreamOutput(result.stdout) } : result;
  mkdirSync(options.outputDir, { recursive: true });
  writeFileSync(join(options.outputDir, `${engine.id}-output.txt`), answered.stdout);
  if (!options.signal?.aborted) recordDispatchHealth(engine.id, answered);
  runHooks('post_dispatch', { AGON_ENGINE: engine.id, AGON_MODE: options.mode, AGON_EXIT_CODE: String(answered.exitCode) });
  return answered;
}
