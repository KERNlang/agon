import { describeLimits, refusedBy, repositoryEngineLimits } from '@kernlang/agon-support-verification';

export interface EngineChoice {
  readonly cwd: string;
  readonly engineIds: readonly string[];
  /** The user named these engines, so one that is not allowed refuses the run instead of being left out. */
  readonly named: boolean;
  /** Commits whose text is sent besides the working tree. */
  readonly commits?: readonly string[];
}

/** Throws when no engine is left that the repository of `cwd` lets see its code. */
export function allowedEngines({ cwd, engineIds, named, commits }: EngineChoice): { readonly engines: string[]; readonly leftOut: string } {
  const limits = repositoryEngineLimits(cwd, commits);
  const refused = engineIds.filter((id) => refusedBy(limits, id));
  if (named && refused.length > 0) throw new Error(`Refusing to send this code to ${refused.join(', ')}: ${describeLimits(limits)}. Nothing was sent.`);
  const engines = engineIds.filter((id) => !refused.includes(id));
  if (refused.length > 0 && engines.length === 0) throw new Error(`No active engine may see this code: ${describeLimits(limits)}. Nothing was sent.`);
  return { engines, leftOut: refused.length > 0 ? `repository policy: ${describeLimits(limits)}, so these were left out: ${refused.join(', ')}` : '' };
}

/** Throws unless the repository of `cwd` lets this engine see its code. */
export function assertEngineMaySee(cwd: string, engineId: string, commits?: readonly string[]): void {
  allowedEngines({ cwd, engineIds: [engineId], named: true, ...(commits ? { commits } : {}) });
}
