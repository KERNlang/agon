import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';

import type { InvocationContext, Json } from '../../packages/mod-api/src/index.js';
import { runBreak } from '../../packages/mod-break/src/index.js';
import type { BreakDependencies, BreakOptions, BreakReport, EnginePort } from '../../packages/mod-break/src/index.js';
import { findDotnet } from '../../packages/mod-break/src/csharp-toolchain.js';
import { STOCK as CSHARP_STOCK } from '../fixtures/break-csharp/rules.js';
import { STOCK as GO_STOCK } from '../fixtures/break-go/rules.js';
import { STOCK } from '../fixtures/break-python/rules.js';
import { STOCK as RUST_STOCK } from '../fixtures/break-rust/rules.js';
import { EDITOR } from '../fixtures/break-undo/rules.js';

const FIXTURES = resolve(import.meta.dirname, '../fixtures');

export interface BreakFixture {
  readonly root: string;
  readonly repo: string;
  /** The only temporary folder the run can use, so anything left behind is visible here. */
  readonly tmp: string;
  readonly runDir: string;
  git(...args: string[]): string;
  useEditor(version: 'bug' | 'correct'): void;
  commit(message: string): string;
  cleanup(): void;
}

/** The versions of the changed file are in `<name>-bug` and `<name>-correct`. */
function createFixture(folder: string, changed: string, name: string): BreakFixture {
  const source = join(FIXTURES, folder);
  const previousTmp = process.env.TMPDIR;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'break-test-')));
  const [repo, tmp] = [join(root, 'repo'), join(root, 'tmp')];
  mkdirSync(tmp);
  process.env.TMPDIR = tmp;
  cpSync(join(source, 'repo'), repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD').trim();
  };
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\ndist/\n');
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgsign', 'false']]) git('config', key!, value!);
  commit('base');
  return {
    root, repo, tmp, runDir: join(root, 'run'), git, commit,
    useEditor: (version) => cpSync(join(source, `${name}-${version}${extname(changed)}`), join(repo, changed)),
    cleanup: () => {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** The framework that comes with the newest installed SDK, because others need a download. */
function installedFramework(): string {
  const dotnet = findDotnet();
  return typeof dotnet === 'string' ? 'net6.0' : `net${Number.parseInt(dotnet.sdks[0]!.version, 10)}.0`;
}
export const CSHARP_FRAMEWORK = installedFramework();
export function createCsharpFixture(): BreakFixture {
  const fixture = createFixture('break-csharp', CSHARP_STOCK, 'stock');
  for (const name of ['Shop', 'Shop.Tests']) {
    const project = join(fixture.repo, name, `${name}.csproj`);
    writeFileSync(project, readFileSync(project, 'utf8').replace('net6.0', CSHARP_FRAMEWORK));
  }
  if (fixture.git('status', '--porcelain')) fixture.commit('installed framework');
  return fixture;
}
export const createGoFixture = (): BreakFixture => createFixture('break-go', GO_STOCK, 'stock');
export const createRustFixture = (): BreakFixture => createFixture('break-rust', RUST_STOCK, 'stock');
export const createPythonFixture = (): BreakFixture => createFixture('break-python', STOCK, 'stock');

export function createBreakFixture(): BreakFixture {
  const fixture = createFixture('break-undo', EDITOR, 'editor');
  const { repo } = fixture;
  const history = join(repo, 'packages/history');
  mkdirSync(join(history, 'dist'));
  cpSync(join(FIXTURES, 'break-undo/history-old-build.js'), join(history, 'dist/index.js'));
  mkdirSync(join(repo, 'node_modules/@fixture'), { recursive: true });
  symlinkSync(history, join(repo, 'node_modules/@fixture/history'));
  return fixture;
}

export interface ScriptedEngine {
  readonly binary?: string;
  readonly rules?: readonly unknown[];
  readonly answer?: string;
  readonly verdict?: string;
  /** `null` leaves the field out of the judge's answer. */
  readonly assumes?: string | null;
  readonly missingSteps?: readonly string[] | null;
  readonly reach?: Record<string, unknown>;
  /** Never answers a proposal request (or a judge request, below), and only ends when it is cancelled. */
  readonly hangs?: boolean;
  readonly hangsAsJudge?: boolean;
  /** Never answers a judge request and does not react to being cancelled either. */
  readonly deafAsJudge?: boolean;
  readonly delayMs?: number;
}

export const REAL_REACH = { reachKind: 'documented', reachFile: EDITOR, reachLine: 5, reachQuote: 'export class Editor', reachHow: 'scripted' };

export interface ScriptedEngines {
  readonly port: EnginePort;
  readonly calls: Array<{ engine: string; kind: 'propose' | 'judge'; prompt: string }>;
  readonly cancelled: string[];
}

export function scriptEngines(engines: Record<string, ScriptedEngine>): ScriptedEngines {
  const calls: ScriptedEngines['calls'] = [];
  const cancelled: string[] = [];
  return {
    calls, cancelled,
    port: {
      listActive: () => Object.keys(engines),
      describe: (ids) => ids.map((id) => ({ id, backend: engines[id]!.binary ? 'cli' : 'api', ...engines[id]!.binary ? { binary: engines[id]!.binary } : {} })),
      dispatch: async (id, prompt, context): Promise<Json> => {
        const kind = prompt.startsWith('Another engine proposed a rule') ? 'judge' : 'propose';
        calls.push({ engine: id, kind, prompt });
        const { answer, rules = [], verdict = 'real-bug', assumes = '', missingSteps = [], reach = REAL_REACH, hangs, hangsAsJudge, deafAsJudge, delayMs = 0 } = engines[id]!;
        if (kind === 'judge' && deafAsJudge) return new Promise(() => {});
        if (kind === 'propose' ? hangs : hangsAsJudge) {
          if (!context.signal.aborted) await new Promise<void>((resolve) => { context.signal.addEventListener('abort', () => resolve(), { once: true }); });
          cancelled.push(id);
          throw new Error('cancelled');
        }
        if (delayMs > 0) await new Promise((resolve) => { setTimeout(resolve, delayMs); });
        const stdout = kind === 'judge' ? JSON.stringify({ verdict, reason: 'scripted', cause: 'scripted cause', fix: 'scripted fix', ...reach, ...assumes === null ? {} : { assumes }, ...missingSteps === null ? {} : { missingSteps } }) : answer ?? JSON.stringify({ rules });
        return { exitCode: 0, stdout };
      },
    },
  };
}

export function contextFor(cwd: string, signal: AbortSignal = new AbortController().signal): InvocationContext {
  return { cwd, signal } as InvocationContext;
}

export function runFixture(
  fixture: BreakFixture, engines: ScriptedEngines, options: Partial<BreakOptions> = {}, dependencies: Partial<BreakDependencies> = {},
): Promise<BreakReport> {
  return runBreak({ runDir: fixture.runDir, seed: 42, ...options }, { engines: engines.port, context: contextFor(fixture.repo), ...dependencies });
}

/** For compiled languages. A run that cannot start fails the test with its reason, also when a build hangs. */
export const runCompiled: typeof runFixture = async (fixture, engines, options, dependencies) => {
  const report = await runFixture(fixture, engines, { processSeconds: 30, ...options }, dependencies);
  if (report.status === 'could-not-run') throw new Error(report.headline);
  return report;
};

/** Everything a run must leave alone: index bytes, HEAD, refs, worktree entries and every working file. */
export function repositoryState(fixture: BreakFixture): Record<string, string> {
  const state: Record<string, string> = {
    index: createHash('sha256').update(readFileSync(join(fixture.repo, '.git/index'))).digest('hex'),
    head: readFileSync(join(fixture.repo, '.git/HEAD'), 'utf8'),
    refs: fixture.git('for-each-ref'), worktrees: fixture.git('worktree', 'list', '--porcelain'),
    worktreeEntries: existsSync(join(fixture.repo, '.git/worktrees')) ? readdirSync(join(fixture.repo, '.git/worktrees')).join() : '',
  };
  for (const entry of readdirSync(fixture.repo, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && !path.includes('/.git/')) state[path] = readFileSync(path, 'utf8');
  }
  return state;
}

export function processesMentioning(text: string): string[] {
  return execFileSync('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8' }).split('\n')
    .filter((line) => line.includes(text) && !line.includes('ps -axww'));
}
