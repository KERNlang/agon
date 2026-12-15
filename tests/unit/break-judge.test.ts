import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BUG_LINE, undoRule } from '../fixtures/break-undo/rules.js';
import { createBreakFixture, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture, ScriptedEngine } from '../helpers/break-fixture.js';

describe('who and what may call a failure a BUG', () => {
  let fixture: BreakFixture;
  beforeEach(() => {
    fixture = createBreakFixture();
    fixture.useEditor('bug');
  });
  afterEach(() => fixture.cleanup());

  it('AC-8 flaky, blocked or self-judged failure reported as BUG', async () => {
    const rule = undoRule(BUG_LINE);
    const flaky = undoRule(BUG_LINE, { steps: [{ name: 'clock', run: 'fail("clock", 0, Date.now() + process.hrtime()[1]);' }] });
    const hiddenCall = 'try { await fetch("http://127.0.0.1:18080"); } catch {}';
    const blockedRed = undoRule(BUG_LINE, { steps: [{ name: 'call', run: `${hiddenCall} fail("offline");` }] });
    const blockedGreen = undoRule(BUG_LINE, { steps: [{ name: 'call', run: hiddenCall }] });
    const run = async (engines: Record<string, ScriptedEngine>) => {
      const scripted = scriptEngines(engines);
      const report = await runFixture(fixture, scripted);
      return { report, judges: scripted.calls.filter((call) => call.kind === 'judge').map((call) => call.engine) };
    };

    const unusable = await run({ maker: { rules: [flaky, blockedRed, blockedGreen] }, judge: {} });
    expect(unusable.report.rules.map((result) => [result.outcome, result.reason])).toEqual([
      ['SKIPPED', expect.stringContaining('flaky')],
      ['SKIPPED', expect.stringContaining('blocked by the sandbox: network')],
      ['SKIPPED', expect.stringContaining('blocked by the sandbox: network')],
    ]);
    expect(unusable.judges).toEqual([]);
    expect(unusable.report.exitCode).toBe(3);
    expect(unusable.report.headline).toMatch(/^0 BUG, 0 HELD, 0 UNPROVEN, 3 SKIPPED \(R1 flaky/);

    const alone = await run({ maker: { rules: [rule] } });
    expect(alone.report).toMatchObject({ exitCode: 3, rules: [{ outcome: 'UNPROVEN', reason: expect.stringContaining('no independent engine') }] });
    expect(alone.judges).toEqual([]);

    const sameIdea = { statement: 'Undo restores the text, from before the last change!', file: 'elsewhere.ts', line: 1 };
    const shared = await run({ first: { rules: [sameIdea] }, maker: { rules: [rule] } });
    expect(shared.report).toMatchObject({ proposer: 'maker', rules: [{ outcome: 'UNPROVEN' }] });
    expect(shared.judges).toEqual([]);

    const refused = await run({ maker: { rules: [rule] }, judge: { verdict: 'wrong-rule' } });
    expect(refused.report).toMatchObject({ exitCode: 3, rules: [{ outcome: 'SKIPPED', judge: { engine: 'judge', verdict: 'wrong-rule' } }] });
    expect(refused.judges).toEqual(['judge']);
  }, 120_000);
});
