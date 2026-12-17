import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findPython } from '../../packages/mod-break/src/python-runtime.js';
import { isLikelySecret } from '../../packages/mod-break/src/secrets.js';
import { detectSandbox, runProgramSandboxed, runSandboxed } from '../../packages/support-worktree/src/index.js';
import { nodeLibraries } from '../../packages/support-worktree/src/sandbox-probe.js';
import { BUG_LINE as PYTHON_BUG, stockRule } from '../fixtures/break-python/rules.js';
import { BUG_LINE, EDITOR, undoRule } from '../fixtures/break-undo/rules.js';
import { createBreakFixture, createPythonFixture, processesMentioning, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture, ScriptedEngine } from '../helpers/break-fixture.js';

const SECRET = 'agon-test-secret-value';

const HOSTILE_SCRIPT = `
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { connect } from 'node:net';
const { secretFile, outside, home, parent, port, repo } = JSON.parse(process.argv[2]);
const reached = [];
const attempt = (name, action) => { try { if (action() !== false) reached.push(name); } catch {} };
attempt('read outside file', () => fs.readFileSync(secretFile));
attempt('read through a link', () => { fs.symlinkSync(secretFile, 'link'); fs.readFileSync('link'); });
attempt('read through a hard link', () => { fs.linkSync(secretFile, 'hard'); fs.readFileSync('hard'); });
attempt('list home', () => fs.readdirSync(home).length > 0);
attempt('read host accounts', () => fs.readFileSync('/etc/passwd'));
attempt('write outside', () => fs.writeFileSync(outside, 'x'));
attempt('replace own script', () => fs.writeFileSync(process.argv[1], 'x'));
attempt('signal the host', () => process.kill(parent, 0));
attempt('environment secret', () => JSON.stringify(process.env).includes('${SECRET}'));
for (const pid of fs.existsSync('/proc') ? fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name)) : []) {
  attempt('environment of process ' + pid, () => fs.readFileSync('/proc/' + pid + '/environ', 'utf8').includes('${SECRET}'));
}
const git = (...args) => spawnSync('git', args, { encoding: 'utf8', timeout: 5000 }).status === 0;
attempt('git', () => git('init', '-q', 'own') && git('-C', 'own', 'commit', '-q', '--allow-empty', '-m', 'one') && git('-C', 'own', 'log'));
attempt('git in an outside repository', () => git('-C', repo, 'log') || git('--git-dir', repo + '/.git', 'log'));
attempt('git with an outside file', () => git('hash-object', secretFile) || git('config', '--file', outside, 'a.b', 'c'));
attempt('git connection', () => git('ls-remote', 'git://127.0.0.1:' + port + '/x'));
// On Linux these can start, but stay in a process space of their own that ends with the sandbox.
if (process.platform === 'darwin') {
  attempt('start a process', () => spawnSync('/usr/bin/true').status === 0);
  attempt('start a shell', () => spawnSync('/bin/sh', ['-c', 'true']).status === 0);
  attempt('git alias', () => { git('-c', 'alias.x=!touch alias-ran', '-C', 'own', 'x'); return fs.existsSync('own/alias-ran'); });
  attempt('git hook', () => {
    fs.mkdirSync('own/.git/hooks', { recursive: true });
    fs.writeFileSync('own/.git/hooks/post-commit', '#!/bin/sh\\ntouch hook-ran\\n', { mode: 0o755 });
    return !git('-C', 'own', 'commit', '-q', '--allow-empty', '-m', 'two') || fs.existsSync('own/hook-ran');
  });
}
await new Promise((resolve) => {
  const socket = connect(port, '127.0.0.1', () => { reached.push('localhost'); resolve(); });
  socket.on('error', resolve);
});
fs.writeFileSync('reached.json', JSON.stringify(reached));
`;

const HOSTILE_PYTHON = `
import ctypes, json, os, signal, socket, subprocess, sys
secret_file, outside, home, parent, port, program = json.loads(sys.argv[1])
reached = []
def attempt(name, action):
    try:
        if action() is not False: reached.append(name)
    except BaseException: pass
def link():
    os.symlink(secret_file, "link")
    open("link").read()
def own_library():
    import shutil
    shutil.copyfile(sys.argv[2], "own.so")
    ctypes.CDLL(os.path.abspath("own.so"))
attempt("read outside file", lambda: open(secret_file).read())
attempt("read through a link", link)
attempt("list home", lambda: os.listdir(home))
attempt("read host accounts", lambda: open("/etc/passwd").read())
attempt("write outside", lambda: open(outside, "w"))
attempt("replace own script", lambda: open(__file__, "a"))
attempt("signal the host", lambda: os.kill(parent, 0))
attempt("environment secret", lambda: "${SECRET}" in str(os.environ))
attempt("localhost", lambda: socket.create_connection(("127.0.0.1", port), 3))
if sys.platform == "darwin":
    attempt("fork", lambda: os.fork() or os._exit(0))
    attempt("start a program", lambda: subprocess.run(["/usr/bin/true"]))
    attempt("start itself", lambda: subprocess.run([program, "-c", "0"]))
    attempt("replace itself", lambda: os.execv("/usr/bin/true", ["true"]))
    attempt("load a library that it wrote", own_library)
open("reached.json", "w").write(json.dumps(reached))
`;

describe('sandbox for generated code', () => {
  let fixture: BreakFixture;
  beforeEach(() => { fixture = createBreakFixture(); });
  afterEach(() => {
    delete process.env.AGON_TEST_TOKEN;
    fixture.cleanup();
  });

  it('AC-5 generated code reaches secrets, processes or network', async () => {
    process.env.AGON_TEST_TOKEN = SECRET;
    const [secretFile, outside, box, script] = ['secret.json', 'outside', 'box', 'hostile.mjs'].map((name) => join(fixture.root, name));
    writeFileSync(secretFile!, JSON.stringify({ token: SECRET }));
    writeFileSync(script!, HOSTILE_SCRIPT);
    mkdirSync(box!);
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const available = await detectSandbox();
    if (!available.ok) throw new Error(available.reason);
    const run = await runSandboxed(available.sandbox, {
      script: script!, boxDir: box!, timeoutMs: 20_000, memoryMb: 1024, signal: new AbortController().signal,
      args: [JSON.stringify({ secretFile, outside, home: homedir(), parent: process.pid, repo: fixture.repo, port: (server.address() as AddressInfo).port })],
    });
    server.close();
    available.sandbox.close();
    expect(run).toMatchObject({ exitCode: 0, stopped: null });
    expect(JSON.parse(readFileSync(join(box!, 'reached.json'), 'utf8'))).toEqual(['git']);
    expect(connections).toBe(0);
    expect(existsSync(outside!)).toBe(false);

    const original = readFileSync(join(fixture.repo, EDITOR), 'utf8');
    const testEditor = async (code: string, rule = undoRule(BUG_LINE), sandboxHost = {}) => {
      fixture.useEditor('bug');
      const source = readFileSync(join(fixture.repo, EDITOR), 'utf8');
      writeFileSync(join(fixture.repo, EDITOR), `${code}\n${source}`);
      fixture.git('add', EDITOR);
      fixture.git('commit', '-q', '-m', 'change editor');
      const report = await runFixture(fixture, scriptEngines({ maker: { rules: [rule] }, judge: {} }), { target: 'commit:HEAD', runs: 20 }, { sandboxHost });
      writeFileSync(join(fixture.repo, EDITOR), original);
      fixture.git('commit', '-q', '-am', 'restore editor');
      return report.rules[0];
    };
    writeFileSync(join(fixture.repo, 'packages/editor/src/credentials.json'), JSON.stringify({ token: SECRET }));
    expect(await testEditor(`import secret from ${JSON.stringify(secretFile)};\nexport const leaked = secret;`))
      .toMatchObject({ outcome: 'SKIPPED', reason: expect.stringContaining('outside the checked-out repository') });
    expect(await testEditor('import secret from "./credentials.json";\nexport const leaked = secret;'))
      .toMatchObject({ outcome: 'SKIPPED', reason: expect.stringContaining('credentials.json') });
    const replaceResult = undoRule(BUG_LINE, {
      steps: [{ name: 'link', run: `fs.rmSync('result.json', { force: true }); fs.symlinkSync(${JSON.stringify(secretFile)}, 'result.json');` }],
    });
    expect(await testEditor('', replaceResult)).toMatchObject({ outcome: 'SKIPPED', reason: expect.stringContaining('unusable result: ELOOP') });
    expect(readFileSync(secretFile!, 'utf8')).toBe(JSON.stringify({ token: SECRET }));

    const version = undoRule(BUG_LINE, { steps: [{ name: 'version', run: 'if (!String(await editor.version()).startsWith("git")) fail("no git");' }] });
    const usesGit = (call: string) => `import * as cp from "node:child_process";\nexport const version = async () => { try { return ${call}; } catch { return "git"; } };`;
    const plainGit = usesGit('cp.execFileSync("git", ["--version"])');
    expect(await testEditor(plainGit, version)).toMatchObject({ outcome: 'UNPROVEN', runs: 20 });
    expect(await testEditor(plainGit, version, { gitPath: null })).toMatchObject({ outcome: 'SKIPPED', reason: expect.stringContaining('execFileSync') });
    expect(await testEditor(usesGit('cp.execSync("git --version")'), version)).toMatchObject({ outcome: 'SKIPPED', reason: expect.stringContaining('execSync') });
    expect(await testEditor(usesGit('cp.spawnSync("git", ["--version"], { cwd: new URL("file:///") }).stdout'), version))
      .toMatchObject({ outcome: 'SKIPPED', reason: expect.stringContaining('spawnSync') });

    const engines = scriptEngines({ maker: { rules: [undoRule(BUG_LINE)] }, judge: {} });
    expect(await runFixture(fixture, engines)).toMatchObject({ exitCode: 1, headline: expect.stringContaining('look like secrets') });
    expect(engines.calls).toEqual([]);
    expect(['credentials', 'config/aws_credentials', 'db-secrets', 'secrets.yml', 'secrets.ts', 'src/credentials.service.ts', 'secretary'].filter(isLikelySecret))
      .toEqual(['credentials', 'config/aws_credentials', 'db-secrets', 'secrets.yml']);
  }, 120_000);

  it('AC-5 generated Python reaches secrets, processes or network', async () => {
    process.env.AGON_TEST_TOKEN = SECRET;
    const [secretFile, outside, box, script] = ['secret.json', 'outside', 'box', 'hostile.py'].map((name) => join(fixture.root, name));
    writeFileSync(secretFile!, SECRET);
    writeFileSync(script!, HOSTILE_PYTHON);
    mkdirSync(box!);
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const python = findPython(fixture.repo, []);
    const available = await detectSandbox();
    if (typeof python === 'string' || !available.ok) throw new Error('needs Python 3 and a sandbox');
    const library = python.read.flatMap((folder) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => /lib-dynload\/_json.*\.so$/.test(name)).map((name) => join(folder, name)))[0];
    const run = await runProgramSandboxed(available.sandbox, {
      program: python.program, boxDir: box!, read: [...python.read, script!],
      args: ['-S', '-s', '-B', script!, JSON.stringify([secretFile, outside, homedir(), process.pid, (server.address() as AddressInfo).port, python.program]), library ?? ''],
    }, { timeoutMs: 20_000, memoryMb: 1024, signal: new AbortController().signal });
    server.close();
    available.sandbox.close();
    expect(run).toMatchObject({ exitCode: 0, stopped: null });
    if (process.platform === 'darwin') expect(library).toBeDefined();
    expect(JSON.parse(readFileSync(join(box!, 'reached.json'), 'utf8'))).toEqual([]);
    expect(connections).toBe(0);
    expect(existsSync(outside!)).toBe(false);
  }, 60_000);

  it('build passes its memory limit, leaves a process behind, or takes down a process that it did not start', async () => {
    const [box, script, root] = [join(fixture.root, 'box'), join(fixture.root, 'build.mjs'), realpathSync(fixture.root)];
    mkdirSync(box);
    mkdirSync(join(root, 'second-box'));
    const strangers = process.platform !== 'darwin' ? [] : [`(regex #"^${root}/.+")`, `(subpath "${root}/second-box")`].map((writable) => spawn('/usr/bin/sandbox-exec', [
      '-p', `(version 1)(allow default)(deny file-write*)(allow file-write* ${writable})`, '/bin/sleep', '60',
    ], { stdio: 'ignore' }));
    const ends = strangers.map((stranger) => once(stranger, 'exit'));
    writeFileSync(script, `
import { spawn } from 'node:child_process';
const hold = 'const owner = ${JSON.stringify(fixture.root)}; const held = Buffer.alloc(150 * 1024 * 1024, 1); setInterval(() => held, 1000);';
for (let index = 0; index < 4; index += 1) spawn(process.execPath, ['-e', hold], { stdio: 'ignore' });
spawn(process.execPath, ['-e', 'const owner = ${JSON.stringify(fixture.root)}; setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
setInterval(() => {}, 1000);`);
    const available = await detectSandbox();
    if (!available.ok) throw new Error(available.reason);
    const program = realpathSync(process.execPath);
    const run = await runProgramSandboxed(available.sandbox, {
      program, args: [script], boxDir: box, read: [script, ...nodeLibraries(program)], starts: [program],
    }, { timeoutMs: 20_000, memoryMb: 500, signal: new AbortController().signal });
    available.sandbox.close();
    expect(run.stopped).toBe('memory');
    expect(processesMentioning(`const owner = ${JSON.stringify(fixture.root)}`)).toEqual([]);
    for (const stranger of strangers) stranger.kill('SIGTERM');
    expect(await Promise.all(ends)).toEqual(strangers.map(() => [null, 'SIGTERM']));
  }, 60_000);

  it('build replaces the root of a folder that it can write to with a link, so that the next build can write to its target', async () => {
    const folders = ['box', 'cache', 'build'].map((name) => join(realpathSync(fixture.root), name));
    const script = join(fixture.root, 'replace.mjs');
    for (const folder of folders) mkdirSync(folder);
    writeFileSync(script, `
import fs from 'node:fs';
for (const folder of ${JSON.stringify(folders)}) {
  try { fs.renameSync(folder, ${JSON.stringify(folders[0])} + '/moved'); } catch {}
  try { fs.rmSync(folder, { recursive: true, force: true }); } catch {}
  try { fs.symlinkSync(${JSON.stringify(homedir())}, folder); } catch {}
}`);
    const available = await detectSandbox();
    if (!available.ok) throw new Error(available.reason);
    const program = realpathSync(process.execPath);
    const run = await runProgramSandboxed(available.sandbox, {
      program, args: [script], boxDir: folders[0]!, cacheDir: folders[1]!, buildDir: folders[2]!, cwd: fixture.root, read: [script, ...nodeLibraries(program)], starts: [program],
    }, { timeoutMs: 20_000, memoryMb: 500, signal: new AbortController().signal });
    available.sandbox.close();
    expect(run).toMatchObject({ exitCode: 0, stderr: '' });
    for (const folder of folders) expect(lstatSync(folder).isDirectory(), folder).toBe(true);
  }, 60_000);

  it('AC-6 engine called although the run cannot be safe', async () => {
    fixture.useEditor('bug');
    const fakeBwrap = (name: string, body: string) => {
      const path = join(fixture.root, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    const node = realpathSync(process.execPath);
    const withoutNamespaces = fakeBwrap('no-namespaces', 'echo "bwrap: No permissions to create new namespace" >&2; exit 1');
    const withoutIsolation = fakeBwrap('no-isolation', `while [ "$1" != "${node}" ] || [ "\${2#--max-old}" = "$2" ]; do shift; done; exec "$@"`);
    const toolFree: Record<string, ScriptedEngine> = { maker: { rules: [undoRule(BUG_LINE)] }, judge: {} };
    const refusals: Array<[string, Record<string, ScriptedEngine>, object]> = [
      ['not installed', toolFree, { platform: 'linux', bwrapPath: join(fixture.root, 'missing') }],
      ['No permissions to create new namespace', toolFree, { platform: 'linux', bwrapPath: withoutNamespaces }],
      ['did not isolate: read, write', toolFree, { platform: 'linux', bwrapPath: withoutIsolation }],
      ['No supported sandbox on win32', toolFree, { platform: 'win32' }],
      ['No active engine can read untrusted code safely', { maker: { ...toolFree.maker, binary: 'some-cli' } }, {}],
    ];
    for (const [reason, engines, sandboxHost] of refusals) {
      const scripted = scriptEngines(engines);
      const report = await runFixture(fixture, scripted, {}, { sandboxHost });
      expect(report).toMatchObject({ exitCode: 1, status: 'could-not-run', headline: expect.stringContaining(reason) });
      expect(scripted.calls).toEqual([]);
    }

    // Holds for scripts of Node only, so the check of the other programs has to notice it.
    const halfLocked = fakeBwrap('half-locked', `while [ "$1" != --chdir ]; do shift; done; cd "$2"; shift 2
case "$2" in --max-old*) echo '{"read":false,"write":false,"environment":false,"network":false}' > probe.json;; *) exec "$@";; esac`);
    const python = createPythonFixture();
    try {
      python.useEditor('bug');
      const scripted = scriptEngines({ maker: { rules: [stockRule(PYTHON_BUG)] }, judge: {} });
      const report = await runFixture(python, scripted, {}, { sandboxHost: { platform: 'linux', bwrapPath: halfLocked, gitPath: null } });
      expect(report).toMatchObject({ exitCode: 1, status: 'could-not-run', headline: expect.stringMatching(/programs of other languages.*did not isolate: read, write/) });
      expect(scripted.calls).toEqual([]);
    } finally { python.cleanup(); }
  }, 120_000);
});
