import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readContainedText } from '../../packages/mod-break/src/contained-read.js';
import { formatReport } from '../../packages/mod-break/src/format-report.js';
import { mostSevereFirst } from '../../packages/mod-break/src/report.js';
import type { BreakOptions } from '../../packages/mod-break/src/index.js';
import type { RuleReport } from '../../packages/mod-break/src/report.js';
import { BUG_LINE, undoRule } from '../fixtures/break-undo/rules.js';
import { contextFor, createBreakFixture, REAL_REACH, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture, ScriptedEngine } from '../helpers/break-fixture.js';

describe('who and what may call a failure a BUG', () => {
  let fixture: BreakFixture;
  beforeEach(() => {
    fixture = createBreakFixture();
    fixture.useEditor('bug');
  });
  afterEach(() => fixture.cleanup());

  it('file outside the repository shown to an engine, or an unread one counted as tested', async () => {
    const outside = join(fixture.root, 'outside.ts');
    writeFileSync(outside, "import { Editor } from './index.js';\nexport const hidden = () => new Editor(); // OUTSIDE-CANARY\n");
    const folder = join(fixture.repo, 'packages/editor/src');
    for (const name of ['menu.ts', 'index.test.ts']) symlinkSync(outside, join(folder, name));
    fixture.git('add', `${folder}/menu.ts`, `${folder}/index.test.ts`);
    fixture.git('commit', '-q', '-m', 'add links');
    symlinkSync(outside, join(folder, 'changed.ts'));
    fixture.git('add', `${folder}/changed.ts`);
    const engines = scriptEngines({
      maker: { rules: [undoRule(BUG_LINE)] },
      judge: { reach: { ...REAL_REACH, reachFile: 'packages/editor/src/menu.ts', reachLine: 2, reachQuote: 'export const hidden = () => new Editor();' } },
    });

    const report = await runFixture(fixture, engines);

    expect(report).toMatchObject({ rules: [{ outcome: 'THEORETICAL' }], untested: [{ path: 'packages/editor/src/changed.ts', reason: expect.stringContaining('link') }] });
    expect(engines.calls.map((call) => call.kind)).toEqual(expect.arrayContaining(['propose', 'judge']));
    expect(engines.calls.filter((call) => call.prompt.includes('OUTSIDE-CANARY'))).toEqual([]);
    expect(readContainedText(fixture.repo, '../outside.ts')).toBeNull();
    expect(await runFixture(fixture, scriptEngines({ maker: { answer: JSON.stringify({ rules: [], reason: 'only text changed' }) } }))).toMatchObject({ status: 'nothing-to-test', complete: false });
  }, 120_000);

  it('AC-8 flaky, blocked or self-judged failure reported as BUG', async () => {
    const rule = undoRule(BUG_LINE);
    const flaky = undoRule(BUG_LINE, { statement: 'clock', steps: [{ name: 'clock', run: 'fail("clock", 0, Date.now() + process.hrtime()[1]);' }] });
    const hiddenCall = 'try { await fetch("http://127.0.0.1:18080"); } catch {}';
    const blockedRed = undoRule(BUG_LINE, { statement: 'offline', steps: [{ name: 'call', run: `${hiddenCall} fail("offline");` }] });
    const blockedGreen = undoRule(BUG_LINE, { statement: 'online', steps: [{ name: 'call', run: hiddenCall }] });
    const run = async (engines: Record<string, ScriptedEngine>, options: Partial<BreakOptions> = {}) => {
      const scripted = scriptEngines(engines);
      const report = await runFixture(fixture, scripted, options);
      const judged = scripted.calls.filter((call) => call.kind === 'judge');
      return { report, judges: judged.map((call) => call.engine), prompts: judged.map((call) => call.prompt) };
    };

    const unusable = await run({ maker: { rules: [flaky, blockedRed, blockedGreen] }, judge: {} });
    expect(unusable.report.rules.map((result) => [result.outcome, result.reason])).toEqual([
      ['SKIPPED', expect.stringContaining('flaky')],
      ['SKIPPED', expect.stringContaining('blocked by the sandbox: network')],
      ['SKIPPED', expect.stringContaining('blocked by the sandbox: network')],
    ]);
    expect(unusable.judges).toEqual([]);
    expect(unusable.report.exitCode).toBe(3);
    expect(unusable.report.headline).toMatch(/^0 BUG, 0 LIKELY, 0 THEORETICAL, 0 HELD, 0 UNPROVEN, 3 SKIPPED$/);

    const alone = await run({ maker: { rules: [rule] } });
    expect(alone.report).toMatchObject({ exitCode: 3, rules: [{ outcome: 'UNPROVEN', reason: expect.stringContaining('no independent engine') }] });
    expect(alone.judges).toEqual([]);

    const sameIdea = { statement: 'Undo restores the text, from before the last change!', file: 'elsewhere.ts', line: 1 };
    const shared = await run({ first: { rules: [sameIdea] }, maker: { rules: [rule] } });
    expect(shared.report).toMatchObject({ proposers: ['maker'], rules: [{ proposer: 'maker', outcome: 'UNPROVEN' }] });
    expect(shared.judges).toEqual([]);

    const refused = await run({ maker: { rules: [rule] }, judge: { verdict: 'wrong-rule' } });
    expect(refused.report).toMatchObject({ exitCode: 3, rules: [{ outcome: 'SKIPPED', judge: { engine: 'judge', verdict: 'wrong-rule' } }] });
    expect(refused.judges).toEqual(['judge']);

    for (const [reach, problem] of [
      [{ reachKind: null }, 'the judge names no way'],
      [{ ...REAL_REACH, reachFile: 'packages/editor/src/menu.ts' }, 'menu.ts:5, but that file does not exist'],
      [{ ...REAL_REACH, reachQuote: 'editor.insert(process.argv[2])' }, 'that line does not say what the judge quotes'],
      [{ ...REAL_REACH, reachLine: 400 }, 'that line does not say what the judge quotes'],
    ] as const) {
      const unreached = await run({ maker: { rules: [rule] }, judge: { reach } });
      expect(unreached.report).toMatchObject({ exitCode: 3, counts: { BUG: 0, LIKELY: 0, THEORETICAL: 1 }, rules: [{ outcome: 'THEORETICAL', reason: expect.stringContaining(problem) }] });
    }

    for (const [second, outcome] of [[{ reach: { reachKind: null } }, 'THEORETICAL'], [{ assumes: 'x' }, 'LIKELY'], [{ verdict: 'wrong-rule' }, 'UNPROVEN'], [{ hangsAsJudge: true }, 'BUG']] as const) {
      const disputed = await run({ maker: { rules: [rule] }, judge: {}, other: { ...second, delayMs: 100 } }, { minutes: 'hangsAsJudge' in second ? 0.75 : 10 });
      expect(disputed.report.rules.map((result) => result.outcome)).toEqual([outcome]);
    }

    const unobserved = await run({ maker: { rules: [rule] }, judge: { assumes: 'the program accepts --ext' } });
    expect(unobserved.report).toMatchObject({
      exitCode: 3, counts: { BUG: 0, LIKELY: 1 }, rules: [{ outcome: 'LIKELY', reason: 'check this first: the program accepts --ext' }],
    });
    expect(formatReport(unobserved.report)).toMatch(/Likely cause: scripted cause\n  Suggested fix: scripted fix/);
    const undecided = await run({ maker: { rules: [rule] }, judge: { verdict: 'unclear', assumes: 'the program accepts --ext' } });
    expect(undecided.report).toMatchObject({ exitCode: 3, rules: [{ outcome: 'UNPROVEN' }] });
    expect(undecided.prompts[0]).toContain('"neverRan": []');

    const needsRedo = undoRule(BUG_LINE, { steps: [...rule.steps as object[], { name: 'redo', when: 'return false;', run: 'state.editor.undo();' }] });
    const dependent = await run({ maker: { rules: [needsRedo] }, judge: { missingSteps: ['redo'] } });
    expect(dependent.prompts[0]).toMatch(/"neverRan": \[\s*"redo"\s*\]/);
    expect(dependent.report).toMatchObject({ exitCode: 3, rules: [{ outcome: 'UNPROVEN', reason: 'the failure depends on a step that never ran: redo' }] });
    expect(formatReport(dependent.report)).toContain('Steps of the rule that never ran: redo');
    const unchecked = await run({ maker: { rules: [needsRedo] }, judge: { missingSteps: null } });
    expect(unchecked.report).toMatchObject({ rules: [{ outcome: 'UNPROVEN', reason: expect.stringContaining('no judge gave a usable answer') }] });
    const unrelated = await run({ maker: { rules: [needsRedo] }, judge: { missingSteps: ['undo'] } });
    expect(unrelated.report).toMatchObject({ exitCode: 10, rules: [{ outcome: 'BUG' }] });
    const unknownStep = await run({ maker: { rules: [needsRedo] }, judge: { missingSteps: ['redo()'] } });
    expect(unknownStep.report).toMatchObject({ rules: [{ outcome: 'UNPROVEN', reason: expect.stringContaining('no judge gave a usable answer') }] });
    const silent = await run({ maker: { rules: [rule] }, judge: { assumes: null } });
    expect(silent.report).toMatchObject({ exitCode: 3, rules: [{ outcome: 'UNPROVEN', reason: expect.stringContaining('no judge gave a usable answer') }] });
  }, 240_000);

  it('AC-13 good rule lost to a slow engine or left out silently', async () => {
    const held = undoRule(BUG_LINE, { statement: 'the text is a string', steps: [{ name: 'insert', values: 'fc.string()', run: 'state.editor.insert(value); if (typeof state.editor.text !== "string") fail("type");' }] });
    const broken = undoRule(BUG_LINE, { statement: 'a broken rule', setup: 'throw new Error("x");' });
    const repeated = undoRule(BUG_LINE, { statement: 'A broken rule.', setup: 'throw new Error("x");' });
    const bug = undoRule(BUG_LINE);
    const engines = scriptEngines({ slow: { hangs: true }, first: { rules: [held, broken] }, second: { rules: [repeated, bug], delayMs: 200 }, judge: { answer: 'not JSON' } });

    const report = await runFixture(fixture, engines, { rules: 2 });

    expect(engines.calls.filter((call) => call.kind === 'propose').map((call) => call.engine)).toEqual(['slow', 'first', 'second', 'judge']);
    expect(engines.cancelled).toEqual(['slow']);
    expect(report.proposers).toEqual(['first', 'second']);
    expect(report.rules.map((rule) => [rule.proposer, rule.outcome])).toEqual([['second', 'BUG'], ['first', 'UNPROVEN'], ['second', 'SKIPPED']]);
    const text = formatReport(report);
    const places = ['\nBUG  R', 'Other rules:\nUNPROVEN  R', '\nSKIPPED  R2  A broken rule.', 'About this run:'].map((part) => text.indexOf(part));
    expect(places).toEqual([...places].sort((left, right) => left - right));
    expect(places).not.toContain(-1);
    expect(report.notes).toEqual(expect.arrayContaining([
      'slow was stopped: two usable answers had arrived', expect.stringMatching(/^judge gave an unusable answer/),
      'first, dropped a rule that says the same as R2',
    ]));
    expect(report.rules[0]?.judge?.engine).toBe('slow');

    const stuck = scriptEngines({ maker: { rules: [bug] }, stuck: { hangsAsJudge: true }, judge: {} });
    expect(await runFixture(fixture, stuck, { minutes: 0.75 })).toMatchObject({ rules: [{ outcome: 'BUG', judge: { engine: 'judge' } }] });
    expect(stuck.cancelled).toEqual(['stuck']);

    const abort = new AbortController();
    const unheard = scriptEngines({ maker: { rules: [bug] }, deaf: { deafAsJudge: true } });
    const cancelled = await runFixture(fixture, unheard, { engineIds: ['maker', 'deaf', 'maker', 'deaf'] }, {
      context: contextFor(fixture.repo, abort.signal), onProgress: (message) => { if (message.startsWith('Judging')) setTimeout(() => abort.abort(), 100); },
    });
    expect(cancelled).toMatchObject({ exitCode: 130, status: 'cancelled' });
    expect(unheard.calls.map((call) => `${call.engine} ${call.kind}`)).toEqual(['maker propose', 'deaf propose', 'deaf judge']);
    expect(JSON.parse(readFileSync(join(fixture.runDir, 'rules.json'), 'utf8'))).toMatchObject([{ id: 'R1', outcome: 'UNPROVEN', replay: join(fixture.runDir, 'R1') }]);

    const failure = { code: 'c', step: 's', expected: '1', actual: '2' };
    const results = [['SKIPPED'], ['HELD'], ['UNPROVEN'], ['UNPROVEN', failure], ['LIKELY', failure], ['BUG', failure], ['BUG', failure], ['UNPROVEN', undefined, 0]]
      .map(([outcome, found, steps = 9], index) => ({ ...report.rules[0]!, id: `R${index}`, outcome, failure: found, steps }) as RuleReport);
    expect(mostSevereFirst(results).map((rule) => rule.id).join(' ')).toBe('R5 R6 R4 R3 R1 R2 R0 R7');

    const nothing = { answer: JSON.stringify({ rules: [], reason: 'only text changed' }) };
    expect(await runFixture(fixture, scriptEngines({ first: nothing, second: { rules: [bug] }, slow: { hangs: true } })))
      .toMatchObject({ exitCode: 10, rules: [{ outcome: 'BUG' }] });
    expect(await runFixture(fixture, scriptEngines({ first: nothing, second: nothing }))).toMatchObject({ exitCode: 0, status: 'nothing-to-test' });
  }, 240_000);
});
