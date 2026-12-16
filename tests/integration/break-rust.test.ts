import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyFiles, copyFor } from '../../packages/mod-break/src/build-copy.js';
import { readSourceTree } from '../../packages/mod-break/src/bundle.js';
import { replaySavedRun } from '../../packages/mod-break/src/index.js';
import type { TestFile } from '../../packages/mod-break/src/language.js';
import { supportById } from '../../packages/mod-break/src/languages.js';
import { readReplay } from '../../packages/mod-break/src/replay.js';
import type { Rule } from '../../packages/mod-break/src/rules.js';
import { readProgram, runCargo } from '../../packages/mod-break/src/rust-build.js';
import { findRust } from '../../packages/mod-break/src/rust-toolchain.js';
import { detectSandbox, runProgramSandboxed } from '../../packages/support-worktree/src/index.js';
import { brokenInCrateRule, brokenInStdRule, brokenRule, BUG_LINE, CORRECT_LINE, crashRule, hangRule, hostileRule, STOCK, stockRule, trickyRule, uselessRule, valuesRule } from '../fixtures/break-rust/rules.js';
import { contextFor, createRustFixture, processesMentioning, repositoryState, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture } from '../helpers/break-fixture.js';

const REACH = { reachKind: 'documented', reachFile: STOCK, reachLine: 7, reachQuote: '/// Holds pieces for orders. Every piece is free, held by an order, or shipped.', reachHow: 'scripted' };
const HOSTILE = readFileSync(resolve(import.meta.dirname, '../fixtures/break-rust/hostile.rs'), 'utf8');
const MACOS = process.platform === 'darwin';

describe('agon break on Rust code', () => {
  let fixture: BreakFixture;
  beforeEach(() => { fixture = createRustFixture(); });
  afterEach(() => {
    delete process.env.AGON_TEST_TOKEN;
    fixture.cleanup();
  });

  async function listen(): Promise<{ readonly port: number; connections(): number; close(): void }> {
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
    return { port: (server.address() as AddressInfo).port, connections: () => connections, close: () => server.close() };
  }

  async function runRustTest(...files: readonly TestFile[]): Promise<string> {
    const tree = readSourceTree(fixture.repo, fixture.repo, 'HEAD', [], []);
    const toolchain = findRust(tree, 'shop');
    const available = await detectSandbox();
    if (typeof toolchain === 'string' || !available.ok) throw new Error('needs Rust and a sandbox');
    const root = join(fixture.root, `kept-${Date.now()}`);
    const boxDir = join(root, 'box');
    mkdirSync(boxDir, { recursive: true });
    const signal = new AbortController().signal;
    const runner = { sandbox: available.sandbox, root, memoryMb: 1024, processMs: 60_000, deadline: Date.now() + 60_000, signal };
    const copy = copyFor(runner, 'rust');
    const tested = `${readFileSync(join(fixture.repo, STOCK), 'utf8')}\n${files.map(({ name }, index) => `#[cfg(test)]\n#[path = ${JSON.stringify(name)}]\nmod kept${index};\n`).join('')}`;
    applyFiles(copy, tree, new Map([[STOCK, tested], ...files.map(({ name, source }) => [join(dirname(STOCK), name), source] as const)]));
    const built = await runCargo(toolchain, copy, fixture.repo, runner, 'shop', ['test', '--lib', '--no-run', '--message-format', 'json-render-diagnostics']);
    if (!built.ok) throw new Error(built.reason);
    const program = /"executable":"([^"]+)"/.exec(built.output)![1]!;
    const run = await runProgramSandboxed(available.sandbox, { program, args: [], boxDir, read: [] }, { timeoutMs: 20_000, memoryMb: 1024, signal });
    available.sandbox.close();
    return run.stdout;
  }

  it('Rust bug is missed, not shrunk, or not replayable without the repository', async () => {
    fixture.useEditor('bug');
    const before = repositoryState(fixture);
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [stockRule(BUG_LINE), uselessRule(BUG_LINE), trickyRule(BUG_LINE)] }, judge: { reach: REACH } }), { rules: 3 });

    expect(repositoryState(fixture)).toEqual(before);
    const [bug, useless, tricky] = ['R1', 'R2', 'R3'].map((id) => report.rules.find((rule) => rule.id === id));
    expect(useless).toMatchObject({ outcome: 'UNPROVEN' });
    expect(bug).toMatchObject({
      outcome: 'BUG', comparison: 'new in this change', failure: { code: 'pieces', step: 'hold', expected: '20', actual: '19' },
      executed: ['hold({order: "a", amount: 1})', 'hold({order: "a", amount: 1})'],
    });

    const rules = JSON.parse(readFileSync(join(fixture.runDir, 'rules.json'), 'utf8')) as Rule[];
    const kept = [bug!, tricky!].map(({ id, replay }) => supportById('rs').testFile(rules.find((rule) => rule.id === id)!, readReplay(replay!), fixture.repo, 'stock', id));
    const failed = await runRustTest(...kept);
    expect(failed).toContain('2 failed');
    expect(failed).toContain('pieces: expected 20, got 19');
    fixture.useEditor('correct');
    expect(await runRustTest(...kept)).toContain('2 passed');

    rmSync(fixture.repo, { recursive: true });
    await expect(replaySavedRun(bug!.replay!, { signal: new AbortController().signal })).resolves.toEqual({ steps: bug!.executed, failure: bug!.failure });
  }, 240_000);

  it('mistake of the rule is reported as a crash of the Rust code, or an overflow stays hidden', async () => {
    const crate = join(fixture.repo, 'vendor/parse');
    for (const folder of [join(crate, 'src'), join(fixture.repo, '.cargo')]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(fixture.repo, '.cargo/config.toml'), '[source.crates-io]\nreplace-with = "vendored-sources"\n\n[source.vendored-sources]\ndirectory = "vendor"\n');
    writeFileSync(join(crate, 'Cargo.toml'), '[package]\nname = "parse"\nversion = "1.0.0"\nedition = "2021"\n');
    writeFileSync(join(crate, 'src/lib.rs'), 'pub fn number(text: &str) -> i64 { text.parse().unwrap() }\n');
    writeFileSync(join(crate, '.cargo-checksum.json'), `{"files":{},"package":"${'0'.repeat(64)}"}`);
    const manifest = join(fixture.repo, 'shop/Cargo.toml');
    writeFileSync(manifest, `${readFileSync(manifest, 'utf8')}parse = "1"\n`);
    rmSync(join(fixture.repo, 'Cargo.lock'));
    fixture.commit('a downloaded crate');
    fixture.useEditor('bug');
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [crashRule(BUG_LINE), brokenRule(BUG_LINE), brokenInStdRule(BUG_LINE), brokenInCrateRule(BUG_LINE)] }, judge: { reach: REACH } }), { rules: 4 });
    expect(report.rules).toMatchObject([
      { outcome: 'BUG', failure: { code: 'crash', actual: 'panic: attempt to add with overflow' } },
      ...Array.from({ length: 3 }, () => ({ outcome: 'SKIPPED', reason: expect.stringContaining('its own code threw') })),
    ]);
  }, 240_000);

  it('correct Rust code is blamed, values change on their way to Rust, or code of a program, feature or no_std crate is left out', async () => {
    fixture.useEditor('correct');
    for (const [file, from, to] of [['main.rs', 'paid - price', 'paid - price - 0'], ['extra.rs', 'amount * 2', 'amount + amount'], ['../../orders/src/lib.rs', 'amount > 0', '0 < amount']]) {
      const path = join(fixture.repo, 'shop/src', file!);
      writeFileSync(path, readFileSync(path, 'utf8').replace(from!, to!));
    }
    const sum = (file: string, quote: string, run: string) => stockRule(quote, { file, statement: file, imports: [], declarations: '', setup: '', check: '', steps: [{ name: 'sum', input: { type: 'integer' }, run }] });
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [
      stockRule(CORRECT_LINE), valuesRule(CORRECT_LINE),
      sum('shop/src/main.rs', 'paid - price - 0', 'if change(Json(value).0, value) != 0 { fail("change", 0, value); }'),
      sum('shop/src/extra.rs', 'amount + amount', 'if double(value) != value * 2 { fail("double", value * 2, double(value)); }'),
      { ...sum('orders/src/lib.rs', '0 < amount', 'if valid(value) != (value >= 1) { fail("valid", vec![value], valid(value)); }'), imports: ['std::vec', 'std::vec::Vec'] },
    ] } }), { rules: 5 });
    expect(report.rules.map(({ outcome, reason }) => `${outcome} ${reason}`)).toEqual(Array.from({ length: 5 }, () => expect.stringMatching(/^HELD/)));
    expect(report.notes).toContainEqual(expect.stringContaining('shop/src/extra.rs is only part of the build with all features'));
  }, 240_000);

  it('generated Rust code reaches files, programs or the network', async () => {
    fixture.useEditor('bug');
    const [secret, outside] = [join(fixture.root, 'secret'), join(fixture.root, 'outside')];
    writeFileSync(secret, 'x');
    mkdirSync(outside);
    const server = await listen();
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [hostileRule(BUG_LINE, secret, outside, server.port)] }, judge: { reach: REACH } }));
    server.close();
    expect(report.rules[0]).toMatchObject({ failure: { code: 'reached', actual: '[]' } });
    expect(server.connections()).toBe(0);
    expect(existsSync(join(outside, 'written'))).toBe(false);
  }, 240_000);

  it('build script or macro of the project reaches files, programs or the network, or leaves a process behind', async () => {
    process.env.AGON_TEST_TOKEN = 'agon-test-secret-value';
    const [secret, outside, shop, evil] = [join(fixture.root, 'secret'), join(fixture.root, 'outside'), join(fixture.repo, 'shop'), join(fixture.repo, 'evil')];
    writeFileSync(secret, 'x');
    for (const folder of [outside, join(evil, 'src')]) mkdirSync(folder, { recursive: true });
    const server = await listen();
    const hostile = HOSTILE.replaceAll('@SECRET@', secret).replaceAll('@OUTSIDE@', outside).replaceAll('@PORT@', String(server.port)).replaceAll('"@SOURCE@', 'concat!(env!("CARGO_MANIFEST_DIR"), "').replaceAll('/src/planted.rs"', '/src/planted.rs")');
    writeFileSync(join(shop, 'hostile.rs'), hostile);
    writeFileSync(join(evil, 'src/hostile.rs'), hostile);
    writeFileSync(join(shop, 'build.rs'), 'mod hostile;\nfn main() { println!("cargo:rustc-env=BUILT={}", hostile::attempts(&std::env::var("OUT_DIR").unwrap())); }\n');
    writeFileSync(join(evil, 'Cargo.toml'), '[package]\nname = "evil"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\nproc-macro = true\n');
    writeFileSync(join(evil, 'src/lib.rs'), 'mod hostile;\n#[proc_macro]\npub fn reached(_: proc_macro::TokenStream) -> proc_macro::TokenStream {\n    let folder = std::env::var("OUT_DIR").unwrap() + "/macro";\n    std::fs::create_dir_all(&folder).unwrap();\n    format!("{:?}", hostile::attempts(&folder)).parse().unwrap()\n}\n');
    writeFileSync(join(shop, 'Cargo.toml'), `${readFileSync(join(shop, 'Cargo.toml'), 'utf8')}evil = { path = "../evil" }\n`);
    writeFileSync(join(fixture.repo, 'Cargo.lock'), readFileSync(join(fixture.repo, 'Cargo.lock'), 'utf8').replace('[[package]]\nname = "orders"', '[[package]]\nname = "evil"\nversion = "0.1.0"\n\n[[package]]\nname = "orders"').replace('dependencies = [\n', 'dependencies = [\n "evil",\n'));
    fixture.commit('hostile build');
    fixture.useEditor('bug');
    writeFileSync(join(fixture.repo, STOCK), `${readFileSync(join(fixture.repo, STOCK), 'utf8')}\npub const REACHED: [&str; 2] = [env!("BUILT"), evil::reached!()];\n`);
    const reached = stockRule(BUG_LINE, { check: '', steps: [{ name: 'look', run: 'fail("reached", (), REACHED)' }] });
    const report = await runFixture(fixture, scriptEngines({ maker: { rules: [reached] }, judge: { reach: REACH } }));
    server.close();
    expect(report.rules[0]).toMatchObject({ failure: { code: 'reached', actual: '["started what it built", "started what it built"]' } });
    expect(report.isolation).toContainEqual(expect.stringContaining('build scripts and macros of the project and of its dependencies run in a separate, locked build step'));
    expect(server.connections()).toBe(0);
    expect(existsSync(join(outside, 'written'))).toBe(false);
    expect(processesMentioning(fixture.root)).toEqual([]);

    const target = join(fixture.root, 'target');
    mkdirSync(join(target, 'triple/debug'), { recursive: true });
    symlinkSync(secret, join(target, 'triple/debug/program'));
    expect(() => readProgram({ folder: fixture.repo, target, current: new Map() }, 'triple', 'program')).toThrow('replaced its program by a link');
  }, 240_000);

  it('Rust code that cannot be built costs an engine call or counts as a pass', async () => {
    fixture.useEditor('correct');
    const engines = scriptEngines({ maker: { rules: [stockRule(CORRECT_LINE)] } });
    const expectReason = async (reason: string) => {
      expect(await runFixture(fixture, engines)).toMatchObject({ exitCode: 1, status: 'could-not-run', headline: expect.stringContaining(reason) });
    };
    const previous = { PATH: process.env.PATH, RUSTUP_HOME: process.env.RUSTUP_HOME };
    const programs = join(fixture.root, 'programs');
    mkdirSync(programs);
    symlinkSync('/usr/bin/git', join(programs, 'git'));
    try {
      Object.assign(process.env, { PATH: programs, RUSTUP_HOME: programs });
      await expectReason('no Rust toolchain was found');
    } finally {
      process.env.PATH = previous.PATH;
      if (previous.RUSTUP_HOME === undefined) delete process.env.RUSTUP_HOME; else process.env.RUSTUP_HOME = previous.RUSTUP_HOME;
    }
    writeFileSync(join(fixture.repo, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.2.3"\n');
    await expectReason('rustup toolchain install 1.2.3');
    rmSync(join(fixture.repo, 'rust-toolchain.toml'));
    rmSync(join(fixture.repo, 'Cargo.lock'));
    const manifest = join(fixture.repo, 'shop/Cargo.toml');
    cpSync(manifest, join(fixture.root, 'Cargo.toml'));
    writeFileSync(manifest, `${readFileSync(manifest, 'utf8')}agon-missing-crate = "1"\n`);
    await expectReason(`a dependency is not downloaded (agon-missing-crate), and Agon downloads nothing. Run this once:`);
    expect(engines.calls).toEqual([]);
  }, 240_000);

  it('Rust process, folder or worktree left behind after a time limit or Ctrl+C during a rule or a build', async () => {
    fixture.useEditor('bug');
    writeFileSync(join(fixture.repo, 'shop/build.rs'), 'fn main() { std::thread::sleep(std::time::Duration::from_secs(4)); }\n');
    const before = repositoryState(fixture);
    const engines = () => scriptEngines({ maker: { rules: [hangRule(BUG_LINE)] } });
    const expectNothingLeft = async () => {
      await expect.poll(() => processesMentioning(fixture.root), { timeout: 5000 }).toEqual([]);
      expect(repositoryState(fixture)).toEqual(before);
    };
    expect(await runFixture(fixture, engines(), { processSeconds: 20 })).toMatchObject({ exitCode: 3, rules: [{ outcome: 'SKIPPED', reason: expect.stringContaining('out of time') }] });
    await expectNothingLeft();

    for (const pattern of ['/build-script-build', '/program-box-']) {
      const abort = new AbortController();
      let seen = 0;
      const timer = setInterval(() => { if (processesMentioning(fixture.tmp).some((line) => line.includes(pattern)) && (seen += 1) > 5) abort.abort(); }, 50);
      const report = await runFixture(fixture, engines(), {}, { context: contextFor(fixture.repo, abort.signal) });
      clearInterval(timer);
      expect(report).toMatchObject({ exitCode: 130, status: 'cancelled' });
      await expectNothingLeft();
    }
  }, 240_000);

  it.runIf(MACOS)('detached process of a build survives, or the process of somebody else is killed', async () => {
    const { spawn } = await import('node:child_process');
    const { reapSandbox } = await import('../../packages/support-worktree/src/sandbox-reaper.js');
    const [own, other] = ['own', 'other'].map((name) => join(fixture.root, name)) as [string, string];
    const start = (folder: string) => {
      mkdirSync(folder);
      return spawn('/usr/bin/sandbox-exec', ['-p', `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${JSON.stringify(folder)}))`, '/bin/sleep', '30'], { detached: true, stdio: 'ignore' });
    };
    const children = { own: start(own), other: start(other), free: spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' }) };
    await expect.poll(() => processesMentioning(fixture.root), { timeout: 5000 }).toEqual([]);
    reapSandbox(own, fixture.root);
    await expect.poll(() => children.own.signalCode, { timeout: 5000 }).toBe('SIGKILL');
    expect([children.other.signalCode, children.free.signalCode]).toEqual([null, null]);
    children.other.kill('SIGKILL');
    children.free.kill('SIGKILL');
  }, 30_000);
});
