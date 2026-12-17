import { mkdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { runProgramSandboxed } from '@kernlang/agon-support-worktree';

import { applyFiles, filesOf, textOf } from './build-copy.js';
import type { SourceTree } from './bundle.js';
import { nextBoxName, processLimits, STOP_REASONS, testRunOf } from './execute.js';
import type { Runner, TestRun } from './execute.js';
import { writeProgram } from './go-toolchain.js';
import type { Rule } from './rules.js';
import { readProgram, runCargo } from './rust-build.js';
import { isLibrary, placeOf } from './rust-place.js';
import { rustText } from './rust-rule.js';

const MODULE = 'agon_kept';

/** Builds the tests of the package with the kept one among them, and runs only that one. */
export async function tryRustTestFile(tree: SourceTree, rule: Rule, path: string, source: string, runner: Runner): Promise<TestRun> {
  const place = await placeOf(tree, rule.file, runner);
  if (typeof place === 'string') throw new Error(place);
  const { toolchain, copy, pack } = place;
  const tested = `${textOf(filesOf(tree), rule.file)}\n#[cfg(test)]\n#[path = ${rustText(relative(dirname(rule.file), path))}]\nmod ${MODULE};\n`;
  for (const { target, allFeatures } of place.variants) {
    applyFiles(copy, tree, new Map([[rule.file, tested], [path, source]]));
    const built = await runCargo(toolchain, copy, tree.repoRoot, runner, pack.folder, [
      'test', '--no-run', '--locked', '--offline', '--message-format', 'json-render-diagnostics', ...isLibrary(target) ? ['--lib'] : ['--bin', target.name], ...allFeatures ? ['--all-features'] : [],
    ]);
    if (!built.ok && /requires the features: /.test(built.errors)) continue;
    if (!built.ok) throw new Error(built.reason);
    const executable = [...built.output.matchAll(/"executable":("(?:[^"\\]|\\.)+")/g)].at(-1)?.[1];
    if (!executable) continue;
    const program = relative(join(copy.target, toolchain.triple, 'debug'), JSON.parse(executable) as string);
    const boxDir = join(runner.root, nextBoxName());
    mkdirSync(boxDir, { mode: 0o700 });
    const run = await runProgramSandboxed(runner.sandbox, {
      program: writeProgram(runner, readProgram(copy, toolchain.triple, program)), args: [`${MODULE}::`, '--test-threads=1'], boxDir, read: [],
    }, { timeoutMs: processLimits(runner).timeoutMs, memoryMb: runner.memoryMb, signal: runner.signal });
    if (run.stopped) throw new Error(STOP_REASONS[run.stopped]);
    if (!/^running 0 tests$/m.test(run.stdout)) return testRunOf(run, { stdout: /^---- /m, stderr: /^(?:thread '|fatal runtime error)/m });
  }
  throw new Error(`${rule.file} is not part of the tests of its package`);
}
