import { basename } from 'node:path';

import { hasReturn } from './code-text.js';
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

const condition = (code: string): string => hasReturn(code, '#') ? code : `return (${code.trim()}\n)`;

const part = (name: string, parameters: string, code: string): string =>
  `${ASYNC.test(code) ? 'async ' : ''}def ${name}(${parameters}):\n${(code.trim() ? dedented(code) : ['pass']).map((line) => line ? `    ${line}` : '').join('\n')}`;

const call = (name: string, parameters: string, code: string): string => `${ASYNC.test(code) ? 'await ' : ''}${name}(${parameters})`;

export function pythonTestFile(rule: Rule, saved: SavedReplay, moduleName: (path: string) => string, folders: readonly string[], suffix: string): TestFile {
  const common = 'state, fail, tmp';
  const used = [...new Set((saved.calls ?? []).map(({ step }) => step))].sort((left, right) => left - right);
  const parts = [
    part('kept_setup', common, rule.setup), part('kept_check', common, rule.check), part('kept_teardown', common, rule.teardown),
    ...used.flatMap((step) => {
      const { when, run } = rule.steps[step]!;
      return [...when.trim() ? [part(`kept_when_${step}`, `${common}, value`, condition(when))] : [], part(`kept_run_${step}`, `${common}, value`, run)];
    }),
  ];
  const steps = (saved.calls ?? []).flatMap(({ step, value }) => {
    const { name, when, run } = rule.steps[step]!;
    const body = [
      `result = ${call(`kept_run_${step}`, `${common}, value`, run)}`,
      'if result is not None:', `    results.setdefault(${JSON.stringify(name)}, []).append(result)`, 'if failures:', '    raise RuleBroken()', call('kept_check', common, rule.check), 'if failures:', '    raise RuleBroken()',
    ];
    return [`value = ${pythonValue(value)}`, ...when.trim() ? [`if ${call(`kept_when_${step}`, `${common}, value`, condition(when))}:`, ...body.map((line) => `    ${line}`)] : body];
  });
  const isAsync = [rule.setup, rule.check, rule.teardown, ...used.flatMap((step) => [rule.steps[step]!.when, rule.steps[step]!.run])].some((code) => ASYNC.test(code));
  const source = `import os
import sys
import tempfile
import unittest
from types import SimpleNamespace

sys.path[:0] = [os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), folder)) for folder in ${JSON.stringify(folders)}]

${rule.modules.map(({ as, path }) => `import ${moduleName(path)} as ${as}`).join('\n')}
${rule.declarations?.trim() ? `\n${dedented(rule.declarations).join('\n')}\n` : ''}

class KeptState(SimpleNamespace):
    def __getitem__(self, name):
        return self.__dict__[name]

    def __setitem__(self, name, value):
        self.__dict__[name] = value

    def __contains__(self, name):
        return name in self.__dict__

    def get(self, name, other=None):
        return self.__dict__.get(name, other)


class RuleBroken(BaseException):
    pass


failures = []


def fail(code, expected=None, actual=None):
    failures.append(f"{code}: expected {expected!r}, got {actual!r}")
    raise RuleBroken()


${parts.join('\n\n\n')}


class KeptRule(unittest.${isAsync ? 'IsolatedAsyncioTestCase' : 'TestCase'}):
    ${isAsync ? 'async ' : ''}def test_rule(self):
        # ${rule.statement}
        failures.clear()
        results = {}
        state = KeptState()
        with tempfile.TemporaryDirectory() as tmp:
            changed = ${call('kept_setup', common, rule.setup)}
            state = state if changed is None else changed
            try:
${steps.map((line) => `                ${line}`).join('\n')}
            except RuleBroken:
                pass
            finally:
                ${call('kept_teardown', common, rule.teardown)}
        if failures:
            self.fail(failures[0])


if __name__ == "__main__":
    unittest.main()
`;
  return { name: `test_${basename(rule.file, '.py').replace(/\W/g, '_')}_${suffix.replace(/\W/g, '_')}.py`, source, missing: [] };
}
