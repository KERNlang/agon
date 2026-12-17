import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { runProgramSandboxed } from '@kernlang/agon-support-worktree';
import type { SandboxRunResult } from '@kernlang/agon-support-worktree';

import type { BuildCopy } from './build-copy.js';
import type { SourceTree } from './bundle.js';
import { readContainedText, readMade } from './contained-read.js';
import { COMPILER, COMPILER_FILE, escaped, FRIEND, FRIEND_FILE, KEY, KEY_FILE, leftOut, PROPS, PROPS_FILE, RULE_PROGRAM, TARGETS, TARGETS_FILE } from './csharp-project.js';
import { bestLibraries } from './csharp-toolchain.js';
import type { Dotnet, DotnetSdk, Platform } from './csharp-toolchain.js';
import { MAX_BUILD_OUTPUT_BYTES, nextBoxName, OutOfTime, STOP_REASONS } from './execute.js';
import type { Runner } from './execute.js';
import type { Program } from './language.js';

const BUILD_TIME_FACTOR = 5;
const BUILD_MEMORY_MB = 4096;
const MAX_PROGRAM_BYTES = 256 * 1024 * 1024;
const MAX_ERRORS = 3;
const LIBRARY = /^[\w.+-]+\.(?:dll|so|dylib)$/;

export interface Step { readonly ok: boolean; readonly output: string; readonly reason: string }

export interface CsharpBuild {
  readonly dotnet: Dotnet;
  readonly sdk: DotnetSdk;
  readonly copy: BuildCopy;
  /** With the files that Agon adds. The build can only read it. */
  readonly tools: string;
  /** Downloaded NuGet packages. */
  readonly packages: string;
}

interface Start {
  /** Default: a new empty folder, the only one that it can write to without `target`. */
  readonly cwd?: string;
  readonly read: readonly string[];
  readonly target?: string;
  readonly packages?: string;
  /** Left out of the paths in error texts. */
  readonly folder: string;
}

export const DOTNET_ENV = { DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', DOTNET_CLI_UI_LANGUAGE: 'en', DOTNET_EnableDiagnostics: '0' } as const;

/** Why the tool failed, in its own words, with paths relative to the repository. */
function problemOf({ stopped, stdout, stderr, exitCode }: SandboxRunResult, folder: string): string {
  if (stopped) return `the C# build was stopped: ${STOP_REASONS[stopped]}`;
  const lines = `${stdout}\n${stderr}`.replaceAll(`${folder}/`, '').split('\n').map((line) => line.replace(/ \[[^[\]]*\]$/, '').trim());
  const errors = [...new Set(lines.filter((line) => /\berror\b.*: /.test(line)))];
  if (errors.length > 0) return errors.slice(0, MAX_ERRORS).join('; ').slice(0, 800);
  if (exitCode > 128) return `the C# build crashed with code ${exitCode}`;
  return lines.find((line) => /^\S*Exception: /.test(line))?.slice(0, 800) ?? lines.filter(Boolean).at(-1) ?? `the C# build ended with code ${exitCode}`;
}

async function runDotnet(dotnet: Dotnet, runner: Runner, args: readonly string[], { cwd, read, target, packages, folder }: Start): Promise<Step & { readonly box: string }> {
  runner.signal.throwIfAborted();
  const remaining = runner.deadline - Date.now();
  if (remaining <= 0) throw new OutOfTime();
  const boxDir = join(runner.root, nextBoxName());
  // Without this file, NuGet first asks for a lock of the whole system, which .NET 8 keeps in /tmp. The Linux sandbox has no /tmp.
  const migrations = join(boxDir, 'home/.local/share/NuGet/Migrations');
  mkdirSync(migrations, { recursive: true, mode: 0o700 });
  writeFileSync(join(migrations, '1'), '');
  // Without it, NuGet names its folder after the user. The Linux sandbox has no list of users, and NuGet then tries again without end.
  const NUGET_SCRATCH = join(boxDir, 'tmp/NuGetScratch');
  const run = await runProgramSandboxed(runner.sandbox, {
    program: dotnet.program, args, boxDir, read: [dotnet.root, ...read], ...cwd ? { cwd } : {}, ...target ? { cacheDir: target } : {},
    env: {
      ...DOTNET_ENV, DOTNET_ROOT: dotnet.root, DOTNET_CLI_HOME: join(boxDir, 'home'), DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false',
      DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: 'false', MSBUILDDISABLENODEREUSE: '1', NUGET_SCRATCH, ...packages ? { NUGET_PACKAGES: packages } : {},
    },
  }, { timeoutMs: Math.min(remaining, runner.processMs * BUILD_TIME_FACTOR), memoryMb: Math.max(runner.memoryMb, BUILD_MEMORY_MB), signal: runner.signal, maxOutputBytes: MAX_BUILD_OUTPUT_BYTES });
  runner.signal.throwIfAborted();
  const ok = run.exitCode === 0 && !run.stopped;
  return { ok, output: run.stdout, reason: ok ? '' : problemOf(run, folder), box: boxDir };
}

/** The .NET SDK that the project gets, after its own global.json. */
export async function sdkFor(dotnet: Dotnet, tree: SourceTree, copy: BuildCopy, runner: Runner, folder: string): Promise<DotnetSdk | string> {
  const asked = await runDotnet(dotnet, runner, ['--version'], { cwd: join(copy.folder, folder), read: [copy.folder], folder: copy.folder });
  const version = asked.output.trim().split('\n').at(-1);
  const sdk = dotnet.sdks.find((entry) => entry.version === version);
  if (asked.ok && sdk) return sdk;
  for (let current = folder; ; current = dirname(current)) {
    const path = current === '.' ? 'global.json' : `${current}/global.json`;
    if (tree.files.has(path)) {
      const wanted = /"version"\s*:\s*"([\w.-]+)"/.exec(readContainedText(copy.folder, path) ?? '')?.[1];
      return `${path} asks for .NET SDK ${wanted ?? 'of another version'}, and only ${dotnet.sdks.map((entry) => entry.version).join(', ')} is installed`;
    }
    if (current === '.') return asked.ok ? `the .NET SDK ${version} that starts here is not in ${dotnet.root}` : `the .NET SDK does not start: ${asked.reason}`;
  }
}

/** Writes the added files and compiles the compiler task for this SDK. No code of the project takes part. */
export async function prepareTools(dotnet: Dotnet, sdk: DotnetSdk, platform: Platform, copy: BuildCopy, runner: Runner): Promise<CsharpBuild | string> {
  const tools = join(runner.root, `csharp-tools-${sdk.version}`);
  const packages = process.env.NUGET_PACKAGES || join(homedir(), '.nuget/packages');
  const build = { dotnet, sdk, copy, tools, packages: existsSync(packages) ? realpathSync(packages) : join(tools, 'none') };
  if (existsSync(join(tools, COMPILER_FILE))) return build;
  mkdirSync(join(tools, 'none'), { recursive: true, mode: 0o700 });
  for (const [name, content] of [[PROPS_FILE, PROPS], [TARGETS_FILE, TARGETS], [FRIEND_FILE, FRIEND], [KEY_FILE, KEY], ['compiler.cs', COMPILER]] as const) writeFileSync(join(tools, name), content);
  const task = 'Roslyn/Microsoft.Build.Tasks.CodeAnalysis.dll';
  copyFileSync(join(sdk.folder, task), join(tools, 'Microsoft.Build.Tasks.CodeAnalysis.dll'));
  const compiled = await compile(build, runner, 'library', [join(tools, 'compiler.cs')], [
    ...referencesIn(platform.references), ...['Microsoft.Build.Framework.dll', 'Microsoft.Build.Utilities.Core.dll', task].map((name) => join(sdk.folder, name)),
  ], [tools]);
  if (!compiled.ok) return `the compiler of .NET SDK ${sdk.version} cannot be used: ${compiled.reason}`;
  writeFileSync(join(tools, COMPILER_FILE), compiled.program!);
  return build;
}

export const referencesIn = (folder: string): string[] => readdirSync(folder).filter((name) => name.endsWith('.dll')).map((name) => join(folder, name));

/** Only the compiler runs here, with the lock of a rule. */
export async function compile({ dotnet, sdk }: CsharpBuild, runner: Runner, kind: 'library' | 'exe', sources: readonly string[], references: readonly string[], read: readonly string[]): Promise<Step & { readonly program: Uint8Array | null }> {
  if ([...sources, ...references].some((path) => /["\p{Cc}]/u.test(path))) return { ok: false, output: '', reason: 'a path in the C# build has a quote or a control character', program: null };
  const listed = join(runner.root, `${nextBoxName()}.rsp`);
  const name = kind === 'exe' ? `${RULE_PROGRAM}.dll` : COMPILER_FILE;
  const quoted = (option: string, path: string): string => `${option}"${path}"`;
  writeFileSync(listed, [
    '-nologo', '-noconfig', '-nostdlib+', `-target:${kind}`, '-langversion:latest', '-unsafe+', '-warn:0', '-nullable:disable', '-debug:embedded', `-out:${name}`,
    ...kind === 'exe' ? ['-publicsign+', quoted('-keyfile:', join(read[0]!, KEY_FILE))] : [],
    ...references.map((path) => quoted('-r:', path)), ...sources.map((path) => quoted('', path)),
  ].join('\n'));
  const step = await runDotnet(dotnet, runner, ['exec', join(sdk.folder, 'Roslyn/bincore/csc.dll'), '-noconfig', `@${listed}`], { read: [listed, ...read], folder: dirname(sources[0]!) });
  return { ...step, program: step.ok ? readMade(join(step.box, name), MAX_PROGRAM_BYTES) : null };
}

/** Runs MSBuild, which also runs build logic of the project and its packages. On macOS it cannot start any process. */
export function runMsbuild(build: CsharpBuild, runner: Runner, project: string, args: readonly string[], properties: Readonly<Record<string, string>> = {}): Promise<Step> {
  const { dotnet, sdk, copy, tools, packages } = build;
  const settings = {
    AgonTarget: copy.target, AgonFolder: `${copy.folder}/`, AgonLeftOut: leftOut(majorOf(sdk)), AgonProject: join(copy.folder, project), DirectoryBuildPropsPath: join(tools, PROPS_FILE), DirectoryBuildTargetsPath: join(tools, TARGETS_FILE),
    RestoreSources: join(tools, 'none'), NuGetAudit: 'false', UseSharedCompilation: 'false', UseAppHost: 'false', UseArtifactsOutput: 'false', Configuration: 'Debug',
    TreatWarningsAsErrors: 'false', WarningsAsErrors: '', RunAnalyzers: 'false', GenerateDocumentationFile: 'false', GeneratePackageOnBuild: 'false',
    EnableSourceControlManagerQueries: 'false', EnableSourceLink: 'false', MinVerSkip: 'true', ...properties,
  };
  return runDotnet(dotnet, runner, [
    args[0]!, project.slice(project.lastIndexOf('/') + 1), ...args.slice(1), '-noAutoResponse', '-nodeReuse:false', '-m:1', '-nologo', '-v:m',
    ...Object.entries(settings).map(([name, value]) => `-p:${name}=${escaped(value)}`),
  ], { cwd: join(copy.folder, dirname(project)), read: [copy.folder, tools, packages], folder: copy.folder, target: copy.target, packages });
}

export const majorOf = ({ version }: DotnetSdk): number => Number.parseInt(version, 10);

/** The lines that Agon's own targets print. Build logic of the project could print them too, so nothing here is trusted. */
export const printed = (output: string, name: string): string[] => output.split('\n').map((line) => line.trim()).filter((line) => line.startsWith(`agon-${name}|`)).map((line) => line.slice(name.length + 6)).filter(Boolean);

const nativeFolders = (): string[] => {
  const system = process.platform === 'darwin' ? 'osx' : 'linux';
  return ['unix', system, `${system}-${process.arch}`];
};

/** The libraries of a build for .NET `major`, without folders. Those for this system replace the general ones. */
export function readOutput(copy: BuildCopy, output: string, major: number): Program {
  const inside = (path: string): boolean => existsSync(path) && realpathSync(path) === path && path.startsWith(copy.target + sep) && lstatSync(path).isDirectory();
  const folder = output.replace(/\/+$/, '');
  if (!inside(folder)) throw new Error('the C# build wrote its output to another folder');
  const program: Record<string, Uint8Array> = {};
  let left = MAX_PROGRAM_BYTES;
  const add = (from: string): void => {
    for (const name of readdirSync(from).filter((entry) => LIBRARY.test(entry))) {
      program[name] = readMade(join(from, name), left);
      left -= program[name].length;
    }
  };
  add(folder);
  for (const runtime of nativeFolders().map((name) => join(folder, 'runtimes', name)).filter(inside)) {
    if (inside(join(runtime, 'native'))) add(join(runtime, 'native'));
    const libraries = join(runtime, 'lib');
    const framework = inside(libraries) ? bestLibraries(readdirSync(libraries), major) : undefined;
    if (framework && inside(join(libraries, framework))) add(join(libraries, framework));
  }
  return program;
}
