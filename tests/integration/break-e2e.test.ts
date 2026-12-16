import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatReport, replaySavedRun } from '../../packages/mod-break/src/index.js';
import { BUG_LINE, CORRECT_LINE, CORRECT_UNDO_LINE, EDITOR, undoRule } from '../fixtures/break-undo/rules.js';
import { createBreakFixture, repositoryState, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture } from '../helpers/break-fixture.js';

describe('agon break on the undo fixture', () => {
  let fixture: BreakFixture;
  beforeEach(() => { fixture = createBreakFixture(); });
  afterEach(() => fixture.cleanup());

  it('AC-1 undo bug is missed, not shrunk, or not replayable', async () => {
    fixture.useEditor('bug');
    mkdirSync(join(fixture.repo, 'docs'));
    writeFileSync(join(fixture.repo, 'docs/staged.txt'), 'staged');
    fixture.git('add', 'docs/staged.txt');
    writeFileSync(join(fixture.repo, 'untracked.ts'), 'export const untracked = 1;\n');
    utimesSync(join(fixture.repo, 'package.json'), 1, 1);
    const before = repositoryState(fixture);
    const cannotFail = undoRule(BUG_LINE, { statement: 'the editor exists', setup: 'return { editor: new editor.Editor() };', steps: [{ name: 'clear', run: 'state.editor.clear();' }] });
    const engines = scriptEngines({ maker: { rules: [undoRule(BUG_LINE), cannotFail] }, judge: {} });

    const report = await runFixture(fixture, engines);

    expect(repositoryState(fixture)).toEqual(before);
    const [bug, useless] = report.rules;
    expect(report).toMatchObject({ exitCode: 10, status: 'completed', counts: { BUG: 1, UNPROVEN: 1, HELD: 0, SKIPPED: 0 } });
    expect(formatReport(report).split('\n')[0]).toMatch(/^1 BUG, 0 LIKELY, 0 THEORETICAL, 0 HELD, 1 UNPROVEN, 0 SKIPPED$/);
    expect(JSON.parse(readFileSync(join(fixture.runDir, 'report.json'), 'utf8'))).toEqual(report);
    expect(useless?.outcome).toBe('UNPROVEN');
    expect(bug).toMatchObject({ outcome: 'BUG', comparison: 'new in this change', judge: { engine: 'judge' }, failure: { code: 'undo-text', step: 'undo' } });
    expect(bug?.executed).toHaveLength(3);
    expect(bug?.executed?.map((step) => step.split('(')[0])).toEqual(['insert', 'clear', 'undo']);

    fixture.useEditor('correct');
    const signal = new AbortController().signal;
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const locked = join(fixture.root, 'locked');
    mkdirSync(locked);
    const lock = setInterval(() => {
      if (readdirSync(fixture.tmp).some((name) => name.startsWith('agon-sandbox-'))) process.env.TMPDIR = locked;
      if (readdirSync(locked).length > 0) chmodSync(locked, 0o500);
    }, 5);
    await expect(replaySavedRun(bug!.replay!, { signal })).resolves.toEqual({ steps: bug!.executed, failure: bug!.failure });
    clearInterval(lock);
    process.env.TMPDIR = fixture.tmp;
    chmodSync(locked, 0o700);
    expect(readdirSync(locked)).toEqual([expect.stringContaining('agon-break-replay-')]);
    expect(warned.mock.calls.join()).toContain(join(locked, readdirSync(locked)[0]!));
    warned.mockRestore();
    const saved = join(bug!.replay!, 'replay.json');
    writeFileSync(saved, readFileSync(saved, 'utf8').replace('"clear()"', '"clear( )"'));
    await expect(replaySavedRun(bug!.replay!, { signal })).rejects.toThrow(/does not match the saved run/);

    writeFileSync(saved, readFileSync(saved, 'utf8').replace('"clear( )"', '"clear()"'));
    const script = join(bug!.replay!, 'bundle.mjs');
    const program = readFileSync(script, 'utf8');
    const saveProgram = (source: string, extra: Record<string, string> = {}) => {
      writeFileSync(script, source);
      const replay = JSON.parse(readFileSync(saved, 'utf8')) as object;
      writeFileSync(saved, JSON.stringify({ ...replay, program: { 'bundle.mjs': createHash('sha256').update(source).digest('hex'), ...extra } }));
    };
    const hidden = program.replace('undo() {', 'undo() { try { process.kill(1, 0); } catch {}');
    expect(hidden).not.toBe(program);
    saveProgram(hidden);
    await expect(replaySavedRun(bug!.replay!, { signal })).rejects.toThrow(/blocked by the sandbox/i);
    saveProgram(program, { '../outside': createHash('sha256').digest('hex') });
    await expect(replaySavedRun(bug!.replay!, { signal })).rejects.toThrow(/unsafe name/);

    writeFileSync(join(fixture.repo, 'generated.ts'), `// ${'x'.repeat(600 * 1024)}\n`);
    const refused = await runFixture(fixture, engines);
    expect(refused).toMatchObject({ exitCode: 1, status: 'could-not-run', headline: expect.stringContaining('generated.ts') });
  }, 120_000);

  it('AC-2 HELD claimed without executed steps', async () => {
    fixture.useEditor('correct');
    fixture.commit('rewrite clear');
    const neverRuns = undoRule(CORRECT_LINE, { statement: 'a', steps: [{ name: 'clear', when: 'return false;', run: 'state.editor.clear();' }] });
    const silentCondition = undoRule(CORRECT_LINE, { statement: 'c', steps: [
      { name: 'clear', when: 'state.past.some((text) => { return text; });', run: 'state.editor.clear();' },
      { name: 'undo', when: 'return state.past.length > 0;', run: 'state.editor.undo();' },
    ] });
    const bareConditions = undoRule(CORRECT_LINE, { statement: 'd', steps: undoRule(CORRECT_LINE).steps!.map((step, index) => ({ ...step, when: ['', undefined, 'state.past.length > 0;'][index] })) });
    const tooSlow = undoRule(CORRECT_LINE, {
      statement: 'b', steps: [{ name: 'wait', run: 'await new Promise((resolve) => setTimeout(resolve, 50)); state.editor.clear();' }],
    });
    const engines = scriptEngines({ maker: { rules: [undoRule(CORRECT_LINE), neverRuns, tooSlow] }, second: { rules: [silentCondition, bareConditions] } });

    const report = await runFixture(fixture, engines, { target: 'commit:HEAD', processSeconds: 4, rules: 5 });

    const [held, stepless, slow, silent, bare] = [undoRule(CORRECT_LINE), neverRuns, tooSlow, silentCondition, bareConditions].map(({ statement }) => report.rules.find((rule) => rule.statement === statement)!);
    expect(bare).toMatchObject({ outcome: 'HELD' });
    expect(silent).toMatchObject({ outcome: 'UNPROVEN', steps: 0, reason: 'no step could run in 200 runs: the condition of "clear" returned nothing; the condition of "undo" was never true' });
    expect(held).toMatchObject({ outcome: 'HELD', runs: 200 });
    expect(held!.steps).toBeGreaterThan(200);
    expect(held!.reason).toContain(`200 runs and ${held!.steps} steps`);
    expect(stepless).toMatchObject({ outcome: 'UNPROVEN', steps: 0, reason: 'no step could run in 200 runs: the condition of "clear" was never true' });
    const saved = JSON.parse(readFileSync(join(fixture.runDir, 'rules.json'), 'utf8')) as Array<{ statement: string; outcome: string }>;
    expect(saved).toHaveLength(5);
    expect(saved.find((rule) => rule.statement === 'a')).toMatchObject({ outcome: 'UNPROVEN', steps: neverRuns.steps });
    expect(slow).toMatchObject({ outcome: 'SKIPPED', reason: expect.stringContaining('out of time') });
    expect(report.exitCode).toBe(3);
  }, 120_000);

  it('AC-3 useless rule reported as HELD', async () => {
    fixture.useEditor('correct');
    fixture.commit('rewrite undo');
    const [insert] = undoRule(CORRECT_UNDO_LINE).steps!;
    const neverFails = undoRule(CORRECT_UNDO_LINE, { statement: 'a', steps: [insert!, { name: 'undo', run: 'state.editor.undo();' }] });
    const failsOnAnyCrash = undoRule(CORRECT_UNDO_LINE, {
      statement: 'b', steps: [insert!, { name: 'undo', run: 'try { state.editor.undo(); } catch (error) { fail("text", "", String(error)); }' }],
    });
    const breaksTemplate = undoRule(CORRECT_UNDO_LINE, { statement: 'c', steps: [{ name: 'undo', run: 'fs.chmodSync(path.dirname(tmp), 0o500);' }] });
    const failsOnce = undoRule(CORRECT_UNDO_LINE, { statement: 'd', steps: [{ name: 'undo', run: 'if (globalThis.seen) throw new Error("late"); globalThis.seen = true; fail("once");' }] });

    const [report, odd] = [await runFixture(fixture, scriptEngines({ maker: { rules: [neverFails, failsOnAnyCrash] } }), { target: 'commit:HEAD', rules: 2 }),
      await runFixture(fixture, scriptEngines({ maker: { rules: [breaksTemplate, failsOnce] } }), { target: 'commit:HEAD', rules: 2 })];

    // Two of the six planted bugs do not compile.
    expect(report.rules).toMatchObject([
      { outcome: 'UNPROVEN', reason: 'the rule caught none of 4 planted bugs', planted: { made: 6, compiled: 4, ran: 4 } },
      { outcome: 'UNPROVEN', reason: expect.stringContaining('only because the code crashed') },
    ]);
    expect(odd.rules).toMatchObject([
      { outcome: 'UNPROVEN', failure: { code: 'once' } }, { outcome: 'SKIPPED', reason: expect.stringMatching(/^the rule is wrong: .*EACCES/) },
    ]);
    expect(report.exitCode).toBe(3);

    const source = readFileSync(join(fixture.repo, EDITOR), 'utf8');
    writeFileSync(join(fixture.repo, EDITOR), source.replace('    if (this.text !==', '    if (this.text === "never") process.kill(1, 0);\n    if (this.text !==  '));
    const blockedWhenPlanted = await runFixture(fixture, scriptEngines({ maker: { rules: [undoRule("if (this.text !==   '') this.history.push(this.text);")] } }));
    expect(blockedWhenPlanted.rules[0]).toMatchObject({ outcome: 'HELD' });
  }, 120_000);

  it('AC-11 old build or wrong commit tested', async () => {
    fixture.useEditor('bug');
    const bugCommit = fixture.commit('introduce bug');
    fixture.useEditor('correct');
    const fixCommit = fixture.commit('fix bug');
    writeFileSync(join(fixture.repo, EDITOR), 'throw new Error("the working tree was used");\n');

    const atBug = await runFixture(fixture, scriptEngines({ maker: { rules: [undoRule(BUG_LINE)] }, judge: {} }), { target: `commit:${bugCommit}` });
    const atFix = await runFixture(fixture, scriptEngines({ maker: { rules: [undoRule(CORRECT_LINE)] }, judge: {} }), { target: `commit:${fixCommit}` });

    expect(atBug.rules[0]).toMatchObject({ outcome: 'BUG', failure: { actual: '' } });
    expect(atFix.rules[0]).toMatchObject({ outcome: 'HELD' });
  }, 120_000);
});
