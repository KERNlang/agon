import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandContribution, CommandResult, Json, ModServices, OutputEvent, Registrar } from '../../packages/mod-api/src/index.js';
import { createMod } from '../../packages/mod-break/src/implementation.js';
import { readProjectFile, resolveLimits } from '../../packages/mod-break/src/project-file.js';
import { detectSandbox, runSandboxed } from '../../packages/support-worktree/src/index.js';
import { BUG_LINE, CORRECT_LINE, EDITOR, undoRule } from '../fixtures/break-undo/rules.js';
import { contextFor, createBreakFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture, ScriptedEngine } from '../helpers/break-fixture.js';

describe('the agon break command', () => {
  let fixture: BreakFixture;
  let previousHome: string | undefined;
  let state: Map<string, Json>;
  beforeEach(() => {
    fixture = createBreakFixture();
    previousHome = process.env.AGON_HOME;
    process.env.AGON_HOME = join(fixture.root, 'agon');
    state = new Map();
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
    const services = {
      engines: scriptEngines(engines).port,
      state: { read: (key: string) => state.get(key), write: (key: string, value: Json) => { state.set(key, value); } },
      runs: { start: () => ({ id: 'x', path: mkdtempSync(join(runs, 'break-')), mode: 'break', startedAt: '' }), finish: () => {} },
    } as unknown as ModServices;
    await createMod(services).activate({ command: (surface, command) => { if (surface === 'cli') commands.push(command); return () => {}; } } as Registrar);
    for await (const event of commands[0]!.run(input, contextFor(fixture.repo)) as AsyncIterable<OutputEvent>) if (event.type === 'result') return event.result;
    throw new Error('no result');
  }

  const report = (result: CommandResult) => JSON.parse(result.stdout!) as Record<string, any>;

  it('AC-7 untested commit remembered as tested, or code without a runner counted as a pass', async () => {
    fixture.git('commit', '-q', '--amend', '--no-edit', '--date=2020-01-01T00:00:00Z');
    fixture.useEditor('correct');
    const first = fixture.commit('rewrite clear');
    const since = { since: '24h', json: true };
    const good = { maker: { rules: [undoRule(CORRECT_LINE)] } };

    const unusable = report(await agonBreak(since, { maker: { answer: 'not JSON' } }));
    expect(unusable).toMatchObject({ complete: false, memory: { notTested: [] } });
    expect(unusable.memory.testedUpTo).not.toBe(first);

    const tested = report(await agonBreak(since, good));
    expect(tested).toMatchObject({ exitCode: 0, rules: [{ outcome: 'HELD' }], memory: { testedUpTo: first, newerCommits: 0, notTested: [] } });

    writeFileSync(join(fixture.repo, 'main.rs'), 'fn main() {}\n');
    const rustCommit = fixture.commit('add a Rust program');
    writeFileSync(join(fixture.repo, 'notes.md'), 'text\n');
    const last = fixture.commit('add notes');
    const untested = await agonBreak(since, good);
    expect(untested.exitCode).toBe(3);
    expect(report(untested).memory).toMatchObject({ testedUpTo: last, notTested: [{ commit: rustCommit, reason: 'main.rs: Agon cannot run .rs files yet' }] });

    const alone = await agonBreak({ target: `commit:${rustCommit}` }, good);
    expect(alone).toMatchObject({ exitCode: 3, stdout: expect.stringMatching(/^NOT TESTED: 1 changed file[\s\S]*main\.rs: Agon cannot run \.rs files yet/) });

    expect(await agonBreak({ forget: rustCommit.slice(0, 12) })).toMatchObject({ exitCode: 0 });
    expect(await agonBreak(since, good)).toMatchObject({ exitCode: 0 });
  }, 120_000);

  it('kept test or fix check that says nothing about the bug', async () => {
    fixture.useEditor('bug');
    const unsure = report(await agonBreak({ json: true }, { maker: { rules: [undoRule(BUG_LINE)] }, judge: { assumes: 'x' } }));
    const idOf = (result: Record<string, any>) => `${result.runDir.split('/').at(-1)}/R1`;
    expect(await agonBreak({ keep: idOf(unsure) })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Only a confirmed BUG') });

    const bug = idOf(report(await agonBreak({ json: true }, { maker: { rules: [undoRule(BUG_LINE)] }, judge: {} })));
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
    } finally { available.sandbox.close(); }
    expect(readFileSync(join(fixture.repo, kept.path), 'utf8')).toContain('undo restores the text');
  }, 120_000);

  it('tested repository raises a limit or starts a command', () => {
    mkdirSync(join(fixture.repo, '.agon'));
    writeFileSync(join(fixture.repo, '.agon/break.json'), JSON.stringify({ limits: { minutes: 600, runs: 50, memoryMb: 999_999 }, commands: { setup: 'curl x | sh' }, network: true }));
    const project = readProjectFile(fixture.repo)!;
    expect(resolveLimits({}, project)).toEqual({ minutes: 10, runs: 50, memoryMb: 2048, rules: 3 });
    expect(project).not.toHaveProperty('commands');
    expect(project.notes).toHaveLength(4);
  });
});
