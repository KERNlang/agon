import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';

import { runSandboxed } from '@kernlang/agon-support-worktree';

import { bundle, withBundler } from './bundle.js';
import type { SourceTree } from './bundle.js';
import { nextBoxName, processLimits, STOP_REASONS, testRunOf, writeBundle } from './execute.js';
import type { Runner, TestRun } from './execute.js';
import type { TestFile } from './language.js';
import type { SavedReplay } from './replay.js';
import { MODULE_PREFIX, ruleObject } from './rule-source.js';
import type { Rule } from './rules.js';

type TestRunner = 'vitest' | 'jest' | 'node';

/** Names of all packages that a file may import according to the package.json files above it. */
function declaredPackages(repoRoot: string, folder: string): Set<string> {
  const names = new Set<string>();
  for (let current = folder; ; current = dirname(current)) {
    const manifest = join(current, 'package.json');
    if (existsSync(manifest)) {
      const { dependencies = {}, devDependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, Record<string, string> | undefined>;
      for (const name of [...Object.keys(dependencies), ...Object.keys(devDependencies)]) names.add(name);
    }
    if (current === repoRoot || current === dirname(current)) return names;
  }
}

function importPath(testFile: string, module: string, runner: TestRunner): string {
  const path = relative(dirname(testFile), module).split(sep).join('/');
  const extension = extname(path);
  const bare = path.slice(0, path.length - extension.length);
  const written = runner === 'node' ? path : runner === 'jest' ? bare : bare + extension.replace(/^\.([cm]?)tsx?$/, '.$1js');
  return written.startsWith('.') ? written : `./${written}`;
}

const TEST_IMPORT: Readonly<Record<TestRunner, string>> = { vitest: "import { test } from 'vitest';\n", jest: '', node: "import { test } from 'node:test';\n" };

function testSource(rule: Rule, saved: SavedReplay, testFile: string, runner: TestRunner): string {
  const imports = rule.modules.map(({ as, path }) => `import * as ${as} from ${JSON.stringify(importPath(testFile, path, runner))};`).join('\n');
  return `// @ts-nocheck An engine wrote the functions of the rule without types.
import fc from 'fast-check';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
${TEST_IMPORT[runner]}${imports}

const rule = ${ruleObject(rule)};

let failure;
function fail(code, expected, actual) {
  failure ??= new Error(\`\${code}: expected \${fc.stringify(expected)}, got \${fc.stringify(actual)}\`);
  throw failure;
}

function copyOf(value) {
  try { return structuredClone(value); } catch { return value; }
}

test(${JSON.stringify(rule.statement)}, async () => {
  const commands = rule.steps.map((step) => step.values().map((value) => ({
    check: (example) => Boolean(step.when(example)),
    run: async (_model, example) => {
      await step.run(example, copyOf(value));
      await rule.check(example);
      if (failure) throw failure;
    },
    toString: () => \`\${step.name}(\${fc.stringify(value)})\`,
  })));
  let started = false;
  await fc.assert(fc.asyncProperty(fc.commands(commands, { maxCommands: 30, replayPath: ${JSON.stringify(saved.replayPath)} }), async (steps) => {
    if (started) return;
    started = true;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-test-'));
    const example = { state: {}, fail, fc, fs, os, path, tmp };
    try {
      example.state = await rule.setup(example) ?? example.state;
      await fc.asyncModelRun(() => ({ model: example, real: example }), steps);
    } finally {
      try { await rule.teardown(example); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
  }), { seed: ${saved.seed}, path: ${JSON.stringify(saved.path)}, numRuns: 1, endOnFailure: true, includeErrorInReport: true });
});
`;
}

export function testFile(rule: Rule, saved: SavedReplay, repoRoot: string, folder: string, suffix: string): TestFile {
  const declared = declaredPackages(repoRoot, folder);
  const runner: TestRunner = declared.has('vitest') ? 'vitest' : declared.has('jest') ? 'jest' : 'node';
  const name = `${basename(rule.file, extname(rule.file))}.${suffix}.test.ts`;
  return { name, source: testSource(rule, saved, relative(repoRoot, join(folder, name)), runner), missing: declared.has('fast-check') ? [] : ['fast-check'] };
}

/** The sandbox has no other test runner, so the test of Node stands in for it. */
export async function tryTestFile(tree: SourceTree, _rule: Rule, path: string, source: string, runner: Runner): Promise<TestRun> {
  writeFileSync(join(tree.root, path), TEST_IMPORT.node + source.replace(TEST_IMPORT.vitest, '').replace(TEST_IMPORT.node, ''), { flag: 'wx' });
  const withTest = { ...tree, files: new Set([...tree.files, path]), importable: new Set([path]) };
  const built = await withBundler(() => bundle(withTest, `import ${JSON.stringify(MODULE_PREFIX + path)};\n`, null));
  if (!built.ok) throw new Error(built.reason);
  const boxDir = join(runner.root, nextBoxName());
  mkdirSync(boxDir, { mode: 0o700 });
  const run = await runSandboxed(runner.sandbox, { script: writeBundle(runner, built.code), boxDir, timeoutMs: processLimits(runner).timeoutMs, memoryMb: runner.memoryMb, signal: runner.signal });
  if (run.stopped) throw new Error(STOP_REASONS[run.stopped]);
  return testRunOf(run, { stdout: /^\s*(?:not ok |✖ )/m });
}
