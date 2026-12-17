import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { runProgramSandboxed } from '@kernlang/agon-support-worktree';
import type { SandboxRunResult } from '@kernlang/agon-support-worktree';

import { applyFiles } from './build-copy.js';
import type { BuildCopy } from './build-copy.js';
import type { SourceTree } from './bundle.js';
import { readContained, readContainedText, readMade } from './contained-read.js';
import { MAX_BUILD_OUTPUT_BYTES, nextBoxName, OutOfTime, shellQuoted, STOP_REASONS } from './execute.js';
import type { Runner } from './execute.js';
import type { RustToolchain } from './rust-toolchain.js';

export const PROGRAM_NAME = 'agon-break-driver';

/** The first build also compiles all dependencies, because every run starts with an empty target folder. */
const BUILD_TIME_FACTOR = 5;
const BUILD_MEMORY_MB = 6144;
const MAX_JOBS = 6;
const MAX_PROGRAM_BYTES = 512 * 1024 * 1024;
const MAX_ERRORS = 3;
const SYSTEM_SETTINGS = '/private/etc/ssl/openssl.cnf';

export interface CargoTarget { readonly kind: readonly string[]; readonly name: string; readonly src_path: string }
export interface CargoPackage { readonly name: string; readonly edition: string; readonly manifest_path: string; readonly targets: readonly CargoTarget[] }

export type CargoRun = { readonly ok: true; readonly output: string } | { readonly ok: false; readonly reason: string; readonly errors: string };

const MISSING = /--offline was specified|no matching package named|failed to download|unable to update|failed to load source for dependency|unable to get packages from source|can't checkout from/i;

/** Why Cargo failed, in its own words, with paths relative to the repository. */
function problemOf({ stopped, stderr, exitCode }: SandboxRunResult, copy: BuildCopy, fetch: string): string {
  if (stopped) return `the Rust build was stopped: ${STOP_REASONS[stopped]}`;
  const text = stderr.replaceAll(`${copy.folder}/`, '');
  if (MISSING.test(text)) {
    const name = /no matching package named `([^`]+)`|failed to download `([^`]+)`/.exec(text)?.slice(1).find(Boolean);
    return `a dependency is not downloaded${name ? ` (${name})` : ''}, and Agon downloads nothing. Run this once: ${fetch}`;
  }
  const script = /failed to run custom build command for `([^`]+)`/.exec(text)?.[1];
  if (script) {
    const said = text.split('--- stderr')[1]?.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, MAX_ERRORS).join('; ') ?? '';
    return `the build script of ${script} failed in the locked build step, which has no network and reaches few programs and files: ${said}`.slice(0, 800);
  }
  const errors = text.split(/^(?=error)/m).filter((part) => /^error(?:\[|:)/.test(part) && !/^error: (?:could not compile|aborting)/.test(part)).map((part) => {
    const place = /-->\s+(\S+:\d+)/.exec(part)?.[1];
    return `${part.split('\n')[0]!.trim()}${place ? ` (${place})` : ''}`;
  });
  return errors.slice(0, MAX_ERRORS).join('; ').slice(0, 800) || text.trim().split('\n').at(-1) || `the Rust build ended with code ${exitCode}`;
}

/** The `--cfg` flags that the repository sets for its builds. Its other flags stay out, because ours replace them. */
function conditionsIn({ folder: root, current }: BuildCopy, folder: string, triple: string): string[] {
  const flags: string[] = [];
  for (let at = folder; ; at = dirname(at)) {
    for (const name of ['.cargo/config.toml', '.cargo/config']) {
      const text = current.has(join(at, name)) ? readContainedText(root, join(at, name)) ?? '' : '';
      const sections = text.replace(/^\s*#.*$/gm, '').split(/^(?=\s*\[)/m).filter((section) => section.startsWith('[build]') || section.startsWith(`[target.${triple}]`));
      const values = sections.flatMap((section) => /^\s*rustflags\s*=\s*(\[[^\]]*\]|.*)/m.exec(section)?.[1] ?? []);
      flags.push(...values.flatMap((value) => [...value.matchAll(/--cfg["',\s=]+([A-Za-z_]\w*(?:=\\?"[^"\\]*)?)/g)].flatMap(([, flag]) => ['--cfg', flag!.includes('=') ? `${flag!.replace('\\', '')}"` : flag!])));
    }
    if (at === '.') return flags;
  }
}

/**
 * The only step in which code of the repository runs with more than its own program: build scripts and macros can start
 * the Rust tools, the linker and what they built. With `writesSources` none of them runs, and Cargo can write its lock file.
 */
export async function runCargo(toolchain: RustToolchain, copy: BuildCopy, repoRoot: string, runner: Runner, folder: string, args: readonly string[], writesSources = false): Promise<CargoRun> {
  runner.signal.throwIfAborted();
  const remaining = runner.deadline - Date.now();
  if (remaining <= 0) throw new OutOfTime();
  const boxDir = join(runner.root, nextBoxName());
  const cargoHome = join(boxDir, 'home/cargo');
  mkdirSync(cargoHome, { recursive: true, mode: 0o700 });
  const names = ['registry', 'git'].filter((name) => toolchain.cargoHome && existsSync(join(toolchain.cargoHome, name)));
  const downloads = names.map((name) => realpathSync(join(toolchain.cargoHome, name)));
  for (const [index, path] of downloads.entries()) symlinkSync(path, join(cargoHome, names[index]!));
  const { linker, root, triple } = toolchain;
  const run = await runProgramSandboxed(runner.sandbox, {
    program: join(root, 'bin/cargo'), args, boxDir, cwd: join(copy.folder, folder),
    read: [root, copy.folder, ...downloads, ...linker.read, ...process.platform === 'darwin' && existsSync(SYSTEM_SETTINGS) ? [SYSTEM_SETTINGS] : []],
    ...writesSources ? { cacheDir: copy.folder, starts: [join(root, 'bin/rustc')] }
      : { buildDir: copy.target, starts: [join(root, 'bin/cargo'), join(root, 'bin/rustc'), ...linker.starts] },
    env: {
      ...linker.env, CARGO_HOME: cargoHome, CARGO_TARGET_DIR: copy.target, CARGO_NET_OFFLINE: 'true', CARGO_TERM_COLOR: 'never', CARGO_BUILD_TARGET: triple,
      RUSTC: join(root, 'bin/rustc'), RUSTC_WRAPPER: '', RUSTC_WORKSPACE_WRAPPER: '', CARGO_ENCODED_RUSTFLAGS: ['--cap-lints=allow', ...conditionsIn(copy, folder, triple)].join('\x1f'), CARGO_BUILD_JOBS: String(Math.min(MAX_JOBS, cpus().length)),
      ...linker.env.CC ? { [`CARGO_TARGET_${triple.toUpperCase().replaceAll('-', '_')}_LINKER`]: linker.env.CC } : {},
      CARGO_INCREMENTAL: '1', CARGO_PROFILE_DEV_OVERFLOW_CHECKS: 'true', CARGO_PROFILE_DEV_DEBUG_ASSERTIONS: 'true', CARGO_PROFILE_DEV_PANIC: 'unwind', CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_DEV_STRIP: 'none',
    },
  }, { timeoutMs: Math.min(remaining, runner.processMs * BUILD_TIME_FACTOR), memoryMb: Math.max(runner.memoryMb, BUILD_MEMORY_MB), signal: runner.signal, maxOutputBytes: MAX_BUILD_OUTPUT_BYTES });
  runner.signal.throwIfAborted();
  if (run.exitCode === 0 && !run.stopped) return { ok: true, output: run.stdout };
  return { ok: false, reason: problemOf(run, copy, `PATH=${shellQuoted(join(root, 'bin'))}:"$PATH" cargo fetch --manifest-path ${shellQuoted(join(repoRoot, folder, 'Cargo.toml'))}`), errors: run.stderr };
}

/** `name` is a path in the folder of the build profile. Where Cargo puts a test program in there depends on its version. */
export function readProgram(copy: BuildCopy, triple: string, name: string): Uint8Array {
  if (relative('/', join('/', name)) !== name) throw new Error('the Rust build made its program in another folder');
  const path = join(copy.target, triple, 'debug', name);
  if (realpathSync(path) !== path) throw new Error('the Rust build replaced its program by a link');
  const content = readMade(path, MAX_PROGRAM_BYTES);
  if (!['cffaedfe', '7f454c46'].includes(Buffer.from(content.subarray(0, 4)).toString('hex'))) throw new Error('the Rust build made no program for this system');
  return content;
}

/** The closest folder with a Cargo.toml above a file, relative to the repository. */
export function packageFolder(tree: SourceTree, path: string): string | null {
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    if (tree.files.has(folder === '.' ? 'Cargo.toml' : `${folder}/Cargo.toml`)) return folder;
    if (folder === '.') return null;
  }
}

export interface RustPackage { readonly folder: string; readonly manifest: CargoPackage }

/** Reads the package and makes sure that a lock file exists. The one of the user names the versions that are downloaded. */
export async function readPackage(toolchain: RustToolchain, tree: SourceTree, copy: BuildCopy, runner: Runner, folder: string): Promise<RustPackage | string> {
  applyFiles(copy, tree);
  const cargo = (...args: string[]) => runCargo(toolchain, copy, tree.repoRoot, runner, folder, args, true);
  const read = await cargo('read-manifest');
  if (!read.ok) return read.reason;
  const located = await cargo('locate-project', '--workspace', '--message-format', 'plain');
  if (!located.ok) return located.reason;
  const lock = join(dirname(located.output.trim()), 'Cargo.lock');
  const lockPath = relative(copy.folder, lock);
  if (lockPath.startsWith('..')) return 'its workspace is outside of the repository';
  if (!tree.files.has(lockPath)) {
    const own = existsSync(lock) ? null : readContained(tree.repoRoot, lockPath);
    if (own) writeFileSync(lock, own);
    const locked = await cargo(...existsSync(lock) ? ['update', '--workspace', '--offline'] : ['generate-lockfile', '--offline']);
    if (!existsSync(lock) && !locked.ok) return locked.reason;
  }
  try { return { folder, manifest: JSON.parse(read.output) as CargoPackage }; } catch { return 'Cargo describes its package in an unknown way'; }
}
