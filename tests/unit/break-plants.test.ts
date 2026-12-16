import { describe, expect, it } from 'vitest';

import type { Execute, LanguageSupport } from '../../packages/mod-break/src/language.js';
import { supportById } from '../../packages/mod-break/src/languages.js';
import { tryPlant } from '../../packages/mod-break/src/planted-proof.js';
import type { ProofBench } from '../../packages/mod-break/src/planted-proof.js';
import { plantsFor } from '../../packages/mod-break/src/prove.js';
import type { HarnessResult } from '../../packages/mod-break/src/protocol.js';
import type { Rule } from '../../packages/mod-break/src/rules.js';
import { generateMechanicalMutants, generateStructuralMutants } from '../../packages/support-worktree/src/index.js';

describe('planted bugs', () => {
  it('bugs planted for a rule change the mutation score', () => {
    const source = 'function save(entry) {\n  if (entry.ready) {\n    store(entry);\n  }\n}\n';
    const lines = [1, 2, 3, 4, 5];
    expect(generateStructuralMutants(source, lines, 'a.js').map(({ line, operator }) => `${line} ${operator}`)).toEqual([
      '3 call removed', '2 condition never true', '2 condition negated', '2 early return',
    ]);
    expect(generateMechanicalMutants(source, 'a.js', lines)).toEqual([]);
  });

  it('only the changed line of a C# function gets planted bugs', () => {
    const source = 'class Stock\n{\n    public async Task Hold(long amount)\n    {\n        Check(amount);\n        Free = Left(amount);\n    }\n}\n';
    const plants = plantsFor({ file: 'a.cs', line: 6 }, source, [6], supportById('cs').planting.functionAt);
    expect(plants.map(({ description }) => description)).toEqual(expect.arrayContaining(['a.cs:6 assignment removed', 'a.cs:5 call removed']));
    expect(plants[0]!.changed).toBe(true);
  });

  it('good rule stays unproven because its failure stopped before the last step', async () => {
    const result = (changes: Partial<HarnessResult>): HarnessResult => ({ status: 'passed', runs: 1, steps: 3, blocked: [], executed: [], ...changes } as HarnessResult);
    const run = (value: HarnessResult): Execute => async () => ({ kind: 'result', result: value, boxDir: '' });
    const failed = run(result({ status: 'failed', steps: 1, executed: ['hold(1)'], failure: { code: 'pieces', step: 'hold' } as HarnessResult['failure'] }));
    const language = { build: async () => ({ ok: true, program: '' }), prepare: () => failed } as unknown as LanguageSupport;
    const subject = { language, rule: { kind: 'no-crash', file: 'a.js', steps: [] } as unknown as Rule, source: '', changedLines: [], execute: run(result({ executed: ['hold(1)', 'hold(2)', 'hold(3)'] })) };
    const plant = { description: '', source: '', kind: 'guard', changed: true, start: null } as const;
    expect(await tryPlant({ seed: 1, runs: 1 } as ProofBench, subject, plant)).toBe('caught');
  });
});
