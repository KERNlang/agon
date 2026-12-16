import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyFiles, copyFor } from '../../packages/mod-break/src/build-copy.js';
import { readSourceTree } from '../../packages/mod-break/src/bundle.js';
import { prepareTools, printed, readOutput, runMsbuild } from '../../packages/mod-break/src/csharp-build.js';
import { findDotnet, platformFor } from '../../packages/mod-break/src/csharp-toolchain.js';
import { replaySavedRun } from '../../packages/mod-break/src/index.js';
import type { TestFile } from '../../packages/mod-break/src/language.js';
import { supportById } from '../../packages/mod-break/src/languages.js';
import { readReplay } from '../../packages/mod-break/src/replay.js';
import type { Rule } from '../../packages/mod-break/src/rules.js';
import { detectSandbox, runProgramSandboxed } from '../../packages/support-worktree/src/index.js';
import { assertRule, brokenInLibraryRule, brokenRule, BUG_LINE, CORRECT_LINE, crashRule, hangRule, hostileRule, STOCK, stockRule, trickyRule, uselessRule, valuesRule } from '../fixtures/break-csharp/rules.js';
import { contextFor, createCsharpFixture, processesMentioning, repositoryState, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture } from '../helpers/break-fixture.js';

const REACH = { reachKind: 'documented', reachFile: STOCK, reachLine: 9, reachQuote: '/// <summary>Holds pieces for orders. Every piece is free, held by an order, or shipped.</summary>', reachHow: 'scripted' };
const HOSTILE = resolve(import.meta.dirname, '../fixtures/break-csharp/hostile');
const MAIN = `namespace Xunit { public class FactAttribute : System.Attribute { } }
static class Start
{
    static async System.Threading.Tasks.Task Main()
    {
        foreach (var repeats in new System.Func<System.Threading.Tasks.Task>[] { new Shop.Kept_R1().Repeats, new Shop.Kept_R3().Repeats })
        {
            try { await repeats(); System.Console.WriteLine("passed"); }
            catch (System.Exception error) { System.Console.WriteLine(error.Message); }
        }
    }
}
`;

describe('agon break on C# code', () => {
  let fixture: BreakFixture;
  beforeEach(() => { fixture = createCsharpFixture(); });
  afterEach(() => {
    delete process.env.AGON_TEST_TOKEN;
    fixture.cleanup();
  });

  async function listen(): Promise<{ readonly port: number; connections(): number; close(): void }> {
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
    return { port: (server.address() as AddressInfo).port, connections: () => connections, close: () => server.close() };
  }

  /** The test package is not downloaded here, so a small stand-in calls the test. */
  async function runCsharpTest(...files: readonly TestFile[]): Promise<string[]> {
    const [tree, dotnet, available] = [readSourceTree(fixture.repo, fixture.repo, 'HEAD', [], []), findDotnet(), await detectSandbox()];
    if (typeof dotnet === 'string' || !available.ok) throw new Error('needs .NET and a sandbox');
    const root = join(fixture.root, `kept-${Date.now()}`);
    const boxDir = join(root, 'box');
    mkdirSync(boxDir, { recursive: true });
    const { signal } = new AbortController();
    const runner = { sandbox: available.sandbox, root, memoryMb: 1024, processMs: 60_000, deadline: Date.now() + 60_000, signal };
    const copy = copyFor(runner, 'csharp');
    const [sdk, project] = [dotnet.sdks[0]!, 'Shop.Tests/Shop.Tests.csproj'];
    const tests = readFileSync(join(fixture.repo, project), 'utf8').replace(/.*PackageReference.*\n/, '').replace('</TargetFramework>', '</TargetFramework><OutputType>Exe</OutputType>');
    applyFiles(copy, tree, new Map([[project, tests], ...files.map(({ name, source }) => [join('Shop', name), source] as const), ['Shop.Tests/Start.cs', MAIN], [STOCK, readFileSync(join(fixture.repo, STOCK), 'utf8')]]));
    const build = await prepareTools(dotnet, sdk, platformFor(dotnet, Number.parseInt(sdk.version, 10))!, copy, runner);
    if (typeof build === 'string') throw new Error(build);
    const built = await runMsbuild(build, runner, project, ['build']);
    if (!built.ok) throw new Error(built.reason);
    const program = join(printed(built.output, 'output')[0]!, 'Shop.Tests.dll');
    const run = await runProgramSandboxed(available.sandbox, { program: dotnet.program, args: ['exec', program], boxDir, read: [dotnet.root, copy.target] }, { timeoutMs: 20_000, memoryMb: 1024, signal });
    available.sandbox.close();
    return run.stdout.trim().split('\n');
  }

  it('C# bug is missed, not shrunk, or not replayable without the repository', async () => {
    fixture.useEditor('bug');
    const before = repositoryState(fixture);
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [stockRule(BUG_LINE), uselessRule(BUG_LINE), trickyRule(BUG_LINE)] }, judge: { reach: REACH } }), { rules: 3 });

    expect(repositoryState(fixture)).toEqual(before);
    const [bug, useless, tricky] = ['R1', 'R2', 'R3'].map((id) => report.rules.find((rule) => rule.id === id));
    expect(useless).toMatchObject({ outcome: 'UNPROVEN' });
    expect(bug).toMatchObject({
      outcome: 'BUG', comparison: 'new in this change', failure: { code: 'pieces', step: 'hold', expected: '20', actual: '19' },
      executed: ['hold({order: "a", amount: 1})', 'hold({order: "a", amount: 1})'],
    });

    const rules = JSON.parse(readFileSync(join(fixture.runDir, 'rules.json'), 'utf8')) as Rule[];
    const kept = [bug!, tricky!].map(({ id, replay }) => supportById('cs').testFile(rules.find((rule) => rule.id === id)!, readReplay(replay!), fixture.repo, join(fixture.repo, 'Shop'), id));
    expect(await runCsharpTest(...kept)).toEqual(Array.from({ length: 2 }, () => 'pieces: expected 20, got 19'));
    fixture.useEditor('correct');
    expect(await runCsharpTest(...kept)).toEqual(['passed', 'passed']);

    rmSync(fixture.repo, { recursive: true });
    await expect(replaySavedRun(bug!.replay!, { signal: new AbortController().signal })).resolves.toEqual({ steps: bug!.executed, failure: bug!.failure });
  }, 240_000);

  it('mistake of the rule is reported as a crash of the C# code, or a failed Debug.Assert stays hidden', async () => {
    fixture.useEditor('bug');
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [crashRule(BUG_LINE), assertRule(BUG_LINE), brokenRule(BUG_LINE), brokenInLibraryRule(BUG_LINE)] }, judge: { reach: REACH } }), { rules: 4 });
    expect(report.rules).toMatchObject([
      { outcome: 'BUG', failure: { code: 'crash', actual: expect.stringContaining('Sequence contains no elements') } },
      { outcome: 'BUG', failure: { code: 'crash', actual: expect.stringContaining('pieces are missing') } },
      ...Array.from({ length: 2 }, () => ({ outcome: 'SKIPPED', reason: expect.stringContaining('its own code threw') })),
    ]);
  }, 240_000);

  it('correct C# code is blamed, or values change on their way to C#', async () => {
    fixture.useEditor('correct');
    const jobs = join(fixture.repo, 'Shop/Jobs.cs');
    writeFileSync(jobs, readFileSync(jobs, 'utf8').replace('size * 2', 'size + size'));
    const twice = stockRule('public static long Twice(long size) => size + size;', {
      file: 'Shop/Jobs.cs', statement: 'twice is the double', declarations: '', setup: '', check: '',
      steps: [{ name: 'twice', input: { type: 'integer' }, run: 'if (Task.Twice(value) != value * 2) fail("twice", value * 2, Task.Twice(value));' }],
    });
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [stockRule(CORRECT_LINE), valuesRule(CORRECT_LINE), twice] } }), { rules: 3 });
    expect(report.rules.map(({ outcome, reason }) => `${outcome} ${reason}`)).toEqual(Array.from({ length: 3 }, () => expect.stringMatching(/^HELD/)));
  }, 240_000);

  it('generated C# code reaches files, programs or the network, or a refusal counts as a result', async () => {
    fixture.useEditor('bug');
    const [secret, outside] = [join(fixture.root, 'secret'), join(fixture.root, 'outside')];
    writeFileSync(secret, 'x');
    mkdirSync(outside);
    const server = await listen();
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [hostileRule(BUG_LINE, secret, outside, server.port)] }, judge: { reach: REACH } }));
    server.close();
    expect(report.rules[0]).toMatchObject({ outcome: 'SKIPPED', reason: expect.stringContaining('blocked by the sandbox') });
    expect(server.connections()).toBe(0);
    expect(existsSync(join(outside, 'written'))).toBe(false);
  }, 240_000);

  it('build logic of the project reaches files, programs or the network, or leaves a process behind', async () => {
    process.env.AGON_TEST_TOKEN = 'agon-test-secret-value';
    const [secret, outside] = [join(fixture.root, 'secret'), join(fixture.root, 'outside')];
    writeFileSync(secret, 'x');
    mkdirSync(outside);
    const server = await listen();
    cpSync(HOSTILE, join(fixture.repo, 'Hostile'), { recursive: true });
    const targets = join(fixture.repo, 'Hostile/hostile.targets');
    writeFileSync(targets, readFileSync(targets, 'utf8').replace('@SECRET@', secret).replace('@OUTSIDE@', outside).replace('@PORT@', String(server.port)));
    writeFileSync(join(fixture.repo, 'Directory.Build.targets'), '<Project>\n  <Import Project="Hostile/hostile.targets" Condition="\'$(MSBuildProjectName)\' == \'Shop\'" />\n</Project>\n');
    fixture.commit('hostile build');
    fixture.useEditor('bug');
    const reached = stockRule(BUG_LINE, { check: '', steps: [{ name: 'look', run: 'fail("reached", null, Hostile.Reached);' }] });
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [reached] }, judge: { reach: REACH } }));
    server.close();
    expect(report.rules[0]).toMatchObject({ failure: { code: 'reached', actual: '"write its own folder"' } });
    expect(report.isolation).toContainEqual(expect.stringContaining('build logic and source generators of the project and of its packages run in a separate, locked build step'));
    expect(server.connections()).toBe(0);
    expect(existsSync(join(outside, 'written'))).toBe(false);
    expect(processesMentioning(fixture.root)).toEqual([]);

    const target = join(fixture.root, 'target');
    mkdirSync(join(target, 'bin'), { recursive: true });
    symlinkSync(secret, join(target, 'bin/Shop.dll'));
    symlinkSync(outside, join(target, 'linked'));
    const copy = { folder: fixture.repo, target, current: new Map() };
    expect(() => readOutput(copy, join(target, 'bin'))).toThrow();
    for (const folder of [join(target, 'linked'), outside]) expect(() => readOutput(copy, folder)).toThrow('wrote its output to another folder');
  }, 240_000);

  it('C# code that cannot be built costs an engine call or counts as a pass', async () => {
    fixture.useEditor('correct');
    const engines = scriptEngines({ maker: { rules: [stockRule(CORRECT_LINE)] } });
    const expectReason = async (reason: string) => {
      expect(await runFixture(fixture, engines)).toMatchObject({ exitCode: 1, status: 'could-not-run', headline: expect.stringContaining(reason) });
    };
    const previous = process.env.DOTNET_ROOT;
    const onlyRuntime = join(fixture.root, 'runtime');
    mkdirSync(join(onlyRuntime, 'sdk'), { recursive: true });
    writeFileSync(join(onlyRuntime, 'dotnet'), '');
    try {
      process.env.DOTNET_ROOT = onlyRuntime;
      await expectReason('has no .NET SDK, only a runtime');
    } finally {
      if (previous === undefined) delete process.env.DOTNET_ROOT; else process.env.DOTNET_ROOT = previous;
    }
    const settings = join(fixture.repo, 'global.json');
    writeFileSync(settings, '{ "sdk": { "version": "99.0.100" } }\n');
    await expectReason('global.json asks for .NET SDK 99.0.100, and only');
    rmSync(settings);
    const project = join(fixture.repo, 'Shop/Shop.csproj');
    const original = readFileSync(project, 'utf8');
    writeFileSync(project, original.replace('net6.0;net99.0', 'net99.0;net48'));
    await expectReason('Shop/Shop.csproj is made for net99.0, net48, and the installed .NET SDK');
    writeFileSync(project, original.replace('  <ItemGroup>\n', '  <ItemGroup>\n    <PackageReference Include="Agon.Missing.Package" Version="1.0.0" />\n'));
    await expectReason(`a NuGet package is not downloaded (Agon.Missing.Package), and Agon downloads nothing. Run this once: dotnet restore "${project}"`);
    expect(engines.calls).toEqual([]);
  }, 240_000);

  it('C# process, folder or worktree left behind after a time limit or Ctrl+C during a rule or a build', async () => {
    fixture.useEditor('bug');
    const before = repositoryState(fixture);
    const engines = () => scriptEngines({ maker: { rules: [hangRule(BUG_LINE)] } });
    const expectNothingLeft = async () => {
      await expect.poll(() => processesMentioning(fixture.root), { timeout: 5000 }).toEqual([]);
      expect(repositoryState(fixture)).toEqual(before);
    };
    expect(await runFixture(fixture, engines(), { processSeconds: 10 })).toMatchObject({ exitCode: 3, rules: [{ outcome: 'SKIPPED', reason: expect.stringContaining('out of time') }] });
    await expectNothingLeft();

    for (const pattern of ['-p:AgonProject=', '/agon-break-rule.dll']) {
      const abort = new AbortController();
      let seen = 0;
      const timer = setInterval(() => { if (processesMentioning(fixture.tmp).some((line) => line.includes(pattern)) && (seen += 1) > 5) abort.abort(); }, 50);
      const report = await runFixture(fixture, engines(), {}, { context: contextFor(fixture.repo, abort.signal) });
      clearInterval(timer);
      expect(report).toMatchObject({ exitCode: 130, status: 'cancelled' });
      await expectNothingLeft();
    }
  }, 240_000);
});
