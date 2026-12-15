import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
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

for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  replace(childProcess, name, `process: child_process.${name}`);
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
