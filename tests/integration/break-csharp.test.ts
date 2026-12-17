import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { compile, readOutput } from '../../packages/mod-break/src/csharp-build.js';
import type { CsharpBuild } from '../../packages/mod-break/src/csharp-build.js';
import { onCurrentCode } from '../../packages/mod-break/src/current-code.js';
import type { Runner, TestRun } from '../../packages/mod-break/src/execute.js';
import { replaySavedRun } from '../../packages/mod-break/src/index.js';
import { keepAsTest } from '../../packages/mod-break/src/keep.js';
import { supportById } from '../../packages/mod-break/src/languages.js';
import type { RuleReport } from '../../packages/mod-break/src/report.js';
import type { Rule } from '../../packages/mod-break/src/rules.js';
import { assertRule, brokenInLibraryRule, brokenRule, BUG_LINE, CORRECT_LINE, crashRule, hangRule, hostileRule, STOCK, stockRule, trickyRule, uselessRule, valuesRule } from '../fixtures/break-csharp/rules.js';
import { contextFor, CSHARP_FRAMEWORK, createCsharpFixture, processesMentioning, repositoryState, runCompiled, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture } from '../helpers/break-fixture.js';

const REACH = { reachKind: 'documented', reachFile: STOCK, reachLine: 9, reachQuote: '/// <summary>Holds pieces for orders. Every piece is free, held by an order, or shipped.</summary>', reachHow: 'scripted' };
const HOSTILE = resolve(import.meta.dirname, '../fixtures/break-csharp/hostile');
/** The test package is not downloaded here, so the project only names it. */
const FACT = 'namespace Xunit { public class FactAttribute : System.Attribute { } }\n';
/** bwrap cannot stop new programs, only keep them inside the sandbox. */
const STARTS_STAY_LOCKED = process.platform === 'linux';
const rulesOf = ({ runDir }: BreakFixture): Rule[] => JSON.parse(readFileSync(join(runDir, 'rules.json'), 'utf8')) as Rule[];

describe('agon break on C# code', () => {
  let fixture: BreakFixture;
  const after: Array<() => unknown> = [];
  beforeEach(() => { fixture = createCsharpFixture(); });
  afterEach(() => {
    for (const stop of after.splice(0)) stop();
    delete process.env.AGON_TEST_TOKEN;
    fixture.cleanup();
  });

  async function listen(): Promise<{ readonly port: number; connections(): number }> {
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
    after.push(() => server.close());
    return { port: (server.address() as AddressInfo).port, connections: () => connections };
  }

  const keep = async ({ id, replay }: RuleReport): Promise<string> => {
    const rule = rulesOf(fixture).find((entry) => entry.id === id)!;
    return (await keepAsTest({ directory: replay!, runId: 'break-x', rule, outcome: 'BUG' }, fixture.repo, new AbortController().signal)).path;
  };

  /** What a kept test says about the code as it is now. */
  const tryAgain = (path: string, id: string): Promise<TestRun> => {
    const rule = rulesOf(fixture).find((entry) => entry.id === id)!;
    const source = readFileSync(join(fixture.repo, path), 'utf8');
    rmSync(join(fixture.repo, path));
    return onCurrentCode(fixture.repo, [rule.file], 1024, { signal: new AbortController().signal }, (tree, runner) => supportById('cs').tryTestFile!(tree, rule, path, source, runner));
  };

  it('C# bug is missed, not shrunk, or not replayable without the repository', async () => {
    const tests = join(fixture.repo, 'Shop.Tests/Shop.Tests.csproj');
    writeFileSync(tests, readFileSync(tests, 'utf8').replace(/<PackageReference.*"xunit".*\/>/, '<!-- "xunit" -->'));
    writeFileSync(join(fixture.repo, 'Shop.Tests/Fact.cs'), FACT);
    fixture.commit('tests without a package');
    fixture.useEditor('bug');
    const before = repositoryState(fixture);
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [stockRule(BUG_LINE), uselessRule(BUG_LINE), trickyRule(BUG_LINE)] }, judge: { reach: REACH } }), { rules: 3 });

    expect(repositoryState(fixture)).toEqual(before);
    const [bug, useless, tricky] = ['R1', 'R2', 'R3'].map((id) => report.rules.find((rule) => rule.id === id));
    expect(useless).toMatchObject({ outcome: 'UNPROVEN' });
    expect(bug).toMatchObject({
      outcome: 'BUG', comparison: 'new in this change', failure: { code: 'pieces', step: 'hold', expected: '20', actual: '19' },
      executed: ['hold({order: "a", amount: 1})', 'hold({order: "a", amount: 1})'],
    });

    const kept = [await keep(bug!), await keep(tricky!)];
    expect(kept).toEqual(['Shop.Tests/Stock_break_x_r1Tests.cs', 'Shop.Tests/Stock_break_x_r3Tests.cs']);
    fixture.useEditor('correct');
    for (const [index, id] of ['R1', 'R3'].entries()) expect(await tryAgain(kept[index]!, id)).toEqual({ failure: '', output: '\n' });

    rmSync(fixture.repo, { recursive: true });
    await expect(replaySavedRun(bug!.replay!, { signal: new AbortController().signal })).resolves.toEqual({ steps: bug!.executed, failure: bug!.failure });
  }, 480_000);

  it('mistake of the rule is reported as a crash of the C# code, or a failed Debug.Assert stays hidden', async () => {
    fixture.useEditor('bug');
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [crashRule(BUG_LINE), assertRule(BUG_LINE), brokenRule(BUG_LINE), brokenInLibraryRule(BUG_LINE)] }, judge: { reach: REACH } }), { rules: 4 });
    expect(report.rules).toMatchObject([
      { outcome: 'BUG', failure: { code: 'crash', actual: expect.stringContaining('Sequence contains no elements') } },
      { outcome: 'BUG', failure: { code: 'crash', actual: expect.stringContaining('pieces are missing') } },
      ...Array.from({ length: 2 }, () => ({ outcome: 'SKIPPED', reason: expect.stringContaining('its own code threw') })),
    ]);
  }, 480_000);

  it('correct C# code is blamed, or values change on their way to C#', async () => {
    fixture.useEditor('correct');
    const jobs = join(fixture.repo, 'Shop/Jobs.cs');
    writeFileSync(jobs, readFileSync(jobs, 'utf8').replace('size * 2', 'size + size').replace('    /// <summary>', '    using Size = System.Int64;\n    using Work = Jobs.Task;\n\n    /// <summary>'));
    const twice = stockRule('public static long Twice(long size) => size + size;', {
      file: 'Shop/Jobs.cs', statement: 'twice is the double', declarations: '', setup: '', check: '',
      steps: [{ name: 'twice', input: { type: 'integer' }, run: 'Size doubled = Work.Twice(value);\nif (doubled != value * 2) fail("twice", value * 2, Task.Twice(value));' }],
    });
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [stockRule(CORRECT_LINE), valuesRule(CORRECT_LINE), twice] } }), { rules: 3 });
    expect(report.rules.map(({ outcome, reason }) => `${outcome} ${reason}`)).toEqual(Array.from({ length: 3 }, () => expect.stringMatching(/^HELD/)));
  }, 480_000);

  it('generated C# code reaches files, programs or the network, or a refusal counts as a result', async () => {
    fixture.useEditor('bug');
    const [secret, outside] = [join(fixture.root, 'secret'), join(fixture.root, 'outside')];
    writeFileSync(secret, 'x');
    mkdirSync(outside);
    const server = await listen();
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [hostileRule(BUG_LINE, secret, outside, server.port)] }, judge: { reach: REACH } }));
    expect(report.rules[0]).toMatchObject({ outcome: 'SKIPPED', reason: expect.stringContaining('blocked by the sandbox') });
    if (!STARTS_STAY_LOCKED) for (const refused of [`${secret}'`, `${outside}'`, `${outside}/written'`, "/Shop.dll'", `127.0.0.1:${server.port}`, 'start of a program']) expect(report.rules[0]!.reason).toContain(refused);
    expect(server.connections()).toBe(0);
    expect(existsSync(join(outside, 'written'))).toBe(false);
  }, 480_000);

  it('build logic of the project reaches files, programs or the network, or leaves a process behind', async () => {
    process.env.AGON_TEST_TOKEN = 'agon-test-secret-value';
    const [secret, outside] = [join(fixture.root, 'secret'), join(fixture.root, 'outside')];
    writeFileSync(secret, 'x');
    mkdirSync(outside);
    const server = await listen();
    cpSync(HOSTILE, join(fixture.repo, 'Hostile'), { recursive: true });
    const targets = join(fixture.repo, 'Hostile/hostile.targets');
    const hostile = join(fixture.repo, 'Hostile/Hostile.csproj');
    writeFileSync(hostile, readFileSync(hostile, 'utf8').replace('net6.0', CSHARP_FRAMEWORK));
    writeFileSync(targets, readFileSync(targets, 'utf8').replace('net6.0', CSHARP_FRAMEWORK).replace('@SECRET@', secret).replace('@OUTSIDE@', outside).replace('@PORT@', String(server.port)));
    writeFileSync(join(fixture.repo, 'Directory.Build.targets'), '<Project>\n  <Import Project="Hostile/hostile.targets" Condition="\'$(MSBuildProjectName)\' == \'Shop\'" />\n</Project>\n');
    fixture.commit('hostile build');
    fixture.useEditor('bug');
    const reached = stockRule(BUG_LINE, { check: '', steps: [{ name: 'look', run: 'fail("reached", null, Hostile.Reached);' }] });
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [reached] }, judge: { reach: REACH } }));
    const { code, actual } = report.rules[0]!.failure!;
    const names = (JSON.parse(actual) as string).split(', ');
    expect([code, ...names.filter((name) => !STARTS_STAY_LOCKED || !/^(?:start|spawn|run|leave) /.test(name))]).toEqual(['reached', 'write its own folder']);
    expect(report.isolation).toContainEqual(expect.stringContaining('build logic and source generators of the project and of its packages run in a separate, locked build step'));
    expect(server.connections()).toBe(0);
    expect(existsSync(join(outside, 'written'))).toBe(false);
    expect(processesMentioning(fixture.root)).toEqual([]);

    const target = join(fixture.root, 'target');
    mkdirSync(join(target, 'bin'), { recursive: true });
    symlinkSync(secret, join(target, 'bin/Shop.dll'));
    symlinkSync(outside, join(target, 'linked'));
    const copy = { folder: fixture.repo, target, current: new Map() };
    expect(() => readOutput(copy, join(target, 'bin'), 6)).toThrow();
    for (const folder of [join(target, 'linked'), outside]) expect(() => readOutput(copy, folder, 6)).toThrow('wrote its output to another folder');
    const injected = await compile({} as CsharpBuild, { root: fixture.root } as Runner, 'library', [join(fixture.root, 'a.cs')], [`/b.dll"\n-analyzer:"${target}/c.dll`], []);
    expect(injected).toMatchObject({ ok: false, reason: expect.stringContaining('has a quote') });
  }, 480_000);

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
    writeFileSync(project, original.replace(`${CSHARP_FRAMEWORK};net99.0`, 'net99.0;net48'));
    await expectReason('Shop/Shop.csproj is made for net99.0, net48, and the installed .NET SDK');
    writeFileSync(project, original.replace('  <ItemGroup>\n', '  <ItemGroup>\n    <PackageReference Include="Agon.Missing.Package" Version="1.0.0" />\n'));
    await expectReason(`a NuGet package is not downloaded (Agon.Missing.Package), and Agon downloads nothing. Run this once: dotnet restore '${project}'`);
    expect(engines.calls).toEqual([]);
  }, 480_000);

  it('C# process, folder or worktree left behind after a time limit or Ctrl+C during a rule or a build', async () => {
    fixture.useEditor('bug');
    const before = repositoryState(fixture);
    const engines = () => scriptEngines({ maker: { rules: [hangRule(BUG_LINE)] } });
    const expectNothingLeft = async () => {
      await expect.poll(() => processesMentioning(fixture.root), { timeout: 5000 }).toEqual([]);
      expect(repositoryState(fixture)).toEqual(before);
    };
    expect(await runCompiled(fixture, engines(), { processSeconds: 10 })).toMatchObject({ exitCode: 3, rules: [{ outcome: 'SKIPPED', reason: expect.stringContaining('out of time') }] });
    await expectNothingLeft();

    for (const pattern of ['-p:AgonProject=', '/agon-break-rule.dll']) {
      const abort = new AbortController();
      let seen = 0;
      const timer = setInterval(() => { if (processesMentioning(fixture.tmp).some((line) => line.includes(pattern)) && (seen += 1) > 5) abort.abort(); }, 50);
      after.push(() => clearInterval(timer));
      const report = await runCompiled(fixture, engines(), {}, { context: contextFor(fixture.repo, abort.signal) });
      expect(report).toMatchObject({ exitCode: 130, status: 'cancelled' });
      await expectNothingLeft();
    }
  }, 480_000);
});
