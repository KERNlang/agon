import { mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

import { runProgramSandboxed } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';
import { readContainedText } from './contained-read.js';
import { buildProgram, startOf } from './csharp-place.js';
import { call, csharpCondition, csharpText, csharpType, csharpValue, method, namespaceOf, namespaceStart, recordsOf, usingLines, withState } from './csharp-rule.js';
import { nextBoxName, processLimits, STOP_REASONS, testRunOf } from './execute.js';
import type { Runner, TestRun } from './execute.js';
import { resultStepsIn } from './inputs.js';
import type { InputSpec } from './inputs.js';
import type { TestFile } from './language.js';
import type { SavedReplay } from './replay.js';
import type { Rule } from './rules.js';

const MAX_DEPTH = 6;
const FAILED = 'agon-kept-test: ';
const FRAMEWORKS = [
  { packages: /["']xunit(?:\.v3)?["']/i, using: 'Xunit', onClass: '', onMethod: '[Fact]' },
  { packages: /["']NUnit["']/i, using: 'NUnit.Framework', onClass: '[TestFixture]\n', onMethod: '[Test]' },
  { packages: /["']MSTest(?:\.\w+)?["']|MSTest\.Sdk/i, using: 'Microsoft.VisualStudio.TestTools.UnitTesting', onClass: '[TestClass]\n', onMethod: '[TestMethod]' },
] as const;

function projectsBelow(folder: string, depth = 0): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isFile()) return entry.name.endsWith('.csproj') ? [path] : [];
    return entry.isDirectory() && depth < MAX_DEPTH && !/^(?:\.|bin$|obj$|node_modules$)/.test(entry.name) ? projectsBelow(path, depth + 1) : [];
  });
}

const uses = (project: string, text: string, tested: string): boolean => [...text.matchAll(/<ProjectReference\b[^>]*\bInclude\s*=\s*(["'])(.*?)\1/g)]
  .some(([, , paths]) => paths!.replaceAll('\\', '/').split(';').some((path) => resolve(dirname(project), path.trim()) === tested));

/** The test project that uses the project of the tested file, or else the only one. */
function testProject(repoRoot: string, folder: string): { readonly path: string; readonly framework: (typeof FRAMEWORKS)[number] } {
  const projects = projectsBelow(repoRoot).map((path) => ({ path, text: readContainedText(repoRoot, relative(repoRoot, path)) ?? '' }));
  const tested = projects.filter(({ path }) => folder === dirname(path) || folder.startsWith(`${dirname(path)}/`)).sort((left, right) => right.path.length - left.path.length)[0];
  const candidates = projects.flatMap(({ path, text }) => {
    const framework = FRAMEWORKS.find(({ packages }) => packages.test(text));
    return framework ? [{ path, text, framework }] : [];
  });
  const found = candidates.find(({ path, text }) => tested && uses(path, text, tested.path)) ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!found) throw new Error('C# needs a project for tests (xUnit, NUnit or MSTest) that uses the tested project, and none was found');
  return found;
}

/** The steps of one saved failure as a test in the test project. */
export function csharpTestFile(rule: Rule, saved: SavedReplay, repoRoot: string, folder: string, suffix: string): TestFile {
  const { path, framework } = testProject(repoRoot, folder);
  const id = suffix.replace(/\W/g, '_');
  const source = readContainedText(repoRoot, rule.file) ?? '';
  const calls = saved.calls ?? [];
  const used = [...new Set(calls.map(({ step }) => step))].sort((left, right) => left - right);
  const inputOf = (step: number): InputSpec => rule.steps[step]!.input ?? { type: 'none' };
  const typeOf = (step: number): string => csharpType(inputOf(step), String(step));
  const steps = calls.map(({ step, value }) => {
    const { name, when, run } = rule.steps[step]!;
    const values = `state, ${csharpValue(inputOf(step), value, String(step))}, tmp`;
    const earlier = resultStepsIn(value).map((of) => `agonKept.ContainsKey(${csharpText(of)}) && `).join('');
    return `if (${earlier}${call(`AgonWhen${step}`, values, csharpCondition(when))})
{
    agonStep = ${csharpText(name)};
    ${call(`AgonRun${step}`, values, run)};
    if (agonFailure != null) throw agonFailure;
    ${call('AgonCheck', 'state, tmp', rule.check)};
    if (agonFailure != null) throw agonFailure;
}`;
  });
  const methods = [
    ...(['Setup', 'Check', 'Teardown'] as const).map((name) => method('void', `Agon${name}`, 'BreakState state, string tmp', rule[name.toLowerCase() as 'setup' | 'check' | 'teardown'])),
    ...used.flatMap((step) => [
      method('bool', `AgonWhen${step}`, `BreakState state, ${typeOf(step)} value, string tmp`, csharpCondition(rule.steps[step]!.when)),
      method('void', `AgonRun${step}`, `BreakState state, ${typeOf(step)} value, string tmp`, rule.steps[step]!.run),
    ]),
  ];
  const namespace = namespaceOf(source);
  const helpers = `AgonHelpers_${id}`;
  const body = `static class ${helpers}
{
    internal static readonly global::System.Collections.Generic.Dictionary<string, global::System.Collections.Generic.List<object>> agonKept = new global::System.Collections.Generic.Dictionary<string, global::System.Collections.Generic.List<object>>();
    internal static global::System.Exception agonFailure;
    internal static string agonStep = "";

    internal static global::System.Exception fail(string code, object expected = null, object actual = null)
    {
        if (agonFailure == null) agonFailure = new global::System.Exception($"{code}: expected {expected}, got {actual}");
        throw agonFailure;
    }

    internal static void keep(object value)
    {
        if (!agonKept.ContainsKey(agonStep)) agonKept[agonStep] = new global::System.Collections.Generic.List<object>();
        agonKept[agonStep].Add(value);
    }
}

${framework.onClass}public class Kept_${id}
{
${[withState(rule.declarations), ...used.flatMap((step) => recordsOf(inputOf(step), String(step)))].join('\n')}

${methods.join('\n\n')}

    /// <summary>${rule.statement.replace(/\s+/g, ' ').replace(/[<&]/g, (character) => character === '<' ? '&lt;' : '&amp;')}</summary>
    ${framework.onMethod}
    public async global::System.Threading.Tasks.Task Repeats()
    {
        agonKept.Clear();
        agonFailure = null;
        agonStep = "";
        global::System.Exception agonError = null;
        var state = new BreakState();
        var tmp = global::System.IO.Path.Combine(global::System.IO.Path.GetTempPath(), global::System.IO.Path.GetRandomFileName());
        global::System.IO.Directory.CreateDirectory(tmp);
        try
        {
            ${call('AgonSetup', 'state, tmp', rule.setup)};
${steps.join('\n').replace(/^/gm, ' '.repeat(12))}
        }
        catch (global::System.Exception error) { agonError = error; }
        try
        {
            ${call('AgonTeardown', 'state, tmp', rule.teardown)};
        }
        catch (global::System.Exception error) { if (agonError == null) agonError = error; }
        if (global::System.IO.Directory.Exists(tmp)) global::System.IO.Directory.Delete(tmp, true);
        if (agonError != null) global::System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(agonError).Throw();
        await global::System.Threading.Tasks.Task.CompletedTask;
    }
}`;
  const name = relative(folder, join(dirname(path), `${basename(rule.file, '.cs')}_${id}Tests.cs`));
  const text = `#nullable disable\n${usingLines([...saved.rule.imports ?? [], framework.using, `static ${namespace ? `${namespace}.` : ''}${helpers}`], source)}\n\n${namespace ? `${namespaceStart(source)}\n${body}\n}` : body}\n`;
  return { name, source: text, missing: [] };
}

/** Test runners start programs of their own, so a small program calls the test of the built test project instead. */
const caller = (source: string): string => {
  const namespace = namespaceOf(source);
  return `static class AgonKeptTest
{
    static int Main()
    {
        try { new global::${namespace ? `${namespace}.` : ''}${/^\s*public class (Kept_\w+)/m.exec(source)![1]!}().Repeats().GetAwaiter().GetResult(); return 0; }
        catch (global::System.Exception error) { global::System.Console.Error.WriteLine("${FAILED}" + error); return 1; }
    }
}
`;
};

export async function tryCsharpTestFile(tree: SourceTree, _rule: Rule, path: string, source: string, runner: Runner): Promise<TestRun> {
  const built = await buildProgram(tree, path, { 'test.cs': caller(source) }, runner, new Map([[path, source]]));
  if (!built.ok) {
    throw new Error(`${built.reason}${/\bCS0122\b/.test(built.reason) ? `. If the tests may use internal members, add [assembly: System.Runtime.CompilerServices.InternalsVisibleTo("NAME OF THE TEST PROJECT")] to the tested project` : ''}`);
  }
  const boxDir = join(runner.root, nextBoxName());
  mkdirSync(boxDir, { mode: 0o700 });
  const run = await runProgramSandboxed(runner.sandbox, startOf(runner, built.program)(boxDir), { timeoutMs: processLimits(runner).timeoutMs, memoryMb: runner.memoryMb, signal: runner.signal });
  if (run.stopped) throw new Error(STOP_REASONS[run.stopped]);
  return testRunOf(run, { stderr: new RegExp(`^(?:${FAILED}|Process terminated|Unhandled exception)`, 'm') });
}
