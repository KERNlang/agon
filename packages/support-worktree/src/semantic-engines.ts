import { describeLimits, guardEngines, refusedBy, repositoryEngineLimits, unknownEngineNames } from '@kernlang/agon-support-verification';

import type { MutationEngineRuntime, MutationInvocationContext } from './mutation-runner.js';

const DEFAULT_PANEL_SIZE = 3;

export interface SemanticEngines { readonly engines: readonly string[]; readonly runtime: MutationEngineRuntime }

/** Who may propose semantic mutants for the code in `repoRoot`. Throws before anything is sent when nobody may. */
export async function semanticEngines(
  repoRoot: string, requested: readonly string[], context: MutationInvocationContext, runtime: MutationEngineRuntime,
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
    : (await runtime.listActive?.(context) ?? []).filter((id) => !refusedBy(limits, id)).slice(0, DEFAULT_PANEL_SIZE);
  const refused = engines.filter((id) => refusedBy(limits, id));
  if (refused.length > 0) return refuse(`Refusing to send this code to ${refused.join(', ')}`);
  if (engines.length === 0) return refuse('No active engine may propose mutants for this code');
  return { engines, runtime: guardEngines(runtime, limits) };
}
