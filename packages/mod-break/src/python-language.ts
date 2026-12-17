import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import { programGuarantees, runProgramSandboxed } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';
import { callersIn } from './callers.js';
import type { ImportSyntax } from './callers.js';
import { runDriver } from './driver-run.js';
import { nextBoxName, processLimits, STOP_REASONS, testRunOf } from './execute.js';
import { INPUT_INSTRUCTIONS } from './inputs.js';
import type { BuildResult, Examined, LanguageSupport, Program } from './language.js';
import { readSourceFiles, writeSourceFiles } from './program-files.js';
import type { SourceFiles } from './program-files.js';
import { REACH_PREFIX } from './prove.js';
import { DRIVER_FILE, PYTHON_DRIVER, RULE_FILE, SOURCE_FOLDER } from './python-driver.js';
import type { PythonRuleFile } from './python-driver.js';
import { findPython, restorePython } from './python-runtime.js';
import type { PythonRuntime } from './python-runtime.js';
import { pythonTestFile } from './python-test-file.js';
import type { RuleModule } from './rules.js';

const SOURCES_FILE = 'sources.json';
const RUNTIME_FILE = 'runtime.json';

const KEYWORDS = ['False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from',
  'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield'];

const RULE_FORMAT = `{
  "kind": "invariant" or "no-crash",
  "statement": "one sentence that says what must always hold",
  "file": "changed file", "line": 12, "quote": "the exact text of that line, which the rule is about",
  "modules": [{"as":"cart","path":"changed file to import"}],
  "declarations": "imports and helper functions, or leave it out",
  "setup": "code", "steps": [{"name":"add","input":{"type":"integer","min":-5,"max":100},"when":"code","run":"code"}],
  "check": "code", "teardown": "code"
}`;

const instructions = (): string => `- All code is Python. "setup", "run", "check", "teardown" and "when" are function bodies; "declarations" is code at the top level of the rule's own file, with any imports. Write line breaks as \\n inside the JSON texts. "await" is allowed in every function body and all of one example uses the same event loop.
- "setup" runs before every example. The other parts see \`state\`, an empty object whose fields you set, such as state.items = []. Keep expected values in it. "setup" may also return another object that becomes the state. Other parts change its fields and never assign \`state\` itself.
- "run" performs one random step and gets the generated \`value\`. What it returns, unless that is None, can be the input of a later step. "when" returns whether the step may run now; leave it out for always. "check" runs after every step. "teardown" runs after every example.
- ${INPUT_INSTRUCTIONS}
- Report a broken rule only with fail("short-code", expected, actual). In an "invariant" rule any other exception means the rule itself is wrong. In a "no-crash" rule an exception that the tested code raises in a step is the failure.
- Available in all function bodies: state, fail, tmp (the path of an empty folder, new for every example) and the names from "modules". Helper functions in "declarations" can use fail and the names from "modules" too. Call the code under test through that name, for example cart.Cart(). Only the standard library and the packages that the project has installed can be imported. There is no pytest and there are no pytest fixtures.
- Module-level state survives between examples, so reset it in "setup". Environment variables are restored by themselves.
- There is no network, no new process can start, and there is no file access outside tmp and the home folder of the test. Code that needs more cannot be tested.
- Do not use the clock, random numbers, object ids or file times in compared values. A failure must repeat exactly.`;

type IsPackage = (folder: string) => boolean;

const packagesOf = (tree: SourceTree): IsPackage => (folder) => tree.files.has(`${folder}/__init__.py`);

interface Place { readonly root: string; readonly name: string }

/** A file in a package is imported from the folder above its topmost package, all others from their own folder. */
function placeOf(isPackage: IsPackage, path: string): Place {
  let root = dirname(path);
  const names = basename(path) === '__init__.py' ? [] : [basename(path, '.py')];
  while (root !== '.' && isPackage(root)) {
    names.unshift(basename(root));
    root = dirname(root);
  }
  return { root, name: names.join('.') };
}

/** Folders that a project puts on the path when it is installed, so that its files can find each other. */
const importRoots = (tree: SourceTree, places: readonly Place[]): string[] => {
  const tops = places.flatMap(({ root }) => [root, ...root.startsWith('src/') || root === 'src' ? ['src'] : [], ...[...tree.files].some((path) => /^src\/[^/]+\/.*\.py$/.test(path)) ? ['src'] : [], '.']);
  return [...new Set(tops)];
};

/** Everything below the topmost packages, and all other Python files. Data files elsewhere would only make the program large. */
function sourcesOf(tree: SourceTree, places: readonly Place[], replaced?: ReadonlyMap<string, string>): SourceFiles {
  const folders = places.map(({ root, name }) => `${root === '.' ? '' : `${root}/`}${name.split('.')[0]!}/`);
  const wanted = [...tree.files].filter((path) => path.endsWith('.py') || folders.some((folder) => path.startsWith(folder)));
  return readSourceFiles(tree.root, wanted, replaced);
}

const runtimes = new WeakMap<SourceTree, PythonRuntime | string>();

function runtimeFor(tree: SourceTree, paths: readonly string[]): PythonRuntime | string {
  let found = runtimes.get(tree);
  if (found === undefined) {
    const folders = new Set<string>();
    for (const path of paths) {
      for (let folder = dirname(path); folder !== '.'; folder = dirname(folder)) folders.add(join(tree.repoRoot, folder));
    }
    runtimes.set(tree, found = findPython(tree.repoRoot, [...folders].sort((left, right) => right.length - left.length)));
  }
  return found;
}

function buildProgram(tree: SourceTree, modules: readonly RuleModule[], rule: Omit<PythonRuleFile, 'modules' | 'importRoots'>, replaced?: ReadonlyMap<string, string>): BuildResult {
  const runtime = runtimeFor(tree, modules.map(({ path }) => path));
  if (typeof runtime === 'string') return { ok: false, reason: runtime };
  const places = modules.map(({ path }) => placeOf(packagesOf(tree), path));
  const file: PythonRuleFile = { ...rule, modules: modules.map(({ as, path }, index) => ({ as, path, name: places[index]!.name })), importRoots: importRoots(tree, places) };
  try {
    return { ok: true, program: {
      [DRIVER_FILE]: PYTHON_DRIVER, [RULE_FILE]: JSON.stringify(file), [SOURCES_FILE]: JSON.stringify(sourcesOf(tree, places, replaced)),
      [RUNTIME_FILE]: JSON.stringify({ executable: runtime.executable, sitePackages: runtime.sitePackages }),
    } };
  } catch (error) { return { ok: false, reason: error instanceof Error ? error.message : String(error) }; }
}

const ONLY_TARGET = { declarations: '', setup: '', check: '', teardown: '', steps: [] } as const;

const jsonOf = (program: Program, name: string): unknown => JSON.parse(Buffer.from(program[name]!).toString('utf8'));

const prepare: LanguageSupport['prepare'] = (runner, program, rule) => {
  const runtime = restorePython(jsonOf(program, RUNTIME_FILE) as PythonRuntime);
  const folder = join(runner.root, `program-${nextBoxName()}`);
  mkdirSync(folder, { mode: 0o700 });
  for (const name of [DRIVER_FILE, RULE_FILE]) writeFileSync(join(folder, name), program[name]!);
  writeSourceFiles(join(folder, SOURCE_FOLDER), jsonOf(program, SOURCES_FILE) as SourceFiles);
  return (parameters) => runDriver(runner, rule, { program: (boxDir) => ({
    program: runtime.program, args: ['-S', '-s', '-B', join(folder, DRIVER_FILE), JSON.stringify(runtime.sitePackages)],
    boxDir, read: [...runtime.read, folder], env: { PYTHONHASHSEED: '0', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
  }) }, parameters);
};

async function examine(tree: SourceTree, paths: readonly string[], runner: Parameters<LanguageSupport['prepare']>[0]): Promise<Examined> {
  const runtime = runtimeFor(tree, paths);
  if (typeof runtime === 'string') return { unusable: paths.map((path) => ({ path, reason: `could not run: ${runtime}` })), notes: [] };
  const unusable: Array<{ path: string; reason: string }> = [];
  for (const path of paths) {
    const built = buildProgram(tree, [{ as: 'target', path }], ONLY_TARGET);
    const run = built.ok ? await prepare(runner, built.program, { kind: 'invariant', steps: [] })({ seed: 0, runs: 0 }) : null;
    const problem = !built.ok ? built.reason : run?.kind === 'no-result' ? run.reason
      : run && run.result.blocked.length > 0 ? `blocked by the sandbox (${run.result.blocked.join('; ')})` : null;
    if (problem === null) continue;
    const missing = /^ModuleNotFoundError: No module named '([^']+)'/.exec(problem)?.[1];
    unusable.push({ path, reason: `could not run: ${missing ? `the module ${missing} is missing in ${runtime.source}` : problem}` });
  }
  return { unusable, notes: [`Python ${runtime.version} was used, from ${runtime.source}`] };
}

const PYTHON_FUNCTION = /^\s*(?:async\s+)?def\s/;
const indentOf = (line: string): number => line.length - line.trimStart().length;

export function pythonFunctionAt(source: string, line: number): readonly [number, number] {
  const lines = source.split('\n');
  let start = line - 1;
  let indent = Number.POSITIVE_INFINITY;
  for (; start >= 0; start -= 1) {
    const text = lines[start]!;
    if (!text.trim() || indentOf(text) >= indent) continue;
    indent = indentOf(text);
    if (PYTHON_FUNCTION.test(text)) break;
  }
  if (start < 0) return [line, line];
  const end = lines.findIndex((text, index) => index > start && text.trim() !== '' && indentOf(text) <= indent && !/^\s*[)\]}#]/.test(text));
  return [start + 1, Math.max(line, end < 0 ? lines.length : end)];
}

const moduleOf = (dotted: string): string => dotted.slice(dotted.lastIndexOf('.') + 1);

const SYNTAX: ImportSyntax = {
  file: /\.py$/, importLine: /^\s*(?:from\s+\S+\s+import|import)\b/,
  exportedNames: (source) => [...source.matchAll(/^(?:async\s+def|def|class)\s+(\w+)|^(\w+)\s*(?::[^=]+)?=(?!=)/gm)].map(([, declared, assigned]) => declared ?? assigned!),
  importedNames: (source, modules, exported) => [
    ...[...source.matchAll(/^\s*from\s+([.\w]+)\s+import\s+(\([^)]*\)|.+)$/gm)].flatMap(([, from, list]) => list!.replace(/[()]|#.*$/gm, '').split(',').flatMap((entry) => {
      const [name = '', , local = name] = entry.trim().split(/\s+/);
      return name && (modules.has(name) || modules.has(moduleOf(from!)) || exported.has(name)) ? [local] : [];
    })),
    ...[...source.matchAll(/^\s*import\s+([.\w]+)(?:\s+as\s+(\w+))?/gm)].flatMap(([, name, local]) => modules.has(moduleOf(name!)) ? [local ?? moduleOf(name!)] : []),
  ],
};

export const PYTHON_SUPPORT: LanguageSupport = {
  id: 'py', usesDriver: true, namesModules: true, ruleFormat: RULE_FORMAT, instructions,
  reservedNames: new Set(['state', 'value', 'fail', 'tmp', ...KEYWORDS]),
  callersOf: (tree, changed, sources, maxChars) => callersIn(SYNTAX, tree, changed, sources, maxChars),
  isTestOf: (path, source, changed) => path.endsWith('.py') && changed.some((file) => source.includes(basename(file) === '__init__.py' ? basename(dirname(file)) : basename(file, '.py'))),
  guarantees: ({ kind }) => ['reads only system files, the copied source, the Python installation and the installed packages', ...programGuarantees(kind)],
  examine, session: (action) => action(),
  build: async (tree, rule, _runner, replaced) => buildProgram(tree, rule.modules, {
    declarations: rule.declarations ?? '', setup: rule.setup, check: rule.check, teardown: rule.teardown, steps: rule.steps.map(({ name, when, run }) => ({ name, when, run })),
  }, replaced),
  buildTarget: async (tree, rule) => buildProgram(tree, rule.modules, ONLY_TARGET),
  prepare,
  planting: {
    functionAt: pythonFunctionAt, crash: "raise RuntimeError('planted')",
    reach: (line) => `${line} in globals().setdefault('agon_reached', set()) or (globals()['agon_reached'].add(${line}), __import__('io').open('${REACH_PREFIX}${line}', 'w').close())`,
  },
  testFile(rule, saved, repoRoot, folder, suffix) {
    const place = (path: string): Place => placeOf((name) => existsSync(join(repoRoot, name, '__init__.py')), path);
    const roots = [...rule.modules.map(({ path }) => place(path).root), ...existsSync(join(repoRoot, 'src')) ? ['src'] : [], '.'];
    return pythonTestFile(rule, saved, (path) => place(path).name, [...new Set(roots)].map((root) => relative(folder, join(repoRoot, root)) || '.'), suffix);
  },
  async tryTestFile(tree, rule, path, source, runner) {
    const runtime = runtimeFor(tree, [rule.file]);
    if (typeof runtime === 'string') throw new Error(runtime);
    const folder = join(runner.root, `program-${nextBoxName()}`);
    writeSourceFiles(folder, sourcesOf(tree, rule.modules.map((module) => placeOf(packagesOf(tree), module.path))));
    writeFileSync(join(folder, path), source, { flag: 'wx' });
    const boxDir = join(runner.root, nextBoxName());
    mkdirSync(boxDir, { mode: 0o700 });
    const run = await runProgramSandboxed(runner.sandbox, {
      program: runtime.program, args: ['-S', '-s', '-B', join(folder, path)], boxDir, read: [...runtime.read, folder],
      env: { PYTHONPATH: runtime.sitePackages.join(':'), PYTHONHASHSEED: '0', PYTHONUTF8: '1' },
    }, { timeoutMs: processLimits(runner).timeoutMs, memoryMb: runner.memoryMb, signal: runner.signal });
    if (run.stopped) throw new Error(STOP_REASONS[run.stopped]);
    return testRunOf(run, { stderr: /^(?:FAIL|ERROR): test_rule /m });
  },
};
