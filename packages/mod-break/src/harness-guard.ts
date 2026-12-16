import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import workerThreads from 'node:worker_threads';

const MAX_RECORDED = 20;

/** Filled even when the code under test swallows the error. */
export const blockedCalls: string[] = [];

export function recordBlocked(description: string): void {
  if (blockedCalls.length < MAX_RECORDED && !blockedCalls.includes(description)) blockedCalls.push(description);
}

function refuse(description: string): never {
  recordBlocked(description);
  throw Object.assign(new Error(`blocked by the agon break sandbox: ${description}`), { code: 'EPERM' });
}

function replace(owner: object, name: string, description: string): void {
  // A function expression, because some of these are called with `new`.
  const blocked = function () { refuse(description); };
  Object.defineProperty(owner, name, { value: blocked, configurable: true, writable: true, enumerable: true });
}

const box = process.cwd();
const sandboxHasGit = process.env.GIT_CONFIG_NOSYSTEM === '1';

function isPlainGit([program, ...rest]: readonly unknown[]): boolean {
  if (!sandboxHasGit || program !== 'git') return false;
  const options = rest.find((value) => typeof value === 'object' && value !== null && !Array.isArray(value)) as childProcess.SpawnOptions | undefined;
  const cwd = options?.cwd ?? process.cwd();
  return !options?.shell && `${path.resolve(typeof cwd === 'string' ? cwd : fileURLToPath(cwd))}${path.sep}`.startsWith(box + path.sep);
}

for (const name of ['exec', 'execSync', 'fork']) replace(childProcess, name, `process: child_process.${name}`);
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const) {
  const original = childProcess[name] as (...args: unknown[]) => unknown;
  const onlyGit = (call: (...args: unknown[]) => unknown) => function (this: unknown, ...args: unknown[]): unknown {
    return isPlainGit(args) ? Reflect.apply(call, this, args) : refuse(`process: child_process.${name}`);
  };
  const guarded = onlyGit(original);
  // Without this, promisify(execFile) would return only the output instead of { stdout, stderr }.
  const promisified = (original as { [promisify.custom]?: typeof original })[promisify.custom];
  if (promisified) Object.defineProperty(guarded, promisify.custom, { value: onlyGit(promisified) });
  Object.defineProperty(childProcess, name, { value: guarded, configurable: true, writable: true, enumerable: true });
}
replace(workerThreads, 'Worker', 'process: new Worker');
if ('execve' in process) replace(process, 'execve', 'process: process.execve');

const kill = process.kill.bind(process);
process.kill = (pid, signal) => (pid === process.pid ? kill(pid, signal) : refuse('process: process.kill'));

replace(net.Socket.prototype, 'connect', 'network: connect');
replace(net.Server.prototype, 'listen', 'network: listen');
replace(dgram, 'createSocket', 'network: dgram.createSocket');
for (const resolver of [dns, dns.promises]) {
  for (const name of Object.keys(resolver)) {
    if (/^(lookup|resolve|reverse)/.test(name)) replace(resolver, name, `network: dns.${name}`);
  }
}
syncBuiltinESMExports();
