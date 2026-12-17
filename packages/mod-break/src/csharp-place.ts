import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { ProgramInvocation } from '@kernlang/agon-support-worktree';

import { applyFiles, copyFor, filesOf, textOf } from './build-copy.js';
import type { BuildCopy } from './build-copy.js';
import type { SourceTree } from './bundle.js';
import { compile, DOTNET_ENV, majorOf, prepareTools, printed, readOutput, referencesIn, runMsbuild, sdkFor } from './csharp-build.js';
import type { CsharpBuild } from './csharp-build.js';
import { RULE_PROGRAM } from './csharp-project.js';
import { findDotnet, platformFor, usableFrameworks } from './csharp-toolchain.js';
import type { Platform } from './csharp-toolchain.js';
import { nextBoxName, shellQuoted } from './execute.js';
import type { Runner } from './execute.js';
import type { BuildResult, Program } from './language.js';

const RULE_FILE = `${RULE_PROGRAM}.dll`;
const CONFIG_FILE = `${RULE_PROGRAM}.runtimeconfig.json`;

/** One project and the framework it is built for. */
export interface Place {
  readonly build: CsharpBuild;
  readonly project: string;
  readonly framework: string;
  readonly platform: Platform;
  /** Gets the packages again when another tree was built in between. The text says what is missing. */
  restore(): Promise<string | null>;
}

const places = new WeakMap<SourceTree, Map<string, Place | string>>();

/** The state of each project file and its settings at the last restore, whose result all trees share. */
const restored = new WeakMap<BuildCopy, Map<string, string>>();

const settingsOf = (tree: SourceTree): string => JSON.stringify(Object.entries(filesOf(tree)).filter(([path]) => /\.(?:csproj|props|targets|config)$|(?:^|\/)global\.json$/i.test(path)));

const decoded = (text: string): string => { try { return decodeURIComponent(text); } catch { return text; } };

/** The closest project file above a file, or why there is none. */
function projectOf(tree: SourceTree, path: string): { readonly project: string } | string {
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    const found = [...tree.files].filter((file) => file.endsWith('.csproj') && dirname(file) === folder);
    if (found.length > 1) return `${folder} has more than one project file`;
    if (found.length === 1) return { project: found[0]! };
    if (folder === '.') return 'no .csproj file was found above it';
  }
}

async function restoreProject(build: CsharpBuild, runner: Runner, tree: SourceTree, project: string, all: readonly string[], framework: string): Promise<string | null> {
  const known = restored.get(build.copy) ?? new Map<string, string>();
  restored.set(build.copy, known);
  const settings = settingsOf(tree);
  if (known.get(project) === settings) return null;
  known.delete(project);
  const run = await runMsbuild(build, runner, project, ['restore']);
  if (run.ok) known.set(project, settings);
  if (run.ok) return null;
  const missing = [...new Set([...run.output.matchAll(/error NU110[1-3]: Unable to find package ([\w-]+(?:\.[\w-]+)*)/g)].map(([, name]) => name))];
  const tool = missing.length > 0 ? null : /The SDK '([^']+)' specified could not be found/.exec(run.output)?.[1];
  if (missing.length === 0 && !tool) return run.reason;
  const only = all.length > 1 && all.some((name) => usableFrameworks([name], majorOf(build.sdk), () => true).length === 0) ? ` -p:TargetFrameworks=${framework}` : '';
  return `a NuGet package is not downloaded (${tool ?? missing.slice(0, 5).join(', ')}), and Agon downloads nothing. Run this once: dotnet restore ${shellQuoted(join(tree.repoRoot, project))}${only}`;
}

async function findPlace(tree: SourceTree, project: string, runner: Runner): Promise<Place | string> {
  if (!/<Project\b[^>]*\bSdk\s*=|<Sdk\b|<Import\b[^>]*\bSdk\s*=/.test(textOf(filesOf(tree), project))) return `${project} has the old project format, which only Visual Studio on Windows can build`;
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
  const all = [...new Set(printed(described.output, 'frameworks').flatMap((line) => decoded(line).split(';')).map((name) => name.trim()).filter(Boolean))];
  const framework = usableFrameworks(all, major, (entry) => platformFor(dotnet, entry) !== null)[0];
  if (!framework) return `${project} is made for ${all.join(', ') || 'no framework'}, and the installed .NET SDK ${sdk.version} can build only up to net${major}.0, without Windows, phone and browser variants`;
  const restore = (): Promise<string | null> => restoreProject(build, runner, tree, project, all, framework);
  return await restore() ?? { restore, build, project, framework, platform: platformFor(dotnet, Number(/^net(\d+)\.0$/.exec(framework)?.[1] ?? major)) ?? newest };
}

export async function placeOf(tree: SourceTree, path: string, runner: Runner): Promise<Place | string> {
  const found = projectOf(tree, path);
  if (typeof found === 'string') return found;
  const known = places.get(tree) ?? new Map<string, Place | string>();
  places.set(tree, known);
  const place = known.get(found.project) ?? await findPlace(tree, found.project, runner);
  known.set(found.project, place);
  return place;
}

const nameOf = (path: string): string => basename(path).toLowerCase();

/** Builds the project of a file, and then a program of our own from `sources` that uses it. */
export async function buildProgram(tree: SourceTree, path: string, sources: Readonly<Record<string, string>>, runner: Runner, replaced?: ReadonlyMap<string, string>): Promise<BuildResult> {
  const place = await placeOf(tree, path, runner);
  if (typeof place === 'string') return { ok: false, reason: place };
  const { build, project, framework, platform } = place;
  const { copy, tools, packages, dotnet } = build;
  applyFiles(copy, tree, replaced);
  const problem = await place.restore();
  if (problem) return { ok: false, reason: problem };
  const built = await runMsbuild(build, runner, project, ['build', '--no-restore', '-f', framework], { AgonFile: join(copy.folder, path) });
  if (!built.ok) return { ok: false, reason: built.reason };
  if (printed(built.output, 'source').length === 0) return { ok: false, reason: 'it is not part of the build on this system' };
  const output = printed(built.output, 'output')[0];
  if (!output) return { ok: false, reason: 'the C# build named no output' };
  const used = printed(built.output, 'reference');
  const web = used.some((reference) => reference.includes('/Microsoft.AspNetCore.App.Ref/')) ? platform.web : null;
  const own = [...referencesIn(platform.references), ...web ? referencesIn(web.references) : []];
  const known = new Set(own.map(nameOf));
  const folder = join(runner.root, `rule-${nextBoxName()}`);
  mkdirSync(folder, { mode: 0o700 });
  for (const [name, content] of Object.entries(sources)) writeFileSync(join(folder, name), content);
  const compiled = await compile(build, runner, 'exe', Object.keys(sources).map((name) => join(folder, name)), [...own, ...used.filter((reference) => !known.has(nameOf(reference)))], [tools, folder, copy.folder, copy.target, packages, dotnet.root]);
  if (!compiled.ok) return { ok: false, reason: compiled.reason };
  const config = { runtimeOptions: { framework: web ? { name: 'Microsoft.AspNetCore.App', version: web.version } : { name: 'Microsoft.NETCore.App', version: platform.version }, configProperties: { 'System.GC.Server': false } } };
  try {
    return { ok: true, program: { ...readOutput(copy, output, Number.parseInt(platform.framework.slice(3), 10)), [RULE_FILE]: compiled.program!, [CONFIG_FILE]: JSON.stringify(config) } };
  } catch (error) { return { ok: false, reason: (error as Error).message }; }
}

/** Writes a built program and says how it starts in a box. */
export function startOf(runner: Runner, program: Program): (boxDir: string) => ProgramInvocation {
  const dotnet = findDotnet();
  if (typeof dotnet === 'string') throw new Error(dotnet);
  const folder = join(runner.root, `program-${nextBoxName()}`);
  mkdirSync(folder, { mode: 0o700 });
  for (const [name, content] of Object.entries(program)) writeFileSync(join(folder, name), content);
  return (boxDir) => ({ program: dotnet.program, args: ['exec', join(folder, RULE_FILE)], boxDir, read: [dotnet.root, folder], env: { ...DOTNET_ENV, DOTNET_ROOT: dotnet.root } });
}
