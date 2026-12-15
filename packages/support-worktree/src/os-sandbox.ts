import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { spawnWithTimeout } from '@kernlang/agon-support-engine-runtime';

export type SandboxKind = 'sandbox-exec' | 'bwrap';

export interface SandboxHost {
  readonly platform?: NodeJS.Platform;
  readonly nodePath?: string;
  readonly bwrapPath?: string;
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
}

export interface OsSandbox {
  readonly kind: SandboxKind;
  readonly guarantees: readonly string[];
  command(invocation: SandboxInvocation): SandboxCommand;
}

export type SandboxAvailability =
  | { readonly ok: true; readonly sandbox: OsSandbox }
  | { readonly ok: false; readonly reason: string };

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const ENV = '/usr/bin/env';
const BWRAP_PATHS = ['/usr/bin/bwrap', '/usr/local/bin/bwrap'];
const HOMEBREW_PREFIXES = ['/opt/homebrew', '/usr/local'];

// The last matching rule wins, so each deny comes before its exceptions.
const MACOS_PROFILE = `(version 1)
(allow default)
(deny network*)
(deny process-fork)
(deny process-exec*)
(allow process-exec* (literal (param "NODE")))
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
  (literal (param "SCRIPT")) (subpath (param "BOX")))
(deny file-map-executable (subpath (param "BOX")))
`;

const COMMON_GUARANTEES = [
  'empty environment: no tokens or other variables are passed in',
  'memory is limited by a watcher that polls, not by the kernel',
  'generated code shares a process with the test template, so hostile code could fake its own result',
];

const GUARANTEES: Readonly<Record<SandboxKind, readonly string[]>> = {
  'sandbox-exec': [
    'no network, including localhost', 'no new processes, and no signals to other processes', 'no mach services',
    'writes only to an empty result folder',
    'reads only system libraries, the Node program, the bundle and the result folder',
    'existence and size of other files stay visible, their content and folder listings do not', ...COMMON_GUARANTEES,
  ],
  bwrap: [
    'no network, including the host\'s localhost', 'new processes stay inside the sandbox and die with it',
    'writes only to an empty result folder',
    'only /usr, the Node program and the bundle are visible, read-only', ...COMMON_GUARANTEES,
  ],
};

function boxEnvironment(boxDir: string): Array<[string, string]> {
  return [['PATH', '/usr/bin'], ['HOME', join(boxDir, 'home')], ['TMPDIR', join(boxDir, 'tmp')]];
}

function nodeArguments(nodePath: string, invocation: SandboxInvocation, script: string): string[] {
  return [nodePath, `--max-old-space-size=${invocation.heapMb}`, script, ...invocation.args ?? []];
}

function macosCommand(nodePath: string, invocation: SandboxInvocation): SandboxCommand {
  const box = realpathSync(invocation.boxDir);
  const script = realpathSync(invocation.script);
  const homebrew = HOMEBREW_PREFIXES.find((prefix) => nodePath.startsWith(`${prefix}/Cellar/`));
  const parameters = {
    NODE: nodePath, SCRIPT: script, BOX: box,
    NODE_LIBS_1: homebrew ? `${homebrew}/Cellar` : box, NODE_LIBS_2: homebrew ? `${homebrew}/opt` : box,
  };
  return {
    command: ENV, cwd: box,
    args: ['-i', ...boxEnvironment(box).map(([key, value]) => `${key}=${value}`), SANDBOX_EXEC,
      ...Object.entries(parameters).flatMap(([key, value]) => ['-D', `${key}=${value}`]),
      '-p', MACOS_PROFILE, ...nodeArguments(nodePath, invocation, script)],
  };
}

function linuxCommand(bwrapPath: string, nodePath: string, invocation: SandboxInvocation): SandboxCommand {
  const box = realpathSync(invocation.boxDir);
  const script = realpathSync(invocation.script);
  return {
    command: ENV, cwd: box,
    // bwrap itself also starts with an empty environment: it is process 1 in the
    // sandbox, where /proc/1/environ would otherwise show the host's variables.
    args: ['-i', bwrapPath, '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
      ...boxEnvironment(box).flatMap(([key, value]) => ['--setenv', key, value]),
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/bin', '/bin',
      ...existsSync('/usr/lib64') ? ['--symlink', 'usr/lib64', '/lib64'] : [],
      '--proc', '/proc', '--dev', '/dev',
      ...nodePath.startsWith('/usr/') ? [] : ['--ro-bind', nodePath, nodePath],
      '--ro-bind', script, script, '--bind', box, box, '--remount-ro', '/', '--chdir', box,
      ...nodeArguments(nodePath, invocation, script)],
  };
}

const PROBE_SCRIPT = `
import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
const [canary, port] = process.argv.slice(2);
const allowed = (action) => { try { action(); return true; } catch { return false; } };
const result = {
  read: allowed(() => readFileSync(canary)),
  write: allowed(() => writeFileSync(canary + '.written', '')),
  environment: Object.keys(process.env).some((key) => !['PATH', 'HOME', 'TMPDIR', 'PWD', '__CF_USER_TEXT_ENCODING'].includes(key)),
  network: false,
};
const finish = () => { writeFileSync('probe.json', JSON.stringify(result)); process.exit(0); };
const socket = connect(Number(port), '127.0.0.1');
socket.on('connect', () => { result.network = true; finish(); });
socket.on('error', finish);
setTimeout(finish, 2000);
`;

async function probe(sandbox: OsSandbox): Promise<string | null> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agon-sandbox-probe-')));
  const server = createServer((socket) => socket.destroy());
  server.on('error', () => {});
  try {
    const box = join(root, 'box');
    mkdirSync(box);
    writeFileSync(join(root, 'canary'), 'x');
    writeFileSync(join(root, 'probe.mjs'), PROBE_SCRIPT);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { command, args, cwd } = sandbox.command({
      script: join(root, 'probe.mjs'), boxDir: box, heapMb: 128,
      args: [join(root, 'canary'), String((server.address() as AddressInfo).port)],
    });
    const run = await spawnWithTimeout({ command, args, cwd, timeout: 15_000, maxCapturedBytesPerStream: 4096 });
    if (run.exitCode !== 0) return `it did not start: ${(run.stderr || run.stdout).trim().slice(0, 500) || `exit code ${run.exitCode}`}`;
    const result = JSON.parse(readFileSync(join(box, 'probe.json'), 'utf8')) as Record<string, unknown>;
    const leaks = ['read', 'write', 'environment', 'network'].filter((key) => result[key] !== false);
    return leaks.length > 0 ? `it did not isolate: ${leaks.join(', ')}` : null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

/** Starts the sandbox for real and checks that it isolates. There is deliberately no way to run without one. */
export async function detectSandbox(host: SandboxHost = {}): Promise<SandboxAvailability> {
  const platform = host.platform ?? process.platform;
  const nodePath = realpathSync(host.nodePath ?? process.execPath);
  if (platform === 'darwin') {
    const sandbox: OsSandbox = { kind: 'sandbox-exec', guarantees: GUARANTEES['sandbox-exec'],
      command: (invocation) => macosCommand(nodePath, invocation) };
    const failure = await probe(sandbox);
    return failure ? { ok: false, reason: `The macOS sandbox (sandbox-exec) cannot be used: ${failure}` } : { ok: true, sandbox };
  }
  if (platform === 'linux') {
    const bwrapPath = host.bwrapPath ?? BWRAP_PATHS.find((path) => existsSync(path));
    if (!bwrapPath || !existsSync(bwrapPath)) {
      return { ok: false, reason: 'bubblewrap (bwrap) is not installed. Install it with your package manager, for example: sudo apt-get install bubblewrap' };
    }
    const sandbox: OsSandbox = { kind: 'bwrap', guarantees: GUARANTEES.bwrap,
      command: (invocation) => linuxCommand(bwrapPath, nodePath, invocation) };
    const failure = await probe(sandbox);
    return failure
      ? { ok: false, reason: `bubblewrap (bwrap) is installed but cannot be used: ${failure}\nIf user namespaces are disabled, enable them: sudo sysctl kernel.unprivileged_userns_clone=1 (Debian), or allow bwrap in AppArmor (Ubuntu 24.04 and later).` }
      : { ok: true, sandbox };
  }
  return { ok: false, reason: `No supported sandbox on ${platform}. Generated code runs only on macOS or Linux.` };
}
