import fc from 'fast-check';

import { bundle, withBundler } from './bundle.js';
import { callersOf } from './callers.js';
import { execute, writeBundle } from './execute.js';
import { testFile, tryTestFile } from './js-test-file.js';
import type { BuildResult, LanguageSupport } from './language.js';
import { enclosingFunction, REACH_PREFIX } from './prove.js';
import { RULE_ENTRY, ruleSource, targetEntry } from './rule-source.js';

const PROGRAM_FILE = 'bundle.mjs';
const FAST_CHECK_FUNCTIONS = Object.entries(fc).flatMap(([name, value]) => typeof value === 'function' && /^[a-z]/.test(name) ? [name] : []).join(', ');

function instructions(git: boolean): string {
  return `- All code is the body of an async TypeScript function, except "values" (one fast-check expression) and "when" (a synchronous body that returns whether the step may run now; leave it out for always).
- "setup" runs before every example. The other parts see \`state\`, an object that starts empty; setup fills it or returns a new one. Keep expected values in it. Other parts change its fields and never assign \`state\` itself.
- "run" performs one random step and gets the generated \`value\`. "check" runs after every step. "teardown" runs after every example.
- Report a broken rule only with fail("short-code", expected, actual). In an "invariant" rule any other exception means the rule itself is wrong. In a "no-crash" rule an exception from a step is the failure.
- Available everywhere: fail, fc (fast-check), fs, os, path (Node modules), tmp (an empty folder, new for every example) and the names from "modules". Call the code under test through that name, for example undo.undoLastTurn(). No import statements and no other modules.
- Functions of this fast-check version, and no others: ${FAST_CHECK_FUNCTIONS}.
- Module-level state survives between examples, so reset it in "setup".
- There is no network and no file access outside tmp and the home folder of the test. ${git
    ? 'The only program that can start is git, called by name without a shell; repositories must be created inside tmp, and git hooks and aliases do not work.'
    : 'No new process can start.'} Code that needs more cannot be tested.
- Do not use the clock, random numbers, or file times in compared values. A failure must repeat exactly.`;
}

const RULE_FORMAT = `{
  "kind": "invariant" or "no-crash",
  "statement": "one sentence that says what must always hold",
  "file": "changed file", "line": 12, "quote": "the exact text of that line, which the rule is about",
  "modules": [{"as":"undo","path":"changed file to import"}],
  "setup": "code", "steps": [{"name":"insert","values":"fc.string()","when":"code","run":"code"}],
  "check": "code", "teardown": "code"
}`;

const withoutExtension = (path: string): string => path.slice(path.lastIndexOf('/') + 1).replace(/\.\w+$/, '');

const built = (result: Awaited<ReturnType<typeof bundle>>): BuildResult =>
  result.ok ? { ok: true, program: { [PROGRAM_FILE]: result.code } } : result;

export const JS_SUPPORT: LanguageSupport = {
  id: 'js', usesDriver: false, namesModules: true, ruleFormat: RULE_FORMAT,
  reservedNames: new Set(['state', 'value', 'fail', 'fc', 'fs', 'os', 'path', 'tmp', 'rule', 'test']),
  guarantees: (sandbox) => sandbox.guarantees,
  isTestOf: (path, source, changed) => /\.[cm]?[jt]sx?$/.test(path) && changed.some((file) => source.includes(`/${withoutExtension(file)}`)),
  instructions, callersOf, session: withBundler, testFile, tryTestFile,
  planting: {
    functionAt: enclosingFunction, crash: "throw new Error('planted');",
    reach: (line) => `(globalThis.agonReached ??= new Set()).has(${line}) || (globalThis.agonReached.add(${line}), globalThis.process.getBuiltinModule('node:fs').writeFileSync('${REACH_PREFIX}${line}', ''));`,
  },
  build: async (tree, rule, _runner, replaced) => built(await bundle(tree, RULE_ENTRY, ruleSource(rule), replaced)),
  buildTarget: async (tree, rule) => built(await bundle(tree, targetEntry(rule), null)),
  prepare: (runner, program) => {
    const script = writeBundle(runner, program[PROGRAM_FILE]!);
    return (parameters) => execute(runner, script, parameters);
  },
};
