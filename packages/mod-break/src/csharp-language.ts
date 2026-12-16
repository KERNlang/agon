import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { programGuarantees } from '@kernlang/agon-support-worktree';

import { applyFiles, copyFor, filesOf, textOf } from './build-copy.js';
import type { SourceTree } from './bundle.js';
import { callersIn } from './callers.js';
import type { ImportSyntax } from './callers.js';
import { compile, DOTNET_ENV, majorOf, prepareTools, printed, readOutput, referencesIn, runMsbuild, sdkFor } from './csharp-build.js';
import type { CsharpBuild } from './csharp-build.js';
import { CSHARP_DRIVER } from './csharp-driver.js';
import { RULE_PROGRAM } from './csharp-project.js';
import { csharpRuleFile } from './csharp-rule.js';
import type { CsharpRule } from './csharp-rule.js';
import { csharpTestFile } from './csharp-test-file.js';
import { findDotnet, platformFor, usableFrameworks } from './csharp-toolchain.js';
import type { Platform } from './csharp-toolchain.js';
import { runDriver } from './driver-run.js';
import { nextBoxName } from './execute.js';
import type { Runner } from './execute.js';
import { INPUT_INSTRUCTIONS } from './inputs.js';
import type { BuildResult, Examined, LanguageSupport } from './language.js';
import { REACH_PREFIX } from './prove.js';

const RULE_FILE = `${RULE_PROGRAM}.dll`;
const CONFIG_FILE = `${RULE_PROGRAM}.runtimeconfig.json`;

const RULE_FORMAT = `{
  "kind": "invariant" or "no-crash",
  "statement": "one sentence that says what must always hold",
  "file": "changed file", "line": 12, "quote": "the exact text of that line, which the rule is about",
  "imports": ["System.Text"],
  "declarations": "class BreakState { public Cart Cart; public List<long> Expected = new(); }, and static helper methods",
  "setup": "code", "steps": [{"name":"add","input":{"type":"integer","min":-5,"max":100},"when":"code","run":"code"}],
  "check": "code", "teardown": "code"
}`;

const instructions = (): string => `- All code is C# and is compiled into an assembly of its own, inside of a class in the namespace of "file". It reaches public and internal types and members of the project, not private or protected ones. Write line breaks as \\n inside the JSON texts. It already has the using lines of "file" and System, System.Collections.Generic, System.IO, System.Linq, System.Threading and System.Threading.Tasks. "imports" lists other namespaces that the code uses, only from .NET, the project or its packages.
- "declarations" are members of that class. They must declare "class BreakState" with the state of one example in public fields, and helper methods must be static. "setup", "run", "check", "teardown" and "when" are method bodies and see \`state\`, a new BreakState for every example; "setup" fills it. Keep expected values in it. All bodies can use await.
- "run" performs one random step and gets the generated \`value\`. keep(x) inside "run" stores x as a result of the step for later steps. "when" is one boolean expression, or a body that returns a bool, and says whether the step may run now; leave it out for always. "check" runs after every step. "teardown" runs after every example. Only "when" returns something.
- ${INPUT_INSTRUCTIONS}
- The type of \`value\`: integer is long, or ulong or BigInteger when the range needs it, so write \`(int)value\` where the code wants an int; float is double; text is string; bytes is byte[]; choice is string, long, double or bool when all its values are that, otherwise object; list is a List<T>; record is an object with exactly the given field names, such as value.name, and a C# keyword as a name needs an @, such as value.@class; optional is null for nothing, otherwise the value, so a number needs value.Value; result is object and needs a cast.
- Report a broken rule only with fail("short-code", expected, actual). It never returns; write \`throw fail(...)\` where the compiler needs to see that. In an "invariant" rule an exception that nobody catches means the rule itself is wrong. In a "no-crash" rule an exception that the tested code raises in a step is the failure, so catch the ones that the code documents. A failed Debug.Assert is an exception. An exception in another thread, a stack overflow, Environment.FailFast or Environment.Exit ends the process and cannot be judged.
- Available in all bodies: state, fail, tmp (the path of an empty folder, new for every example). Helper methods can call fail too.
- Static state survives between examples, so reset it in "setup".
- There is no network, no new process can start, and there is no file access outside tmp. Code that needs more cannot be tested.
- Do not use the clock, random numbers, hash codes, thread timing or the order of Dictionary and HashSet in compared values. A failure must repeat exactly.`;

const EMPTY_RULE: CsharpRule = { setup: '', check: '', teardown: '', steps: [] };

/** One project and the framework it is built for. */
interface Place { readonly build: CsharpBuild; readonly project: string; readonly framework: string; readonly platform: Platform }

const places = new WeakMap<SourceTree, Map<string, Place | string>>();

/** The closest project file above a file. A text with a space says why there is none. */
function projectOf(tree: SourceTree, path: string): { readonly project: string } | string {
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    const found = [...tree.files].filter((file) => file.endsWith('.csproj') && dirname(file) === folder);
    if (found.length > 1) return `${folder} has more than one project file`;
    if (found.length === 1) return { project: found[0]! };
    if (folder === '.') return 'no .csproj file was found above it';
  }
}

async function restoreProject(build: CsharpBuild, runner: Runner, tree: SourceTree, project: string, all: readonly string[], framework: string): Promise<string | null> {
  const restored = await runMsbuild(build, runner, project, ['restore']);
  if (restored.ok) return null;
  const missing = [...new Set([...restored.output.matchAll(/error NU110[1-3]: Unable to find package ([\w-]+(?:\.[\w-]+)*)/g)].map(([, name]) => name))];
  const tool = missing.length > 0 ? null : /The SDK '([^']+)' specified could not be found/.exec(restored.output)?.[1];
  if (missing.length === 0 && !tool) return restored.reason;
  const only = all.length > 1 && all.some((name) => usableFrameworks([name], majorOf(build.sdk), () => true).length === 0) ? ` -p:TargetFrameworks=${framework}` : '';
  return `a NuGet package is not downloaded (${tool ?? missing.slice(0, 5).join(', ')}), and Agon downloads nothing. Run this once: dotnet restore "${join(tree.repoRoot, project)}"${only}`;
}

async function findPlace(tree: SourceTree, project: string, runner: Runner): Promise<Place | string> {
  if (!/<Project\b[^>]*\bSdk=|<Sdk\b|<Import\b[^>]*\bSdk=/.test(textOf(filesOf(tree), project))) return `${project} has the old project format, which only Visual Studio on Windows can build`;
  const dotnet = findDotnet(tree.repoRoot);
  if (typeof dotnet === 'string') return dotnet;
  const copy = copyFor(runner, 'csharp');
  applyFiles(copy, tree);
  const sdk = await sdkFor(dotnet, tree, copy, runner, dirname(project));
  if (typeof sdk === 'string') return sdk;
  const major = majorOf(sdk);
  const newest = platformFor(dotnet, major);
  if (!newest) return `.NET SDK ${sdk.version} has no reference assemblies or no runtime for net${major}.0`;
  const build = await prepareTools(dotnet, sdk, newest, copy, runner);
  if (typeof build === 'string') return build;
  const described = await runMsbuild(build, runner, project, ['msbuild', '-t:AgonFrameworks']);
  if (!described.ok) return described.reason;
  const all = [...new Set(printed(described.output, 'frameworks').flatMap((line) => decodeURIComponent(line).split(';')).map((name) => name.trim()).filter(Boolean))];
  const framework = usableFrameworks(all, major, (entry) => platformFor(dotnet, entry) !== null)[0];
  if (!framework) return `${project} is made for ${all.join(', ') || 'no framework'}, and the installed .NET SDK ${sdk.version} can build only up to net${major}.0, without Windows, phone and browser variants`;
  const problem = await restoreProject(build, runner, tree, project, all, framework);
  return problem ?? { build, project, framework, platform: platformFor(dotnet, Number(/^net(\d+)\.0$/.exec(framework)?.[1] ?? major)) ?? newest };
}

async function placeOf(tree: SourceTree, path: string, runner: Runner): Promise<Place | string> {
  const found = projectOf(tree, path);
  if (typeof found === 'string') return found;
  const known = places.get(tree) ?? new Map<string, Place | string>();
  places.set(tree, known);
  const place = known.get(found.project) ?? await findPlace(tree, found.project, runner);
  known.set(found.project, place);
  return place;
}

const nameOf = (path: string): string => basename(path).toLowerCase();

async function buildRule(tree: SourceTree, path: string, rule: CsharpRule, runner: Runner, replaced?: ReadonlyMap<string, string>): Promise<BuildResult> {
  const place = await placeOf(tree, path, runner);
  if (typeof place === 'string') return { ok: false, reason: place };
  const { build, project, framework, platform } = place;
  const { copy, tools, packages, dotnet } = build;
  applyFiles(copy, tree, replaced);
  const built = await runMsbuild(build, runner, project, ['build', '--no-restore', '-f', framework], { AgonFile: join(copy.folder, path) });
  if (!built.ok) return { ok: false, reason: built.reason };
  if (printed(built.output, 'source').length === 0) return { ok: false, reason: 'it is not part of the build on this system' };
  const output = printed(built.output, 'output')[0];
  if (!output) return { ok: false, reason: 'the C# build named no output' };
  const used = printed(built.output, 'reference');
  const isWeb = platform.webReferences !== null && used.some((reference) => reference.includes('/Microsoft.AspNetCore.App.Ref/'));
  const own = [...referencesIn(platform.references), ...isWeb ? referencesIn(platform.webReferences!) : []];
  const known = new Set(own.map(nameOf));
  const folder = join(runner.root, `rule-${nextBoxName()}`);
  mkdirSync(folder, { mode: 0o700 });
  const sources = { 'rule.cs': csharpRuleFile(rule, textOf(filesOf(tree), path)), 'driver.cs': CSHARP_DRIVER };
  for (const [name, content] of Object.entries(sources)) writeFileSync(join(folder, name), content);
  const compiled = await compile(build, runner, 'exe', Object.keys(sources).map((name) => join(folder, name)), [...own, ...used.filter((reference) => !known.has(nameOf(reference)))], [tools, folder, copy.target, packages, dotnet.root]);
  if (!compiled.ok) return { ok: false, reason: compiled.reason };
  const config = { runtimeOptions: { framework: { name: isWeb ? 'Microsoft.AspNetCore.App' : 'Microsoft.NETCore.App', version: platform.version }, configProperties: { 'System.GC.Server': false } } };
  return { ok: true, program: { ...readOutput(copy, output), [RULE_FILE]: compiled.program!, [CONFIG_FILE]: JSON.stringify(config) } };
}

const prepare: LanguageSupport['prepare'] = (runner, program, rule) => {
  const dotnet = findDotnet();
  if (typeof dotnet === 'string') throw new Error(dotnet);
  const folder = join(runner.root, `program-${nextBoxName()}`);
  mkdirSync(folder, { mode: 0o700 });
  for (const [name, content] of Object.entries(program)) writeFileSync(join(folder, name), content);
  return (parameters) => runDriver(runner, rule, {
    program: (boxDir) => ({ program: dotnet.program, args: ['exec', join(folder, RULE_FILE)], boxDir, read: [dotnet.root, folder], env: { ...DOTNET_ENV, DOTNET_ROOT: dotnet.root } }),
    refusalsInText: false,
  }, parameters);
};

async function problemWith(tree: SourceTree, path: string, runner: Runner): Promise<string | null> {
  const built = await buildRule(tree, path, EMPTY_RULE, runner);
  if (!built.ok) return built.reason;
  const run = await prepare(runner, built.program, { kind: 'invariant', steps: [] })({ seed: 0, runs: 0 });
  if (run.kind === 'no-result') return run.reason;
  return run.result.blocked.length > 0 ? `blocked by the sandbox (${run.result.blocked.join('; ')})` : null;
}

async function examine(tree: SourceTree, paths: readonly string[], runner: Runner): Promise<Examined> {
  const unusable: Array<{ path: string; reason: string }> = [];
  const notes = new Set<string>();
  for (const path of paths) {
    const problem = await problemWith(tree, path, runner);
    if (problem !== null) { unusable.push({ path, reason: `could not run: ${problem}` }); continue; }
    const { build, project, framework } = await placeOf(tree, path, runner) as Place;
    notes.add(`.NET SDK ${build.sdk.version} was used, from ${build.dotnet.root}, and ${project} was built for ${framework}. Build logic and source generators of the project and its packages ran in the locked build step`);
  }
  return { unusable, notes: [...notes] };
}

const indentOf = (line: string): number => line.length - line.trimStart().length;
const CONTROL = /^\s*(?:\}\s*)?(?:if|else|for|foreach|while|do|switch|case|default|try|catch|finally|using|lock|fixed|checked|unchecked|unsafe|get|set|init|add|remove|return|await|var)\b/;
/** A name with a type or a modifier before it, and a list of parameters. */
const MEMBER = /^[^(=]*[\w>\])?]\s+\w[\w.]*(?:<[^(]*>)?\s*\(/;
const TYPE = /\b(?:class|struct|interface|record|enum|namespace)\s+\w/;

/** The closest member around a line, found by indentation. The opening brace can be on a line of its own. */
export function csharpFunctionAt(source: string, line: number): readonly [number, number] {
  const lines = source.split('\n');
  let indent = indentOf(lines[line - 1] ?? '') + 1;
  for (let start = line - 1; start >= 0; start -= 1) {
    const text = lines[start]!;
    if (!text.trim() || /^\s*[{})\]#[]/.test(text) || indentOf(text) >= indent) continue;
    indent = indentOf(text);
    if (TYPE.test(text)) break;
    if (CONTROL.test(text) || !MEMBER.test(text) || (/;\s*$/.test(text) && !text.includes('=>'))) continue;
    const end = lines.findIndex((entry, index) => index > start && indentOf(entry) === indent && /^\s*\}/.test(entry));
    if (end + 1 >= line) return [start + 1, end + 1];
    if (start === line - 1) return [line, line];
  }
  return [line, line];
}

const SYNTAX: ImportSyntax = {
  file: /\.cs$/, importLine: /^\s*(?:global\s+)?using\s+[\w.=\s]+;/,
  exportedNames: (source) => [...source.matchAll(/^\s*(?:(?:public|internal|static|sealed|abstract|partial|async|virtual|override|readonly)\s+)+(?:(?:class|struct|interface|record|enum)\s+(\w+)|[\w<>[\],.?]+\s+(\w+)\s*[(<{])/gm)].map(([, type, member]) => (type ?? member)!),
  // Members are used without any import.
  importedNames: (source, _modules, exported) => [...exported].filter((name) => new RegExp(`\\b${name}\\b`).test(source)),
};

const withoutEnding = (path: string): string => basename(path, '.cs').replace(/Tests?$/, '');

export const CSHARP_SUPPORT: LanguageSupport = {
  id: 'cs', usesDriver: true, namesModules: false, reservedNames: new Set(), ruleFormat: RULE_FORMAT, instructions,
  callersOf: (tree, changed, sources, maxChars) => callersIn(SYNTAX, tree, changed, sources, maxChars),
  isTestOf: (path, source, changed) => /Tests?\.cs$/.test(path) && changed.some((file) => new RegExp(`\\b${withoutEnding(file).replace(/\W/g, '\\W')}\\b`).test(source) || withoutEnding(path) === withoutEnding(file)),
  guarantees: ({ kind }) => [
    'build logic and source generators of the project and of its packages run in a separate, locked build step: without network, secrets or host variables; it reads a copy of the checkout, the .NET SDK and downloaded packages, writes only to temporary folders and cannot start any process',
    'code that runs in the build step could change the program under test, and with it the result',
    'a rule then reads only system files, .NET and its own program', ...programGuarantees(kind),
    'C# code is watched for the exceptions that a refused call raises; native code is not',
  ],
  examine, session: (action) => action(),
  build: (tree, rule, runner, replaced) => buildRule(tree, rule.modules[0]!.path, rule, runner, replaced),
  buildTarget: (tree, rule, runner) => buildRule(tree, rule.modules[0]!.path, EMPTY_RULE, runner),
  prepare,
  planting: {
    functionAt: csharpFunctionAt, crash: 'if (true) throw new global::System.Exception("planted");',
    reach: (line) => `if (global::System.AppDomain.CurrentDomain.GetData("${REACH_PREFIX}${line}") == null) { global::System.AppDomain.CurrentDomain.SetData("${REACH_PREFIX}${line}", ""); global::System.IO.File.WriteAllText("${REACH_PREFIX}${line}", ""); }`,
  },
  testFile: (rule, saved, repoRoot, folder, suffix) => csharpTestFile(rule, saved, repoRoot, folder, suffix),
};
