import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';

import type { TestFile } from './language.js';
import type { SavedReplay } from './replay.js';
import { ruleObject } from './rule-source.js';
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
    if (current === repoRoot) return names;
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

function fail(code, expected, actual) {
  throw new Error(\`\${code}: expected \${fc.stringify(expected)}, got \${fc.stringify(actual)}\`);
}

test(${JSON.stringify(rule.statement)}, async () => {
  const commands = rule.steps.map((step) => step.values().map((value) => ({
    check: (example) => Boolean(step.when(example)),
    run: async (_model, example) => { await step.run(example, value); await rule.check(example); },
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
