import { scanStatements } from '@kernlang/agon-support-worktree';

import type { Encoded, InputSpec } from './inputs.js';
import type { Rule } from './rules.js';

export type CsharpRule = Pick<Rule, 'setup' | 'check' | 'teardown' | 'steps' | 'imports' | 'declarations'>;

const KEYWORDS = new Set(`abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while`.split(' '));

/** Keywords can be names when they start with an @. */
const nameOf = (field: string): string => KEYWORDS.has(field) ? `@${field}` : field;

const recordName = (path: string): string => `Record${path}`;

export function csharpType(spec: InputSpec, path: string): string {
  switch (spec.type) {
    case 'none': case 'result': return 'object';
    case 'boolean': return 'bool';
    case 'integer': {
      const [lowest, highest] = [BigInt(spec.min), BigInt(spec.max)];
      if (lowest >= -(2n ** 63n) && highest < 2n ** 63n) return 'long';
      return lowest >= 0n && highest < 2n ** 64n ? 'ulong' : 'global::System.Numerics.BigInteger';
    }
    case 'float': return 'double';
    case 'text': return 'string';
    case 'bytes': return 'byte[]';
    case 'choice': return choiceType(spec.values);
    case 'list': return `global::System.Collections.Generic.List<${csharpType(spec.of, path)}>`;
    case 'optional': {
      const type = csharpType(spec.of, path);
      return /^(?:bool|long|ulong|double|global::System\.Numerics\.BigInteger)$/.test(type) ? `${type}?` : type;
    }
    case 'record': return recordName(path);
  }
}

function choiceType(values: readonly Encoded[]): string {
  const types = new Set(values.map((value) => typeof value === 'string' ? 'string' : typeof value === 'boolean' ? 'bool' : typeof value === 'number' ? 'long'
    : typeof value === 'object' && value !== null && '$float' in value ? 'double' : 'object'));
  if (types.size === 2 && types.has('long') && types.has('double')) return 'double';
  return types.size === 1 ? [...types][0]! : 'object';
}

export function recordsOf(spec: InputSpec, path: string): string[] {
  if (spec.type === 'list' || spec.type === 'optional') return recordsOf(spec.of, path);
  if (spec.type !== 'record') return [];
  const fields = Object.entries(spec.fields);
  return [`public sealed record ${recordName(path)}(${fields.map(([name, of], index) => `${csharpType(of, `${path}_${index}`)} ${nameOf(name)}`).join(', ')});`,
    ...fields.flatMap(([, of], index) => recordsOf(of, `${path}_${index}`))];
}

/** C# code that turns the decoded JSON in `raw` into the type of the input. */
function decoded(spec: InputSpec, raw: string, path: string): string {
  switch (spec.type) {
    case 'none': return 'null';
    case 'result': return `global::AgonDriver.Result(${raw})`;
    case 'list': {
      const entry = `entry${raw.replace(/\W/g, '_')}`;
      return `global::AgonDriver.Entries(${raw}).Select(${entry} => ${decoded(spec.of, entry, path)}).ToList()`;
    }
    case 'optional': return `(${raw}.ValueKind == global::System.Text.Json.JsonValueKind.Null ? null : (${csharpType(spec, path)})${decoded(spec.of, raw, path)})`;
    case 'record': return `new ${recordName(path)}(${Object.entries(spec.fields).map(([name, of], index) => decoded(of, `${raw}.GetProperty(${csharpText(name)})`, `${path}_${index}`)).join(', ')})`;
    default: {
      const type = csharpType(spec, path);
      return type === 'object' ? `global::AgonDriver.Any(${raw})` : `(${type})global::AgonDriver.${{ bool: 'Bool', long: 'Long', ulong: 'Ulong', double: 'Double', string: 'Text', 'byte[]': 'Bytes' }[type] ?? 'Big'}(${raw})`;
    }
  }
}

/** Engines sometimes give the state type a name of their own. With one candidate it is clear what they meant. */
export function withState(declarations = ''): string {
  if (/\b(?:class|struct|record)\s+BreakState\b/.test(declarations)) return declarations;
  const candidates = [...declarations.matchAll(/^\s*(?:(?:public|internal|private|sealed)\s+)*class\s+(\w*State)\b/gm)];
  const own = candidates.length === 1 ? declarations.replace(candidates[0]![0], candidates[0]![0].replace(/\bsealed\s+/, '')) : declarations;
  return `${own}\n\nclass BreakState${candidates.length === 1 ? ` : ${candidates[0]![1]!}` : ''} { }`;
}

const codeOf = (text: string): string => scanStatements(text, 'rule.cs')!.code.join('\n');

const STARTS_BODY = /^\s*(?:\{|(?:if|for|foreach|while|do|switch|try|lock|using|var)\b)/;

/** True for statements. A `return` inside of a text, a comment or a lambda does not make an expression one of them. */
function isBody(when: string): boolean {
  let code = codeOf(when);
  if (STARTS_BODY.test(code)) return true;
  for (let before = ''; before !== code;) { before = code; code = code.replace(/\([^()[\]{}]*\)|\[[^()[\]{}]*\]|\{[^()[\]{}]*\}/g, ''); }
  return /\breturn\b/.test(code);
}

/** An expression, or a body that returns. */
export const csharpCondition = (when: string): string => !when.trim() ? 'return true;' : isBody(when) ? when : `return (${when.trim().replace(/;$/, '')}\n);`;

export const csharpText = (text: string): string =>
  `"${[...text].map((character) => character === '"' || character === '\\' ? `\\${character}` : character >= ' ' && character <= '~' ? character : `\\U${character.codePointAt(0)!.toString(16).padStart(8, '0')}`).join('')}"`;

const USUAL = ['System', 'System.Collections.Generic', 'System.IO', 'System.Linq', 'System.Threading', 'System.Threading.Tasks'];
const USING = /^[ \t]*(?:global\s+)?using\s+((?:static\s+)?[\w.:]+|\w+\s*=\s*[^;]+);/gm;
const NAMESPACE = /^\s*namespace\s+([\w.]+)/m;

const linesOf = (names: readonly string[]): string => [...new Set(names)].map((name) => `using ${name};`).join('\n');
const usingsIn = (source: string): string[] => [...source.matchAll(USING)].map(([, name]) => name!);

/** The tested file and the rule mean the same with a short name, so its own list counts too. */
export function usingLines(imports: readonly string[], source: string): string {
  return linesOf([...USUAL, ...usingsIn(source.split(NAMESPACE)[0]!), ...imports.map((entry) => entry.replace(/^(?:global\s+)?using\s+|\s*;$/g, ''))]);
}

/** The start of the namespace of a file. Short names in the lists inside of it mean something else outside. */
export const namespaceStart = (source: string): string => {
  const name = namespaceOf(source);
  return name === undefined ? '' : `namespace ${name}\n{\n${linesOf(usingsIn(source.slice(NAMESPACE.exec(source)!.index)))}`;
};

export const namespaceOf = (source: string): string | undefined => NAMESPACE.exec(source)?.[1];

/** The project can have types with the usual short names, so the code around the rule uses none. */
const TASK = 'global::System.Threading.Tasks.Task';

/** A word in a text or a comment does not wait, one in a hole of an interpolated text does. */
const waitsIn = (body: string): boolean => /\bawait\b/.test(codeOf(body)) || /\$@?"[^\n]*\{[^\n]*\bawait\b/.test(body);

/** Only a body that waits is async, because an async one cannot use spans and references. */
export const method = (returns: string, name: string, parameters: string, body: string): string => {
  const waits = waitsIn(body);
  const type = !waits ? returns : returns === 'void' ? TASK : `${TASK}<${returns}>`;
  return `static ${waits ? 'async ' : ''}${type} ${name}(${parameters})\n{\n${body}\n}`;
};
export const call = (name: string, values: string, body: string): string => `${waitsIn(body) ? 'await ' : ''}${name}(${values})`;

/** Part of the namespace of the tested file, so the rule reaches its internal types by their short names. */
export function csharpRuleFile(rule: CsharpRule, source: string): string {
  const inputs = rule.steps.map(({ input = { type: 'none' } }) => input as InputSpec);
  const namespace = namespaceOf(source);
  const whens = rule.steps.map(({ when }) => csharpCondition(when));
  const choose = (line: (index: number) => string): string => rule.steps.map((_, index) => `            case ${index}: ${line(index)}`).join('\n');
  return `${usingLines(rule.imports ?? [], source)}
using static AgonDriver;

${namespaceStart(source)}
internal sealed class AgonRule : global::AgonDriver.IRule
{
${withState(rule.declarations)}

${inputs.flatMap((input, index) => recordsOf(input, String(index))).join('\n')}

${method('void', 'AgonSetup', 'BreakState state, string tmp', rule.setup)}
${method('void', 'AgonCheck', 'BreakState state, string tmp', rule.check)}
${method('void', 'AgonTeardown', 'BreakState state, string tmp', rule.teardown)}
${rule.steps.map(({ run }, index) => {
    const parameters = `BreakState state, ${csharpType(inputs[index]!, String(index))} value, string tmp`;
    return `${method('bool', `AgonWhen${index}`, parameters, whens[index]!)}\n${method('void', `AgonRun${index}`, parameters, run)}`;
  }).join('\n')}

    BreakState agonState;
    string[] global::AgonDriver.IRule.Steps => new string[] { ${rule.steps.map(({ name }) => csharpText(name)).join(', ')} };
    async ${TASK} global::AgonDriver.IRule.Setup(string tmp) { agonState = new BreakState(); ${call('AgonSetup', 'agonState, tmp', rule.setup)}; }
    async ${TASK} global::AgonDriver.IRule.Check(string tmp) { ${call('AgonCheck', 'agonState, tmp', rule.check)}; }
    async ${TASK} global::AgonDriver.IRule.Teardown(string tmp) { ${call('AgonTeardown', 'agonState, tmp', rule.teardown)}; }
    async ${TASK}<bool> global::AgonDriver.IRule.When(int step, global::System.Text.Json.JsonElement raw, string tmp)
    {
        switch (step)
        {
${choose((index) => `return ${call(`AgonWhen${index}`, `agonState, ${decoded(inputs[index]!, 'raw', String(index))}, tmp`, whens[index]!)};`)}
            default: return false;
        }
    }
    async ${TASK} global::AgonDriver.IRule.Run(int step, global::System.Text.Json.JsonElement raw, string tmp)
    {
        switch (step)
        {
${choose((index) => `${call(`AgonRun${index}`, `agonState, ${decoded(inputs[index]!, 'raw', String(index))}, tmp`, rule.steps[index]!.run)}; break;`)}
        }
    }
}
${namespace ? '}\n' : ''}
static class AgonMain { static void Main() => AgonDriver.Serve(new ${namespace ? `${namespace}.` : ''}AgonRule()); }
`;
}

/** The same value as C# code, for a kept test. */
export function csharpValue(spec: InputSpec, value: Encoded, path: string): string {
  const tagged = (typeof value === 'object' && value !== null ? value : {}) as Readonly<Record<string, Encoded>>;
  const type = csharpType(spec, path);
  if (spec.type === 'none' || value === null) return 'null';
  if (spec.type === 'optional') return csharpValue(spec.of, value, path);
  if (spec.type === 'result') {
    const [step, index] = tagged.$result as readonly [string, number];
    return `agonKept[${csharpText(step)}][${index} % agonKept[${csharpText(step)}].Count]`;
  }
  if (spec.type === 'list') return `new ${type} { ${(value as readonly Encoded[]).map((entry) => csharpValue(spec.of, entry, path)).join(', ')} }`;
  if (spec.type === 'record') return `new ${type}(${Object.entries(spec.fields).map(([name, of], index) => csharpValue(of, tagged[name]!, `${path}_${index}`)).join(', ')})`;
  if (type === 'object') return anyValue(value);
  if (type === 'double') return doubleText('$float' in tagged ? String(tagged.$float) : String(value));
  if ('$bytes' in tagged) return `global::System.Convert.FromBase64String(${csharpText(String(tagged.$bytes))})`;
  if (type === 'string') return csharpText(String(value));
  if (type === 'bool') return String(value);
  const whole = '$int' in tagged ? String(tagged.$int) : String(value);
  return type === 'long' ? `${whole}L` : type === 'ulong' ? `${whole}UL` : `global::System.Numerics.BigInteger.Parse("${whole}")`;
}

const doubleText = (text: string): string => text === 'NaN' ? 'double.NaN' : text.endsWith('Infinity') ? `double.${text.startsWith('-') ? 'Negative' : 'Positive'}Infinity` : `${text}d`;

function anyValue(value: Encoded): string {
  if (value === null || typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return `${value}L`;
  if (typeof value === 'string') return csharpText(value);
  if (Array.isArray(value)) return `new global::System.Collections.Generic.List<object> { ${value.map(anyValue).join(', ')} }`;
  const fields = Object.entries(value);
  if (fields.length === 1 && fields[0]![0] === '$float') return doubleText(String(fields[0]![1]));
  return `new global::System.Collections.Generic.Dictionary<string, object> { ${fields.map(([name, entry]) => `[${csharpText(name)}] = ${anyValue(entry)}`).join(', ')} }`;
}
