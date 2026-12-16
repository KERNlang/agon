import { basename } from 'node:path';

import { goCondition, goType, goValue, withState } from './go-rule.js';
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

/** The steps of one saved failure as a plain test of the same package. `suffix` keeps the names of several kept tests apart. */
export function goTestFile(rule: Rule, saved: SavedReplay, packageName: string, suffix: string): TestFile {
  const id = suffix.replace(/\W/g, '_');
  const calls = saved.calls ?? [];
  const used = [...new Set(calls.map(({ step }) => step))].sort((left, right) => left - right);
  const inputOf = (step: number): InputSpec => rule.steps[step]!.input ?? { type: 'none' };
  const written = (text: string): string => text.replaceAll('agonbig.', 'big.');
  const parts = [
    `setup := func() {\n${rule.setup}\n}`, `check := func() {\n${rule.check}\n}`, `teardown := func() {\n${rule.teardown}\n}`,
    ...used.flatMap((step) => {
      const type = written(goType(inputOf(step)));
      return [`when${step} := func(value ${type}) bool {\n${goCondition(rule.steps[step]!.when)}\n}`, `run${step} := func(value ${type}, keep func(result interface{})) {\n${rule.steps[step]!.run}\n}`];
    }),
  ];
  const steps = calls.map(({ step, value }) => {
    const { name } = rule.steps[step]!;
    const call = `value := ${written(goType(inputOf(step)))}(${written(goValue(inputOf(step), value))})`;
    return `{\n${call}\nif when${step}(value) {\nrun${step}(value, func(result interface{}) { kept[${JSON.stringify(name)}] = append(kept[${JSON.stringify(name)}], result) })\ncheck()\n}\n}`;
  });
  // Helper functions outside of the test can only report through a variable of the package.
  const declarations = rule.declarations ?? '';
  const helpers = declarations.replace(/(?<![.\w])fail\(/g, `failKept_${id}(`);
  const usesFail = helpers !== declarations;
  const body = [...parts, 'setup()', 'defer teardown()', ...steps].join('\n');
  const code = `${withState(helpers)}\n${usesFail ? `\nvar failKept_${id} func(code string, details ...interface{})\n` : ''}\n// ${rule.statement}\nfunc TestKept_${id}(t *testing.T) {
state, tmp := &breakState{}, t.TempDir()
kept := map[string][]interface{}{}
fail := func(code string, details ...interface{}) { t.Fatalf("%s: expected and actual: %#v", code, details) }
_, _, _, _ = state, tmp, kept, fail
${usesFail ? `failKept_${id} = fail\n` : ''}${body}
}
`.replace(/\bbreakState\b/g, `breakState_${id}`);
  const imports = new Set((saved.rule.imports ?? []).filter((entry) => namesOf(entry).some((local) => new RegExp(`\\b${local}\\.`).test(code))));
  imports.add('testing');
  for (const path of ['math', 'math/big']) if (new RegExp(`\\b${basename(path)}\\.`).test(steps.join('\n') + parts.join('\n'))) imports.add(path);
  const lines = [...imports].sort().map((entry) => {
    const [first, second] = entry.split(' ');
    return second === undefined ? `\t${JSON.stringify(first)}` : `\t${first} ${JSON.stringify(second)}`;
  });
  return { name: `${basename(rule.file, '.go')}_${id}_test.go`, source: `package ${packageName}\n\nimport (\n${lines.join('\n')}\n)\n\n${code}`, missing: [] };
}
