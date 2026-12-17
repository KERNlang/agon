import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandContribution, CommandResult, Json, ModServices, OutputEvent, Registrar } from '../../packages/mod-api/src/index.js';
import { engineLimits } from '../../packages/mod-break/src/engine-policy.js';
import { createMod } from '../../packages/mod-break/src/implementation.js';
import { readProjectFile, resolveLimits } from '../../packages/mod-break/src/project-file.js';
import { planSince, storeMemory } from '../../packages/mod-break/src/since.js';
import type { NotTested } from '../../packages/mod-break/src/since.js';
import { resolveTarget } from '../../packages/mod-break/src/target.js';
import { detectSandbox, runSandboxed } from '../../packages/support-worktree/src/index.js';
import { BUG_LINE, CORRECT_LINE, EDITOR, undoRule } from '../fixtures/break-undo/rules.js';
import { contextFor, createBreakFixture, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture, ScriptedEngine, ScriptedEngines } from '../helpers/break-fixture.js';

describe('the agon break command', () => {
  let fixture: BreakFixture;
  let previousHome: string | undefined;
  let state: Map<string, Json>;
  /** What the engines of the last command were asked. */
  let calls: ScriptedEngines['calls'];
  let finishedRuns: unknown[];
  beforeEach(() => {
    fixture = createBreakFixture();
    previousHome = process.env.AGON_HOME;
    process.env.AGON_HOME = join(fixture.root, 'agon');
    state = new Map();
    finishedRuns = [];
  });
  afterEach(() => {
    if (previousHome === undefined) delete process.env.AGON_HOME;
    else process.env.AGON_HOME = previousHome;
    fixture.cleanup();
  });

  async function agonBreak(input: Record<string, Json>, engines: Record<string, ScriptedEngine> = {}): Promise<CommandResult> {
    const commands: CommandContribution[] = [];
    const runs = join(process.env.AGON_HOME!, 'runs');
    mkdirSync(runs, { recursive: true });
    const scripted = scriptEngines(engines);
    calls = scripted.calls;
    const services = {
      engines: scripted.port,
      state: { read: (key: string) => state.get(key), write: (key: string, value: Json) => { state.set(key, value); } },
      runs: { start: () => ({ id: 'x', path: mkdtempSync(join(runs, 'break-')), mode: 'break', startedAt: '' }), finish: (_run: unknown, result: unknown) => { finishedRuns.push(result); } },
    } as unknown as ModServices;
    await createMod(services).activate({ command: (surface, command) => { if (surface === 'cli') commands.push(command); return () => {}; } } as Registrar);
    for await (const event of commands[0]!.run(input, contextFor(fixture.repo)) as AsyncIterable<OutputEvent>) if (event.type === 'result') return event.result;
    throw new Error('no result');
  }

  const report = (result: CommandResult) => JSON.parse(result.stdout!) as Record<string, any>;

  it('AC-7 untested commit remembered as tested, or code without a runner counted as a pass', async () => {
    process.env.GIT_COMMITTER_DATE = '2020-01-01T00:00:00Z';
    try { fixture.git('commit', '-q', '--amend', '--no-edit'); } finally { delete process.env.GIT_COMMITTER_DATE; }
    fixture.useEditor('correct');
    const first = fixture.commit('rewrite clear');
    const since = { since: '24h', json: true };
    const good = { maker: { rules: [undoRule(CORRECT_LINE)] } };

    const unusable = report(await agonBreak(since, { maker: { answer: 'not JSON' } }));
    expect(unusable).toMatchObject({ complete: false, memory: { notTested: [] } });
    expect(unusable.memory.testedUpTo).not.toBe(first);

    const tested = report(await agonBreak(since, good));
    expect(tested).toMatchObject({ exitCode: 0, rules: [{ outcome: 'HELD' }], memory: { testedUpTo: first, newerCommits: 0, notTested: [] } });

    writeFileSync(join(fixture.repo, 'Main.java'), 'class Main {}\n');
    const javaCommit = fixture.commit('add a Java program');
    writeFileSync(join(fixture.repo, 'notes.md'), 'text\n');
    const last = fixture.commit('add notes');
    const untested = await agonBreak(since, good);
    expect(untested.exitCode).toBe(3);
    expect(report(untested).memory).toMatchObject({ testedUpTo: last, notTested: [{ commit: javaCommit, reason: 'Main.java: Agon cannot run .java files yet' }] });

    finishedRuns = [];
    expect(await agonBreak({ since: 'soon' })).toMatchObject({ exitCode: 1 });
    expect(finishedRuns).toMatchObject([{ ok: false, summary: expect.stringContaining('soon') }]);
    finishedRuns = Object.freeze([]) as unknown as unknown[];
    expect(await agonBreak({ since: 'soon' }), 'a run record that cannot be written').toMatchObject({ exitCode: 1, stderr: expect.stringContaining('soon') });
    finishedRuns = [];

    writeFileSync(join(fixture.repo, '.gitattributes'), '*.ts -diff\n');
    fixture.commit('hide the next change');
    fixture.useEditor('bug');
    expect(await agonBreak({ target: 'uncommitted' }, good)).toMatchObject({ exitCode: 3, stdout: expect.stringContaining(`${EDITOR}: Git shows its change as binary`) });
    fixture.useEditor('correct');

    const alone = await agonBreak({ target: `commit:${javaCommit}` }, good);
    expect(alone).toMatchObject({ exitCode: 3, stdout: expect.stringMatching(/^NOT TESTED: 1 changed file[\s\S]*Main\.java: Agon cannot run \.java files yet/) });

    expect(await agonBreak({ forget: javaCommit.slice(0, 12) })).toMatchObject({ exitCode: 0 });
    expect(await agonBreak(since, good)).toMatchObject({ exitCode: 0 });
  }, 120_000);

  it('commit in the --since window is lost, repeated or forgotten', async () => {
    const commit = (name: string) => {
      writeFileSync(join(fixture.repo, name), name);
      return fixture.commit(name);
    };
    const plan = (marker: string | null, notTested: NotTested[] = [], refused: readonly string[] = []) => planSince(fixture.repo, 3_600_000, { marker, notTested }, (target) => {
      if (refused.some((id) => target === `commit:${id}` || target.endsWith(`..${id}`))) throw new Error('cannot be read');
      return { testable: true, untested: [] };
    });
    const root = fixture.git('rev-parse', 'HEAD').trim();
    const mine = commit('mine');
    expect(plan(null)).toMatchObject({ target: `commit:${root}`, end: root, newerCommits: 1 });
    expect(plan(root)).toMatchObject({ target: `range:${root}..${mine}`, end: mine });

    fixture.git('checkout', '-q', '-b', 'other', root);
    const theirs = commit('theirs');
    fixture.git('merge', '-q', '--no-ff', '-m', 'merge', 'main');
    const merged = fixture.git('rev-parse', 'HEAD').trim();
    expect(plan(mine)).toMatchObject({ target: `range:${root}..${merged}` });

    const known = { commit: theirs, reason: 'cannot be read' };
    expect(plan('f'.repeat(40), [known], [root, theirs]).notTested.filter((entry) => entry.commit === theirs)).toHaveLength(1);

    const port = { read: async () => state.get('key'), write: async (_key: string, value: Json) => { state.set('key', value); } } as unknown as ModServices['state'];
    state.set('key', { marker: mine, notTested: [] });
    await storeMemory(port, 'key', fixture.repo, { marker: null, notTested: [known] }, { marker: null, notTested: [known] });
    expect(state.get('key')).toEqual({ marker: mine, notTested: [] });
  });

  it('bug in the first of several steps is never compared with the old code, never proven and never seen as fixed', async () => {
    const atOnce = (quote: string) => undoRule(quote, {
      setup: 'state.editor = new editor.Editor();',
      steps: [{ name: 'clear', run: "state.editor.insert('ab'); const before = state.editor.text; state.editor.clear(); state.editor.undo(); if (state.editor.text !== before) fail('undo-text', before, state.editor.text);" }],
    });
    fixture.useEditor('bug');
    const found = report(await agonBreak({ json: true, seed: 7 }, { maker: { rules: [atOnce(BUG_LINE)] }, judge: {} }));
    expect(found.rules).toMatchObject([{ outcome: 'BUG', comparison: 'new in this change', executed: ['clear()'] }]);

    fixture.useEditor('correct');
    expect(await agonBreak({ replay: `${found.runDir.split('/').at(-1)}/R1`, current: true })).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('The saved steps pass now') });
    const fixed = report(await agonBreak({ json: true, seed: 7 }, { maker: { rules: [atOnce(CORRECT_LINE)] } }));
    expect(fixed.rules).toMatchObject([{ outcome: 'HELD' }]);
  }, 120_000);

  it('kept test or fix check that says nothing about the bug', async () => {
    writeFileSync(join(fixture.repo, EDITOR), `${readFileSync(join(fixture.repo, EDITOR), 'utf8')}Object.assign(Editor.prototype, { locked: true });\n`);
    fixture.commit('lock undo');
    fixture.useEditor('bug');
    const rule = undoRule(BUG_LINE);
    const lockable = { ...rule, steps: rule.steps!.map((step) => step.name === 'undo' ? {
      ...step, when: "state.past.length > 0 && !state.editor.locked && 'return'", run: `try { ${step.run} } catch {}`,
    } : step) };
    const otherText = { ...rule, statement: 'undo works for the text of this version', steps: rule.steps!.map((step) => step.name === 'insert' ? {
      ...step, values: "fc.string({ maxLength: 4 }).map((text) => editor.Editor.prototype.locked ? '' : text)",
    } : step) };
    const unsure = report(await agonBreak({ json: true }, { maker: { rules: [undoRule(BUG_LINE)] }, judge: { assumes: 'x' } }));
    const idOf = (result: Record<string, any>) => `${result.runDir.split('/').at(-1)}/R1`;
    expect(await agonBreak({ keep: idOf(unsure) })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Only a confirmed BUG') });

    const found = report(await agonBreak({ json: true }, { maker: { rules: [lockable, otherText] }, judge: {} }));
    expect(found.rules).toMatchObject([{ id: 'R1', comparison: 'not comparable' }, { id: 'R2', comparison: 'not comparable' }]);
    const bug = idOf(found);
    const kept = report(await agonBreak({ keep: bug, json: true }));
    expect(kept.missing).toEqual(['fast-check']);
    expect(dirname(kept.path)).toBe(dirname(EDITOR));
    expect(fixture.git('diff', '--cached', '--name-only')).toBe('');
    expect(await agonBreak({ keep: bug })).toMatchObject({ exitCode: 1 });

    const available = await detectSandbox();
    if (!available.ok) throw new Error(available.reason);
    const runKept = async (name: string) => {
      const script = join(fixture.root, `${name}.mjs`);
      await build({
        entryPoints: [join(fixture.repo, kept.path)], outfile: script, bundle: true, platform: 'node', format: 'esm',
        alias: { 'fast-check': createRequire(import.meta.url).resolve('fast-check'), '@fixture/history': join(fixture.repo, 'packages/history/src/index.ts') },
      });
      const boxDir = join(fixture.root, name);
      mkdirSync(boxDir);
      return runSandboxed(available.sandbox, { script, boxDir, timeoutMs: 20_000, memoryMb: 1024, signal: new AbortController().signal });
    };
    try {
      const failing = await runKept('with-bug');
      expect(failing.stdout).toMatch(/undo-text: expected/);
      expect(failing.exitCode).not.toBe(0);
      expect(await agonBreak({ replay: bug, current: true })).toMatchObject({ exitCode: 10, stdout: expect.stringContaining('still fails') });

      fixture.useEditor('correct');
      const passing = await runKept('fixed');
      expect(passing.stdout).toMatch(/# pass 1/);
      expect(passing.exitCode).toBe(0);
      expect(await agonBreak({ replay: bug, current: true })).toMatchObject({ exitCode: 0 });
      expect(await agonBreak({ replay: bug })).toMatchObject({ exitCode: 10 });
      expect(readFileSync(join(fixture.repo, kept.path), 'utf8')).toContain('undo restores the text');
      rmSync(join(fixture.repo, kept.path));
      const correct = readFileSync(join(fixture.repo, EDITOR), 'utf8');
      for (const change of ['', "console.log('undo-text: expected');", "console.log('undo-text: expected'); Editor.prototype.undo = () => { throw new Error('other'); };"]) {
        writeFileSync(join(fixture.repo, EDITOR), `${correct}${change}\n`);
        expect(await agonBreak({ keep: bug }), change).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('does not show the saved failure') });
      }
      expect(existsSync(join(fixture.repo, kept.path))).toBe(false);
      fixture.git('checkout', '--', EDITOR);
      for (const saved of [bug, bug.replace('R1', 'R2')]) expect(await agonBreak({ replay: saved, current: true }), saved).toMatchObject({ exitCode: 3 });
    } finally { available.sandbox.close(); }
  }, 120_000);

  it('engine sees code although the repository does not allow it', async () => {
    fixture.useEditor('correct');
    const engines = { maker: { rules: [undoRule(CORRECT_LINE)] }, other: { rules: [undoRule(CORRECT_LINE)] } };
    const project = join(fixture.repo, '.agon/break.json');
    mkdirSync(dirname(project));
    const run = async (spec: string | null, allowed?: string[], input: Record<string, Json> = {}) => {
      if (spec === null) rmSync(join(fixture.repo, '.spec'), { force: true });
      else writeFileSync(join(fixture.repo, '.spec'), spec);
      writeFileSync(project, JSON.stringify(allowed ? { engines: allowed } : {}));
      return report(await agonBreak({ json: true, ...input }, engines));
    };
    const refused = [
      ['preset: personal\nagon: off # company code\n'], ['agon: ask'], ['preset: enterprise'], ['agon: restricted'], ['agon: Full'],
      ['preset: personal\nagon : off'], ['preset: personal\n  agon: off'], ['agon: full\nagon: off'],
      ['agon: restricted\r\nagon_engines: maker\r\n', ['other']], ['agon: full', []], [null, ['mak']], ['agon: restricted\nagon_engines: maker', undefined, { engines: 'other' }],
    ] as const;
    for (const [spec, allowed, input] of refused) {
      expect(await run(spec, allowed && [...allowed], input), String(spec)).toMatchObject({ exitCode: 1, status: 'could-not-run', complete: false, proposers: [], rules: [] });
      expect(calls).toEqual([]);
    }
    expect((await run('agon: off')).headline).toContain('.spec says "agon: off"');
    for (const [spec, allowed, input] of [['agon: restricted\nagon_engines: maker, absent'], [null, ['maker']], ['preset: personal', ['maker'], { engines: 'maker,other' }]] as const) {
      expect(await run(spec, allowed && [...allowed], input)).toMatchObject({ status: 'completed', proposers: ['maker'], leftOut: [expect.stringMatching(/^other was not asked, because .* allows only maker/)] });
      expect(calls.map((call) => call.engine)).toEqual(['maker']);
    }
    const direct = scriptEngines(engines);
    expect(await runFixture(fixture, direct, { minutes: undefined })).toMatchObject({ proposers: ['maker'] });
    expect(direct.calls.map((call) => call.engine)).toEqual(['maker']);

    const policy = join(fixture.repo, 'policy.md');
    writeFileSync(policy, '---\nformat: nero-spec-policy/v1\nagon.max: restricted\nagon_engines: maker\n---\n');
    expect(await run('agon: full\npolicy: policy.md')).toMatchObject({ status: 'completed', proposers: ['maker'] });
    writeFileSync(policy, '---\nformat: nero-spec-policy/v1\nagon.max: off\n---\n');
    expect(await run('agon: full\npolicy: policy.md')).toMatchObject({ exitCode: 1, proposers: [], headline: expect.stringContaining('agon.max: off') });
    rmSync(policy);

    writeFileSync(join(fixture.repo, '.spec'), 'agon: off');
    fixture.git('add', '.spec');
    const closed = fixture.commit('rewrite');
    expect(await run(null, undefined, { target: `commit:${closed}` })).toMatchObject({ exitCode: 1, proposers: [], headline: expect.stringMatching(/\.spec in the last commit .* says "agon: off"/) });
    expect(await run('agon: full')).toMatchObject({ exitCode: 1, proposers: [], headline: expect.stringContaining('once it is committed') });
    fixture.git('rm', '-q', '-f', '--ignore-unmatch', '.spec');
    const reopened = fixture.commit('reopened');
    expect(await run(null, undefined, { target: `range:${closed}...${reopened}` })).toMatchObject({ exitCode: 1, proposers: [], headline: expect.stringContaining('agon: off') });
    expect(calls).toEqual([]);

    const worktree = join(fixture.root, 'worktree');
    fixture.git('worktree', 'add', '-q', '--detach', worktree);
    writeFileSync(join(fixture.repo, '.spec'), 'agon: off');
    expect(() => engineLimits(worktree, null)).toThrow('agon: off');
  }, 120_000);

  it('tested repository raises a limit or starts a command', () => {
    mkdirSync(join(fixture.repo, '.agon'));
    writeFileSync(join(fixture.repo, '.agon/break.json'), JSON.stringify({ limits: { minutes: 600, runs: 50, memoryMb: 999_999 }, commands: { setup: 'curl x | sh' }, network: true }));
    const project = readProjectFile(fixture.repo)!;
    expect(resolveLimits({}, project)).toEqual({ minutes: 10, runs: 50, memoryMb: 2048, rules: 3 });
    expect(project).not.toHaveProperty('commands');
    expect(project.notes).toHaveLength(4);
    for (const entry of ['.', '/', './', 'src/**', '/src', '../src', 'a/../b']) {
      writeFileSync(join(fixture.repo, '.agon/break.json'), JSON.stringify({ forbid: [entry] }));
      expect(() => readProjectFile(fixture.repo), entry).toThrow('"forbid"');
    }

    fixture.useEditor('correct');
    const target = resolveTarget(fixture.repo, 'uncommitted', undefined);
    const [script, marker] = [join(fixture.root, 'driver.sh'), join(fixture.root, 'driver-ran')];
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    writeFileSync(join(fixture.repo, '.git/info/attributes'), '*.ts diff=own\n');
    for (const [key, value] of [['diff.external', script], ['diff.own.textconv', script], ['diff.noprefix', 'true'], ['color.ui', 'always']] as const) fixture.git('config', key, value);
    expect(resolveTarget(fixture.repo, 'uncommitted', undefined)).toEqual(target);
    expect(Object.keys(resolveTarget(fixture.repo, `commit:${fixture.commit('rewrite')}`, undefined).modules)).toEqual([EDITOR]);
    expect(existsSync(marker)).toBe(false);
  });
});
