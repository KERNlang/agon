import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';

export interface DotnetSdk { readonly version: string; readonly folder: string }

export interface Dotnet {
  readonly root: string;
  readonly program: string;
  /** Newest first. */
  readonly sdks: readonly DotnetSdk[];
}

const USUAL_FOLDERS = ['/usr/local/share/dotnet', '/opt/homebrew/opt/dotnet/libexec', '/usr/share/dotnet', '/usr/lib/dotnet', join(homedir(), '.dotnet')];

const numbers = (text: string): number[] => text.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);

/** Newest first. A version such as 9.0.100-rc.1 comes before its release. */
export function byVersion(left: string, right: string): number {
  const [a, b] = [left, right].map((version) => {
    const [, release, preview] = /^([^-]*)-?(.*)$/.exec(version)!;
    return [...numbers(release!).slice(0, 3), preview ? 0 : 1, ...numbers(preview!)];
  }) as [number[], number[]];
  const at = [...a, ...b].findIndex((_, index) => (a[index] ?? 0) !== (b[index] ?? 0));
  return at < 0 ? 0 : (b[at] ?? 0) - (a[at] ?? 0);
}

const versionsIn = (folder: string): string[] => existsSync(folder) ? readdirSync(folder).filter((name) => /^\d+\.\d+\.\d+/.test(name)).sort(byVersion) : [];

/** Finds the installation without starting it. A text says why there is none. */
export function findDotnet(repoRoot?: string): Dotnet | string {
  const programs = [process.env.DOTNET_ROOT ?? '', ...(process.env.PATH ?? '').split(':')].filter((entry) => entry.startsWith('/')).map((entry) => join(entry, 'dotnet')).filter((path) => existsSync(path));
  const folders = [...programs.map((path) => dirname(realpathSync(path))), ...USUAL_FOLDERS.filter((path) => existsSync(path)).map((path) => realpathSync(path))];
  const root = folders.find((folder) => existsSync(join(folder, 'dotnet')) && existsSync(join(folder, 'sdk')));
  if (root === undefined) return 'no .NET SDK was found on the PATH or in its usual folders';
  if (repoRoot !== undefined) {
    const own = realpathSync(repoRoot);
    if (root === own || root.startsWith(own + sep)) return `${root} is a folder of the repository`;
  }
  const sdks = versionsIn(join(root, 'sdk')).map((version) => ({ version, folder: join(root, 'sdk', version) }));
  return sdks.length > 0 ? { root, program: join(root, 'dotnet'), sdks } : `${root} has no .NET SDK, only a runtime`;
}

export interface Platform { readonly framework: string; readonly version: string; readonly references: string; readonly web: { readonly version: string; readonly references: string } | null }

/** What a rule itself is compiled for and runs on. `major` is the newest version that fits, because a library can be used by a newer program. */
export function platformFor(dotnet: Dotnet, major: number): Platform | null {
  const newest = (name: string): string | undefined => versionsIn(join(dotnet.root, name)).find((version) => Number.parseInt(version, 10) === major);
  const [references, runtime, webReferences, webRuntime] = ['packs/Microsoft.NETCore.App.Ref', 'shared/Microsoft.NETCore.App', 'packs/Microsoft.AspNetCore.App.Ref', 'shared/Microsoft.AspNetCore.App'].map(newest);
  if (!references || !runtime) return null;
  const folder = (pack: string, version: string): string => join(dotnet.root, 'packs', pack, version, 'ref', `net${major}.0`);
  return {
    framework: `net${major}.0`, version: runtime, references: folder('Microsoft.NETCore.App.Ref', references),
    web: webReferences && webRuntime ? { version: webRuntime, references: folder('Microsoft.AspNetCore.App.Ref', webReferences) } : null,
  };
}

/** The one folder of a package that a program for .NET `major` loads, as NuGet chooses it. */
export function bestLibraries(frameworks: readonly string[], major: number): string | undefined {
  const rank = (framework: string): number => {
    const [, family, version] = /^(net|netcoreapp|netstandard)(\d+\.\d+)$/.exec(framework) ?? [];
    if (!family || Number(version) > major || (family === 'net' && Number(version) < 5)) return 0;
    return Number(version) + (family === 'netstandard' ? 0 : 100);
  };
  return frameworks.filter((name) => rank(name) > 0).sort((left, right) => rank(right) - rank(left))[0];
}

/** The frameworks of a project that can be built here, the best one first. Windows, phone and browser variants are not among them. */
export function usableFrameworks(frameworks: readonly string[], major: number, hasPlatform: (major: number) => boolean): string[] {
  const rank = (framework: string): number | null => {
    const modern = /^net(\d+)\.0$/.exec(framework)?.[1];
    if (modern && Number(modern) >= 5) return Number(modern) > major ? null : hasPlatform(Number(modern)) ? 1000 + Number(modern) : Number(modern);
    const standard = /^netstandard(\d\.\d)$/.exec(framework)?.[1];
    if (standard) return 100 + Number(standard);
    return /^netcoreapp\d\.\d$/.test(framework) ? 1 : null;
  };
  return frameworks.flatMap((name) => { const value = rank(name); return value === null ? [] : [{ name, value }]; }).sort((left, right) => right.value - left.value).map(({ name }) => name);
}
