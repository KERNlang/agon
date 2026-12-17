import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

import { spawnWithTimeout } from '@kernlang/agon-support-engine-runtime';

import type { ProgramInvocation } from './locked-program.js';
import { checkProgramLock } from './sandbox-probe.js';
import type { OsSandbox, SandboxCommand } from './os-sandbox.js';
import { parseProcesses, PS_ARGUMENTS } from './sandbox-programs.js';

export interface SandboxRunOptions {
  readonly script: string;
  readonly boxDir: string;
  readonly args?: readonly string[];
  readonly timeoutMs: number;
  readonly memoryMb: number;
  readonly signal: AbortSignal;
  /** A longer output stops the process. Without it, only the end of a long output is kept. */
  readonly maxOutputBytes?: number;
}

export interface SandboxRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly stopped: 'timeout' | 'aborted' | 'memory' | 'output' | null;
}

const MEMORY_POLL_MS = 100;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_CAPTURED_BYTES = 64 * 1024;

function linuxTreeRssMb(root: number): number {
  const children = new Map<number, number[]>();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      children.set(parent, [...children.get(parent) ?? [], Number(entry)]);
    } catch { /* the process ended while we were listing */ }
  }
  let kilobytes = 0;
  // A set, because a process id that is used again while /proc is read can make a circle.
  const tree = new Set([root]);
  for (const pid of tree) {
    for (const child of children.get(pid) ?? []) tree.add(child);
    try {
      kilobytes += Number(/^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0);
    } catch { /* the process ended */ }
  }
  return kilobytes / 1024;
}

/** The first process leads a group of its own, and the programs that a build starts stay in it. */
function macosRssMb(pid: number, processName: string | null): Promise<number> {
  return new Promise((resolve) => {
    execFile('/bin/ps', PS_ARGUMENTS, { maxBuffer: 16 * 1024 * 1024 }, (_error, stdout) => resolve(parseProcesses(stdout)
      .filter((process) => process.group === pid || (processName !== null && process.name.startsWith(processName)))
      .reduce((total, process) => total + process.rssMb, 0)));
  });
}

function watchMemory(pid: number, limitMb: number, kind: OsSandbox['kind'], processName: string | null): { exceeded(): boolean; stop(): void } {
  let stopped = false;
  let exceeded = false;
  let timer: NodeJS.Timeout | undefined;
  const poll = async (): Promise<void> => {
    const usedMb = kind === 'bwrap' ? linuxTreeRssMb(pid) : await macosRssMb(pid, processName);
    if (stopped) return;
    if (usedMb > limitMb) {
      exceeded = true;
      try { process.kill(-pid, 'SIGKILL'); } catch { /* it ended by itself */ }
      return;
    }
    timer = setTimeout(() => void poll(), MEMORY_POLL_MS);
  };
  timer = setTimeout(() => void poll(), MEMORY_POLL_MS);
  return { exceeded: () => exceeded, stop: () => { stopped = true; clearTimeout(timer); } };
}

const boxFolders = (boxDir: string): void => { for (const directory of ['home', 'tmp']) mkdirSync(join(boxDir, directory), { recursive: true }); };

type RunLimits = Pick<SandboxRunOptions, 'timeoutMs' | 'memoryMb' | 'signal' | 'maxOutputBytes'>;
type Interact = (stdin: Writable, stdout: Readable) => void;

async function runCommand(sandbox: OsSandbox, { command, args, cwd, processName, end }: SandboxCommand, options: RunLimits, interact?: Interact): Promise<SandboxRunResult> {
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  let watcher: ReturnType<typeof watchMemory> | undefined;
  const result = await spawnWithTimeout({
    command, args, cwd, timeout: options.timeoutMs, signal: options.signal,
    maxCapturedBytesPerStream: options.maxOutputBytes ?? MAX_CAPTURED_BYTES,
    onSpawn: (pid) => { watcher = watchMemory(pid, options.memoryMb, sandbox.kind, processName); },
    ...interact ? { interact } : { maxOutputBytes },
  }).finally(() => { watcher?.stop(); end(); });
  const stopped = watcher?.exceeded() ? 'memory'
    : result.aborted ? 'aborted'
    : result.timedOut ? 'timeout'
    : result.stderr === `Process output exceeded ${maxOutputBytes} bytes` ? 'output'
    : null;
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, durationMs: result.durationMs, stopped };
}

export async function runSandboxed(sandbox: OsSandbox, options: SandboxRunOptions): Promise<SandboxRunResult> {
  boxFolders(options.boxDir);
  return runCommand(sandbox, sandbox.start({
    script: options.script, boxDir: options.boxDir, args: options.args, heapMb: Math.max(64, Math.floor(options.memoryMb * 0.75)),
  }), options);
}

const programLocks = new WeakMap<OsSandbox, Promise<string | null>>();

/** Refuses when a check with the real sandbox shows that the lock does not hold. With `interact`, the caller talks to the program through its stdin and stdout. */
export async function runProgramSandboxed(sandbox: OsSandbox, invocation: ProgramInvocation, options: RunLimits, interact?: Interact): Promise<SandboxRunResult> {
  let check = programLocks.get(sandbox);
  if (!check) programLocks.set(sandbox, check = checkProgramLock(sandbox));
  const problem = await check;
  if (problem !== null) programLocks.delete(sandbox);
  if (problem !== null) throw new Error(`The sandbox for programs of other languages cannot be used: ${problem}`);
  options.signal.throwIfAborted();
  boxFolders(invocation.boxDir);
  return runCommand(sandbox, sandbox.startProgram(invocation), options, interact);
}
