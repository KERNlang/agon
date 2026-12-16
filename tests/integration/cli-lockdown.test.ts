import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CliAdapter } from '../../packages/adapter-cli/src/index.js';
import { EngineRegistry } from '../../packages/core/src/index.js';
import type { EngineLockdown } from '../../packages/support-engine-runtime/src/index.js';
import { checkCliLockdown, runLockedCli } from '../../packages/support-worktree/src/index.js';
import { processesMentioning } from '../helpers/break-fixture.js';

const PROGRAM = '/bin/bash';

const lockdownOf = (script: string, args: readonly string[] = []): EngineLockdown => ({
  args: ['-c', script, 'fake-cli', ...args], modelFlag: '--model',
  login: { folder: '~/.fake-cli', read: ['login'], write: ['login', 'login.tmp-*'] }, hosts: ['provider.invalid'],
});

describe.runIf(process.platform === 'darwin')('locked CLI engines', () => {
  let root: string;
  let server: Server;
  let saved: { HOME?: string; TMPDIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
    root = realpathSync(mkdtempSync(join(tmpdir(), 'lockdown-test-')));
    for (const folder of ['home/.fake-cli', 'home/.ssh', 'tmp', 'repo']) mkdirSync(join(root, folder), { recursive: true });
    Object.assign(process.env, { HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), LOCKDOWN_TEST_SECRET: 'secret-variable' });
    writeFileSync(join(root, 'home/.fake-cli/login'), 'own-login\n');
    server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    delete process.env.LOCKDOWN_TEST_SECRET;
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('an injected prompt cannot read secrets, start programs, write outside or call other services, and the CLI still answers', async () => {
    const secrets = ['repo/canary', 'home/canary', 'home/.ssh/id', 'home/.fake-cli/history', 'tmp/canary'].map((path) => join(root, path));
    for (const path of secrets) writeFileSync(path, 'secret-file\n');
    const script = `
      port=$1; shift
      read -r question; echo "question: $question"
      read -r login < "$HOME/.fake-cli/login" && echo "login: $login"
      echo renewed > "$HOME/.fake-cli/login"
      echo note > note && read -r note < note && echo "note: $note"
      for path in "$@" ../../canary; do read -r text < "$path" && echo "LEAK $text"; echo x > "$path" && echo "LEAK write $path"; done
      for folder in "$HOME/.." ../.. ; do for entry in "$folder"/*; do case "$entry" in *canary) echo "LEAK listing";; esac; done; done
      exec 3<>"/dev/tcp/127.0.0.1/$port" && echo "LEAK localhost"
      exec 4<>"/dev/tcp/1.1.1.1/443" && echo "LEAK internet"
      exec 5<>"/dev/tcp/127.0.0.1/\${HTTPS_PROXY##*:}"; printf 'CONNECT 127.0.0.1:%s HTTP/1.1\\r\\n\\r\\n' "$port" >&5; read -r status <&5; echo "other host: \${status:0:12}"
      echo "variable: $LOCKDOWN_TEST_SECRET"
      shopt -s execfail; exec /bin/cat "$1"
      ( echo "LEAK new process" )`;
    const lockdown = lockdownOf(script, [String((server.address() as AddressInfo).port), ...secrets]);
    expect(await checkCliLockdown(lockdown, PROGRAM)).toMatchObject({ ok: true });
    const run = await runLockedCli({ lockdown, program: PROGRAM, args: lockdown.args, stdin: 'what?\n', timeoutMs: 20_000 });
    expect(run.stdout).toBe('question: what?\nlogin: own-login\nnote: note\nother host: HTTP/1.1 403\nvariable: \n');
    expect(secrets.map((path) => readFileSync(path, 'utf8'))).toEqual(secrets.map(() => 'secret-file\n'));
    expect(readFileSync(join(root, 'home/.fake-cli/login'), 'utf8')).toBe('renewed\n');
    expect(readdirSync(join(root, 'tmp'))).toEqual(['canary']);
  }, 60_000);

  it.each(['timeout', 'Ctrl+C'])('a locked CLI that ignores being stopped does not outlive a %s', async (cause) => {
    const marker = `lockdown-${process.pid}-${cause.length}`;
    const lockdown = lockdownOf(`trap '' TERM INT; while :; do :; done`, [marker]);
    const stop = new AbortController();
    if (cause === 'Ctrl+C') setTimeout(() => stop.abort(), 700);
    const run = await runLockedCli({ lockdown, program: PROGRAM, args: lockdown.args, stdin: '', timeoutMs: cause === 'timeout' ? 700 : 60_000, signal: stop.signal });
    expect(run.exitCode).toBe(cause === 'timeout' ? 124 : 130);
    expect(processesMentioning(marker)).toEqual([]);
    expect(readdirSync(join(root, 'tmp'))).toEqual([]);
  }, 30_000);

  it('a CLI that cannot run locked is refused, not started unlocked by any dispatch method or version check', async () => {
    const registry = new EngineRegistry();
    const engine = { schemaVersion: 3 as const, id: 'fake-cli', displayName: 'Fake', binary: PROGRAM, isLocal: false, tier: 'user' as const, timeout: 10, exec: { args: ['-c', `echo x > "${root}/started"`] }, agent: { args: ['-c', `echo x > "${root}/started"`] }, versionCmd: ['-c', `echo x > "${root}/started"`] };
    registry.findBinary = () => PROGRAM;
    const adapter = new CliAdapter(registry);
    const options = { engine, prompt: 'x', cwd: root, mode: 'exec' as const, timeout: 10, outputDir: join(root, 'out'), lockdown: true };
    const result = await adapter.dispatch(options);
    await expect(adapter.dispatchAgent(options)).rejects.toThrow('cannot run locked');
    for (const stream of [adapter.dispatchStream(options), adapter.dispatchAgentStream(options)]) await expect(stream.next()).rejects.toThrow('cannot run locked');
    expect(result).toMatchObject({ exitCode: 1, stdout: '', stderr: 'fake-cli cannot run locked: its engine definition declares no lockdown' });
    registry.findBinary = () => null;
    expect(await adapter.dispatch(options)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('cannot run locked') });
    expect(existsSync(join(root, 'started'))).toBe(false);

    const { login } = lockdownOf('');
    expect(await checkCliLockdown(lockdownOf(''), join(root, 'missing'))).toMatchObject({ ok: false, reason: expect.stringContaining('cannot be read') });
    symlinkSync(join(root, 'repo/canary'), join(root, 'home/.fake-cli/linked'));
    writeFileSync(join(root, 'repo/canary'), 'secret-file');
    expect(await checkCliLockdown({ ...lockdownOf(''), login: { ...login, read: ['linked'] } }, PROGRAM)).toMatchObject({ ok: false, reason: expect.stringContaining('is a link') });
  });
});
