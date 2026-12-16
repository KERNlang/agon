import { hasReturn, outsideTexts } from './code-text.js';
import type { Encoded, InputSpec } from './inputs.js';
import type { Rule } from './rules.js';

const MAX_INT = 2n ** 63n - 1n;
const MAX_UINT = 2n ** 64n - 1n;

export type GoRule = Pick<Rule, 'setup' | 'check' | 'teardown' | 'steps' | 'imports' | 'declarations'>;

/** Go has one type per value, so every input gets the closest one. */
export function goType(spec: InputSpec): string {
  switch (spec.type) {
    case 'none': case 'result': return 'interface{}';
    case 'boolean': return 'bool';
    case 'integer': return BigInt(spec.min) >= -MAX_INT - 1n && BigInt(spec.max) <= MAX_INT ? 'int' : BigInt(spec.min) >= 0n && BigInt(spec.max) <= MAX_UINT ? 'uint64' : '*agonbig.Int';
    case 'float': return 'float64';
    case 'text': return 'string';
    case 'bytes': return '[]byte';
    case 'choice': return choiceType(spec.values);
    case 'list': return `[]${goType(spec.of)}`;
    case 'optional': return `*${goType(spec.of)}`;
    case 'record': return `struct{ ${Object.entries(spec.fields).map(([name, of]) => `${name} ${goType(of)}`).join('; ')} }`;
  }
}

function choiceType(values: readonly Encoded[]): string {
  const types = new Set(values.map((value) => typeof value === 'string' ? 'string' : typeof value === 'boolean' ? 'bool' : typeof value === 'number' ? 'int'
    : typeof value === 'object' && value !== null && '$float' in value ? 'float64' : 'interface{}'));
  if (types.size === 2 && types.has('int') && types.has('float64')) return 'float64';
  return types.size === 1 ? [...types][0]! : 'interface{}';
}

const SIMPLE: Readonly<Record<string, string>> = {
  'interface{}': 'agonAny', bool: '', string: '', int: 'agonInt', uint64: 'agonUint64', '*agonbig.Int': 'agonBig', float64: 'agonFloat', '[]byte': 'agonBytes',
};

/** Go code that turns the decoded JSON in `raw` into the type of the input. */
function decoded(spec: InputSpec, raw: string): string {
  const type = goType(spec);
  if (spec.type === 'result') return `agonResult(${raw})`;
  if (spec.type === 'list') return `func() ${type} { list := ${type}{}; for _, raw := range ${raw}.([]interface{}) { list = append(list, ${decoded(spec.of, 'raw')}) }; return list }()`;
  if (spec.type === 'optional') return `func() ${type} { if ${raw} == nil { return nil }; some := ${decoded(spec.of, raw)}; return &some }()`;
  if (spec.type === 'record') {
    return `func() ${type} { fields := ${raw}.(map[string]interface{}); _ = fields; return ${type}{ ${Object.entries(spec.fields).map(([name, of]) => `${name}: ${decoded(of, `fields[${JSON.stringify(name)}]`)}`).join(', ')} } }()`;
  }
  if (spec.type === 'choice' && type === 'float64') return `func() float64 { if number, ok := ${raw}.(agonjson.Number); ok { return float64(agonInt(number)) }; return agonFloat(${raw}) }()`;
  return SIMPLE[type] ? `${SIMPLE[type]}(${raw})` : `${raw}.(${type})`;
}

const COMMON = 'state *breakState, fail func(code string, details ...interface{}), tmp string';

export const goCondition = (code: string): string => !code.trim() ? 'return true' : hasReturn(code, '//') ? code : `return (${code.trim().replace(/;$/, '')})`;

/** Engines sometimes give the state type a name of their own. With one candidate it is clear what they meant. */
export function withState(declarations = ''): string {
  if (/\btype\s+(?:\(\s*)?breakState\b/.test(declarations)) return declarations;
  const candidates = [...declarations.matchAll(/^type\s+(\w*State)\s+struct\b/gmi)];
  return `${declarations}\n\ntype breakState ${candidates.length === 1 ? `= ${candidates[0]![1]!}` : 'struct{}'}`;
}

/** Names that the helper code adds to the package. Methods belong to their type and cannot clash. */
export function declaredNames(declarations: string): string[] {
  const names = new Set<string>();
  outsideTexts(declarations, '//', (code) => {
    for (const [, name] of code.matchAll(/^(?:func|type|var|const)\s+(\w+)/gm)) names.add(name!);
    for (const [, group] of code.matchAll(/^(?:type|var|const)\s*\(([\s\S]*?)^\)/gm)) for (const [, name] of group!.matchAll(/^\s*(\w+)\b/gm)) names.add(name!);
    return code;
  });
  return [...names].filter((name) => name !== 'init');
}

/** Helper functions are outside of the function that gets `fail`, so they call `name` instead. Fields, parameters and methods named `fail` stay. */
export const withFail = (declarations: string, name: string): string => declaredNames(declarations).includes('fail') ? declarations
  : outsideTexts(declarations, '//', (part) => part.replace(/(?<![.\w]|^func[ \t]*\([^)]*\)[ \t]*)fail\b(?!\s*:(?!=)|[ \t]+[\w*[])/gm, name));

function importLine(entry: string): string {
  const [first, second] = entry.split(' ');
  return second === undefined ? JSON.stringify(first) : `${first} ${JSON.stringify(second)}`;
}

export function goRuleFile(packageName: string, rule: GoRule, imports: readonly string[]): string {
  const typed = rule.steps.map(({ input = { type: 'none' } }) => input as InputSpec);
  return `package ${packageName}

import (
	agonjson "encoding/json"
	agonbig "math/big"
${imports.map((entry) => `\t${importLine(entry)}`).join('\n')}
)

var _ agonjson.Number
var _ agonbig.Int

${withFail(withState(rule.declarations), 'agonFail')}

func agonSetup(${COMMON}) {
${rule.setup}
}

func agonCheck(${COMMON}) {
${rule.check}
}

func agonTeardown(${COMMON}) {
${rule.teardown}
}

${rule.steps.map(({ when, run }, index) => `func agonWhen${index}(${COMMON}, value ${goType(typed[index]!)}) bool {
${goCondition(when)}
}

func agonRun${index}(${COMMON}, value ${goType(typed[index]!)}, keep func(result interface{})) {
${run}
}
`).join('\n')}
var agonSteps = []agonStep{
${rule.steps.map(({ name }, index) => `	{name: ${JSON.stringify(name)},
		when: func(raw interface{}) bool { return agonWhen${index}(agonState, agonFail, agonTmp, ${decoded(typed[index]!, 'raw')}) },
		run:  func(raw interface{}) { agonRun${index}(agonState, agonFail, agonTmp, ${decoded(typed[index]!, 'raw')}, agonKeep) }},`).join('\n')}
}
`;
}

const KNOWN_PACKAGES = ['bufio', 'bytes', 'cmp', 'container/heap', 'container/list', 'context', 'encoding/binary', 'encoding/hex', 'encoding/json', 'errors', 'fmt', 'io', 'maps', 'math', 'math/big', 'os',
  'path', 'path/filepath', 'reflect', 'regexp', 'runtime', 'slices', 'sort', 'strconv', 'strings', 'sync', 'sync/atomic', 'time', 'unicode', 'unicode/utf8'];

/** Corrects only the import list, after what the compiler says about it. Null when nothing is left to correct. */
export function correctedImports(imports: readonly string[], errors: string): string[] | null {
  const unused = new Set([...errors.matchAll(/"([^"]+)" imported (?:as \S+ )?and not used/g)].map(([, path]) => path));
  const undefinedNames = new Set([...errors.matchAll(/undefined: (\w+)$/gm)].map(([, name]) => name));
  const missing = KNOWN_PACKAGES.filter((path) => undefinedNames.has(path.slice(path.lastIndexOf('/') + 1)) && !imports.includes(path));
  const corrected = [...new Set([...imports.filter((entry) => !unused.has(entry.slice(entry.indexOf(' ') + 1))), ...missing])];
  return corrected.length === imports.length && missing.length === 0 ? null : corrected;
}

export function goValue(spec: InputSpec, value: Encoded): string {
  const type = goType(spec);
  const tagged = (typeof value === 'object' && value !== null ? value : {}) as Readonly<Record<string, Encoded>>;
  if (spec.type === 'none' || (value === null && spec.type !== 'list')) return 'nil';
  if (spec.type === 'result') {
    const [step, index] = tagged.$result as readonly [string, number];
    return `kept[${JSON.stringify(step)}][${index}%len(kept[${JSON.stringify(step)}])]`;
  }
  if (spec.type === 'list') return `${type}{${(value as readonly Encoded[]).map((entry) => goValue(spec.of, entry)).join(', ')}}`;
  if (spec.type === 'record') return `${type}{${Object.entries(spec.fields).map(([name, of]) => `${name}: ${goValue(of, tagged[name]!)}`).join(', ')}}`;
  if (spec.type === 'optional') return `func() ${type} { var some ${goType(spec.of)} = ${goValue(spec.of, value)}; return &some }()`;
  if ('$bytes' in tagged) return `[]byte(${goText(Buffer.from(String(tagged.$bytes), 'base64'))})`;
  if ('$float' in tagged) {
    const text = String(tagged.$float);
    if (text === 'NaN') return 'math.NaN()';
    if (text.endsWith('Infinity')) return `math.Inf(${text.startsWith('-') ? -1 : 1})`;
    return text === '-0.0' ? 'math.Copysign(0, -1)' : `float64(${text})`;
  }
  if ('$int' in tagged) return type === 'uint64' ? `uint64(${String(tagged.$int)})` : type === 'int' ? String(tagged.$int) : `func() *big.Int { whole, _ := new(big.Int).SetString("${String(tagged.$int)}", 10); return whole }()`;
  if (type === '*agonbig.Int') return `big.NewInt(${String(value)})`;
  if (typeof value === 'string') return goText(Buffer.from(value));
  if (Array.isArray(value)) return `[]interface{}{${(value as readonly Encoded[]).map((entry) => goValue(spec, entry)).join(', ')}}`;
  return typeof value === 'object' ? `map[string]interface{}{${Object.entries(tagged).map(([name, entry]) => `${JSON.stringify(name)}: ${goValue(spec, entry)}`).join(', ')}}` : String(value);
}

/** Plain characters stay readable, all others are written as bytes. */
function goText(bytes: Buffer): string {
  return `"${[...bytes].map((byte) => byte >= 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x5c ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`).join('')}"`;
}
