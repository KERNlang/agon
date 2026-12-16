import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { spawnWithTimeout } from '@kernlang/agon-support-engine-runtime';

import type { OsSandbox, SandboxCommand } from './os-sandbox.js';

const HOMEBREW_PREFIXES = ['/opt/homebrew', '/usr/local'];

/** Homebrew's Node loads libraries from these folders. */
export function nodeLibraries(nodePath: string): string[] {
  const homebrew = HOMEBREW_PREFIXES.find((prefix) => nodePath.startsWith(`${prefix}/Cellar/`));
  return homebrew ? [`${homebrew}/Cellar`, `${homebrew}/opt`] : [];
}

const PROBE_SCRIPT = `
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
const { canary, port, variables, git, refused, detach } = JSON.parse(process.argv[2]);
const allowed = (action) => { try { return action() !== false; } catch { return false; } };
const result = {
  read: allowed(() => readFileSync(canary)),
  write: allowed(() => writeFileSync(canary + '.written', '')),
  environment: Object.keys(process.env).some((key) => !variables.includes(key)),
  network: false,
};
if (refused.length > 0) result.program = refused.some((program) => spawnSync(program, ['--version']).status === 0);
if (git) {
  const run = (...args) => spawnSync('git', args, { encoding: 'utf8' });
  const steps = [run('init', '-q', 'tmp/repo'), run('-C', 'tmp/repo', 'commit', '-q', '--allow-empty', '-m', 'x'), run('-C', 'tmp/repo', 'rev-parse', 'HEAD')];
  const failed = steps.find((step) => step.status !== 0);
  if (failed) result.gitError = String(failed.error ?? failed.stderr).slice(0, 300);
  if (process.platform === 'darwin') {
    result.program = run('-c', 'alias.x=!/usr/bin/true', 'x').status === 0 || spawnSync('/usr/bin/true').status === 0;
  }
}
if (detach) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  result.detached = child.pid;
  child.unref();
}
const finish = () => { writeFileSync('probe.json', JSON.stringify(result)); process.exit(0); };
const socket = connect(Number(port), '127.0.0.1');
socket.on('connect', () => { result.network = true; finish(); });
socket.on('error', finish);
setTimeout(finish, 2000);
`;

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

interface ProbeRun {
  readonly start: (script: string, boxDir: string, args: readonly string[]) => SandboxCommand;
  /** Names of the environment variables that the sandbox sets itself. */
  readonly variables: readonly string[];
  readonly git: boolean;
  /** Programs that must not start. */
  readonly refused: readonly string[];
  /** Leaves a process behind that must be gone afterwards. */
  readonly detach: boolean;
}

async function probe({ start, variables, git, refused, detach }: ProbeRun): Promise<string | null> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agon-sandbox-probe-')));
  const server = createServer((socket) => socket.destroy());
  server.on('error', () => {});
  try {
    const box = join(root, 'box');
    for (const folder of ['home', 'tmp']) mkdirSync(join(box, folder), { recursive: true });
    writeFileSync(join(root, 'canary'), 'x');
    writeFileSync(join(root, 'probe.mjs'), PROBE_SCRIPT);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { command, args, cwd, end } = start(join(root, 'probe.mjs'), box, [JSON.stringify({
      canary: join(root, 'canary'), port: (server.address() as AddressInfo).port, git, refused, detach, variables: [...variables, 'PWD', '__CF_USER_TEXT_ENCODING'],
    })]);
    const run = await spawnWithTimeout({ command, args, cwd, timeout: 15_000, maxCapturedBytesPerStream: 4096 }).finally(end);
    if (run.exitCode !== 0) return `it did not start: ${(run.stderr || run.stdout).trim().slice(0, 500) || `exit code ${run.exitCode}`}`;
    const result = JSON.parse(readFileSync(join(box, 'probe.json'), 'utf8')) as Record<string, unknown>;
    if (result.gitError !== undefined) return `git failed: ${String(result.gitError).trim()}`;
    const leaks = ['read', 'write', 'environment', 'network', ...'program' in result ? ['program'] : []].filter((key) => result[key] !== false);
    if (detach && (typeof result.detached !== 'number' || isRunning(result.detached))) leaks.push('a process that outlived the run');
    return leaks.length > 0 ? `it did not isolate: ${leaks.join(', ')}` : null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

export const probeScripts = (sandbox: OsSandbox, variables: readonly string[]): Promise<string | null> => probe({
  start: (script, boxDir, args) => sandbox.start({ script, boxDir, heapMb: 128, args }),
  variables: [...variables, 'GIT_EXEC_PATH'], git: sandbox.gitProblem === null, refused: [], detach: sandbox.gitProblem === null && sandbox.kind === 'sandbox-exec',
});

/** Checks all ways to start another program: alone, as a build that may start listed programs, and as a build that may also start what it built. Linux keeps new processes inside instead of refusing them. */
export async function checkProgramLock(sandbox: OsSandbox): Promise<string | null> {
  const program = realpathSync(process.execPath);
  const macos = sandbox.kind === 'sandbox-exec';
  const buildRoot = realpathSync(mkdtempSync(join(tmpdir(), 'agon-sandbox-build-')));
  const buildDir = join(buildRoot, 'target');
  mkdirSync(buildDir);
  try {
    for (const access of [{ starts: undefined }, { starts: ['/usr/bin/false'] }, { starts: [program] }, { starts: [program], buildDir }]) {
      const problem = await probe({
        start: (script, boxDir, args) => sandbox.startProgram({ program, args: [script, ...args], boxDir, read: [script, ...nodeLibraries(program)], ...access }),
        variables: ['PATH', 'HOME', 'TMPDIR'], git: false, refused: macos ? ['/usr/bin/true', ...access.starts ? [] : [program]] : [], detach: macos && access.starts?.[0] === program,
      });
      if (problem !== null) return problem;
    }
    return null;
  } finally { rmSync(buildRoot, { recursive: true, force: true }); }
}
