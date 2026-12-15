import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { spawnWithTimeout } from '@kernlang/agon-support-engine-runtime';

import { findMacosGit, MAX_NEW_PROCESSES, PrivatePrograms } from './sandbox-programs.js';
import type { ProgramLease } from './sandbox-programs.js';

export type SandboxKind = 'sandbox-exec' | 'bwrap';

export interface SandboxHost {
  readonly platform?: NodeJS.Platform;
  readonly nodePath?: string;
  readonly bwrapPath?: string;
  /** The real git program. `null` runs without git. */
  readonly gitPath?: string | null;
}

export interface SandboxInvocation {
  /** The only file outside the box, besides the system and Node itself, that the script can read. */
  readonly script: string;
  /** Existing directory. The only place the script can write to. */
  readonly boxDir: string;
  readonly args?: readonly string[];
  readonly heapMb: number;
}

export interface SandboxCommand {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  /** macOS with git only: every process of this execution has a kernel-set name that starts with this. */
  readonly processName: string | null;
  /** Must be called when the process has ended. Stops everything it left behind. */
  end(): void;
}

export interface OsSandbox {
  readonly kind: SandboxKind;
  readonly guarantees: readonly string[];
  /** Why scripts cannot start git, or `null` when they can. */
  readonly gitProblem: string | null;
  /** One script at a time. */
  start(invocation: SandboxInvocation): SandboxCommand;
  close(): void;
}

export type SandboxAvailability =
  | { readonly ok: true; readonly sandbox: OsSandbox }
  | { readonly ok: false; readonly reason: string };

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const ENV = '/usr/bin/env';
const BWRAP_PATHS = ['/usr/bin/bwrap', '/usr/local/bin/bwrap'];
const HOMEBREW_PREFIXES = ['/opt/homebrew', '/usr/local'];

// The last matching rule wins, so each deny comes before its exceptions.
const macosProfile = (git: boolean): string => `(version 1)
(allow default)
(deny network*)
${git ? '' : '(deny process-fork)'}
(deny process-exec*)
(allow process-exec* (literal (param "NODE")))
${git ? '(allow process-exec* (literal (param "GIT")))' : ''}
(deny mach-lookup)
(deny mach-register)
(deny signal)
(allow signal (target self))
(deny process-info*)
(allow process-info* (target self))
(deny ipc-posix*)
(deny ipc-sysv*)
(deny iokit-open*)
(deny file-write*)
(allow file-write* (subpath (param "BOX")) (literal "/dev/null"))
(deny file-write* (literal (param "BOX")))
(deny file-read-data)
(allow file-read-data
  (literal "/") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom")
  (subpath "/usr/lib") (subpath "/usr/share") (subpath "/System/Library")
  (subpath "/System/Cryptexes") (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/private/var/db/dyld") (subpath "/private/var/db/timezone")
  (literal (param "NODE")) (subpath (param "NODE_LIBS_1")) (subpath (param "NODE_LIBS_2"))
  (literal (param "SCRIPT")) (subpath (param "BOX"))${git ? ' (literal (param "GIT"))' : ''})
(deny file-map-executable (subpath (param "BOX")))
`;

const COMMON_GUARANTEES = [
  'empty environment: no tokens or other variables are passed in',
  'memory is limited by a watcher that polls, not by the kernel',
  'generated code shares a process with the test template, so hostile code could fake its own result',
];

const GIT_GUARANTEES = [
  'git starts with empty system and user configuration and sees only repositories in the result folder',
  'a rule is skipped when the code starts another program than plain git, but not when git itself is refused something',
];

function guaranteesOf(kind: SandboxKind, git: boolean): string[] {
  const shared = [...git ? GIT_GUARANTEES : [], ...COMMON_GUARANTEES];
  if (kind === 'bwrap') {
    return [
      'no network, including the host\'s localhost', 'new processes, including git, stay inside the sandbox and die with it',
      'writes only to an empty result folder',
      'only /usr, the Node program and the bundle are visible, read-only', ...shared,
    ];
  }
  return [
    'no network, including localhost',
    ...git ? [
      'the only programs that can start are Node and git, under the same restrictions; hooks, aliases, editors and diff tools of git cannot start',
      'all processes run from private copies of Node and git, and whatever still runs at the end is killed',
      `at most ${MAX_NEW_PROCESSES} processes`,
    ] : ['no new processes'],
    'no signals to other processes', 'no mach services',
    'writes only to an empty result folder',
    'reads only system libraries, the Node program, the bundle and the result folder',
    'existence and size of other files stay visible, their content and folder listings do not', ...shared,
  ];
}

const GIT_CONFIG = [['gc.auto', '0'], ['maintenance.auto', 'false'], ['user.name', 'agon'], ['user.email', 'agon@example.invalid']] as const;

function boxEnvironment(boxDir: string, git: boolean, programs?: ProgramLease): Array<[string, string]> {
  const environment: Array<[string, string]> = [
    ['PATH', programs ? `${programs.folder}:/usr/bin` : '/usr/bin'], ['HOME', join(boxDir, 'home')], ['TMPDIR', join(boxDir, 'tmp')],
  ];
  if (!git) return environment;
  environment.push(
    ['GIT_CONFIG_NOSYSTEM', '1'], ['GIT_TERMINAL_PROMPT', '0'], ['GIT_OPTIONAL_LOCKS', '0'], ['GIT_EDITOR', ':'], ['GIT_TEMPLATE_DIR', ''],
    ['GIT_CONFIG_COUNT', String(GIT_CONFIG.length)],
    ...GIT_CONFIG.flatMap(([key, value], index): Array<[string, string]> => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]]),
  );
  if (programs) environment.push(['GIT_EXEC_PATH', programs.folder]);
  return environment;
}

function nodeArguments(nodePath: string, invocation: SandboxInvocation, script: string): string[] {
  return [nodePath, `--max-old-space-size=${invocation.heapMb}`, script, ...invocation.args ?? []];
}

function macosCommand(nodePath: string, invocation: SandboxInvocation, programs?: ProgramLease): SandboxCommand {
  const box = realpathSync(invocation.boxDir);
  const script = realpathSync(invocation.script);
  const homebrew = HOMEBREW_PREFIXES.find((prefix) => nodePath.startsWith(`${prefix}/Cellar/`));
  const node = programs?.node ?? nodePath;
  const parameters = {
    NODE: node, SCRIPT: script, BOX: box, ...programs ? { GIT: programs.git } : {},
    NODE_LIBS_1: homebrew ? `${homebrew}/Cellar` : box, NODE_LIBS_2: homebrew ? `${homebrew}/opt` : box,
  };
  const args = ['-i', ...boxEnvironment(box, programs !== undefined, programs).map(([key, value]) => `${key}=${value}`), SANDBOX_EXEC,
    ...Object.entries(parameters).flatMap(([key, value]) => ['-D', `${key}=${value}`]),
    '-p', macosProfile(programs !== undefined), ...nodeArguments(node, invocation, script)];
  return {
    cwd: box, processName: programs?.name ?? null, end: () => programs?.end(),
    // The kernel counts all processes of the user, so the limit is set relative to those that already run.
    ...programs ? { command: '/bin/sh', args: ['-c', 'ulimit -u "$0" && exec "$@"', String(programs.processLimit), ENV, ...args] } : { command: ENV, args },
  };
}

function linuxCommand(bwrapPath: string, nodePath: string, invocation: SandboxInvocation, git: boolean): SandboxCommand {
  const box = realpathSync(invocation.boxDir);
  const script = realpathSync(invocation.script);
  return {
    command: ENV, cwd: box, processName: null, end: () => {},
    // bwrap itself also starts with an empty environment: it is process 1 in the
    // sandbox, where /proc/1/environ would otherwise show the host's variables.
    args: ['-i', bwrapPath, '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
      ...boxEnvironment(box, git).flatMap(([key, value]) => ['--setenv', key, value]),
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/bin', '/bin',
      ...existsSync('/usr/lib64') ? ['--symlink', 'usr/lib64', '/lib64'] : [],
      '--proc', '/proc', '--dev', '/dev',
      ...nodePath.startsWith('/usr/') ? [] : ['--ro-bind', nodePath, nodePath],
      '--ro-bind', script, script, '--bind', box, box, '--remount-ro', '/', '--chdir', box,
      ...nodeArguments(nodePath, invocation, script)],
  };
}

const PROBE_SCRIPT = `
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
const { canary, port, variables, git } = JSON.parse(process.argv[2]);
const allowed = (action) => { try { return action() !== false; } catch { return false; } };
const result = {
  read: allowed(() => readFileSync(canary)),
  write: allowed(() => writeFileSync(canary + '.written', '')),
  environment: Object.keys(process.env).some((key) => !variables.includes(key)),
  network: false,
};
if (git) {
  const run = (...args) => spawnSync('git', args, { encoding: 'utf8' });
  const steps = [run('init', '-q', 'tmp/repo'), run('-C', 'tmp/repo', 'commit', '-q', '--allow-empty', '-m', 'x'), run('-C', 'tmp/repo', 'rev-parse', 'HEAD')];
  const failed = steps.find((step) => step.status !== 0);
  if (failed) result.gitError = String(failed.error ?? failed.stderr).slice(0, 300);
  if (process.platform === 'darwin') {
    result.program = run('-c', 'alias.x=!/usr/bin/true', 'x').status === 0 || spawnSync('/usr/bin/true').status === 0;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    result.detached = child.pid;
    child.unref();
  }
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

async function probe(sandbox: OsSandbox): Promise<string | null> {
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
    const git = sandbox.gitProblem === null;
    const variables = [...boxEnvironment(box, git).map(([key]) => key), 'GIT_EXEC_PATH', 'PWD', '__CF_USER_TEXT_ENCODING'];
    const { command, args, cwd, end } = sandbox.start({
      script: join(root, 'probe.mjs'), boxDir: box, heapMb: 128,
      args: [JSON.stringify({ canary: join(root, 'canary'), port: (server.address() as AddressInfo).port, variables, git })],
    });
    const run = await spawnWithTimeout({ command, args, cwd, timeout: 15_000, maxCapturedBytesPerStream: 4096 }).finally(end);
    if (run.exitCode !== 0) return `it did not start: ${(run.stderr || run.stdout).trim().slice(0, 500) || `exit code ${run.exitCode}`}`;
    const result = JSON.parse(readFileSync(join(box, 'probe.json'), 'utf8')) as Record<string, unknown>;
    if (result.gitError !== undefined) return `git failed: ${String(result.gitError).trim()}`;
    const leaks = ['read', 'write', 'environment', 'network', ...'program' in result ? ['program'] : []].filter((key) => result[key] !== false);
    if (typeof result.detached === 'number' && isRunning(result.detached)) leaks.push('a process that outlived the run');
    return leaks.length > 0 ? `it did not isolate: ${leaks.join(', ')}` : null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function accept(withGit: (() => OsSandbox) | null, withoutGit: (gitProblem: string) => OsSandbox): Promise<SandboxAvailability> {
  let gitProblem = 'no git program was found that works without the rest of the system';
  if (withGit) {
    let sandbox: OsSandbox | undefined;
    try { sandbox = withGit(); } catch (error) { gitProblem = error instanceof Error ? error.message : String(error); }
    const failure = sandbox && await probe(sandbox);
    if (sandbox && failure === null) return { ok: true, sandbox };
    sandbox?.close();
    gitProblem = failure ?? gitProblem;
  }
  const sandbox = withoutGit(gitProblem);
  const failure = await probe(sandbox);
  return failure === null ? { ok: true, sandbox } : { ok: false, reason: failure };
}

/** Starts the sandbox for real and checks that it isolates. There is deliberately no way to run without one. */
export async function detectSandbox(host: SandboxHost = {}): Promise<SandboxAvailability> {
  const platform = host.platform ?? process.platform;
  const nodePath = realpathSync(host.nodePath ?? process.execPath);
  if (platform === 'darwin') {
    const gitPath = host.gitPath === undefined ? findMacosGit() : host.gitPath;
    const common = { kind: 'sandbox-exec' } as const;
    const available = await accept(gitPath === null ? null : () => {
      const programs = new PrivatePrograms(nodePath, gitPath);
      return { ...common, guarantees: guaranteesOf('sandbox-exec', true), gitProblem: null,
        start: (invocation) => macosCommand(nodePath, invocation, programs.lease()), close: programs.close };
    }, (gitProblem) => ({ ...common, guarantees: guaranteesOf('sandbox-exec', false), gitProblem,
      start: (invocation) => macosCommand(nodePath, invocation), close: () => {} }));
    return available.ok ? available : { ok: false, reason: `The macOS sandbox (sandbox-exec) cannot be used: ${available.reason}` };
  }
  if (platform === 'linux') {
    const bwrapPath = host.bwrapPath ?? BWRAP_PATHS.find((path) => existsSync(path));
    if (!bwrapPath || !existsSync(bwrapPath)) {
      return { ok: false, reason: 'bubblewrap (bwrap) is not installed. Install it with your package manager, for example: sudo apt-get install bubblewrap' };
    }
    const create = (gitProblem: string | null): OsSandbox => ({
      kind: 'bwrap', guarantees: guaranteesOf('bwrap', gitProblem === null), gitProblem,
      start: (invocation) => linuxCommand(bwrapPath, nodePath, invocation, gitProblem === null), close: () => {},
    });
    const gitPath = host.gitPath === undefined ? '/usr/bin/git' : host.gitPath;
    const available = await accept(gitPath !== null && existsSync(gitPath) ? () => create(null) : null, create);
    return available.ok ? available
      : { ok: false, reason: `bubblewrap (bwrap) is installed but cannot be used: ${available.reason}\nIf user namespaces are disabled, enable them: sudo sysctl kernel.unprivileged_userns_clone=1 (Debian), or allow bwrap in AppArmor (Ubuntu 24.04 and later).` };
  }
  return { ok: false, reason: `No supported sandbox on ${platform}. Generated code runs only on macOS or Linux.` };
}
