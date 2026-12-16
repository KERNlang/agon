import { basename } from 'node:path';

import type { Encoded } from './inputs.js';
import type { TestFile } from './language.js';
import type { SavedReplay } from './replay.js';
import type { Rule } from './rules.js';

const ASYNC = /\bawait\b|\basync\s+(?:with|for)\b/;

export function pythonValue(value: Encoded): string {
  if (value === null) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pythonValue).join(', ')}]`;
  const fields = value as Readonly<Record<string, Encoded>>;
  if ('$int' in fields) return String(fields.$int);
  if ('$float' in fields) return `float("${String(fields.$float)}")`;
  if ('$bytes' in fields) return `bytes.fromhex("${Buffer.from(String(fields.$bytes), 'base64').toString('hex')}")`;
  if ('$result' in fields) {
    const [step, index] = fields.$result as readonly [string, number];
    return `results[${JSON.stringify(step)}][${index} % len(results[${JSON.stringify(step)}])]`;
  }
  return `{${Object.entries(fields).map(([name, entry]) => `${JSON.stringify(name)}: ${pythonValue(entry)}`).join(', ')}}`;
}

function dedented(code: string): string[] {
  const lines = code.replace(/^\n+|\s+$/g, '').split('\n');
  const indent = Math.min(...lines.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length));
  return lines.map((line) => line.slice(Math.min(indent, line.length - line.trimStart().length)));
}

const condition = (code: string): string => /\breturn\b/.test(code) ? code : `return (${code.trim()}\n)`;

const part = (name: string, parameters: string, code: string): string =>
  `${ASYNC.test(code) ? 'async ' : ''}def ${name}(${parameters}):\n${(code.trim() ? dedented(code) : ['pass']).map((line) => line ? `    ${line}` : '').join('\n')}`;

const call = (name: string, parameters: string, code: string): string => `${ASYNC.test(code) ? 'await ' : ''}${name}(${parameters})`;

export function pythonTestFile(rule: Rule, saved: SavedReplay, moduleName: (path: string) => string, suffix: string): TestFile {
  const common = 'state, fail, tmp';
  const used = [...new Set((saved.calls ?? []).map(({ step }) => step))].sort((left, right) => left - right);
  const parts = [
    part('setup', common, rule.setup), part('check', common, rule.check), part('teardown', common, rule.teardown),
    ...used.flatMap((step) => {
      const { when, run } = rule.steps[step]!;
      return [...when.trim() ? [part(`when_${step}`, `${common}, value`, condition(when))] : [], part(`run_${step}`, `${common}, value`, run)];
    }),
  ];
  const steps = (saved.calls ?? []).flatMap(({ step, value }) => {
    const { name, when, run } = rule.steps[step]!;
    const body = [
      `result = ${call(`run_${step}`, `${common}, value`, run)}`,
      `if result is not None:`, `    results.setdefault(${JSON.stringify(name)}, []).append(result)`, call('check', common, rule.check),
    ];
    return [`value = ${pythonValue(value)}`, ...when.trim() ? [`if ${call(`when_${step}`, `${common}, value`, condition(when))}:`, ...body.map((line) => `    ${line}`)] : body];
  });
  const isAsync = [rule.setup, rule.check, rule.teardown, ...used.flatMap((step) => [rule.steps[step]!.when, rule.steps[step]!.run])].some((code) => ASYNC.test(code));
  const source = `import tempfile
import unittest
from types import SimpleNamespace

${rule.modules.map(({ as, path }) => `import ${moduleName(path)} as ${as}`).join('\n')}
${rule.declarations?.trim() ? `\n${dedented(rule.declarations).join('\n')}\n` : ''}

class State(SimpleNamespace):
    def __getitem__(self, name):
        return self.__dict__[name]

    def __setitem__(self, name, value):
        self.__dict__[name] = value


def fail(code, expected=None, actual=None):
    raise AssertionError(f"{code}: expected {expected!r}, got {actual!r}")


${parts.join('\n\n\n')}


class KeptRule(unittest.${isAsync ? 'IsolatedAsyncioTestCase' : 'TestCase'}):
    ${isAsync ? 'async ' : ''}def test_rule(self):
        # ${rule.statement}
        results = {}
        state = State()
        with tempfile.TemporaryDirectory() as tmp:
            changed = ${call('setup', common, rule.setup)}
            state = state if changed is None else changed
            try:
${steps.map((line) => `                ${line}`).join('\n')}
            finally:
                ${call('teardown', common, rule.teardown)}


if __name__ == "__main__":
    unittest.main()
`;
  return { name: `test_${basename(rule.file, '.py').replace(/\W/g, '_')}_${suffix.replace(/\W/g, '_')}.py`, source, missing: [] };
}
