import type { Encoded, InputSpec } from './inputs.js';
import type { Rule } from './rules.js';

export type RustRule = Pick<Rule, 'setup' | 'check' | 'teardown' | 'steps' | 'imports' | 'declarations'>;

/** From narrow to wide, as `[type, lowest, highest]`. */
const INTEGERS: ReadonlyArray<readonly [string, bigint, bigint]> = [
  ['i64', -(2n ** 63n), 2n ** 63n - 1n], ['u64', 0n, 2n ** 64n - 1n], ['i128', -(2n ** 127n), 2n ** 127n - 1n], ['u128', 0n, 2n ** 128n - 1n],
];

const recordName = (path: string): string => `Record${path}`;

/** Rust has one type per value, so every input gets the closest one. `path` keeps the names of records apart. */
export function rustType(spec: InputSpec, path: string): string {
  switch (spec.type) {
    case 'none': return '()';
    case 'result': return 'std::rc::Rc<dyn std::any::Any>';
    case 'boolean': return 'bool';
    case 'integer': {
      const type = INTEGERS.find(([, lowest, highest]) => BigInt(spec.min) >= lowest && BigInt(spec.max) <= highest)?.[0];
      if (!type) throw new Error('Rust has no integer type for numbers beyond 128 bits');
      return type;
    }
    case 'float': return 'f64';
    case 'text': return 'std::string::String';
    case 'bytes': return 'std::vec::Vec<u8>';
    case 'choice': return choiceType(spec.values);
    case 'list': return `std::vec::Vec<${rustType(spec.of, path)}>`;
    case 'optional': return `std::option::Option<${rustType(spec.of, path)}>`;
    case 'record': return recordName(path);
  }
}

function choiceType(values: readonly Encoded[]): string {
  const types = new Set(values.map((value) => typeof value === 'string' ? 'std::string::String' : typeof value === 'boolean' ? 'bool' : typeof value === 'number' ? 'i64'
    : typeof value === 'object' && value !== null && '$float' in value ? 'f64' : 'AnyValue'));
  if (types.size === 2 && types.has('i64') && types.has('f64')) return 'f64';
  return types.size === 1 ? [...types][0]! : 'AnyValue';
}

/** A kept result can be of any type, so nothing says that two of them are equal. */
const hasResult = (spec: InputSpec): boolean => spec.type === 'list' || spec.type === 'optional' ? hasResult(spec.of)
  : spec.type === 'record' ? Object.values(spec.fields).some(hasResult) : spec.type === 'result';

/** The structs for the records of one input, with public fields so that helper functions can use them. */
export function recordsOf(spec: InputSpec, path: string): string[] {
  if (spec.type === 'list' || spec.type === 'optional') return recordsOf(spec.of, path);
  if (spec.type !== 'record') return [];
  const fields = Object.entries(spec.fields);
  return [`#[derive(Clone, Debug${hasResult(spec) ? '' : ', PartialEq'})]\nstruct ${recordName(path)} {\n${fields.map(([name, of], index) => `    pub ${name}: ${rustType(of, `${path}_${index}`)},`).join('\n')}\n}`,
    ...fields.flatMap(([, of], index) => recordsOf(of, `${path}_${index}`))];
}

/** Only then the name is taken from the project, which could have a type with the same one. */
export const usesAnyValue = (spec: InputSpec): boolean => spec.type === 'list' || spec.type === 'optional' ? usesAnyValue(spec.of)
  : spec.type === 'record' ? Object.values(spec.fields).some(usesAnyValue) : spec.type === 'choice' && choiceType(spec.values) === 'AnyValue';

/** Rust code that turns the decoded JSON in `raw` into the type of the input. */
function decoded(spec: InputSpec, raw: string, path: string): string {
  switch (spec.type) {
    case 'none': return '()';
    case 'result': return `${raw}.result()`;
    case 'boolean': return `${raw}.boolean()`;
    case 'integer': return `${raw}.int::<${rustType(spec, path)}>()`;
    case 'float': return `${raw}.float()`;
    case 'text': return `${raw}.text()`;
    case 'bytes': return `${raw}.bytes()`;
    case 'choice': return `${raw}.${{ 'std::string::String': 'text()', bool: 'boolean()', i64: 'int::<i64>()', f64: 'float()' }[choiceType(spec.values)] ?? 'any()'}`;
    case 'list': return `${raw}.list().iter().map(|raw| ${decoded(spec.of, 'raw', path)}).collect::<std::vec::Vec<_>>()`;
    case 'optional': return `(if *${raw} == crate::agon_driver::Json::Null { None } else { Some(${decoded(spec.of, raw, path)}) })`;
    case 'record': return `${recordName(path)} { ${Object.entries(spec.fields).map(([name, of], index) => `${name}: ${decoded(of, `${raw}.field(${JSON.stringify(name)})`, `${path}_${index}`)}`).join(', ')} }`;
  }
}

/** Engines sometimes give the state type a name of their own. With one candidate it is clear what they meant. */
export function withState(declarations = ''): string {
  if (/\b(?:struct|enum|type)\s+BreakState\b/.test(declarations)) return declarations;
  const candidates = [...declarations.matchAll(/^\s*(?:pub\s+)?struct\s+(\w*State)\b/gm)];
  return `${declarations}\n\n${candidates.length === 1 ? `type BreakState = ${candidates[0]![1]!};` : 'struct BreakState;'}`;
}

/** Without a setup, the state has nothing to fill. */
export const setupBody = (setup: string): string => setup.trim() || 'BreakState';

const ESCAPES: Readonly<Record<string, string>> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/** Text literals of Rust have other escapes than JSON. */
export const rustText = (text: string): string => `"${[...text].map((character) => ESCAPES[character] ?? (character >= ' ' && character <= '~' ? character : `\\u{${character.codePointAt(0)!.toString(16)}}`)).join('')}"`;

export const useLines = (imports: readonly string[]): string => [...new Set(imports.map((entry) => entry.replace(/^use\s+|;$/g, '')))].map((entry) => `use ${entry};`).join('\n');

/** A child of the tested module, because only that sees its private items. `noStd` crates have no `String` or `Vec` by themselves. */
export function rustRuleFile(rule: RustRule, imports: readonly string[], noStd: boolean): string {
  const inputs = rule.steps.map(({ input = { type: 'none' } }) => input as InputSpec);
  const arms = (line: (index: number) => string): string => [...rule.steps.map((_, index) => `            ${index} => ${line(index)},`), '            _ => unreachable!(),'].join('\n');
  return `extern crate std;

#[allow(unused_imports)]
use super::*;
use crate::agon_driver::{block_on, fail, keep${inputs.some(usesAnyValue) ? ', AnyValue' : ''}};
${useLines([...noStd ? ['crate::agon_driver::names::*'] : [], ...imports])}

${withState(rule.declarations)}

${inputs.flatMap((input, index) => recordsOf(input, String(index))).join('\n\n')}

fn agon_setup(tmp: &std::path::Path) -> BreakState {
${setupBody(rule.setup)}
}

fn agon_check(state: &mut BreakState, tmp: &std::path::Path) {
${rule.check}
;}

fn agon_teardown(state: &mut BreakState, tmp: &std::path::Path) {
${rule.teardown}
;}

${rule.steps.map(({ when, run }, index) => `fn agon_when${index}(state: &mut BreakState, value: ${rustType(inputs[index]!, String(index))}, tmp: &std::path::Path) -> bool {
${when.trim() || 'true'}
}

fn agon_run${index}(state: &mut BreakState, value: ${rustType(inputs[index]!, String(index))}, tmp: &std::path::Path) {
${run}
;}
`).join('\n')}
fn agon_state(state: &mut dyn std::any::Any) -> &mut BreakState {
    state.downcast_mut::<BreakState>().unwrap()
}

impl crate::agon_driver::Rule for crate::agon_driver::Tested {
    const STEPS: &'static [&'static str] = &[${rule.steps.map(({ name }) => rustText(name)).join(', ')}];
    fn setup(tmp: &std::path::Path) -> std::boxed::Box<dyn std::any::Any> {
        std::boxed::Box::new(agon_setup(tmp))
    }
    fn when(step: usize, raw: &crate::agon_driver::Json, state: &mut dyn std::any::Any, tmp: &std::path::Path) -> bool {
        match step {
${arms((index) => `agon_when${index}(agon_state(state), ${decoded(inputs[index]!, 'raw', String(index))}, tmp)`)}
        }
    }
    fn run(step: usize, raw: &crate::agon_driver::Json, state: &mut dyn std::any::Any, tmp: &std::path::Path) {
        match step {
${arms((index) => `agon_run${index}(agon_state(state), ${decoded(inputs[index]!, 'raw', String(index))}, tmp)`)}
        }
    }
    fn check(state: &mut dyn std::any::Any, tmp: &std::path::Path) {
        agon_check(agon_state(state), tmp)
    }
    fn teardown(state: &mut dyn std::any::Any, tmp: &std::path::Path) {
        agon_teardown(agon_state(state), tmp)
    }
}
`;
}

/** Imports that the compiler itself suggests for the rule. Null when it has no new one. */
export function suggestedImports(imports: readonly string[], errors: string): string[] | null {
  const suggested = errors.split(/^(?=error)/m).filter((error) => /-->\s+\S*agon_rule\.rs:/.test(error))
    .flatMap((error) => /^\s*\d*\s*\+\s*use ([\w:]+);/m.exec(error)?.[1] ?? []);
  const wider = [...new Set([...imports, ...suggested])];
  return wider.length === new Set(imports).size ? null : wider;
}

const FLOATS: Readonly<Record<string, string>> = { NaN: 'f64::NAN', Infinity: 'f64::INFINITY', '-Infinity': 'f64::NEG_INFINITY' };

/** The same value as Rust code, for a kept test. */
export function rustValue(spec: InputSpec, value: Encoded, path: string): string {
  const tagged = (typeof value === 'object' && value !== null ? value : {}) as Readonly<Record<string, Encoded>>;
  const float = (): string => '$float' in tagged ? FLOATS[String(tagged.$float)] ?? `${String(tagged.$float)}f64` : `${String(value)}f64`;
  switch (spec.type) {
    case 'none': return '()';
    case 'boolean': return String(value);
    case 'integer': return `${'$int' in tagged ? String(tagged.$int) : String(value)}${rustType(spec, path)}`;
    case 'float': return float();
    case 'text': return `std::string::String::from(${rustText(String(value))})`;
    case 'bytes': return `std::vec![${[...Buffer.from(String(tagged.$bytes), 'base64')].map((byte) => `${byte}u8`).join(', ')}]`;
    case 'list': return `std::vec![${(value as readonly Encoded[]).map((entry) => rustValue(spec.of, entry, path)).join(', ')}]`;
    case 'optional': return value === null ? 'None' : `Some(${rustValue(spec.of, value, path)})`;
    case 'record': return `${recordName(path)} { ${Object.entries(spec.fields).map(([name, of], index) => `${name}: ${rustValue(of, tagged[name]!, `${path}_${index}`)}`).join(', ')} }`;
    case 'result': {
      const [step, index] = tagged.$result as readonly [string, number];
      return `agon_earlier(${rustText(step)}, ${index})`;
    }
    case 'choice': {
      const type = choiceType(spec.values);
      if (type === 'AnyValue') return anyValue(value);
      return type === 'f64' ? float() : type === 'i64' ? `${String(value)}i64` : type === 'bool' ? String(value) : `std::string::String::from(${rustText(String(value))})`;
    }
  }
}

function anyValue(value: Encoded): string {
  if (value === null) return 'AnyValue::Null';
  if (typeof value === 'boolean') return `AnyValue::Bool(${value})`;
  if (typeof value === 'number') return `AnyValue::Int(${value})`;
  if (typeof value === 'string') return `AnyValue::Text(std::string::String::from(${rustText(value)}))`;
  if (Array.isArray(value)) return `AnyValue::List(std::vec![${value.map(anyValue).join(', ')}])`;
  const fields = Object.entries(value);
  if (fields.length === 1 && fields[0]![0] === '$float') return `AnyValue::Float(${FLOATS[String(fields[0]![1])] ?? `${String(fields[0]![1])}f64`})`;
  return `AnyValue::Record(std::vec![${fields.map(([name, entry]) => `(std::string::String::from(${rustText(name)}), ${anyValue(entry)})`).join(', ')}])`;
}
