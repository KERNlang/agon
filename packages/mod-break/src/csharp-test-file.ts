import { readdirSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import { readContainedText } from './contained-read.js';
import { call, csharpCondition, csharpText, csharpType, csharpValue, method, namespaceOf, recordsOf, usingLines, withState } from './csharp-rule.js';
import type { InputSpec } from './inputs.js';
import type { TestFile } from './language.js';
import type { SavedReplay } from './replay.js';
import type { Rule } from './rules.js';

const MAX_DEPTH = 6;
const FRAMEWORKS = [
  { packages: /"xunit(?:\.v3)?"/i, using: 'Xunit', onClass: '', onMethod: '[Fact]' },
  { packages: /"NUnit"/i, using: 'NUnit.Framework', onClass: '[TestFixture]\n', onMethod: '[Test]' },
  { packages: /"MSTest(?:\.\w+)?"|MSTest\.Sdk/i, using: 'Microsoft.VisualStudio.TestTools.UnitTesting', onClass: '[TestClass]\n', onMethod: '[TestMethod]' },
] as const;

function projectsBelow(folder: string, depth = 0): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isFile()) return entry.name.endsWith('.csproj') ? [path] : [];
    return entry.isDirectory() && depth < MAX_DEPTH && !/^(?:\.|bin$|obj$|node_modules$)/.test(entry.name) ? projectsBelow(path, depth + 1) : [];
  });
}

/** The test project that uses the project of the tested file, or else the only one. */
function testProject(repoRoot: string, folder: string): { readonly path: string; readonly framework: (typeof FRAMEWORKS)[number] } {
  const projects = projectsBelow(repoRoot).map((path) => ({ path, text: readContainedText(repoRoot, relative(repoRoot, path)) ?? '' }));
  const tested = projects.filter(({ path }) => folder === dirname(path) || folder.startsWith(`${dirname(path)}/`)).sort((left, right) => right.path.length - left.path.length)[0];
  const candidates = projects.flatMap(({ path, text }) => {
    const framework = FRAMEWORKS.find(({ packages }) => packages.test(text));
    return framework ? [{ path, text, framework }] : [];
  });
  const found = candidates.find(({ text }) => tested && text.replaceAll('\\', '/').includes(`/${basename(tested.path)}"`)) ?? (candidates.length === 1 ? candidates[0] : undefined);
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
    return `if (${call(`AgonWhen${step}`, values, csharpCondition(when))})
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
        var state = new BreakState();
        var tmp = global::System.IO.Path.Combine(global::System.IO.Path.GetTempPath(), global::System.IO.Path.GetRandomFileName());
        global::System.IO.Directory.CreateDirectory(tmp);
        try
        {
            ${call('AgonSetup', 'state, tmp', rule.setup)};
${steps.join('\n').replace(/^/gm, ' '.repeat(12))}
        }
        finally
        {
            ${call('AgonTeardown', 'state, tmp', rule.teardown)};
            global::System.IO.Directory.Delete(tmp, true);
            await global::System.Threading.Tasks.Task.CompletedTask;
        }
    }
}`;
  const name = relative(folder, join(dirname(path), `${basename(rule.file, '.cs')}_${id}Tests.cs`));
  const text = `#nullable disable\n${usingLines([...saved.rule.imports ?? [], framework.using, `static ${namespace ? `${namespace}.` : ''}${helpers}`], source)}\n\n${namespace ? `namespace ${namespace}\n{\n${body}\n}` : body}\n`;
  return { name, source: text, missing: [], hint: `If the compiler cannot reach an internal member, add this to the tested project: [assembly: System.Runtime.CompilerServices.InternalsVisibleTo("${basename(path, '.csproj')}")]` };
}
