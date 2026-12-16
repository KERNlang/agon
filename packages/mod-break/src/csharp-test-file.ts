import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import { csharpCondition, csharpText, csharpType, csharpValue, namespaceOf, recordsOf, usingLines, withState } from './csharp-rule.js';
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
  const projects = projectsBelow(repoRoot).map((path) => ({ path, text: readFileSync(path, 'utf8') }));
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
  const source = readFileSync(join(repoRoot, rule.file), 'utf8');
  const calls = saved.calls ?? [];
  const used = [...new Set(calls.map(({ step }) => step))].sort((left, right) => left - right);
  const inputOf = (step: number): InputSpec => rule.steps[step]!.input ?? { type: 'none' };
  const typeOf = (step: number): string => csharpType(inputOf(step), String(step));
  const method = (returns: string, name: string, parameters: string, body: string): string => {
    const waits = /\bawait\b/.test(body);
    return `    static ${waits ? `async ${returns === 'void' ? 'Task' : `Task<${returns}>`}` : returns} ${name}(${parameters})\n    {\n${body}\n    }`;
  };
  const call = (name: string, values: string, body: string): string => `${/\bawait\b/.test(body) ? 'await ' : ''}${name}(${values})`;
  const steps = calls.map(({ step, value }) => {
    const { name, when, run } = rule.steps[step]!;
    return `            {
                ${typeOf(step)} value = ${csharpValue(inputOf(step), value, String(step))};
                if (${call(`When${step}`, 'state, value, tmp', csharpCondition(when))})
                {
                    current = ${csharpText(name)};
                    ${call(`Run${step}`, 'state, value, tmp', run)};
                    ${call('Check', 'state, tmp', rule.check)};
                }
            }`;
  });
  const methods = [
    method('void', 'Setup', 'BreakState state, string tmp', rule.setup), method('void', 'Check', 'BreakState state, string tmp', rule.check), method('void', 'Teardown', 'BreakState state, string tmp', rule.teardown),
    ...used.flatMap((step) => [
      method('bool', `When${step}`, `BreakState state, ${typeOf(step)} value, string tmp`, csharpCondition(rule.steps[step]!.when)),
      method('void', `Run${step}`, `BreakState state, ${typeOf(step)} value, string tmp`, rule.steps[step]!.run),
    ]),
  ];
  const namespace = namespaceOf(source);
  const body = `${framework.onClass}public class Kept_${id}
{
${withState(rule.declarations)}

${used.flatMap((step) => recordsOf(inputOf(step), String(step))).join('\n')}

    static readonly Dictionary<string, List<object>> kept = new Dictionary<string, List<object>>();
    static string current = "";

    static Exception fail(string code, object expected = null, object actual = null) => throw new Exception($"{code}: expected {expected}, got {actual}");

    static void keep(object value)
    {
        if (!kept.ContainsKey(current)) kept[current] = new List<object>();
        kept[current].Add(value);
    }

${methods.join('\n\n')}

    /// <summary>${rule.statement.replace(/[<&]/g, (character) => character === '<' ? '&lt;' : '&amp;')}</summary>
    ${framework.onMethod}
    public async Task Repeats()
    {
        var state = new BreakState();
        var tmp = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), Path.GetRandomFileName())).FullName;
        try
        {
            ${call('Setup', 'state, tmp', rule.setup)};
${steps.join('\n')}
        }
        finally
        {
            ${call('Teardown', 'state, tmp', rule.teardown)};
            Directory.Delete(tmp, true);
            await Task.CompletedTask;
        }
    }
}`;
  const name = relative(folder, join(dirname(path), `${basename(rule.file, '.cs')}_${id}Tests.cs`));
  const text = `#nullable disable\n${usingLines([...saved.rule.imports ?? [], framework.using], source)}\n\n${namespace ? `namespace ${namespace}\n{\n${body}\n}` : body}\n`;
  return { name, source: text, missing: [], hint: `If the compiler cannot reach an internal member, add this to the tested project: [assembly: System.Runtime.CompilerServices.InternalsVisibleTo("${basename(path, '.csproj')}")]` };
}
