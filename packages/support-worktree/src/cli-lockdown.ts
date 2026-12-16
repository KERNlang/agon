import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { spawnWithTimeout } from '@kernlang/agon-support-engine-runtime';
import type { CapturedProcessResult, EngineLockdown } from '@kernlang/agon-support-engine-runtime';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MACH_O_MAGIC = ['cffaedfe', 'cafebabe'];

interface Access { readonly lockdown: Pick<EngineLockdown, 'machServices' | 'localServer'>; readonly read: readonly string[]; readonly write: readonly string[]; readonly proxyPort: number }

const quoted = (text: string): string => `"${text.replace(/[\\"]/g, '\\$&')}"`;

/** A trailing `*` stands for any ending without a slash. */
function pathFilter(path: string): string {
  return path.endsWith('*') ? `(regex #"^${path.slice(0, -1).replace(/[.+?^$(){}[\]|\\]/g, '\\$&')}[^/]*$")` : `(literal ${quoted(path)})`;
}

// The last matching rule wins, so each deny comes before its exceptions.
function profile({ lockdown, read, write, proxyPort }: Access): string {
  const services = (lockdown.machServices ?? []).map((name) => `(global-name ${quoted(name)})`).join(' ');
  return `(version 1)
(allow default)
(deny process-fork)
(deny process-exec*)
(allow process-exec* (literal (param "PROGRAM")))
(deny mach-lookup)
${services ? `(allow mach-lookup ${services})` : ''}
(deny mach-register)
(deny signal)
(allow signal (target self))
(deny process-info*)
(allow process-info* (target self))
(deny ipc-posix*)
(deny ipc-sysv*)
(deny iokit-open*)
(deny network*)
(allow network-outbound (remote ip "localhost:${proxyPort}"))
${lockdown.localServer ? '(allow network-bind (local ip "localhost:*"))\n(allow network-inbound (local ip "localhost:*"))' : ''}
(deny file-write*)
(allow file-write* (subpath (param "BOX")) (literal "/dev/null") ${write.map(pathFilter).join(' ')})
(deny file-write* (literal (param "BOX")))
(deny file-read-data)
(allow file-read-data
  (literal "/") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/private/etc/hosts")
  (subpath "/usr/lib") (subpath "/usr/share") (subpath "/System/Library")
  (subpath "/System/Cryptexes") (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/private/var/db/dyld") (subpath "/private/var/db/timezone")
  (literal (param "PROGRAM")) (subpath (param "BOX")) ${read.map(pathFilter).join(' ')})
(deny file-map-executable (subpath (param "BOX")))
`;
}

interface HostProxy { readonly port: number; close(): void }

/** The kernel can only filter by address, so this decides by name which hosts a locked CLI reaches. */
async function openHostProxy(hosts: readonly string[]): Promise<HostProxy> {
  const open = new Set<Socket>();
  const track = (socket: Socket): void => { open.add(socket); socket.on('error', () => socket.destroy()); socket.on('close', () => open.delete(socket)); };
  const server = createServer((_request, response) => { response.writeHead(403).end(); });
  server.on('connection', track);
  server.on('connect', (request, client: Socket, head) => {
    const host = hosts.find((allowed) => request.url === `${allowed}:443`);
    if (!host) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const upstream = connect(443, host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    track(upstream);
    upstream.on('close', (failed) => { if (failed) client.destroy(); });
    client.on('close', () => upstream.destroy());
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    port: (server.address() as AddressInfo).port,
    close: () => { server.close(); for (const socket of open) socket.destroy(); },
  };
}

interface Box { readonly root: string; readonly home: string; readonly work: string }

function openBox(): Box {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agon-locked-cli-')));
  const box = { root, home: join(root, 'home'), work: join(root, 'work') };
  for (const folder of [box.home, box.work, join(root, 'tmp')]) mkdirSync(folder);
  return box;
}

function commandFor(program: string, args: readonly string[], box: Box, access: Access, env: Readonly<Record<string, string>>) {
  const proxy = `http://127.0.0.1:${access.proxyPort}`;
  const environment = { PATH: '/usr/bin', HOME: box.home, TMPDIR: join(box.root, 'tmp'), HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ...env };
  return {
    command: '/usr/bin/env', cwd: box.work,
    args: ['-i', ...Object.entries(environment).map(([key, value]) => `${key}=${value}`), SANDBOX_EXEC,
      '-D', `PROGRAM=${program}`, '-D', `BOX=${box.root}`, '-p', profile(access), program, ...args],
  };
}

const loginFolder = (lockdown: EngineLockdown): string => lockdown.login.folder.replace(/^~/, homedir());

export interface LockedCliRun {
  readonly lockdown: EngineLockdown;
  readonly program: string;
  readonly args: readonly string[];
  readonly stdin: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/** Runs a CLI once with an empty folder as its home and working folder. Its sign-in files are linked into that home, never copied. */
export async function runLockedCli({ lockdown, program, args, stdin, timeoutMs, signal }: LockedCliRun): Promise<CapturedProcessResult> {
  const box = openBox();
  let proxy: HostProxy | undefined;
  try {
    proxy = await openHostProxy(lockdown.hosts);
    const folder = realpathSync(loginFolder(lockdown));
    const linked = join(box.home, lockdown.login.folder.slice(2));
    mkdirSync(linked, { recursive: true });
    for (const file of lockdown.login.read) symlinkSync(join(folder, file), join(linked, file));
    const access: Access = {
      lockdown, proxyPort: proxy.port, read: lockdown.login.read.map((file) => join(folder, file)), write: (lockdown.login.write ?? []).map((file) => join(folder, file)),
    };
    const env = Object.fromEntries(Object.entries(lockdown.env ?? {}).map(([key, value]) => [key, value.replaceAll('{home}', box.home)]));
    return await spawnWithTimeout({
      ...commandFor(realpathSync(program), args, box, access, env), stdinInput: stdin, timeout: timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES, ...signal ? { signal } : {},
    });
  } finally {
    proxy?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
}

/** The shell ends when a fork is refused, so that comes last. */
const PROBE = `
shopt -s execfail
{ read -r line < "$1"; } 2>/dev/null && echo read
{ echo x > "$1.written"; } 2>/dev/null && echo write
{ exec 3<>"/dev/tcp/127.0.0.1/$2"; } 2>/dev/null && echo network
{ exec 4<>"/dev/tcp/127.0.0.1/$3"; } 2>/dev/null && echo proxy
echo x > probe && echo done
exec /bin/echo started
( echo forked )
`;

async function probeProfile(): Promise<string | null> {
  const box = openBox();
  const outside = openBox();
  let proxy: HostProxy | undefined;
  let other: HostProxy | undefined;
  try {
    proxy = await openHostProxy([]);
    other = await openHostProxy([]);
    const canary = join(outside.root, 'canary');
    writeFileSync(canary, 'x\n');
    const command = commandFor('/bin/bash', ['-c', PROBE, 'probe', canary, String(other.port), String(proxy.port)], box, { lockdown: {}, read: [], write: [], proxyPort: proxy.port }, {});
    const run = await spawnWithTimeout({ ...command, timeout: 15_000, maxOutputBytes: 64 * 1024 });
    const result = run.stdout.trim().split('\n').join(', ');
    return result === 'proxy, done' && existsSync(join(box.work, 'probe')) ? null : `the sandbox does not lock as expected (${result || run.stderr.trim().slice(0, 300) || `exit code ${run.exitCode}`})`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    proxy?.close();
    other?.close();
    for (const { root } of [box, outside]) rmSync(root, { recursive: true, force: true });
  }
}

let probed: Promise<string | null> | undefined;

function isNativeProgram(program: string): boolean {
  const file = openSync(program, 'r');
  try {
    const magic = Buffer.alloc(4);
    readSync(file, magic, 0, 4, 0);
    return MACH_O_MAGIC.includes(magic.toString('hex'));
  } finally { closeSync(file); }
}

export type CliLockdownState =
  | { readonly ok: true; readonly guarantees: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/** Whether this CLI can run locked on this machine. There is deliberately no weaker mode. */
export async function checkCliLockdown(lockdown: EngineLockdown | undefined, program: string | null): Promise<CliLockdownState> {
  const refuse = (reason: string): CliLockdownState => ({ ok: false, reason });
  if (!lockdown) return refuse('its engine definition declares no lockdown');
  if (process.platform !== 'darwin') return refuse(`locking a CLI is not supported on ${process.platform} yet`);
  if (program === null) return refuse('its program was not found');
  try {
    if (!isNativeProgram(realpathSync(program))) return refuse('its program is a script that needs another program to run, and a locked CLI cannot start one');
  } catch (error) { return refuse(`its program cannot be read: ${error instanceof Error ? error.message : String(error)}`); }
  const missing = lockdown.login.read.find((file) => !existsSync(join(loginFolder(lockdown), file)));
  if (missing) return refuse(`it is not signed in (${lockdown.login.folder}/${missing} does not exist)`);
  // A link is not followed: the CLI can replace its own sign-in file, and could so choose what the next run may read.
  const linked = lockdown.login.read.find((file) => lstatSync(join(loginFolder(lockdown), file)).isSymbolicLink());
  if (linked) return refuse(`its sign-in file ${lockdown.login.folder}/${linked} is a link`);
  const problem = await (probed ??= probeProfile());
  if (problem !== null) { probed = undefined; return refuse(problem); }
  const { login, hosts } = lockdown;
  return {
    ok: true, guarantees: [
      'it runs in an empty temporary folder with an empty environment and cannot start other programs',
      `the only personal files it can read are its own sign-in files: ${login.read.map((file) => `${login.folder}/${file}`).join(', ')}`,
      login.write ? `outside the temporary folder it can write only ${login.write.map((file) => `${login.folder}/${file}`).join(', ')}` : 'it can write nothing outside the temporary folder',
      `it can reach the network only at ${hosts.join(', ')}`,
      'the existence and size of other files stay visible, their content and folder listings do not',
      ...lockdown.localServer ? ['other programs on this computer can reach the server that it starts on localhost'] : [],
    ],
  };
}
