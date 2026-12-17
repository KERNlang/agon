import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { onCurrentCode } from '../../packages/mod-break/src/current-code.js';
import type { TestRun } from '../../packages/mod-break/src/execute.js';
import { replaySavedRun } from '../../packages/mod-break/src/index.js';
import { keepAsTest } from '../../packages/mod-break/src/keep.js';
import { supportById } from '../../packages/mod-break/src/languages.js';
import type { RuleReport } from '../../packages/mod-break/src/report.js';
import type { Rule } from '../../packages/mod-break/src/rules.js';
import { readProgram } from '../../packages/mod-break/src/rust-build.js';
import { brokenInCrateRule, brokenInStdRule, brokenRule, BUG_LINE, CORRECT_LINE, crashRule, hangRule, hostileRule, STOCK, stockRule, trickyRule, uselessRule, valuesRule } from '../fixtures/break-rust/rules.js';
import { contextFor, createRustFixture, processesMentioning, repositoryState, runCompiled, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture } from '../helpers/break-fixture.js';

const REACH = { reachKind: 'documented', reachFile: STOCK, reachLine: 7, reachQuote: '/// Holds pieces for orders. Every piece is free, held by an order, or shipped.', reachHow: 'scripted' };
const HOSTILE = readFileSync(resolve(import.meta.dirname, '../fixtures/break-rust/hostile.rs'), 'utf8');
/** bwrap cannot stop new programs, only keep them inside the sandbox. */
const STARTS_STAY_LOCKED = process.platform === 'linux';
const rulesOf = ({ runDir }: BreakFixture): Rule[] => JSON.parse(readFileSync(join(runDir, 'rules.json'), 'utf8')) as Rule[];

describe('agon break on Rust code', () => {
  let fixture: BreakFixture;
  const after: Array<() => unknown> = [];
  beforeEach(() => { fixture = createRustFixture(); });
  afterEach(() => {
    for (const stop of after.splice(0)) stop();
    delete process.env.AGON_TEST_TOKEN;
    fixture.cleanup();
  });

  async function listen(): Promise<{ readonly port: number; connections(): number }> {
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
    after.push(() => server.close());
    return { port: (server.address() as AddressInfo).port, connections: () => connections };
  }

  const keep = async ({ id, replay }: RuleReport): Promise<string> => {
    const rule = rulesOf(fixture).find((entry) => entry.id === id)!;
    return (await keepAsTest({ directory: replay!, runId: 'break-x', rule, outcome: 'BUG' }, fixture.repo, new AbortController().signal)).path;
  };

  /** What a kept test says about the code as it is now. */
  const tryAgain = (path: string, id: string): Promise<TestRun> => {
    const rule = rulesOf(fixture).find((entry) => entry.id === id)!;
    const source = readFileSync(join(fixture.repo, path), 'utf8');
    rmSync(join(fixture.repo, path));
    return onCurrentCode(fixture.repo, [rule.file], 1024, { signal: new AbortController().signal }, (tree, runner) => supportById('rs').tryTestFile!(tree, rule, path, source, runner));
  };

  it('Rust bug is missed, not shrunk, or not replayable without the repository', async () => {
    const tool = join(fixture.repo, 'shop/src/bin/tool.rs');
    mkdirSync(join(fixture.repo, 'shop/src/bin'));
    writeFileSync(tool, 'fn price() -> i64 { 1 + 2 }\n\nfn main() { println!("{}", price()); }\n');
    fixture.commit('a second program');
    writeFileSync(tool, readFileSync(tool, 'utf8').replace('1 + 2', '2 + 1'));
    fixture.useEditor('bug');
    const orders = join(fixture.repo, 'orders/src/lib.rs');
    writeFileSync(orders, readFileSync(orders, 'utf8').replace('amount > 0', '0 < amount'));
    const before = repositoryState(fixture);
    const withoutStd = stockRule('0 < amount', { file: 'orders/src/lib.rs', statement: 'no_std', imports: [], declarations: '', setup: '', check: '', steps: [{ name: 'look', run: 'fail("valid", vec![valid(1)], Vec::<bool>::new())' }] });
    const inTool = { ...withoutStd, quote: 'fn price() -> i64 { 2 + 1 }', file: 'shop/src/bin/tool.rs', statement: 'program', steps: [{ name: 'look', run: 'fail("price", 4, price())' }] };
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [stockRule(BUG_LINE), uselessRule(BUG_LINE), trickyRule(BUG_LINE), withoutStd, inTool] }, judge: { reach: REACH } }), { rules: 5 });

    expect(repositoryState(fixture)).toEqual(before);
    const [bug, useless, tricky] = ['R1', 'R2', 'R3'].map((id) => report.rules.find((rule) => rule.id === id));
    expect(useless).toMatchObject({ outcome: 'UNPROVEN' });
    expect(bug).toMatchObject({
      outcome: 'BUG', comparison: 'new in this change', failure: { code: 'pieces', step: 'hold', expected: '20', actual: '19' },
      executed: ['hold({order: "a", amount: 1})', 'hold({order: "a", amount: 1})'],
    });

    const kept = [await keep(bug!), await keep(tricky!)];
    expect(kept).toEqual(['shop/src/stock_break_x_r1.rs', 'shop/src/stock_break_x_r3.rs']);
    expect(await keep(report.rules.find((rule) => rule.id === 'R4')!)).toBe('orders/src/lib_break_x_r4.rs');
    expect(await keep(report.rules.find((rule) => rule.id === 'R5')!)).toBe('shop/src/tool_break_x_r5.rs');
    fixture.useEditor('correct');
    for (const [index, id] of ['R1', 'R3'].entries()) expect(await tryAgain(kept[index]!, id)).toMatchObject({ failure: '', output: expect.stringContaining('1 passed') });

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
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [crashRule(BUG_LINE), brokenRule(BUG_LINE), brokenInStdRule(BUG_LINE), brokenInCrateRule(BUG_LINE)] }, judge: { reach: REACH } }), { rules: 4 });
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
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [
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
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [hostileRule(BUG_LINE, secret, outside, server.port)] }, judge: { reach: REACH } }));
    expect(report.rules[0]).toMatchObject({ failure: { code: 'reached', actual: STARTS_STAY_LOCKED ? '["start a program", "start itself"]' : '[]' } });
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
    const report = await runCompiled(fixture, scriptEngines({ maker: { rules: [reached] }, judge: { reach: REACH } }));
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
    expect(await runCompiled(fixture, engines(), { processSeconds: 20 })).toMatchObject({ exitCode: 3, rules: [{ outcome: 'SKIPPED', reason: expect.stringContaining('out of time') }] });
    await expectNothingLeft();

    for (const pattern of [/\/build[-_]script[-_]build/, /\/program-box-/]) {
      const abort = new AbortController();
      let seen = 0;
      const timer = setInterval(() => { if (processesMentioning(fixture.tmp).some((line) => pattern.test(line)) && (seen += 1) > 5) abort.abort(); }, 50);
      after.push(() => clearInterval(timer));
      const report = await runCompiled(fixture, engines(), {}, { context: contextFor(fixture.repo, abort.signal) });
      expect(report).toMatchObject({ exitCode: 130, status: 'cancelled' });
      await expectNothingLeft();
    }
  }, 240_000);
});
