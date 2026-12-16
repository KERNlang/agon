import { basename, dirname, join } from 'node:path';

import { programGuarantees } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';
import { callersIn } from './callers.js';
import type { ImportSyntax } from './callers.js';
import { readContainedText } from './contained-read.js';
import { runDriver } from './driver-run.js';
import type { Runner } from './execute.js';
import { goDriver } from './go-driver.js';
import { correctedImports, goRuleFile } from './go-rule.js';
import type { GoRule } from './go-rule.js';
import { goTestFile, tryGoTestFile } from './go-test-file.js';
import { buildTestBinary, findGo, listFiles, moduleFolder, writeProgram } from './go-toolchain.js';
import type { GoToolchain } from './go-toolchain.js';
import { INPUT_INSTRUCTIONS } from './inputs.js';
import type { BuildResult, Examined, LanguageSupport } from './language.js';
import { plantBugs } from './prove.js';

const PROGRAM_FILE = 'rule.test';
const MAX_CORRECTIONS = 3;

const RULE_FORMAT = `{
  "kind": "invariant" or "no-crash",
  "statement": "one sentence that says what must always hold",
  "file": "changed file", "line": 12, "quote": "the exact text of that line, which the rule is about",
  "imports": ["strings"],
  "declarations": "type breakState struct { cart *Cart }, and helper functions",
  "setup": "code", "steps": [{"name":"add","input":{"type":"integer","min":-5,"max":100},"when":"code","run":"code"}],
  "check": "code", "teardown": "code"
}`;

const instructions = (): string => `- All code is Go and is compiled into the package of "file" as a test file, so it uses the names of that package directly, also unexported ones, and nothing of the package's own test files. Write line breaks as \\n inside the JSON texts. "imports" lists the paths of other packages that the code uses, only from the standard library or the dependencies of the module.
- "declarations" must declare "type breakState struct" with the state of one example. "setup", "run", "check", "teardown" and "when" are function bodies and see \`state\`, a *breakState that starts empty for every example; "setup" fills it. Keep expected values in it.
- "run" performs one random step and gets the generated \`value\`. keep(x) inside "run" stores x as a result of the step for later steps. "when" is one boolean expression, or a body that returns a bool, and says whether the step may run now; leave it out for always. "check" runs after every step. "teardown" runs after every example. Only "when" returns something.
- ${INPUT_INSTRUCTIONS}
- The type of \`value\`: integer is int, or uint64 or *big.Int when the range needs it; float is float64; text is string; bytes is []byte; choice is string, int, float64 or bool when all its values are that, otherwise interface{}; list is a slice; record is a struct with exactly the given field names, such as value.name; optional is a pointer, nil for nothing; result is interface{} and needs a type assertion. Field names cannot be Go keywords.
- Report a broken rule only with fail("short-code", expected, actual). In an "invariant" rule a panic means the rule itself is wrong. In a "no-crash" rule a panic that the tested code raises in a step is the failure. A panic in another goroutine, a deadlock or os.Exit ends the process and cannot be judged.
- Available in all function bodies: state, fail, tmp (the path of an empty folder, new for every example). Helper functions in "declarations" can call fail too. Unused variables do not compile.
- Package-level state survives between examples, so reset it in "setup". Environment variables are restored by themselves.
- There is no network, no new process can start, cgo is off, and there is no file access outside tmp and the home folder of the test. Code that needs more cannot be tested.
- Do not use the clock, random numbers, pointers, goroutine timing or the order of map iteration in compared values. A failure must repeat exactly.`;

const EMPTY_RULE: GoRule = { setup: '', check: '', teardown: '', steps: [] };

const toolchains = new WeakMap<SourceTree, GoToolchain | string>();

function toolchainFor(tree: SourceTree): GoToolchain | string {
  let found = toolchains.get(tree);
  if (found === undefined) toolchains.set(tree, found = findGo(tree.repoRoot));
  return found;
}

const withoutBlockComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '');

const packageNameOf = (source: string): string | undefined => /^\s*package\s+([\p{L}_][\p{L}\p{N}_]*)/mu.exec(withoutBlockComments(source))?.[1];

/** Imports stand before every declaration, so a text further down cannot look like one. */
const usesCgo = (source: string): boolean => /^\s*(?:import\s+)?"C"/m.test(withoutBlockComments(source).split(/^(?:func|type|var|const)\b/m, 1)[0]!);

async function buildRule(tree: SourceTree, file: string, rule: GoRule, runner: Runner, replaced?: ReadonlyMap<string, string>): Promise<BuildResult> {
  const toolchain = toolchainFor(tree);
  if (typeof toolchain === 'string') return { ok: false, reason: toolchain };
  const packageName = packageNameOf(readContainedText(tree.root, file) ?? '');
  if (!packageName) return { ok: false, reason: `${file} names no package` };
  const folder = moduleFolder(tree, file);
  const modulePath = /^\s*module\s+"?([^\s"]+)/m.exec(folder === null ? '' : readContainedText(tree.root, join(folder, 'go.mod')) ?? '')?.[1];
  if (!modulePath) return { ok: false, reason: 'no go.mod with a module name was found above it' };
  if (/\bfail\(/.test(rule.declarations ?? '') && [...tree.files].some((path) => dirname(path) === dirname(file) && /\.go$/.test(path) && !path.endsWith('_test.go') && /^(?:func|var)\s+fail\b/m.test(readContainedText(tree.root, path) ?? ''))) {
    return { ok: false, reason: 'the package has its own "fail", so a helper function of the rule would call that one' };
  }
  let imports = rule.imports ?? [];
  let globalFail = false;
  for (let attempt = 0; ; attempt += 1) {
    const added = { 'agon_driver_test.go': goDriver(packageName, modulePath), 'agon_rule_test.go': goRuleFile(packageName, rule, imports, globalFail) };
    const built = await buildTestBinary(toolchain, tree, runner, dirname(file), added, replaced);
    if (built.ok) return { ok: true, program: { [PROGRAM_FILE]: built.program }, imports };
    const corrected = correctedImports(imports, built.errors);
    // A helper function of the rule has no parameter with this name, but the package under test could have a function with it.
    const needsFail: boolean = !globalFail && /undefined: fail$/m.test(built.errors);
    if (attempt >= MAX_CORRECTIONS || (!corrected && !needsFail)) return { ok: false, reason: built.reason };
    imports = corrected ?? imports;
    globalFail ||= needsFail;
  }
}

const prepare: LanguageSupport['prepare'] = (runner, program, rule) => {
  const path = writeProgram(runner, program[PROGRAM_FILE]!);
  return (parameters) => runDriver(runner, rule, {
    program: (boxDir) => ({ program: path, args: [], boxDir, read: [], env: { GODEBUG: 'randautoseed=0', GOTRACEBACK: 'single' } }), refusalsInText: true,
  }, parameters);
};

async function problemWith(tree: SourceTree, toolchain: GoToolchain, path: string, runner: Runner): Promise<string | null> {
  if (usesCgo(readContainedText(tree.root, path) ?? '')) return 'it needs cgo, which is off';
  if (moduleFolder(tree, path) === null) return 'no go.mod was found above it';
  const files = await listFiles(toolchain, tree, runner, dirname(path));
  if (typeof files === 'string') return files;
  if (!files.includes(basename(path))) return 'it is not part of the build on this system';
  const built = await buildRule(tree, path, EMPTY_RULE, runner);
  if (!built.ok) return built.reason;
  const run = await prepare(runner, built.program, { kind: 'invariant', steps: [] })({ seed: 0, runs: 0 });
  if (run.kind === 'no-result') return run.reason;
  return run.result.blocked.length > 0 ? `blocked by the sandbox (${run.result.blocked.join('; ')})` : null;
}

async function examine(tree: SourceTree, paths: readonly string[], runner: Runner): Promise<Examined> {
  const toolchain = toolchainFor(tree);
  if (typeof toolchain === 'string') return { unusable: paths.map((path) => ({ path, reason: `could not run: ${toolchain}` })), notes: [] };
  const unusable: Array<{ path: string; reason: string }> = [];
  for (const path of paths) {
    const problem = await problemWith(tree, toolchain, path, runner);
    if (problem !== null) unusable.push({ path, reason: `could not run: ${problem}` });
  }
  return { unusable, notes: [`Go ${toolchain.version.replace(/^go/, '')} was used, from ${toolchain.root}`] };
}

/** gofmt puts the braces of a function at the start of a line. */
export function goFunctionAt(source: string, line: number): readonly [number, number] {
  const lines = source.split('\n');
  let start = line - 1;
  while (start >= 0 && !/^func\b/.test(lines[start]!)) {
    if (start < line - 1 && /^\}/.test(lines[start]!)) return [line, line];
    start -= 1;
  }
  if (start < 0) return [line, line];
  if (/\}\s*$/.test(lines[start]!) && /\{/.test(lines[start]!)) return [start + 1, Math.max(line, start + 1)];
  const end = lines.findIndex((text, index) => index > start && /^\}/.test(text));
  return [start + 1, Math.max(line, end < 0 ? lines.length : end + 1)];
}

const SYNTAX: ImportSyntax = {
  file: /\.go$/, importLine: /^\s*(?:import\b|(?:[\w.]+\s+)?"[^"]*"\s*$)/,
  exportedNames: (source) => [...source.matchAll(/^(?:func\s+(?:\([^)]*\)\s*)?|type\s+|var\s+|const\s+)([A-Za-z_]\w*)/gm)].map(([, name]) => name!),
  // Files of the same package use a name without any import.
  importedNames: (source, _modules, exported) => [...exported].filter((name) => new RegExp(`\\b${name}\\b`).test(source)),
};

export const GO_SUPPORT: LanguageSupport = {
  id: 'go', usesDriver: true, namesModules: false, reservedNames: new Set(), ruleFormat: RULE_FORMAT, instructions,
  callersOf: (tree, changed, sources, maxChars) => callersIn(SYNTAX, tree, changed, sources, maxChars),
  isTestOf: (path, _source, changed) => path.endsWith('_test.go') && changed.some((file) => dirname(file) === dirname(path)),
  guarantees: ({ kind }) => [
    'a separate build step can start only the compiler, assembler and linker of the Go installation, without network; it reads the checkout, the Go installation and the module cache',
    'a rule then reads only system files and its own program', ...programGuarantees(kind),
    'Go code cannot be watched from inside: a refused call is noticed only when its error reaches the rule',
  ],
  examine, session: (action) => action(),
  build: (tree, rule, runner, replaced) => buildRule(tree, rule.modules[0]!.path, rule, runner, replaced),
  buildTarget: (tree, rule, runner) => buildRule(tree, rule.modules[0]!.path, EMPTY_RULE, runner),
  prepare,
  plantBugs: (rule, source, changedLines, limit) => plantBugs(rule, source, changedLines, limit, goFunctionAt),
  testFile: (rule, saved, repoRoot, _folder, suffix) => goTestFile(rule, saved, packageNameOf(readContainedText(repoRoot, rule.file) ?? '') ?? 'main', suffix),
  tryTestFile: tryGoTestFile,
};
