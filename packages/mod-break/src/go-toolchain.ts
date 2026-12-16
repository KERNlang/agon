import { execFileSync } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';

import { runProgramSandboxed } from '@kernlang/agon-support-worktree';
import type { SandboxRunResult } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';
import { nextBoxName, OutOfTime, STOP_REASONS } from './execute.js';
import type { Runner } from './execute.js';
import { isLikelySecret } from './secrets.js';

export interface GoToolchain { readonly root: string; readonly moduleCache: string; readonly version: string }

const VARIABLES = ['GOROOT', 'GOMODCACHE', 'GOVERSION'] as const;
/** The first build also compiles the standard library, because every run starts with an empty cache. */
const BUILD_TIME_FACTOR = 3;
const MAX_ERROR_LINES = 4;

const isBelow = (folder: string, path: string): boolean => path === folder || path.startsWith(folder + sep);

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

/** Asks the installed Go where it is, from a folder outside of the repository. A text says why there is none. */
export function findGo(repoRoot: string): GoToolchain | string {
  const own = realpathSync(repoRoot);
  const program = (process.env.PATH ?? '').split(':').filter((folder) => folder.startsWith('/')).map((folder) => join(folder, 'go')).find(isProgram);
  if (!program) return 'the Go toolchain was not found on the PATH';
  if (isBelow(own, realpathSync(program))) return `${program} is a file of the repository`;
  try {
    const answer = execFileSync(program, ['env', ...VARIABLES], {
      cwd: realpathSync(tmpdir()), encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: '', GOWORK: 'off' },
    });
    const [root = '', moduleCache = '', version = ''] = answer.split('\n').map((line) => line.trim());
    if (!existsSync(join(root, 'bin/go')) || !existsSync(join(root, 'pkg/tool'))) return `${program} does not belong to a complete Go installation`;
    const found = { root: realpathSync(root), moduleCache: existsSync(moduleCache) ? realpathSync(moduleCache) : '', version };
    return [found.root, found.moduleCache].some((folder) => isBelow(own, folder)) ? `${program} uses a folder of the repository` : found;
  } catch (error) { return `${program} does not work: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`; }
}

/** The closest folder with a go.mod, relative to the repository. */
export function moduleFolder(tree: SourceTree, path: string): string | null {
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    if (tree.files.has(folder === '.' ? 'go.mod' : `${folder}/go.mod`)) return folder;
    if (folder === '.') return null;
  }
}

/** Why the build failed, in the words of the toolchain. */
function problemOf({ stopped, stderr, stdout, exitCode }: SandboxRunResult): string {
  if (stopped) return `the Go build was stopped: ${STOP_REASONS[stopped]}`;
  const lines = `${stderr}\n${stdout}`.split('\n').map((line) => line.trim().replace(/\S*\/overlay-box-\d+\/\d+\//g, '')).filter((line) => line && !line.startsWith('#') && !/^FAIL\b/.test(line));
  const hint = lines.some((line) => /build constraints exclude all Go files|cgo/i.test(line)) ? ' (cgo is off)' : '';
  return `${lines.slice(0, MAX_ERROR_LINES).join('; ').slice(0, 800) || `the Go build ended with code ${exitCode}`}${hint}`;
}

export type GoBuild = { readonly ok: true; readonly output: string; readonly box: string } | { readonly ok: false; readonly reason: string; readonly errors: string };

/** The only step in which other programs can start, and only those of the toolchain. No code of the repository runs in it. */
async function runGo(toolchain: GoToolchain, tree: SourceTree, runner: Runner, folder: string, args: (box: string) => readonly string[]): Promise<GoBuild> {
  runner.signal.throwIfAborted();
  const remaining = runner.deadline - Date.now();
  if (remaining <= 0) throw new OutOfTime();
  const boxDir = join(runner.root, nextBoxName());
  const cacheDir = join(runner.root, 'go-cache');
  mkdirSync(boxDir, { mode: 0o700 });
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const module = moduleFolder(tree, join(folder, 'x'));
  const vendored = module !== null && tree.files.has(join(module, 'vendor/modules.txt'));
  const run = await runProgramSandboxed(runner.sandbox, {
    program: join(toolchain.root, 'bin/go'), args: args(boxDir), boxDir, cwd: join(tree.root, folder), cacheDir, starts: [join(toolchain.root, 'pkg/tool')],
    read: [toolchain.root, tree.root, runner.root, ...toolchain.moduleCache ? [toolchain.moduleCache] : []],
    env: {
      GOROOT: toolchain.root, GOMODCACHE: toolchain.moduleCache || join(boxDir, 'modules'), GOPATH: join(boxDir, 'home/go'), GOCACHE: cacheDir, GOTMPDIR: join(boxDir, 'tmp'),
      GOFLAGS: `-mod=${vendored ? 'vendor' : 'readonly'}`, GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local', GOENV: 'off', GOTELEMETRY: 'off', CGO_ENABLED: '0',
      ...vendored ? { GOWORK: 'off' } : {},
    },
  }, { timeoutMs: Math.min(remaining, runner.processMs * BUILD_TIME_FACTOR), memoryMb: runner.memoryMb, signal: runner.signal });
  runner.signal.throwIfAborted();
  if (run.exitCode === 0 && !run.stopped) return { ok: true, output: run.stdout, box: boxDir };
  return { ok: false, reason: problemOf(run), errors: `${run.stderr}\n${run.stdout}` };
}

/** Go files of a package that belong to the build on this system. */
export async function listFiles(toolchain: GoToolchain, tree: SourceTree, runner: Runner, folder: string): Promise<readonly string[] | string> {
  const listed = await runGo(toolchain, tree, runner, folder, () => ['list', '-e', '-f', '{{join .GoFiles "\\n"}}', '.']);
  return listed.ok ? listed.output.split('\n').filter(Boolean) : listed.reason;
}

export type TestBinary = { readonly ok: true; readonly program: Uint8Array } | { readonly ok: false; readonly reason: string; readonly errors: string };

/** Adds the files to the package without touching the checkout. The tests of the package are left out, because their setup could change the result. */
export async function buildTestBinary(
  toolchain: GoToolchain, tree: SourceTree, runner: Runner, folder: string, added: Readonly<Record<string, string>>, replaced: ReadonlyMap<string, string> = new Map(),
): Promise<TestBinary> {
  const overlayFolder = join(runner.root, `overlay-${nextBoxName()}`);
  mkdirSync(overlayFolder, { mode: 0o700 });
  const replace: Record<string, string> = {};
  for (const path of tree.files) if (isLikelySecret(path) && existsSync(join(tree.root, path))) replace[join(tree.root, path)] = '';
  for (const name of readdirSync(join(tree.root, folder))) if (name.endsWith('_test.go')) replace[join(tree.root, folder, name)] = '';
  const contents = [...Object.entries(added).map(([name, content]) => [join(folder, name), content] as const), ...replaced];
  for (const [index, [path, content]] of contents.entries()) {
    const file = join(overlayFolder, String(index), basename(path));
    mkdirSync(dirname(file));
    writeFileSync(file, content);
    replace[join(tree.root, path)] = file;
  }
  const overlay = join(overlayFolder, 'overlay.json');
  writeFileSync(overlay, JSON.stringify({ Replace: replace }));
  const built = await runGo(toolchain, tree, runner, folder, (box) => ['test', '-c', '-vet=off', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', `-overlay=${overlay}`, '-o', join(box, 'rule.test'), '.']);
  if (!built.ok) return built;
  return { ok: true, program: readFileSync(join(built.box, 'rule.test')) };
}

export function writeProgram(runner: Runner, program: string | Uint8Array): string {
  const path = join(runner.root, `program-${nextBoxName()}`);
  writeFileSync(path, program, { flag: 'wx', mode: 0o500 });
  chmodSync(path, 0o500);
  return path;
}
