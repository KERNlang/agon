import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { agonPath } from '@kernlang/agon-support-persistence';

import type { Outcome } from './report.js';
import type { Rule } from './rules.js';

export interface SavedFailure {
  /** Holds the bundle and the replay data. */
  readonly directory: string;
  readonly runId: string;
  readonly rule: Rule;
  readonly outcome: Outcome;
}

export function findFailure(id: string): SavedFailure {
  const match = /^(break-[A-Za-z0-9_-]+)(?:\/(R\d+))?$/.exec(id);
  if (!match) throw new Error(`${JSON.stringify(id)} is not the id of a saved failure. The report shows it as RUN/RULE, for example break-123/R1`);
  const [, runId, wanted] = match as unknown as [string, string, string | undefined];
  const run = agonPath('runs', runId);
  if (!existsSync(join(run, 'rules.json'))) throw new Error(`There is no saved run ${runId}`);
  const saved = readdirSync(run).filter((name) => existsSync(join(run, name, 'replay.json')));
  const ruleId = wanted ?? (saved.length === 1 ? saved[0] : undefined);
  if (!ruleId || !saved.includes(ruleId)) {
    throw new Error(saved.length === 0 ? `${runId} found no failure` : `${wanted ? `${wanted} did not fail` : 'More than one rule failed'} in this run. Choose one of ${saved.map((name) => `${runId}/${name}`).join(', ')}`);
  }
  const rules = JSON.parse(readFileSync(join(run, 'rules.json'), 'utf8')) as Array<Rule & { readonly outcome: Outcome }>;
  const rule = rules.find((entry) => entry.id === ruleId);
  if (!rule) throw new Error(`${runId} has no rule ${ruleId}`);
  return { directory: join(run, ruleId), runId, rule, outcome: rule.outcome };
}
