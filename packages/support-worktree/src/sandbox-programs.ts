import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MAX_NEW_PROCESSES = 256;
const REAP_ATTEMPTS = 200;
const REAP_PAUSE_MS = 10;

export interface OwnedProcess { readonly pid: number; readonly group: number; readonly rssMb: number; readonly name: string }

export function parseProcesses(output: string): OwnedProcess[] {
  return output.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), group: Number(match[2]), rssMb: Number(match[3]) / 1024, name: match[4]! }] : [];
  });
}

/** `ucomm` is the file name the kernel stored when the program started. A process cannot change it by setting its title. */
export const PS_ARGUMENTS = ['-axo', 'pid=,pgid=,rss=,ucomm='];

/** /usr/bin/git on macOS only looks up the real program, which needs services the sandbox denies. */
export function findMacosGit(): string | null {
  try {
    const path = execFileSync('/usr/bin/xcrun', ['-f', 'git'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
    return path && existsSync(path) ? realpathSync(path) : null;
  } catch { return null; }
}

export interface ProgramLease {
  readonly folder: string;
  readonly node: string;
  readonly git: string;
  /** Start of the file name of every program of this lease. */
  readonly name: string;
  /** Highest number of processes this user may have before the sandbox can start no more. */
  readonly processLimit: number;
  end(): void;
}

/**
 * Private copies of Node and git. macOS cannot end a detached child together with its parent, so each execution
 * gets copies with a name of its own: the sandbox may start only those, and whatever carries that name belongs to it.
 */
export class PrivatePrograms {
  private readonly root = realpathSync(mkdtempSync(join(tmpdir(), 'agon-sandbox-')));
  private readonly idle = { node: join(this.root, 'idle-node'), git: join(this.root, 'idle-git') };
  private current: ProgramLease | null = null;

  constructor(nodePath: string, gitPath: string) {
    process.once('exit', this.close);
    try {
      copyFileSync(nodePath, this.idle.node, constants.COPYFILE_FICLONE);
      copyFileSync(gitPath, this.idle.git, constants.COPYFILE_FICLONE);
    } catch (error) { this.close(); throw error; }
  }

  lease(): ProgramLease {
    if (this.current) throw new Error('This sandbox is already running a script.');
    const name = randomBytes(5).toString('hex');
    const folder = join(this.root, name);
    const [node, git] = [join(folder, `${name}-node`), join(folder, `${name}-git`)];
    const processes = execFileSync('/bin/ps', ['-o', 'pid=', '-U', String(process.getuid!())], { encoding: 'utf8' }).trim().split('\n').length;
    mkdirSync(folder);
    renameSync(this.idle.node, node);
    renameSync(this.idle.git, git);
    symlinkSync(git, join(folder, 'git'));
    const lease: ProgramLease = {
      folder, node, git, name, processLimit: processes + MAX_NEW_PROCESSES,
      end: () => {
        if (this.current !== lease) return;
        // Before the kill: without the old paths nothing can start anymore, so the list of processes can only shrink.
        try {
          renameSync(node, this.idle.node);
          renameSync(git, this.idle.git);
          rmSync(folder, { recursive: true, force: true });
        } finally {
          this.current = null;
          killAll(name);
        }
      },
    };
    return this.current = lease;
  }

  readonly close = (): void => {
    process.removeListener('exit', this.close);
    this.current?.end();
    rmSync(this.root, { recursive: true, force: true });
  };
}

/** Process ids are looked up again for every attempt and used at once, so a reused id could only be hit within milliseconds. */
function killAll(name: string): void {
  for (let attempt = 0; attempt < REAP_ATTEMPTS; attempt += 1) {
    const left = parseProcesses(execFileSync('/bin/ps', PS_ARGUMENTS, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }))
      .filter((process) => process.name.startsWith(name));
    if (left.length === 0) return;
    for (const { pid } of left) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* it ended by itself */ }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REAP_PAUSE_MS);
  }
  console.warn(`[agon] sandbox: processes named ${name} could not be stopped`);
}
