import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import type { SandboxCommand, SandboxKind } from './os-sandbox.js';
import { sandboxProfile } from './sandbox-profile.js';
import { reapSandbox } from './sandbox-reaper.js';

export interface ProgramInvocation {
  readonly program: string;
  readonly args: readonly string[];
  /** Existing folder that the program can write to. */
  readonly boxDir: string;
  /** Files and folders that the program can read, besides the system and itself. */
  readonly read: readonly string[];
  /** A second folder that the program can write to. On macOS nothing in it can be loaded as code. */
  readonly cacheDir?: string;
  /** Files and folders with the only other programs that can start. Without it, no new process can start. */
  readonly starts?: readonly string[];
  /** Only for a build: a third folder that the program can write to, whose programs and libraries can also be loaded and started. Needs `starts`. */
  readonly buildDir?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Default: `boxDir`. */
  readonly cwd?: string;
}

const ENV = '/usr/bin/env';
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

export const COMMON_GUARANTEES = [
  'empty environment: no tokens or other variables are passed in',
  'memory is limited by a watcher that polls, not by the kernel',
  'generated code shares a process with the test template, so hostile code could fake its own result',
];

/** What holds for every program started with `lockedProgram` that has no `starts`, `cacheDir` or `buildDir`. */
export const programGuarantees = (kind: SandboxKind): string[] => [
  'no network, including localhost', 'writes only to its own temporary folder',
  ...kind === 'bwrap' ? ['new processes stay inside the sandbox and die with it'] : [
    'no new processes', 'no signals to other processes', 'no mach services', 'existence and size of other files stay visible, their content and folder listings do not',
  ], ...COMMON_GUARANTEES,
];

/** `bwrapPath` is null on macOS. */
export function lockedProgram(bwrapPath: string | null, invocation: ProgramInvocation): SandboxCommand {
  if (invocation.buildDir && !invocation.starts?.length) throw new Error('A build folder needs the programs that the build can start');
  const [box, program] = [realpathSync(invocation.boxDir), realpathSync(invocation.program)];
  const cwd = invocation.cwd ? realpathSync(invocation.cwd) : box;
  const read = [program, ...invocation.read.map((path) => realpathSync(path))];
  const starts = (invocation.starts ?? []).map((path) => realpathSync(path));
  const cache = invocation.cacheDir ? [realpathSync(invocation.cacheDir)] : [];
  const build = invocation.buildDir ? [realpathSync(invocation.buildDir)] : [];
  const environment = Object.entries({ PATH: '/usr/bin', HOME: join(box, 'home'), TMPDIR: join(box, 'tmp'), ...invocation.env });
  const command = { command: ENV, cwd, processName: null, end: () => {} };
  if (bwrapPath === null) {
    const named = (prefix: string, paths: readonly string[]) => paths.map((path, index) => ({ name: `${prefix}_${index}`, path }));
    const [readable, startable, writable, buildable] = [named('READ', [...read, ...starts]), named('START', starts), named('CACHE', cache), named('BUILD', build)];
    const filters = (entries: readonly { name: string }[]) => entries.map(({ name }) => `(subpath (param "${name}"))`);
    const profile = sandboxProfile({
      fork: starts.length > 0, exec: ['(literal (param "PROGRAM"))', ...filters(startable)], read: filters(readable), write: filters(writable), build: filters(buildable),
      roots: [...writable, ...buildable].map(({ name }) => `(literal (param "${name}"))`),
    });
    return {
      ...command, ...starts.length > 0 ? { end: () => reapSandbox(box) } : {},
      args: ['-i', ...environment.map(([key, value]) => `${key}=${value}`), SANDBOX_EXEC, '-D', `PROGRAM=${program}`, '-D', `BOX=${box}`,
        ...[...readable, ...startable, ...writable, ...buildable].flatMap(({ name, path }) => ['-D', `${name}=${path}`]), '-p', profile, program, ...invocation.args],
    };
  }
  return {
    ...command, args: ['-i', bwrapPath, '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
      ...environment.flatMap(([key, value]) => ['--setenv', key, value]),
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/bin', '/bin', ...existsSync('/usr/lib64') ? ['--symlink', 'usr/lib64', '/lib64'] : [],
      '--proc', '/proc', '--dev', '/dev',
      ...[...read, ...starts].filter((path) => path !== '/usr' && !path.startsWith('/usr/')).flatMap((path) => ['--ro-bind', path, path]),
      ...[box, ...cache, ...build].flatMap((path) => ['--bind', path, path]), '--remount-ro', '/', '--chdir', cwd, program, ...invocation.args],
  };
}
