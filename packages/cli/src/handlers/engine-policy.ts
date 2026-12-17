import { describeLimits, refusedBy, repositoryEngineLimits } from '@kernlang/agon-support-verification';

/** Throws unless the repository of `cwd` lets this engine see its code. */
export function assertEngineMaySee(cwd: string, engineId: string): void {
  const limit = refusedBy(repositoryEngineLimits(cwd), engineId);
  if (limit) throw new Error(`Refusing to send this code to ${engineId}: ${describeLimits([limit])}. Nothing was sent.`);
}

export function enginesThatMaySee(cwd: string, engineIds: readonly string[]): string[] {
  const limits = repositoryEngineLimits(cwd);
  const allowed = engineIds.filter((id) => !refusedBy(limits, id));
  if (allowed.length === 0 && engineIds.length > 0) throw new Error(`No active engine may review this code: ${describeLimits(limits)}. Nothing was sent.`);
  return allowed;
}
