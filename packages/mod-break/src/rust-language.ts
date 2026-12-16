import { dirname, join, relative } from 'node:path';

import { programGuarantees } from '@kernlang/agon-support-worktree';

import { applyFiles, copyFor, filesOf, textOf } from './build-copy.js';
import type { BuildCopy } from './build-copy.js';
import type { SourceTree } from './bundle.js';
import { callersIn } from './callers.js';
import type { ImportSyntax } from './callers.js';
import { runDriver } from './driver-run.js';
import type { Runner } from './execute.js';
import { writeProgram } from './go-toolchain.js';
import { INPUT_INSTRUCTIONS } from './inputs.js';
import type { BuildResult, Examined, LanguageSupport } from './language.js';
import { REACH_PREFIX } from './prove.js';
import { packageFolder, PROGRAM_NAME, readPackage, readProgram, runCargo } from './rust-build.js';
import type { CargoTarget, RustPackage } from './rust-build.js';
import { rustDriver } from './rust-driver.js';
import { rustRuleFile, rustText, suggestedImports } from './rust-rule.js';
import type { RustRule } from './rust-rule.js';
import { rustTestFile } from './rust-test-file.js';
import { findRust } from './rust-toolchain.js';
import type { RustToolchain } from './rust-toolchain.js';

const PROGRAM_FILE = 'rule';
const ADDED = { rule: '.agon/agon_rule.rs', driver: '.agon/agon_driver.rs', main: '.agon/agon_main.rs' } as const;
const MAX_CORRECTIONS = 3;
/** The rule is a child of the tested file, so without it the file itself is not compiled. */
const RULE_LEFT_OUT = /Driver<(?:\w+::)*Tested>|Tested: (?:\w+::)*Rule`/;

const RULE_FORMAT = `{
  "kind": "invariant" or "no-crash",
  "statement": "one sentence that says what must always hold",
  "file": "changed file", "line": 12, "quote": "the exact text of that line, which the rule is about",
  "imports": ["std::collections::HashMap"],
  "declarations": "struct BreakState { cart: Cart, expected: Vec<i64> }, and helper functions",
  "setup": "code", "steps": [{"name":"add","input":{"type":"integer","min":-5,"max":100},"when":"code","run":"code"}],
  "check": "code", "teardown": "code"
}`;

const instructions = (): string => `- All code is Rust and is compiled into a child module of "file" that starts with \`use super::*;\`, so it uses the names of that file directly, also private functions, fields and imports. Write line breaks as \\n inside the JSON texts. "imports" lists the paths of other names that the code uses, such as "std::collections::HashMap" or "crate::other::Thing", only from std, this crate or its normal dependencies.
- "declarations" must declare "struct BreakState" with the state of one example, without lifetimes. "setup" is the body of a function that returns a new BreakState, such as \`BreakState { cart: Cart::new(), expected: vec![] }\`. "run", "check", "teardown" and "when" are function bodies and see \`state\`, a &mut BreakState. Keep expected values in it.
- "run" performs one random step and gets the generated \`value\`, which it owns. keep(x) inside "run" stores x as a result of the step for later steps. "when" is a boolean expression, or a body that ends with one, and says whether the step may run now; leave it out for always. "check" runs after every step. "teardown" runs after every example.
- ${INPUT_INSTRUCTIONS}
- The type of \`value\`: integer is i64, or u64, i128 or u128 when the range needs it, so write \`value as usize\` where the code wants another one; float is f64; text is String; bytes is Vec<u8>; choice is String, i64, f64 or bool when all its values are that, otherwise AnyValue (Null, Bool, Int, Float, Text, List or Record); list is a Vec; record is a struct with exactly the given field names, such as value.name; optional is an Option; result is Rc<dyn Any> and needs value.downcast_ref::<Type>().unwrap(). Field names cannot be Rust keywords.
- Report a broken rule only with fail("short-code", expected, actual). It never returns, and both values must implement Debug. In an "invariant" rule a panic means the rule itself is wrong. In a "no-crash" rule a panic that the tested code raises in a step is the failure. Integer overflow panics. An abort, a stack overflow or process::exit ends the process and cannot be judged.
- Available in all function bodies: state (not in "setup"), fail, keep, tmp (a &Path to an empty folder, new for every example), and block_on(future) for async functions that need no runtime such as tokio. Helper functions in "declarations" can call fail too.
- The code must satisfy the borrow checker: copy or clone what you compare before you change \`state\`. It must handle every Result, and a Debug output needs a type with Debug.
- Statics and environment variables survive between examples, so reset them in "setup".
- There is no network, no new process can start, and there is no file access outside tmp. Code that needs more cannot be tested.
- Do not use the clock, random numbers, pointers, thread timing or the iteration order of HashMap and HashSet in compared values. A failure must repeat exactly.`;

const EMPTY_RULE: RustRule = { setup: '', check: '', teardown: '', steps: [] };

/** One way to build a file: its library or one of its programs, with or without all features. */
interface Variant { readonly target: CargoTarget; readonly allFeatures: boolean }

interface Place { readonly toolchain: RustToolchain; readonly copy: BuildCopy; readonly pack: RustPackage; readonly variants: readonly Variant[] }

const places = new WeakMap<SourceTree, Map<string, Place>>();

const programOf = (target: CargoTarget): string => isLibrary(target) ? PROGRAM_NAME : target.name;
const isLibrary = ({ kind }: CargoTarget): boolean => kind.some((entry) => ['lib', 'rlib', 'dylib'].includes(entry));

/** The library and programs that could contain the file, the likeliest first. A text says why there are none. */
function targetsOf(copy: BuildCopy, { manifest }: RustPackage, path: string): CargoTarget[] | string {
  const sourceOf = (target: CargoTarget): string => relative(copy.folder, target.src_path);
  const rooted = manifest.targets.filter((target) => isLibrary(target) || target.kind.includes('bin'));
  const own = rooted.filter((target) => sourceOf(target) === path);
  if (own.length > 0) return own;
  const inside = rooted.filter((target) => path.startsWith(`${dirname(sourceOf(target))}/`) || dirname(sourceOf(target)) === '.');
  if (inside.length > 0) return inside.sort((left, right) => Number(isLibrary(right)) - Number(isLibrary(left)));
  const other = manifest.targets.find((target) => target.kind.some((kind) => ['proc-macro', 'cdylib', 'staticlib'].includes(kind)));
  if (other) return `its package is built only as ${other.kind.join(' and ')}, which no other Rust code can use`;
  return 'it belongs to no library or program of its package';
}

async function placeOf(tree: SourceTree, path: string, runner: Runner): Promise<Place | string> {
  const known = places.get(tree) ?? new Map<string, Place>();
  places.set(tree, known);
  const found = known.get(path);
  if (found) return found;
  const folder = packageFolder(tree, path);
  if (folder === null) return 'no Cargo.toml was found above it';
  const toolchain = findRust(tree, folder);
  if (typeof toolchain === 'string') return toolchain;
  const copy = copyFor(runner, 'rust');
  const pack = await readPackage(toolchain, tree, copy, runner, folder);
  if (typeof pack === 'string') return pack;
  const targets = targetsOf(copy, pack, path);
  if (typeof targets === 'string') return targets;
  const place = { toolchain, copy, pack, variants: [false, true].flatMap((allFeatures) => targets.map((target) => ({ target, allFeatures }))) };
  known.set(path, place);
  return place;
}

const childModule = (file: string, declaration: string): string => `\n#[path = ${rustText(file)}]\n${declaration};\n`;

/** Adds the driver to the root of the crate, the rule to the tested file, and a program that starts the driver. */
function filesFor(tree: SourceTree, { copy, pack }: Place, { target }: Variant, path: string, rule: RustRule, imports: readonly string[], replaced: ReadonlyMap<string, string>): Map<string, string> {
  const absolute = (file: string): string => join(copy.folder, file);
  const root = relative(copy.folder, target.src_path);
  const manifest = pack.folder === '.' ? 'Cargo.toml' : `${pack.folder}/Cargo.toml`;
  const files = new Map(replaced);
  const current = (file: string): string => files.get(file) ?? textOf(filesOf(tree), file);
  const noStd = /\bno_std\b/.test(current(root));
  files.set(path, `${current(path)}\n${childModule(absolute(ADDED.rule), 'mod agon_rule')}`);
  files.set(ADDED.rule, rustRuleFile(rule, imports, noStd));
  files.set(ADDED.driver, rustDriver(pack.manifest.edition));
  const library = isLibrary(target);
  const driver = childModule(absolute(ADDED.driver), `${library ? 'pub ' : ''}mod agon_driver`);
  if (library) {
    files.set(root, current(root) + driver);
    files.set(manifest, `${current(manifest)}\n\n[[bin]]\nname = ${rustText(PROGRAM_NAME)}\npath = ${rustText(absolute(ADDED.main))}\ntest = false\n`);
    files.set(ADDED.main, `fn main() {\n    ${target.name.replaceAll('-', '_')}::agon_driver::main()\n}\n`);
  } else {
    files.set(root, `${current(root).replace(/^((?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+)main(\s*[(<])/m, '$1agon_original_main$2')}${driver}\nfn main() {\n    agon_driver::main()\n}\n`);
  }
  return files;
}

async function buildRule(tree: SourceTree, path: string, rule: RustRule, runner: Runner, replaced: ReadonlyMap<string, string> = new Map()): Promise<BuildResult> {
  const place = await placeOf(tree, path, runner);
  if (typeof place === 'string') return { ok: false, reason: place };
  const { toolchain, copy, pack } = place;
  let reason = 'it is not part of the build on this system';
  for (const variant of place.variants) {
    let imports = rule.imports ?? [];
    for (let attempt = 0; attempt <= MAX_CORRECTIONS; attempt += 1) {
      try { applyFiles(copy, tree, filesFor(tree, place, variant, path, rule, imports, replaced)); } catch (error) { return { ok: false, reason: (error as Error).message }; }
      const built = await runCargo(toolchain, copy, tree.repoRoot, runner, pack.folder, [
        'build', '--locked', '--offline', '--bin', programOf(variant.target), ...variant.allFeatures ? ['--all-features'] : [],
      ]);
      if (built.ok) {
        places.get(tree)!.set(path, { ...place, variants: [variant] });
        return { ok: true, program: { [PROGRAM_FILE]: readProgram(copy, toolchain.triple, programOf(variant.target)) }, imports };
      }
      if (RULE_LEFT_OUT.test(built.errors)) break;
      reason = built.reason;
      const wider = suggestedImports(imports, built.errors);
      if (wider === null) return { ok: false, reason };
      imports = wider;
    }
  }
  return { ok: false, reason };
}

const prepare: LanguageSupport['prepare'] = (runner, program, rule) => {
  const path = writeProgram(runner, program[PROGRAM_FILE]!);
  return (parameters) => runDriver(runner, rule, { program: (boxDir) => ({ program: path, args: [], boxDir, read: [] }), refusalsInText: true }, parameters);
};

async function problemWith(tree: SourceTree, path: string, runner: Runner): Promise<string | null> {
  const built = await buildRule(tree, path, EMPTY_RULE, runner);
  if (!built.ok) return built.reason;
  const run = await prepare(runner, built.program, { kind: 'invariant', steps: [] })({ seed: 0, runs: 0 });
  if (run.kind === 'no-result') return run.reason;
  return run.result.blocked.length > 0 ? `blocked by the sandbox (${run.result.blocked.join('; ')})` : null;
}

async function examine(tree: SourceTree, paths: readonly string[], runner: Runner): Promise<Examined> {
  const unusable: Array<{ path: string; reason: string }> = [];
  const notes = new Set<string>();
  for (const path of paths) {
    const problem = await problemWith(tree, path, runner);
    if (problem !== null) { unusable.push({ path, reason: `could not run: ${problem}` }); continue; }
    const { toolchain, variants } = places.get(tree)!.get(path)!;
    notes.add(`Rust ${toolchain.version} was used, from ${toolchain.root}. Build scripts and macros of the project and its dependencies ran in the locked build step`);
    if (variants[0]!.allFeatures) notes.add(`${path} is only part of the build with all features of its package, so those were used`);
  }
  return { unusable, notes: [...notes] };
}

const FUNCTION_START = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:default|const|async|unsafe|extern(?:\s+"[^"]*")?)\s+)*fn\s/;
const indentOf = (line: string): number => line.length - line.trimStart().length;

/** rustfmt puts the last brace of a function below its first character. */
export function rustFunctionAt(source: string, line: number): readonly [number, number] {
  const lines = source.split('\n');
  for (let start = line - 1; start >= 0; start -= 1) {
    if (!FUNCTION_START.test(lines[start]!)) continue;
    const indent = indentOf(lines[start]!);
    if (/\}\s*$/.test(lines[start]!)) {
      if (start === line - 1) return [line, line];
      continue;
    }
    const end = lines.findIndex((text, index) => index > start && indentOf(text) === indent && /^\s*\}/.test(text));
    if (end < 0 || end + 1 >= line) return [start + 1, end < 0 ? lines.length : end + 1];
  }
  return [line, line];
}

const SYNTAX: ImportSyntax = {
  file: /\.rs$/, importLine: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:use|mod|extern crate)\b/,
  exportedNames: (source) => [...source.matchAll(/^\s*pub(?:\([^)]*\))?\s+(?:(?:const|async|unsafe)\s+)*(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_]\w*)/gm)].map(([, name]) => name!),
  // Methods are used without any import.
  importedNames: (source, _modules, exported) => [...exported].filter((name) => new RegExp(`\\b${name}\\b`).test(source)),
};

const inTests = (path: string, changed: string): boolean => {
  const folder = /^(.*?)(?:^|\/)tests\//.exec(path)?.[1];
  return folder !== undefined && (folder === '' || changed.startsWith(`${folder}/`));
};

export const RUST_SUPPORT: LanguageSupport = {
  id: 'rs', usesDriver: true, namesModules: false, reservedNames: new Set(), ruleFormat: RULE_FORMAT, instructions,
  callersOf: (tree, changed, sources, maxChars) => callersIn(SYNTAX, tree, changed, sources, maxChars),
  isTestOf: (path, _source, changed) => path.endsWith('.rs') && changed.some((file) => inTests(path, file)),
  guarantees: ({ kind }) => [
    'build scripts and macros of the project and of its dependencies run in a separate, locked build step: without network, secrets or host variables; it reads a copy of the checkout, the Rust toolchain, downloaded dependencies and the linker with its system libraries',
    'the build step writes only to temporary folders, and it starts only Cargo, the Rust compiler, the linker and programs that it built itself',
    kind === 'bwrap' ? 'everything that the build step starts ends with it' : 'whatever the build step leaves running is found by its sandbox and killed',
    'code that runs in the build step could change the program under test, and with it the result',
    'a rule then reads only system files and its own program', ...programGuarantees(kind),
    'Rust code cannot be watched from inside: a refused call is noticed only when its error reaches the rule',
  ],
  examine, session: (action) => action(),
  build: (tree, rule, runner, replaced) => buildRule(tree, rule.modules[0]!.path, rule, runner, replaced),
  buildTarget: (tree, rule, runner) => buildRule(tree, rule.modules[0]!.path, EMPTY_RULE, runner),
  prepare,
  planting: { functionAt: rustFunctionAt, reach: (line) => `crate::agon_driver::agon_reach("${REACH_PREFIX}${line}");`, crash: 'if true { panic!("planted"); }' },
  testFile: (rule, saved, _repoRoot, _folder, suffix) => rustTestFile(rule, saved, suffix),
};
