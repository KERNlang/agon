import type { Rule } from './rules.js';

export const HARNESS_IMPORT = 'agon-break:harness';
export const RULE_IMPORT = 'agon-break:rule';
export const MODULE_PREFIX = 'agon-break:module/';

const CONTEXT = '{ state, fail, fc, fs, os, path, tmp }';

function moduleImports(rule: Rule): string {
  return rule.modules.map((module) => `import * as ${module.as} from ${JSON.stringify(MODULE_PREFIX + module.path)};`).join('\n');
}

/** The rule as an object literal. Its functions expect the names in `CONTEXT` and the modules of the rule. */
export function ruleObject(rule: Rule): string {
  const steps = rule.steps.map((step) => `{
  name: ${JSON.stringify(step.name)},
  values: () => (
${step.values}
),
  when: (${CONTEXT}) => {
${step.when}
},
  run: async (${CONTEXT}, value) => {
${step.run}
} }`);
  return `{
kind: ${JSON.stringify(rule.kind)},
setup: async (${CONTEXT}) => {
${rule.setup}
return state;
},
steps: [${steps.join(', ')}],
check: async (${CONTEXT}) => {
${rule.check}
},
teardown: async (${CONTEXT}) => {
${rule.teardown}
} }`;
}

export function ruleSource(rule: Rule): string {
  return `import fc from 'fast-check';
${moduleImports(rule)}
export const rule = ${ruleObject(rule)};
`;
}

export const RULE_ENTRY = `import { runHarness } from '${HARNESS_IMPORT}';
import { rule } from '${RULE_IMPORT}';
await runHarness(rule);
`;

/** Loads only the code under test, to tell a target that does not load from a rule that does not load. */
export function targetEntry(rule: Rule): string {
  return `import { reportLoaded } from '${HARNESS_IMPORT}';
${moduleImports(rule)}
reportLoaded(${rule.modules.map((module) => module.as).join(', ')});
`;
}
