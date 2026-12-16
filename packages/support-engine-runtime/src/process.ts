import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import type { DispatchResult } from './types.js';

const ownedProcessGroups = new Set<number>();

function terminateOwnedProcessesOnExit(): void {
  // `exit` handlers cannot await graceful cancellation. This is the final
  // synchronous safeguard for owned groups, not a persistence flush.
  for (const pid of ownedProcessGroups) terminateRemainingGroup(pid);
  ownedProcessGroups.clear();
}

function trackOwnedProcess(pid: number | undefined): () => void {
  if (!pid) return () => {};
  if (ownedProcessGroups.size === 0) process.on('exit', terminateOwnedProcessesOnExit);
  ownedProcessGroups.add(pid);
  return () => {
    ownedProcessGroups.delete(pid);
    if (ownedProcessGroups.size === 0) process.removeListener('exit', terminateOwnedProcessesOnExit);
  };
}

function terminateRemainingGroup(pid: number | undefined): void {
  if (!pid) return;
  // The leader has closed after cancellation. Descendants may have ignored
  // SIGTERM and detached their stdio; closing the leader's pipes does not
  // prove that its process group is gone. Finish teardown before dropping
  // the escalation timer. Normal successful exits do not take this path.
  try { process.kill(-pid, 'SIGKILL'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      console.warn(`[agon] failed to terminate remaining process group ${pid}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export interface SpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  timeout: number;
  env?: Record<string,string>;
  signal?: AbortSignal;
  stdinInput?: string;
  onSpawn?: (pid:number)=>void;
}

function spawnChild(opts: SpawnOptions & { interact?: unknown }) {
  let child;
  try {
    child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: [opts.stdinInput === undefined && !opts.interact ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: true,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'E2BIG') throw error;
    const bytes = opts.args.reduce((sum, arg) => sum + Buffer.byteLength(arg), 0);
    throw new Error(`${basename(opts.command)} was not started: its ${bytes.toLocaleString('en-US')} bytes of process arguments exceed what this system allows.`);
  }
  if (opts.stdinInput !== undefined) {
    // A CLI may exit before draining the prompt; its exit status reports that, not EPIPE.
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.stdinInput);
  }
  return child;
}

export interface CapturedProcessResult extends DispatchResult {
  aborted?: boolean;
  outputTruncated?: boolean;
  spawnError?: Error;
}

export async function spawnWithTimeout(opts: SpawnOptions & {
  maxOutputBytes?: number;
  /** Limit each captured stream without terminating the process. */
  maxCapturedBytesPerStream?: number;
  /** Takes over stdin and stdout of the process, which are then neither limited nor captured. */
  interact?: (stdin: Writable, stdout: Readable) => void;
}): Promise<CapturedProcessResult> {
  if (opts.maxOutputBytes !== undefined && (!Number.isSafeInteger(opts.maxOutputBytes) || opts.maxOutputBytes < 1)) {
    throw new Error('maxOutputBytes must be a positive safe integer');
  }
  const captureLimit = opts.maxCapturedBytesPerStream;
  if (captureLimit !== undefined && (!Number.isSafeInteger(captureLimit) || captureLimit < 1)) {
    throw new Error('maxCapturedBytesPerStream must be a positive safe integer');
  }
  if (opts.signal?.aborted) {
    return { exitCode: 130, stdout: '', stderr: 'Aborted', durationMs: 0, timedOut: false,
      ...(captureLimit === undefined ? {} : { aborted: true, outputTruncated: false }) };
  }

  return new Promise((resolve, reject) => {
    const startTime = Date.now();
    let timedOut = false;
    let aborted = false;
    let outputExceeded = false;
    let outputBytes = 0;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let settled = false;
    let interactFailure: { readonly error: unknown } | null = null;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    let forceFinishTimer: ReturnType<typeof setTimeout> | null = null;

    function finish(result: CapturedProcessResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (forceFinishTimer) clearTimeout(forceFinishTimer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (interactFailure) { reject(interactFailure.error); return; }
      const captured = captureLimit === undefined ? result : {
        ...result, aborted, outputTruncated: stdoutTruncated || stderrTruncated,
      };
      resolve(outputExceeded ? { ...captured, exitCode: 1, stderr: `Process output exceeded ${opts.maxOutputBytes} bytes` } : captured);
    }

    const child = spawnChild(opts);
    const releaseOwnership = trackOwnedProcess(child.pid);
    if (child.pid && opts.onSpawn) opts.onSpawn(child.pid);

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, opts.timeout);

    function onAbort(): void {
      aborted = true;
      killChild();
    }
    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
      if (opts.signal.aborted) onAbort();
    }

    function killChild(): void {
      const signalExit = aborted ? 130 : timedOut ? 124 : 1;
      const signalErr = aborted ? 'Aborted' : timedOut ? 'Timed out' : 'Killed';
      const sendSignal = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
          else child.kill(sig);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          // EPERM/ESRCH: the detached child's group leader already exited (its
          // pgid is defunct or got reused), so the GROUP kill is moot — fall
          // back to a direct child kill QUIETLY. Expected teardown, not a
          // failure; only warn on a genuinely unexpected SIGTERM error.
          if (sig === 'SIGTERM' && code !== 'EPERM' && code !== 'ESRCH') {
            console.warn(`[agon] failed to terminate process group ${child.pid}: ${err instanceof Error ? err.message : String(err)}`);
          }
          try { child.kill(sig); } catch { /* already gone */ }
        }
      };

      sendSignal('SIGTERM');
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          sendSignal('SIGKILL');
          if (!forceFinishTimer) {
            forceFinishTimer = setTimeout(() => {
              finish({
                exitCode: signalExit,
                stdout,
                stderr: stderr || signalErr,
                durationMs: Date.now() - startTime,
                timedOut,
                pid: child.pid ?? null,
              });
            }, 750);
          }
        }, 750);
      }
    }

    function appendCaptured(text: string, isError: boolean): void {
      if (captureLimit === undefined) {
        if (isError) stderr += text;
        else stdout += text;
        return;
      }
      if (isError ? stderrTruncated : stdoutTruncated) return;
      const used = isError ? stderrBytes : stdoutBytes;
      const bytes = Buffer.from(text, 'utf8');
      const remaining = Math.max(0, captureLimit - used);
      const truncated = bytes.length > remaining;
      // Decode only complete characters from the valid UTF-8 prefix.
      const accepted = truncated ? new StringDecoder('utf8').write(bytes.subarray(0, remaining)) : text;
      if (isError) {
        stderrBytes += Buffer.byteLength(accepted);
        stderrTruncated = truncated;
        stderr += accepted;
      } else {
        stdoutBytes += Buffer.byteLength(accepted);
        stdoutTruncated = truncated;
        stdout += accepted;
      }
    }

    function collect(data: Buffer, isError: boolean): void {
      if (outputExceeded) return;
      outputBytes += data.length;
      if (opts.maxOutputBytes !== undefined && outputBytes > opts.maxOutputBytes) {
        outputExceeded = true;
        killChild();
        return;
      }
      appendCaptured(isError ? stderrDecoder.write(data) : stdoutDecoder.write(data), isError);
    }
    if (opts.interact) {
      try { opts.interact(child.stdin!, child.stdout!); } catch (error) {
        interactFailure = { error };
        // The stream has to be read to its end, or the child never counts as closed.
        child.stdout?.resume();
        killChild();
      }
    } else child.stdout?.on('data', (data: Buffer) => collect(data, false));
    child.stderr?.on('data', (data: Buffer) => collect(data, true));

    child.on('close', (code: number | null) => {
      appendCaptured(stdoutDecoder.end(), false);
      appendCaptured(stderrDecoder.end(), true);
      if (aborted || timedOut || outputExceeded || interactFailure) terminateRemainingGroup(child.pid);
      releaseOwnership();
      finish({
        exitCode: aborted ? 130 : timedOut ? 124 : code ?? 1,
        stdout, stderr,
        durationMs: Date.now() - startTime,
        timedOut,
        pid: child.pid ?? null,
      });
    });

    child.on('error', (err: Error) => {
      finish({
        exitCode: 1,
        stdout,
        stderr: stderr + '\n' + err.message,
        durationMs: Date.now() - startTime,
        timedOut: false,
        pid: child.pid ?? null,
        ...(captureLimit === undefined ? {} : { spawnError: err }),
      });
    });
  });
}

export async function* spawnStream(opts: SpawnOptions): AsyncGenerator<string, DispatchResult, void> {
  if (opts.signal?.aborted) {
    return { exitCode: 130, stdout: '', stderr: 'Aborted', durationMs: 0, timedOut: false };
  }

  const startTime = Date.now();
  let timedOut = false;
  let aborted = false;
  let stdout = '';
  let stderr = '';
  let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
  let forceFinishTimer: ReturnType<typeof setTimeout> | null = null;

  const child = spawnChild(opts);
  const releaseOwnership = trackOwnedProcess(child.pid);
  if (child.pid && opts.onSpawn) opts.onSpawn(child.pid);

  const timer = setTimeout(() => {
    timedOut = true;
    killChild();
  }, opts.timeout);

  function onAbort(): void {
    aborted = true;
    killChild();
  }
  if (opts.signal) {
    opts.signal.addEventListener('abort', onAbort, { once: true });
  }

  const chunks: string[] = [];
  let done = false;
  let resolveWait: (() => void) | null = null;
  let closeResult: DispatchResult | null = null;

  function finishSynthetic(): void {
    if (done) return;
    clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    if (forceFinishTimer) clearTimeout(forceFinishTimer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    done = true;
    closeResult = {
      exitCode: aborted ? 130 : timedOut ? 124 : 1,
      stdout,
      stderr: stderr || (aborted ? 'Aborted' : timedOut ? 'Timed out' : 'Killed'),
      durationMs: Date.now() - startTime,
      timedOut,
      pid: child.pid ?? null,
    };
    if (resolveWait) { resolveWait(); resolveWait = null; }
  }

  function killChild(): void {
    const sendSignal = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // EPERM/ESRCH: the detached child's group leader already exited (its
        // pgid is defunct or got reused), so the GROUP kill is moot — fall
        // back to a direct child kill QUIETLY. Expected teardown, not a
        // failure; only warn on a genuinely unexpected SIGTERM error.
        if (sig === 'SIGTERM' && code !== 'EPERM' && code !== 'ESRCH') {
          console.warn(`[agon] failed to terminate process group ${child.pid}: ${err instanceof Error ? err.message : String(err)}`);
        }
        try { child.kill(sig); } catch { /* already gone */ }
      }
    };

    sendSignal('SIGTERM');
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => {
        sendSignal('SIGKILL');
        if (!forceFinishTimer) forceFinishTimer = setTimeout(() => finishSynthetic(), 750);
      }, 750);
    }
  }

  child.stdout?.on('data', (data) => {
    const chunk = String(data);
    stdout += chunk;
    chunks.push(chunk);
    if (resolveWait) { resolveWait(); resolveWait = null; }
  });

  child.stderr?.on('data', (data) => {
    const chunk = String(data);
    stderr += chunk;
    // Yield stderr with \x00 prefix so consumers can distinguish
    chunks.push('\x00' + chunk);
    if (resolveWait) { resolveWait(); resolveWait = null; }
  });

  child.on('close', (code: number | null) => {
    if (aborted || timedOut) terminateRemainingGroup(child.pid);
    releaseOwnership();
    clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    if (forceFinishTimer) clearTimeout(forceFinishTimer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    done = true;
    closeResult = {
      exitCode: aborted ? 130 : timedOut ? 124 : code ?? 1,
      stdout, stderr,
      durationMs: Date.now() - startTime,
      timedOut,
      pid: child.pid ?? null,
    };
    if (resolveWait) { resolveWait(); resolveWait = null; }
  });

  child.on('error', (err: Error) => {
    clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    if (forceFinishTimer) clearTimeout(forceFinishTimer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    done = true;
    closeResult = {
      exitCode: 1,
      stdout,
      stderr: stderr + '\n' + err.message,
      durationMs: Date.now() - startTime,
      timedOut: false,
      pid: child.pid ?? null,
    };
    if (resolveWait) { resolveWait(); resolveWait = null; }
  });

  try {
    while (!done || chunks.length > 0) {
      if (chunks.length > 0) {
        yield chunks.shift()!;
      } else if (!done) {
        await new Promise<void>((r) => { resolveWait = r; });
      }
    }
  } finally {
    // If consumer stops iterating before process exits, clean up
    if (!done) {
      killChild();
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    }
  }

  return closeResult!;
}
