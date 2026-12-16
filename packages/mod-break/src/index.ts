import { validateManifest } from '@kernlang/agon-mod-api';
import manifest from '../agon.mod.json' with { type: 'json' };
import ownership from '../ownership.json' with { type: 'json' };

export const MANIFEST = validateManifest(manifest);
export const SOURCE_OCCURRENCES = Object.freeze(ownership.assignments);

export const IMPLEMENTATION_KIND = 'physical' as const;
export { createMod } from './implementation.js';
export { createMod as default } from './implementation.js';
export { runBreak } from './run-break.js';
export type { BreakDependencies, BreakOptions } from './run-break.js';
export type { EnginePort } from './engines.js';
export { exitCodeOf } from './report.js';
export { formatReport } from './format-report.js';
export type { BreakReport, Comparison, Outcome, RuleReport, RunStatus } from './report.js';
export { replaySavedRun } from './replay.js';
export type { ReplayResult } from './replay.js';
