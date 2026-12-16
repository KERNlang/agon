import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
    for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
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
      echo "variable: $LOCKDOWN_TEST_SECRET"
      shopt -s execfail; exec /bin/cat "$1"
      ( echo "LEAK new process" )`;
    const lockdown = lockdownOf(script, [String((server.address() as AddressInfo).port), ...secrets]);
    expect(await checkCliLockdown(lockdown, PROGRAM)).toMatchObject({ ok: true });
    const run = await runLockedCli({ lockdown, program: PROGRAM, args: lockdown.args, stdin: 'what?\n', timeoutMs: 20_000 });
    expect(run.stdout).toBe('question: what?\nlogin: own-login\nnote: note\nvariable: \n');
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

  it('a CLI without a declared lockdown is refused, not started unlocked', async () => {
    const registry = new EngineRegistry();
    const engine = { schemaVersion: 3 as const, id: 'fake-cli', displayName: 'Fake', binary: PROGRAM, isLocal: false, tier: 'user' as const, timeout: 10, exec: { args: ['-c', `echo x > "${root}/started"`] } };
    registry.findBinary = () => PROGRAM;
    const result = await new CliAdapter(registry).dispatch({ engine, prompt: 'x', cwd: root, mode: 'exec', timeout: 10, outputDir: join(root, 'out'), lockdown: true });
    expect(result).toMatchObject({ exitCode: 1, stdout: '', stderr: 'fake-cli cannot run locked: its engine definition declares no lockdown' });
    expect(existsSync(join(root, 'started'))).toBe(false);
  });
});
