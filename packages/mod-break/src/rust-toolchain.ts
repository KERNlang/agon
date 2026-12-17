import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import type { SourceTree } from './bundle.js';
import { readContainedText } from './contained-read.js';

/** What the compiler needs to make a program. */
export interface RustLinker { readonly starts: readonly string[]; readonly read: readonly string[]; readonly env: Readonly<Record<string, string>> }

export interface RustToolchain {
  readonly root: string;
  readonly version: string;
  readonly triple: string;
  /** Real folder with the downloaded dependencies, or an empty text. */
  readonly cargoHome: string;
  readonly linker: RustLinker;
}

const COMMAND_LINE_TOOLS = '/Library/Developer/CommandLineTools';
const CHANNEL = /^[\w.-]+$/;

const isBelow = (folder: string, path: string): boolean => path === folder || path.startsWith(folder + sep);

function readText(path: string): string | null {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

/** The channel of the closest toolchain file. Throws for one that names a folder, because the repository could bring its own compiler. */
function wantedChannel(tree: SourceTree, folder: string): string | null {
  for (let current = folder; ; current = dirname(current)) {
    for (const name of ['rust-toolchain', 'rust-toolchain.toml']) {
      const path = current === '.' ? name : `${current}/${name}`;
      const text = tree.files.has(path) ? readContainedText(tree.root, path) : null;
      if (text === null) continue;
      const channel = /^\s*channel\s*=\s*["']([^"']+)["']/m.exec(text)?.[1] ?? (/[[=]/.test(text) ? null : text.trim());
      if (channel === null && !/^\s*path\s*=/m.test(text)) continue;
      if (channel === null || !CHANNEL.test(channel)) throw new Error(`${path} names no released toolchain`);
      return channel;
    }
    if (current === '.') return null;
  }
}

const versionParts = (name: string): number[] => (/^\d+(?:\.\d+)*/.exec(name)?.[0] ?? '').split('.').map(Number);
const newestFirst = (left: string, right: string): number => {
  const [a, b] = [versionParts(left), versionParts(right)];
  return (b[0]! - a[0]!) || ((b[1] ?? 0) - (a[1] ?? 0)) || ((b[2] ?? 0) - (a[2] ?? 0));
};

/** Folder names below `toolchains` look like `1.80.1-aarch64-apple-darwin`. */
function installedFor(channel: string, installed: readonly string[]): string | undefined {
  return installed.find((name) => name === channel) ?? installed.find((name) => name.startsWith(`${channel}-`) && !/^\d/.test(name.slice(channel.length + 1)))
    ?? (/^\d+\.\d+$/.test(channel) ? installed.filter((name) => name.startsWith(`${channel}.`)).sort(newestFirst)[0] : undefined);
}

function macosLinker(): RustLinker | string {
  let [tools, sdk] = [join(COMMAND_LINE_TOOLS, 'usr'), join(COMMAND_LINE_TOOLS, 'SDKs/MacOSX.sdk')];
  if (![join(tools, 'bin/clang'), join(tools, 'bin/ld'), sdk].every(existsSync)) {
    const find = (...args: string[]): string => execFileSync('/usr/bin/xcrun', args, { cwd: '/', encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    try { [tools, sdk] = [dirname(dirname(find('-f', 'clang'))), find('--show-sdk-path')]; } catch { return 'Rust needs a linker. Install one with: xcode-select --install'; }
  }
  const [clang, ld] = [join(tools, 'bin/clang'), join(tools, 'bin/ld')];
  if (![clang, ld, sdk].every(existsSync)) return 'Rust needs a linker. Install one with: xcode-select --install';
  return { starts: [clang, ld], read: [tools, sdk], env: { SDKROOT: sdk, CC: clang } };
}

/** Distributions make `cc` a link through /etc/alternatives, which the sandbox does not show. So Cargo and build scripts get the real programs. */
function linuxLinker(): RustLinker | string {
  if (!existsSync('/usr/bin/cc')) return 'Rust needs a linker, and /usr/bin/cc was not found';
  const [cc, cxx] = ['/usr/bin/cc', '/usr/bin/c++'].map((path) => existsSync(path) ? realpathSync(path) : '');
  return { starts: [cc!, cxx!].filter(Boolean), read: [], env: { CC: cc!, ...cxx ? { CXX: cxx } : {} } };
}

/** Finds an installed toolchain without rustup, which could download one. A text says why there is none. */
export function findRust(tree: SourceTree, folder: string): RustToolchain | string {
  const own = realpathSync(tree.repoRoot);
  const home = process.env.RUSTUP_HOME || join(homedir(), '.rustup');
  const folders = join(home, 'toolchains');
  let wanted: string | null;
  try { wanted = process.env.RUSTUP_TOOLCHAIN || wantedChannel(tree, folder); } catch (error) { return (error as Error).message; }
  const installed = existsSync(folders) ? readdirSync(folders).filter((name) => existsSync(join(folders, name, 'bin/cargo'))) : [];
  const preferred = wanted ?? /^default_toolchain\s*=\s*"([^"]+)"/m.exec(readText(join(home, 'settings.toml')) ?? '')?.[1] ?? 'stable';
  const name = installedFor(preferred, installed) ?? (wanted === null ? [...installed].sort(newestFirst)[0] : undefined);
  const alone = (process.env.PATH ?? '').split(':').filter((entry) => entry.startsWith('/')).map((entry) => join(entry, 'cargo'))
    .filter((path) => existsSync(path) && existsSync(join(dirname(realpathSync(path)), 'rustc')) && !existsSync(join(dirname(realpathSync(path)), 'rustup')) && !/rustup/.test(realpathSync(path)))[0];
  // Only rustup reads toolchain files, so without it the one installation is what the user builds with.
  if (name === undefined && wanted !== null && (installed.length > 0 || alone === undefined)) return `${process.env.RUSTUP_TOOLCHAIN ? 'RUSTUP_TOOLCHAIN' : 'the repository'} asks for Rust ${wanted}, which is not installed. Install it with: rustup toolchain install ${wanted}`;
  if (name === undefined && alone === undefined) return `no Rust toolchain was found in ${folders} or on the PATH`;
  try {
    const root = name === undefined ? dirname(dirname(realpathSync(alone!))) : realpathSync(join(folders, name));
    if (isBelow(own, root)) return `${root} is a folder of the repository`;
    const answer = execFileSync(join(root, 'bin/rustc'), ['-vV'], { cwd: realpathSync(tmpdir()), encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], env: { HOME: homedir() } });
    const [version, triple] = ['release', 'host'].map((key) => new RegExp(`^${key}: (\\S+)$`, 'm').exec(answer)?.[1]);
    if (!version || !triple) return `${root} does not belong to a complete Rust installation`;
    const linker = process.platform === 'darwin' ? macosLinker() : linuxLinker();
    if (typeof linker === 'string') return linker;
    const cargoHome = process.env.CARGO_HOME || join(homedir(), '.cargo');
    const found = { root, version, triple, cargoHome: existsSync(cargoHome) ? realpathSync(cargoHome) : '', linker };
    return isBelow(own, found.cargoHome) ? `${cargoHome} is a folder of the repository` : found;
  } catch (error) { return `the Rust toolchain does not work: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`; }
}
