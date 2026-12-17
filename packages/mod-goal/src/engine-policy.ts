import { describeLimits, refusedBy, type EngineLimit } from '@kernlang/agon-support-verification';

export const GOAL_POLICY_REFUSAL = 'Goal refused by the repository settings';

export interface GoalEngineFilter {
  /** Takes the engines that nobody named by hand, and leaves the disallowed ones out. */
  allowed(engineIds: readonly string[]): string[];
  /** Throws when one of the engines that the user named is not allowed. */
  assertNamed(engineIds: readonly string[], label: string): void;
  /** Says who was left out, or nothing when nobody was. */
  leftOut(): string;
}

export function goalEngineFilter(limits: readonly EngineLimit[]): GoalEngineFilter {
  const removed = new Set<string>();
  return {
    allowed(engineIds) {
      for (const id of engineIds) if (refusedBy(limits, id)) removed.add(id);
      return engineIds.filter((id) => !refusedBy(limits, id));
    },
    assertNamed(engineIds, label) {
      const refused = engineIds.filter((id) => refusedBy(limits, id));
      if (refused.length > 0) throw new Error(`${GOAL_POLICY_REFUSAL}: ${label} engine ${refused.join(', ')} may not see this code, because ${describeLimits(limits)}`);
    },
    leftOut: () => removed.size > 0 ? `${[...removed].join(', ')} left out, because ${describeLimits(limits)}` : '',
  };
}
