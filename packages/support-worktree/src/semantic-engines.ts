import { describeLimits, guardEngines, refusedBy, repositoryEngineLimits, unknownEngineNames } from '@kernlang/agon-support-verification';

import type { MutationEngineRuntime, MutationInvocationContext } from './mutation-runner.js';

const DEFAULT_PANEL_SIZE = 3;

export interface SemanticEngines { readonly engines: readonly string[]; readonly runtime: MutationEngineRuntime }

/** The engines asked when nobody named any. Undefined when time ran out or the run was cancelled before they were listed. */
export async function discoverPanel(
  runtime: MutationEngineRuntime, context: MutationInvocationContext, deadline: number, allowed: (id: string) => boolean = () => true,
): Promise<readonly string[] | undefined> {
  if (!runtime.listActive) return [];
  const late = new AbortController();
  let stop!: () => void;
  const stopped = new Promise<undefined>((resolve) => { stop = () => { late.abort(); resolve(undefined); }; });
  const timer = Number.isFinite(deadline) ? setTimeout(stop, Math.max(1, deadline - Date.now())) : undefined;
  context.signal.addEventListener('abort', stop, { once: true });
  try {
    if (context.signal.aborted) return undefined;
    const active = await Promise.race([Promise.resolve(runtime.listActive({ ...context, signal: late.signal })), stopped]);
    return active?.filter(allowed).slice(0, DEFAULT_PANEL_SIZE);
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener('abort', stop);
  }
}

/** Who may propose semantic mutants for the code in `repoRoot`. Throws before anything is sent when nobody may. */
export async function semanticEngines(
  repoRoot: string, requested: readonly string[], context: MutationInvocationContext, runtime: MutationEngineRuntime, deadline = Number.POSITIVE_INFINITY,
): Promise<SemanticEngines> {
  const limits = repositoryEngineLimits(repoRoot);
  if (limits.length === 0) return { engines: requested, runtime };
  const refuse = async (reason: string): Promise<never> => {
    const unknown = await unknownEngineNames(limits, [], runtime, context);
    throw new Error(`${reason}: ${describeLimits(limits)}${unknown ? ` (${unknown})` : ''}. Nothing was sent; without --semantic and --lens no engine is needed`);
  };
  const named = requested.length > 0;
  const engines = named
    ? await runtime.resolveRequested?.(requested, context) ?? requested
    : await discoverPanel(runtime, context, deadline, (id) => !refusedBy(limits, id));
  if (!engines) throw new Error('The active engines could not be listed in time. Nothing was sent');
  const refused = engines.filter((id) => refusedBy(limits, id));
  if (refused.length > 0) return refuse(`Refusing to send this code to ${refused.join(', ')}`);
  if (engines.length === 0) return refuse('No active engine may propose mutants for this code');
  return { engines, runtime: guardEngines(runtime, limits) };
}
