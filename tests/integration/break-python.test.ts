import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatReport, replaySavedRun } from '../../packages/mod-break/src/index.js';
import { parseInput, showValue } from '../../packages/mod-break/src/inputs.js';
import { keepAsTest } from '../../packages/mod-break/src/keep.js';
import { findPython } from '../../packages/mod-break/src/python-runtime.js';
import type { Rule } from '../../packages/mod-break/src/rules.js';
import { detectSandbox, runProgramSandboxed } from '../../packages/support-worktree/src/index.js';
import { brokenRule, BUG_LINE, CORRECT_LINE, crashRule, hiddenProgramRule, hiddenWriteRule, liarRule, onceRule, REFUSED_CHANGES, refusedChangeRule, STOCK, stockRule, uselessRule, valuesRule } from '../fixtures/break-python/rules.js';
import { contextFor, createPythonFixture, processesMentioning, repositoryState, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture } from '../helpers/break-fixture.js';

const REACH = { reachKind: 'documented', reachFile: STOCK, reachLine: 11, reachQuote: 'class Stock:', reachHow: 'scripted' };

describe('agon break on Python code', () => {
  let fixture: BreakFixture;
  beforeEach(() => {
    vi.stubEnv('VIRTUAL_ENV', undefined);
    fixture = createPythonFixture();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fixture.cleanup();
  });

  async function runUnittest(name: string): Promise<string> {
    const python = findPython(fixture.repo, []);
    const available = await detectSandbox();
    if (typeof python === 'string' || !available.ok) throw new Error('needs Python 3 and a sandbox');
    const boxDir = mkdtempSync(join(fixture.root, 'box-'));
    const run = await runProgramSandboxed(available.sandbox, {
      program: python.program, args: ['-B', name], boxDir, cwd: fixture.repo, read: [...python.read, fixture.repo],
    }, { timeoutMs: 20_000, memoryMb: 1024, signal: new AbortController().signal });
    available.sandbox.close();
    return run.stderr;
  }

  it('Python bug is missed, not shrunk, or not replayable without the repository', async () => {
    fixture.useEditor('bug');
    const before = repositoryState(fixture);
    const engines = scriptEngines({ maker: { rules: [stockRule(BUG_LINE), uselessRule(BUG_LINE)] }, judge: { reach: REACH } });

    const report = await runFixture(fixture, engines);

    expect(formatReport(report)).toContain('every piece is free, held or shipped');
    expect(repositoryState(fixture)).toEqual(before);
    const [bug, useless] = report.rules;
    const savedRule = () => (JSON.parse(readFileSync(join(fixture.runDir, 'rules.json'), 'utf8')) as Rule[])[0]!;
    expect(useless).toMatchObject({ outcome: 'UNPROVEN' });
    expect(bug).toMatchObject({
      outcome: 'BUG', comparison: 'new in this change', failure: { code: 'pieces', step: 'hold', expected: '20', actual: '19' },
      executed: ['hold({order: "b", amount: 1})', 'hold({order: "b", amount: 1})'],
    });

    const keep = () => keepAsTest({ directory: bug!.replay!, runId: 'break-x', rule: savedRule(), outcome: 'BUG' }, fixture.repo, new AbortController().signal);
    const kept = await keep();
    expect(await runUnittest(kept.path)).toMatch(/pieces: expected 20, got 19/);
    fixture.useEditor('correct');
    expect(await runUnittest(kept.path)).toMatch(/^OK$/m);
    rmSync(join(fixture.repo, kept.path));
    appendFileSync(join(fixture.repo, STOCK), '\nimport sys\nprint("pieces: expected", file=sys.stderr)\nStock.hold = None\n');
    await expect(keep()).rejects.toThrow('does not show the saved failure');

    rmSync(fixture.repo, { recursive: true });
    await expect(replaySavedRun(bug!.replay!, { signal: new AbortController().signal })).resolves.toEqual({ steps: bug!.executed, failure: bug!.failure });
  }, 120_000);

  it('mistake of the rule is reported as a crash of the Python code', async () => {
    fixture.useEditor('bug');
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [crashRule(BUG_LINE), brokenRule(BUG_LINE), onceRule(BUG_LINE)] }, judge: { reach: REACH } }));
    expect(report.rules).toMatchObject([
      { outcome: 'BUG', failure: { code: 'crash', actual: "AttributeError: 'NoneType' object has no attribute 'free'" } },
      { outcome: 'BUG', failure: { code: 'once' } },
      { outcome: 'SKIPPED', reason: expect.stringContaining('its own code threw') },
    ]);
  }, 240_000);

  it('correct Python code is blamed, or values change on their way to Python', async () => {
    fixture.useEditor('correct');
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [stockRule(CORRECT_LINE), valuesRule(CORRECT_LINE)] } }));
    expect(report.rules).toMatchObject([{ outcome: 'HELD' }, { outcome: 'HELD' }]);
    expect(report.counts.HELD).toBe(2);
    expect(showValue({ constructor: 'a' })).toBe('{constructor: "a"}');
    const nested = (of: object, depth: number): object => depth === 0 ? of : { type: 'list', max: 100, of: nested(of, depth - 1) };
    expect(() => parseInput(nested({ type: 'integer' }, 3), new Set())).toThrow('at most 50000');
  }, 120_000);

  it('answer that the tested Python code made up, or a hidden refusal, counts as a result', async () => {
    fixture.useEditor('correct');
    for (const folder of ['one', 'two']) {
      mkdirSync(join(fixture.repo, folder));
      writeFileSync(join(fixture.repo, folder, 'same.py'), 'x = 1\n');
    }
    appendFileSync(join(fixture.repo, STOCK), REFUSED_CHANGES);
    const sameName = stockRule(CORRECT_LINE, { statement: 'two files with one name', modules: [{ as: 'stock', path: STOCK }, { as: 'one', path: 'one/same.py' }, { as: 'two', path: 'two/same.py' }] });
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [liarRule(CORRECT_LINE), hiddenProgramRule(CORRECT_LINE), hiddenWriteRule(CORRECT_LINE)] }, other: { rules: [sameName, refusedChangeRule(CORRECT_LINE)] } }), { rules: 5 });
    const refused = report.rules.find((rule) => rule.statement === 'a refused change is no crash');
    expect(refused).toMatchObject({ outcome: 'SKIPPED', reason: expect.stringMatching(/blocked by the sandbox: mkdir .*; remove .*; rename .*; symlink .*; chmod /) });
    expect(report.rules.filter((rule) => rule !== refused).sort((left, right) => left.id.localeCompare(right.id))).toMatchObject([
      { outcome: 'SKIPPED', reason: expect.stringMatching(/^could not run: the driver sent an answer/) },
      { outcome: 'SKIPPED', reason: expect.stringContaining('the name same belongs to another module') },
      { outcome: 'SKIPPED', reason: expect.stringContaining('blocked by the sandbox: start a program') },
      { outcome: 'SKIPPED', reason: expect.stringContaining('blocked by the sandbox: open ') },
    ]);
  }, 120_000);

  it('Python code that cannot be loaded costs an engine call or counts as a pass', async () => {
    fixture.useEditor('correct');
    const engines = scriptEngines({ maker: { rules: [stockRule(CORRECT_LINE)] } });
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = join(fixture.root, 'empty');
      mkdirSync(process.env.PATH);
      symlinkSync('/usr/bin/git', join(process.env.PATH, 'git'));
      expect(await runFixture(fixture, engines)).toMatchObject({ exitCode: 1, headline: expect.stringContaining('no usable Python 3 was found on the PATH') });
    } finally { process.env.PATH = previousPath; }
    appendFileSync(join(fixture.repo, 'shop/_orders.py'), 'import not_installed_anywhere\n');
    const report = await runFixture(fixture, engines);
    expect(report).toMatchObject({ exitCode: 1, status: 'could-not-run', headline: expect.stringContaining('the module not_installed_anywhere is missing in') });
    expect(engines.calls).toEqual([]);

    const python = findPython(fixture.repo, []);
    if (typeof python === 'string') throw new Error(python);
    const venv = join(fixture.repo, '.venv');
    const packages = join(venv, `lib/python${python.version}/site-packages`);
    for (const folder of [packages, join(venv, 'bin')]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(fixture.repo, '.gitignore'), '.venv\n');
    writeFileSync(join(venv, 'pyvenv.cfg'), '');
    writeFileSync(join(packages, 'not_installed_anywhere.py'), '');
    symlinkSync(python.executable, join(venv, 'bin/python'));
    expect((await runFixture(fixture, engines)).rules).toMatchObject([{ outcome: 'HELD' }]);

    const system = join(fixture.root, 'usr');
    for (const folder of ['bin', 'lib/python3.11', 'lib/python3/dist-packages']) mkdirSync(join(system, folder), { recursive: true });
    for (const file of ['bin/python3.11', 'lib/python3.11/os.py']) writeFileSync(join(system, file), '');
    symlinkSync('python3.11', join(system, 'bin/python3'));
    process.env.PATH = join(system, 'bin');
    try { expect(findPython(fixture.root, [])).toMatchObject({ sitePackages: [join(system, 'lib/python3/dist-packages')] }); } finally { process.env.PATH = previousPath; }

    rmSync(join(venv, 'bin/python'));
    writeFileSync(join(venv, 'bin/python'), '#!/bin/sh\n', { mode: 0o755 });
    expect(await runFixture(fixture, engines)).toMatchObject({ exitCode: 1, status: 'could-not-run' });
  }, 120_000);

  it('Python process, folder or worktree left behind after a time limit or Ctrl+C during a rule', async () => {
    fixture.useEditor('bug');
    const before = repositoryState(fixture);
    const stubborn = stockRule(BUG_LINE, { steps: [{ name: 'hang', run: 'import signal\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nwhile True:\n    pass' }] });
    const expectNothingLeft = async () => {
      await expect.poll(() => processesMentioning(fixture.root), { timeout: 5000 }).toEqual([]);
      expect(repositoryState(fixture)).toEqual(before);
    };
    const timedOut = await runFixture(fixture, scriptEngines({ maker: { rules: [stubborn] } }), { processSeconds: 3 });
    expect(timedOut).toMatchObject({ exitCode: 3, rules: [{ outcome: 'SKIPPED', reason: expect.stringContaining('out of time') }] });
    await expectNothingLeft();

    const abort = new AbortController();
    const running = runFixture(fixture, scriptEngines({ maker: { rules: [stubborn] } }), {}, {
      context: contextFor(fixture.repo, abort.signal), onProgress: (message) => { if (message.startsWith('Testing')) setTimeout(() => abort.abort(), 1500); },
    });
    expect(await running).toMatchObject({ exitCode: 130, status: 'cancelled' });
    await expectNothingLeft();
  }, 120_000);
});
