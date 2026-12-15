import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { spawnWithTimeout } from '@kernlang/agon-support-engine-runtime';

import type { OsSandbox } from './os-sandbox.js';

export interface SandboxRunOptions {
  readonly script: string;
  readonly boxDir: string;
  readonly args?: readonly string[];
  readonly timeoutMs: number;
  readonly memoryMb: number;
  readonly signal: AbortSignal;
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
  const pending = [root];
  while (pending.length > 0) {
    const pid = pending.pop()!;
    pending.push(...children.get(pid) ?? []);
    try {
      kilobytes += Number(/^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0);
    } catch { /* the process ended */ }
  }
  return kilobytes / 1024;
}

// The macOS sandbox forbids new processes, so the started process is the whole tree.
function macosRssMb(pid: number): Promise<number> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-o', 'rss=', '-p', String(pid)], (_error, stdout) => resolve(Number(stdout.trim() || 0) / 1024));
  });
}

function watchMemory(pid: number, limitMb: number, kind: OsSandbox['kind']): { exceeded(): boolean; stop(): void } {
  let stopped = false;
  let exceeded = false;
  let timer: NodeJS.Timeout | undefined;
  const poll = async (): Promise<void> => {
    const usedMb = kind === 'bwrap' ? linuxTreeRssMb(pid) : await macosRssMb(pid);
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

export async function runSandboxed(sandbox: OsSandbox, options: SandboxRunOptions): Promise<SandboxRunResult> {
  for (const directory of ['home', 'tmp']) mkdirSync(join(options.boxDir, directory), { recursive: true });
  const { command, args, cwd } = sandbox.command({
    script: options.script, boxDir: options.boxDir, args: options.args, heapMb: Math.max(64, Math.floor(options.memoryMb * 0.75)),
  });
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  let watcher: ReturnType<typeof watchMemory> | undefined;
  const result = await spawnWithTimeout({
    command, args, cwd, timeout: options.timeoutMs, signal: options.signal,
    maxOutputBytes, maxCapturedBytesPerStream: Math.min(MAX_CAPTURED_BYTES, maxOutputBytes),
    onSpawn: (pid) => { watcher = watchMemory(pid, options.memoryMb, sandbox.kind); },
  }).finally(() => watcher?.stop());
  const stopped = watcher?.exceeded() ? 'memory'
    : result.aborted ? 'aborted'
    : result.timedOut ? 'timeout'
    : result.stderr === `Process output exceeded ${maxOutputBytes} bytes` ? 'output'
    : null;
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, durationMs: result.durationMs, stopped };
}
