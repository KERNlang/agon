import { mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { runProgramSandboxed } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';
import { outsideTexts } from './code-text.js';
import { nextBoxName, processLimits, STOP_REASONS, testRunOf } from './execute.js';
import type { Runner, TestRun } from './execute.js';
import { goCondition, goType, goValue, withState } from './go-rule.js';
import { buildTestBinary, findGo, writeProgram } from './go-toolchain.js';
import type { InputSpec } from './inputs.js';
import type { TestFile } from './language.js';
import type { SavedReplay } from './replay.js';
import type { Rule } from './rules.js';

/** Names under which a file can use an import. The package itself decides, so this covers the usual ones. */
function namesOf(entry: string): string[] {
  const [first, second] = entry.split(' ');
  if (second !== undefined) return [first!];
  const parts = first!.split('/');
  const last = parts.at(-1)!;
  const name = /^v\d+$/.test(last) && parts.length > 1 ? parts.at(-2)! : last.replace(/\.v\d+$/, '');
  return [name, name.replace(/^go-|[-.]go$/g, ''), name.replaceAll('-', '')].filter((local) => /^\w+$/.test(local));
}

/** Names that the helper code adds to the package. Methods belong to their type and cannot clash. */
function declaredNames(declarations: string): string[] {
  const names = new Set<string>();
  outsideTexts(declarations, '//', (code) => {
    for (const [, name] of code.matchAll(/^(?:func|type|var|const)\s+(\w+)/gm)) names.add(name!);
    for (const [, group] of code.matchAll(/^(?:type|var|const)\s*\(([\s\S]*?)^\)/gm)) for (const [, name] of group!.matchAll(/^\s*(\w+)\b/gm)) names.add(name!);
    return code;
  });
  return [...names].filter((name) => name !== 'init');
}

/** Leaves fields, methods and the keys of struct values alone. */
const renamed = (code: string, names: readonly string[], id: string): string => names.length === 0 ? code
  : outsideTexts(code, '//', (part) => part.replace(new RegExp(`(?<![.\\w])(?:${names.join('|')})\\b(?!\\s*:(?!=))`, 'g'), (name) => `${name}_${id}`));

const written = (code: string): string => outsideTexts(code, '//', (part) => part.replaceAll('agonbig.', 'big.'));

/** The steps of one saved failure as a plain test of the same package. `suffix` keeps the names of several kept tests apart. */
export function goTestFile(rule: Rule, saved: SavedReplay, packageName: string, suffix: string): TestFile {
  const id = suffix.replace(/\W/g, '_');
  const calls = saved.calls ?? [];
  const used = [...new Set(calls.map(({ step }) => step))].sort((left, right) => left - right);
  const inputOf = (step: number): InputSpec => rule.steps[step]!.input ?? { type: 'none' };
  const declarations = withState(rule.declarations);
  const names = declaredNames(declarations);
  const own = (code: string): string => renamed(code, names, id);
  const parts = [
    `setup := func() {\n${own(rule.setup)}\n}`, `check := func() {\n${own(rule.check)}\n}`, `teardown := func() {\n${own(rule.teardown)}\n}`,
    ...used.flatMap((step) => {
      const type = written(goType(inputOf(step)));
      return [`when${step} := func(value ${type}) bool {\n${own(goCondition(rule.steps[step]!.when))}\n}`, `run${step} := func(value ${type}, keep func(result interface{})) {\n${own(rule.steps[step]!.run)}\n}`];
    }),
  ];
  const steps = calls.map(({ step, value }) => {
    const name = JSON.stringify(rule.steps[step]!.name);
    return `{\nvar value ${written(goType(inputOf(step)))} = ${written(goValue(inputOf(step), value))}\nif when${step}(value) {\nrun${step}(value, func(result interface{}) { kept[${name}] = append(kept[${name}], result) })\ncheck()\n}\n}`;
  });
  // Helper functions outside of the test can only report through a variable of the package.
  const helpers = renamed(declarations, [...names, 'fail'], id);
  const usesFail = helpers !== own(declarations);
  const code = `${helpers}\n${usesFail ? `\nvar fail_${id} func(code string, details ...interface{})\n` : ''}\n// ${rule.statement}\nfunc TestKept_${id}(t *testing.T) {
state, tmp := &breakState_${id}{}, t.TempDir()
kept := map[string][]interface{}{}
fail := func(code string, details ...interface{}) { t.Fatalf("%s: expected and actual: %#v", code, details) }
_, _, _, _ = state, tmp, kept, fail
${usesFail ? `fail_${id} = fail\n` : ''}${[...parts, 'setup()', 'defer teardown()', ...steps].join('\n')}
}
`;
  const imports = new Set((saved.rule.imports ?? []).filter((entry) => namesOf(entry).some((local) => new RegExp(`\\b${local}\\.`).test(code))));
  imports.add('testing');
  for (const path of ['math', 'math/big']) if (new RegExp(`\\b${basename(path)}\\.`).test(steps.join('\n') + parts.join('\n'))) imports.add(path);
  const lines = [...imports].sort().map((entry) => {
    const [first, second] = entry.split(' ');
    return second === undefined ? `\t${JSON.stringify(first)}` : `\t${first} ${JSON.stringify(second)}`;
  });
  return { name: `${basename(rule.file, '.go')}_${id}_test.go`, source: `package ${packageName}\n\nimport (\n${lines.join('\n')}\n)\n\n${code}`, missing: [] };
}

export async function tryGoTestFile(tree: SourceTree, _rule: Rule, path: string, source: string, runner: Runner): Promise<TestRun> {
  const toolchain = findGo(tree.repoRoot);
  if (typeof toolchain === 'string') throw new Error(toolchain);
  const built = await buildTestBinary(toolchain, tree, runner, dirname(path), { [basename(path)]: source });
  if (!built.ok) throw new Error(built.reason);
  const boxDir = join(runner.root, nextBoxName());
  mkdirSync(boxDir, { mode: 0o700 });
  const run = await runProgramSandboxed(runner.sandbox, { program: writeProgram(runner, built.program), args: [], boxDir, read: [] }, {
    timeoutMs: processLimits(runner).timeoutMs, memoryMb: runner.memoryMb, signal: runner.signal,
  });
  if (run.stopped) throw new Error(STOP_REASONS[run.stopped]);
  return testRunOf(run, { stdout: /^--- FAIL: TestKept_/m, stderr: /^(?:panic|fatal error): /m });
}
