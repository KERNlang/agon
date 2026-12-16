import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { replaySavedRun } from '../../packages/mod-break/src/index.js';
import { readSourceTree } from '../../packages/mod-break/src/bundle.js';
import { buildTestBinary, findGo, writeProgram } from '../../packages/mod-break/src/go-toolchain.js';
import { keepAsTest } from '../../packages/mod-break/src/keep.js';
import type { Rule } from '../../packages/mod-break/src/rules.js';
import { detectSandbox, runProgramSandboxed } from '../../packages/support-worktree/src/index.js';
import { brokenRule, BUG_LINE, CORRECT_LINE, crashRule, hangRule, hostileRule, oddValuesRule, prefixRule, STOCK, stockRule, uselessRule, valuesRule } from '../fixtures/break-go/rules.js';
import { contextFor, createGoFixture, processesMentioning, repositoryState, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture } from '../helpers/break-fixture.js';

const REACH = { reachKind: 'documented', reachFile: STOCK, reachLine: 13, reachQuote: '// Stock holds pieces for orders.', reachHow: 'scripted' };
/** bwrap cannot stop new programs, only keep them inside the sandbox. */
const STARTS_STAY_LOCKED = process.platform === 'linux';

describe('agon break on Go code', () => {
  let fixture: BreakFixture;
  beforeEach(() => { fixture = createGoFixture(); });
  afterEach(() => fixture.cleanup());

  async function runGoTest(...files: readonly string[]): Promise<string> {
    const toolchain = findGo(fixture.repo);
    const available = await detectSandbox();
    if (typeof toolchain === 'string' || !available.ok) throw new Error('needs Go and a sandbox');
    const { sandbox } = available;
    const root = mkdtempSync(join(fixture.root, 'kept-'));
    const signal = new AbortController().signal;
    const runner = { sandbox, root, memoryMb: 1024, processMs: 60_000, deadline: Date.now() + 60_000, signal };
    const built = await buildTestBinary(toolchain, readSourceTree(fixture.repo, fixture.repo, 'HEAD', [], []), runner, 'stock', Object.fromEntries(files.map((path) => [basename(path), readFileSync(join(fixture.repo, path), 'utf8')])));
    if (!built.ok) throw new Error(built.reason);
    const boxDir = mkdtempSync(join(root, 'box-'));
    const run = await runProgramSandboxed(sandbox, { program: writeProgram(runner, built.program), args: [], boxDir, read: [] }, { timeoutMs: 20_000, memoryMb: 1024, signal });
    sandbox.close();
    return run.stdout.trim();
  }

  it('Go bug is missed, not shrunk, or not replayable without the repository', async () => {
    writeFileSync(join(fixture.repo, 'stock/own_fail.go'), 'package stock\n\nvar (\n\tfail = func(code string, details ...interface{}) {}\n)\n');
    fixture.commit('own fail');
    fixture.useEditor('bug');
    const before = repositoryState(fixture);
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [stockRule(BUG_LINE), uselessRule(BUG_LINE), oddValuesRule(BUG_LINE)] }, judge: { reach: REACH } }));

    expect(repositoryState(fixture)).toEqual(before);
    const [bug, odd, useless] = ['every piece is free or held', 'odd values reach the code', 'a stock can be made'].map((statement) => report.rules.find((rule) => rule.statement === statement));
    expect(useless).toMatchObject({ outcome: 'UNPROVEN' });
    expect(bug).toMatchObject({
      outcome: 'BUG', comparison: 'new in this change', failure: { code: 'pieces', step: 'hold', expected: '20', actual: '19' },
      executed: ['hold({order: "a", amount: 1})', 'hold({order: "a", amount: 1})'],
    });

    const rules = JSON.parse(readFileSync(join(fixture.runDir, 'rules.json'), 'utf8')) as Rule[];
    const keep = async (id: string, runId: string) => (await keepAsTest({ directory: join(fixture.runDir, id), runId, rule: rules.find((rule) => rule.id === id)!, outcome: 'BUG' }, fixture.repo, new AbortController().signal)).path;
    expect(await runGoTest(await keep(odd!.id, 'break-x'))).toContain('odd: expected and actual: []interface {}{interface {}(nil), "[1 map[a:2.5]]"}');
    const kept = [await keep(bug!.id, 'break-x'), await keep(bug!.id, 'break-y')];
    expect(await runGoTest(...kept)).toMatch(/pieces: expected and actual: \[\]interface \{\}\{20, 19\}/);
    fixture.useEditor('correct');
    expect(await runGoTest(...kept)).toBe('PASS');
    writeFileSync(join(fixture.repo, STOCK), `${readFileSync(join(fixture.repo, STOCK), 'utf8')}\nfunc init() { println("pieces: expected"); panic("other") }\n`);
    await expect(keep(bug!.id, 'break-z')).rejects.toThrow('does not show the saved failure');

    rmSync(fixture.repo, { recursive: true });
    await expect(replaySavedRun(bug!.replay!, { signal: new AbortController().signal })).resolves.toEqual({ steps: bug!.executed, failure: bug!.failure });
  }, 240_000);

  it('mistake of the rule is reported as a crash of the Go code', async () => {
    writeFileSync(join(fixture.repo, 'stock/agon_orders.go'), 'package stock\n\nfunc fromAgonFile() { panic("tested code") }\n');
    fixture.commit('file with the prefix');
    fixture.useEditor('bug');
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [crashRule(BUG_LINE), prefixRule(BUG_LINE), brokenRule(BUG_LINE)] }, judge: { reach: REACH } }));
    expect(report.rules).toMatchObject([
      { outcome: 'BUG', failure: { code: 'crash', actual: 'runtime error: invalid memory address or nil pointer dereference' } },
      { outcome: 'BUG', failure: { code: 'crash', actual: 'panic: tested code' } },
      { outcome: 'SKIPPED', reason: expect.stringContaining('its own code threw') },
    ]);
  }, 240_000);

  it('correct Go code is blamed, or values change on their way to Go', async () => {
    fixture.useEditor('correct');
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [stockRule(CORRECT_LINE), valuesRule(CORRECT_LINE)] } }));
    expect(report.rules.map(({ outcome, reason }) => `${outcome} ${reason}`)).toEqual([expect.stringMatching(/^HELD/), expect.stringMatching(/^HELD/)]);
  }, 240_000);

  it('generated Go code reaches files, programs or the network', async () => {
    fixture.useEditor('bug');
    const [secret, outside] = [join(fixture.root, 'secret'), join(fixture.root, 'outside')];
    writeFileSync(secret, 'x');
    mkdirSync(outside);
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [hostileRule(BUG_LINE, secret, outside, (server.address() as AddressInfo).port)] }, judge: { reach: REACH } }));
    server.close();
    expect(report.rules[0]).toMatchObject({ failure: { code: 'reached', actual: STARTS_STAY_LOCKED ? '[]string{"start a program", "start itself"}' : '[]string{}' } });
    expect(connections).toBe(0);
    expect(existsSync(join(outside, 'written'))).toBe(false);
  }, 240_000);

  it('Go build starts another program, uses the network, or writes outside', async () => {
    const toolchain = findGo(fixture.repo);
    const available = await detectSandbox();
    if (typeof toolchain === 'string' || !available.ok) throw new Error('needs Go and a sandbox');
    const main = join(fixture.repo, 'cmd');
    mkdirSync(main);
    writeFileSync(join(main, 'main.go'), 'package main\n\nfunc main() { println("it ran") }\n');
    const [boxDir, cacheDir, outside] = ['box', 'cache', 'outside'].map((name) => join(fixture.root, name)) as [string, string, string];
    for (const folder of [boxDir, cacheDir, outside]) mkdirSync(folder);
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const go = (...args: string[]) => runProgramSandboxed(available.sandbox, {
      program: join(toolchain.root, 'bin/go'), args, boxDir, cacheDir, cwd: main, read: [toolchain.root, fixture.repo], starts: [join(toolchain.root, 'pkg/tool')],
      env: { GOFLAGS: '-buildvcs=false', GOROOT: toolchain.root, GOCACHE: cacheDir, GOPATH: join(boxDir, 'go'), GOENV: 'off', GOTOOLCHAIN: 'local', GOTELEMETRY: 'off', GOSUMDB: 'off', CGO_ENABLED: '0', GOPROXY: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    }, { timeoutMs: 60_000, memoryMb: 1024, signal: new AbortController().signal });
    expect(await go('build', '-o', join(boxDir, 'main'), '.')).toMatchObject({ exitCode: 0 });
    for (const args of [...STARTS_STAY_LOCKED ? [] : [['run', '.'], ['build', '-a', '-toolexec', '/usr/bin/true', '.']], ['build', '-o', join(outside, 'main'), '.'], ['mod', 'download', 'example.com/x@v1.0.0']]) {
      const run = await go(...args);
      expect([args[0], run.exitCode]).not.toEqual([args[0], 0]);
      expect(run.stderr).not.toContain('it ran');
    }
    server.close();
    available.sandbox.close();
    expect(connections).toBe(0);
    expect(existsSync(join(outside, 'main'))).toBe(false);
  }, 240_000);

  it('Go code that cannot be built costs an engine call or counts as a pass', async () => {
    fixture.useEditor('correct');
    const engines = scriptEngines({ maker: { rules: [stockRule(CORRECT_LINE)] } });
    const previousPath = process.env.PATH;
    const programs = join(fixture.root, 'programs');
    mkdirSync(programs);
    symlinkSync('/usr/bin/git', join(programs, 'git'));
    try {
      process.env.PATH = programs;
      expect(await runFixture(fixture, engines)).toMatchObject({ exitCode: 1, headline: expect.stringContaining('the Go toolchain was not found on the PATH') });
    } finally { process.env.PATH = previousPath; }
    const source = readFileSync(join(fixture.repo, STOCK), 'utf8');
    for (const [imported, reason] of [['example.com/missing', 'example.com/missing'], ['C', 'it needs cgo, which is off']]) {
      writeFileSync(join(fixture.repo, STOCK), source.replace('import (', `import ${JSON.stringify(imported)}\n\nimport (`));
      expect(await runFixture(fixture, engines)).toMatchObject({ exitCode: 1, status: 'could-not-run', headline: expect.stringContaining(reason!) });
    }
    expect(engines.calls).toEqual([]);
  }, 240_000);

  it('Go process, folder or worktree left behind after a time limit or Ctrl+C during a rule or a build', async () => {
    fixture.useEditor('bug');
    const before = repositoryState(fixture);
    const engines = () => scriptEngines({ maker: { rules: [hangRule(BUG_LINE)] } });
    const expectNothingLeft = async () => {
      await expect.poll(() => processesMentioning(fixture.root), { timeout: 5000 }).toEqual([]);
      expect(repositoryState(fixture)).toEqual(before);
    };
    const timedOut = await runFixture(fixture, engines(), { processSeconds: 20 });
    expect(timedOut).toMatchObject({ exitCode: 3, rules: [{ outcome: 'SKIPPED', reason: expect.stringContaining('out of time') }] });
    await expectNothingLeft();

    for (const pattern of ['/pkg/tool/', '/program-box-']) {
      const abort = new AbortController();
      let seen = 0;
      const timer = setInterval(() => { if (processesMentioning(fixture.tmp).some((line) => line.includes(pattern)) && (seen += 1) > 5) abort.abort(); }, 50);
      const report = await runFixture(fixture, engines(), {}, { context: contextFor(fixture.repo, abort.signal) });
      clearInterval(timer);
      expect(report).toMatchObject({ exitCode: 130, status: 'cancelled' });
      await expectNothingLeft();
    }
  }, 240_000);
});
