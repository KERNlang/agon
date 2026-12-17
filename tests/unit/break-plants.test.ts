import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import type { RunOutcome } from '../../packages/mod-break/src/execute.js';
import type { Execute, LanguageSupport } from '../../packages/mod-break/src/language.js';
import { supportById } from '../../packages/mod-break/src/languages.js';
import { reachedLines, tryPlant } from '../../packages/mod-break/src/planted-proof.js';
import type { ProofBench, Subject } from '../../packages/mod-break/src/planted-proof.js';
import { plantsFor } from '../../packages/mod-break/src/prove.js';
import type { HarnessResult } from '../../packages/mod-break/src/protocol.js';
import type { Rule } from '../../packages/mod-break/src/rules.js';
import { generateMechanicalMutants, generateStructuralMutants, scanStatements, statementAt } from '../../packages/support-worktree/src/index.js';

describe('planted bugs', () => {
  it('bugs planted for a rule count in the mutation score', () => {
    const source = 'function save(entry) {\n  if (entry.ready) {\n    store(entry);\n  }\n}\n';
    const lines = [1, 2, 3, 4, 5];
    expect(generateStructuralMutants(source, lines, 'a.js').map(({ line, operator }) => `${line} ${operator}`)).toEqual([
      '3 call removed', '2 condition never true', '2 condition negated', '2 early return',
    ]);
    expect(generateMechanicalMutants(source, 'a.js', lines)).toEqual([]);
  });

  it('planted bugs stay in the one changed line, or land in another function, which makes a rule look able to fail', () => {
    const source = 'class Stock\n{\n    public async Task Hold(long amount)\n    {\n        Check(amount);\n        Free = Left(amount);\n    }\n}\n';
    const plants = plantsFor({ file: 'a.cs', line: 6 }, source, [6], supportById('cs').planting.functionAt);
    expect(plants.map(({ description }) => description)).toEqual(expect.arrayContaining(['a.cs:6 assignment removed', 'a.cs:5 call removed']));
    expect(plants[0]!.changed).toBe(true);

    const functionAt = (id: string, text: string, line: number): readonly number[] => supportById(id).planting.functionAt(text, line);
    const members = 'class Stock\n{\n    public long Free(long a) =>\n        a * Rate(";");\n    public long Half(long a) => a / 2;\n    public void Hold() { Free(1); }\n    public void Ship()\n    {\n        Free(2);\n    }\n}\n';
    expect([4, 5, 6, 9].map((line) => functionAt('cs', members, line))).toEqual([[3, 4], [5, 5], [6, 6], [7, 10]]);
    const methods = 'trait Stock {\n    fn free(&self) -> [u8; 2];\n    const RATE: i64 = 2;\n    fn hold(&self) -> i64 {\n        self.free()\n    }\n}\n';
    expect([3, 5].map((line) => functionAt('rs', methods, line))).toEqual([[3, 3], [4, 6]]);
  });

  it('bug in code that never ran counts as missed, because its statement is mistaken for another one or for text', () => {
    const starts = (file: string, text: string): Array<number | null> => {
      const scan = scanStatements(text, file)!;
      return text.trimEnd().split('\n').map((_, index) => statementAt(scan, index + 1));
    };
    expect(starts('a.js', 'function f() {\n  if (a) {\n    b();\n  } else if (c) {\n    ++d;\n  }\n}\n')).toEqual([null, 2, 3, null, 5, null, null]);
    expect(starts('a.py', 'def f():\n    if a:\n        b()\n    elif c:\n        d()\n')).toEqual([null, 2, 3, null, 5]);
    expect(starts('a.go', 'func f() {\n\tif err := g(); err != nil {\n\t\t*count += 1\n\t}\n}\n')).toEqual([null, 2, 3, null, null]);
    expect(starts('a.rs', 'fn f() {\n    if a {\n        *b += 1;\n    }\n}\n')).toEqual([null, 2, 3, null, null]);
    expect(starts('a.js', 'function f() {\n  /* in: /tmp */\n  const a = `\n"b";\n/* c */\n`;\n  d();\n}\n')).toEqual([null, null, 3, 3, 3, 3, 7, null]);
    const changes = (file: string, text: string, line: number): string[] => generateStructuralMutants(text, [line], file).map(({ after }) => after.trim());
    expect(changes('a.js', 'function f() {\n  x();\n  returned = 1;\n}\n', 3)).toEqual([';']);
    expect(changes('a.cs', 'class A\n{\n    public A(long b)\n    {\n        c = typeof(void);\n    }\n    public long D()\n    {\n        Run(typeof(void));\n        return 1;\n    }\n}\n', 10)).toEqual(['return default;']);
    expect(changes('a.cs', 'class A\n{\n    public A(long b)\n    {\n        c = b;\n    }\n}\n', 5)).toEqual([';', 'return;\n        c = b;']);
  });

  describe('run of a planted bug', () => {
    const failure = { code: 'pieces', step: 'hold' } as HarnessResult['failure'];
    const result = (changes: Partial<HarnessResult>): RunOutcome =>
      ({ kind: 'result', boxDir: tmpdir(), result: { status: 'passed', runs: 1, steps: 3, blocked: [], executed: [], ...changes } as HarnessResult });
    const failed = result({ status: 'failed', steps: 1, executed: ['hold(1)'], failure });
    const healthy = result({ executed: ['hold(1)', 'hold(2)', 'hold(3)'] });
    const died: RunOutcome = { kind: 'no-result', reason: 'it died', outOfTime: false };
    const bench = { seed: 1, runs: 1 } as ProofBench;
    const plant = { description: '', source: 'planted', kind: 'guard', changed: true, start: 1 } as const;

    /** The runs of the planted bug, one after another, and the run where its statement crashes instead. */
    function subjectWith(kind: Rule['kind'], planted: readonly RunOutcome[], control: RunOutcome): Subject {
      const runs = [...planted];
      const language = {
        build: async (_tree: unknown, _rule: unknown, _runner: unknown, replaced: ReadonlyMap<string, string>) => ({ ok: true, program: replaced.get('a.js') }),
        prepare: (_runner: unknown, program: unknown): Execute => async () => String(program).startsWith('crash') ? control : runs.length > 1 ? runs.shift()! : runs[0]!,
        planting: { crash: 'crash', reach: () => 'reach' },
      } as unknown as LanguageSupport;
      return { language, rule: { kind, file: 'a.js', setup: '', declarations: '', check: '', steps: [] } as unknown as Rule, source: '', changedLines: [], execute: async () => healthy };
    }

    it('good rule stays unproven because its failure comes before the last step', async () => {
      expect(await tryPlant(bench, subjectWith('no-crash', [failed], healthy), plant)).toBe('caught');
    });

    it('run without a usable result counts for or against the rule', async () => {
      const blocked = result({ status: 'failed', steps: 1, executed: ['hold(1)'], failure, blocked: ['net.connect'] });
      const cases: Array<[Rule['kind'], RunOutcome[], RunOutcome]> = [
        ['no-crash', [died], healthy], ['no-crash', [blocked], healthy], ['no-crash', [failed, healthy], healthy], ['no-crash', [failed, died], healthy],
        ['invariant', [failed], died], ['invariant', [failed], blocked],
      ];
      for (const [kind, planted, control] of cases) expect(await tryPlant(bench, subjectWith(kind, planted, control), plant)).toBe('inconclusive');
      expect(await tryPlant(bench, subjectWith('no-crash', [result({ status: 'interrupted' })], healthy), plant)).toBe('not-finished');
      expect(await tryPlant(bench, subjectWith('invariant', [failed], failed), plant)).toBe('crash');
      expect(await tryPlant(bench, subjectWith('invariant', [failed], healthy), plant)).toBe('caught');
      for (const broken of [failed, blocked, died]) expect(await reachedLines(bench, subjectWith('no-crash', [broken], healthy), [1])).toBeNull();
    });
  });
});
