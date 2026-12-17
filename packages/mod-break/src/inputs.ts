import fc from 'fast-check';
import type { Arbitrary } from 'fast-check';

/** The only values a rule for a driver language can ask for. Engines describe them as data, so no generator code of theirs runs. */
export type InputSpec =
  | { readonly type: 'none' | 'boolean' }
  /** Whole numbers as text, because JSON numbers lose digits. */
  | { readonly type: 'integer'; readonly min: string; readonly max: string }
  | { readonly type: 'float'; readonly min: number; readonly max: number; readonly special: boolean }
  | { readonly type: 'text'; readonly kind: TextKind; readonly alphabet: string; readonly max: number }
  | { readonly type: 'bytes'; readonly max: number }
  | { readonly type: 'choice'; readonly values: readonly Encoded[] }
  | { readonly type: 'list'; readonly of: InputSpec; readonly min: number; readonly max: number }
  | { readonly type: 'record'; readonly fields: Readonly<Record<string, InputSpec>> }
  | { readonly type: 'optional'; readonly of: InputSpec }
  | { readonly type: 'result'; readonly of: string };

/**
 * A value on its way to a driver. JSON has no bytes, big numbers, NaN or difference between 1 and 1.0, so those are
 * objects with one key that starts with `$`: `$int`, `$float` and `$bytes` (base64) with a text, `$result` with a step name and a number.
 */
export type Encoded = null | boolean | number | string | readonly Encoded[] | { readonly [key: string]: Encoded };

const TEXT_KINDS = ['ascii', 'unicode', 'whitespace', 'letters', 'digits'] as const;
type TextKind = (typeof TEXT_KINDS)[number];

const MAX_DEPTH = 5;
const LIMITS = { text: 1000, bytes: 1000, list: 100, choice: 100, fields: 20 } as const;
/** Values and characters that one input may need at most, because they are made outside of the sandbox. */
const MAX_TOTAL = 50_000;
const DEFAULT_SIZE = 12;
const DEFAULT_INTEGER = { min: '-1000', max: '1000' } as const;
const FIELD_NAME = /^[A-Za-z_]\w*$/;
const REFERENCED_RESULTS = 30;

export const INPUT_INSTRUCTIONS = `"input" describes the random value of a step as data, with these types and no others:
  {"type":"integer","min":-5,"max":5} (write numbers beyond 2^53 as text), {"type":"boolean"}, {"type":"float","min":0,"max":1} or {"type":"float","special":true} (any float, also NaN, infinities and -0),
  {"type":"text","kind":"ascii|unicode|whitespace|letters|digits","max":20} or {"type":"text","alphabet":"ab,= ","max":20} (only these characters), {"type":"bytes","max":20}, {"type":"choice","values":["a",1,null]},
  {"type":"list","of":{...},"max":5}, {"type":"record","fields":{"name":{...}}}, {"type":"optional","of":{...}} (the value or nothing),
  {"type":"result","of":"step name"} (what an earlier run of that step returned; the step is left out while there is none).
  Leave "input" out for a step without a value. A choice of realistic texts finds more than fully random text when the code expects a format.`;

type Fields = Readonly<Record<string, unknown>>;
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

function size(fields: Fields, key: 'min' | 'max', fallback: number, highest: number): number {
  const value = fields[key] ?? fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > highest) throw new Error(`"${key}" of ${String(fields.type)} must be a whole number from 0 to ${highest}`);
  return value as number;
}

function wholeNumber(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (Number.isSafeInteger(value) || (typeof value === 'string' && /^-?\d{1,400}$/.test(value))) return BigInt(value as string | number).toString();
  throw new Error(`${JSON.stringify(value)} is not a whole number. Numbers beyond 2^53 must be written as text`);
}

const bound = (value: unknown, fallback: number): number => {
  if (value === undefined) return fallback;
  if (typeof value !== 'number') throw new Error('the limits of a float must be numbers');
  return value;
};

function encodeConstant(value: unknown, depth = 0): Encoded {
  if (depth > MAX_DEPTH) throw new Error('a choice is nested too deeply');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : floatValue(value);
  if (Array.isArray(value)) return value.map((entry) => encodeConstant(entry, depth + 1));
  return Object.fromEntries(Object.entries(value as Fields).map(([name, entry]) => [fieldName(name), encodeConstant(entry, depth + 1)]));
}

function fieldName(name: string): string {
  if (!FIELD_NAME.test(name) || name === '__proto__') throw new Error(`${JSON.stringify(name)} cannot be the name of a field`);
  return name;
}

function largestSize(spec: InputSpec): number {
  switch (spec.type) {
    case 'integer': return Math.max(spec.min.length, spec.max.length);
    case 'text': case 'bytes': return 1 + spec.max;
    case 'choice': return Math.max(...spec.values.map((value) => JSON.stringify(value).length));
    case 'list': return 1 + spec.max * largestSize(spec.of);
    case 'optional': return 1 + largestSize(spec.of);
    case 'record': return Object.values(spec.fields).reduce((total, of) => total + largestSize(of), 1);
    default: return 1;
  }
}

/** Throws when the description asks for something that the fixed set does not have, or for too much. */
export function parseInput(value: unknown, stepNames: ReadonlySet<string>): InputSpec {
  const spec = parseNested(value, stepNames, 0);
  if (largestSize(spec) > MAX_TOTAL) throw new Error(`an input may need at most ${MAX_TOTAL} values and characters in all, so use shorter lists and texts`);
  return spec;
}

function parseNested(value: unknown, stepNames: ReadonlySet<string>, depth: number): InputSpec {
  if (value === undefined || value === null) return { type: 'none' };
  if (!isFields(value)) throw new Error('an input is not an object');
  if (depth > MAX_DEPTH) throw new Error('an input is nested too deeply');
  const inner = (of: unknown): InputSpec => {
    if (of === undefined) throw new Error(`"of" is missing in ${String(value.type)}`);
    return parseNested(of, stepNames, depth + 1);
  };
  const { type } = value;
  if (type === 'none' || type === 'boolean') return { type };
  if (type === 'integer') {
    const range = { min: wholeNumber(value.min, value.max === undefined ? DEFAULT_INTEGER.min : '0'), max: wholeNumber(value.max, DEFAULT_INTEGER.max) };
    if (BigInt(range.min) > BigInt(range.max)) throw new Error('"min" of an integer is greater than "max"');
    return { type, ...range };
  }
  if (type === 'float') {
    const range = { min: bound(value.min, -Number.MAX_VALUE), max: bound(value.max, Number.MAX_VALUE) };
    if (range.min > range.max) throw new Error('"min" of a float is greater than "max"');
    return { type, ...range, special: value.special === true };
  }
  if (type === 'text') {
    const kind = TEXT_KINDS.find((known) => known === (value.kind ?? 'ascii'));
    const alphabet = value.alphabet ?? '';
    if (!kind || typeof alphabet !== 'string' || alphabet.length > LIMITS.text) throw new Error(`there is no text of the kind ${JSON.stringify(value.kind)}`);
    return { type, kind, alphabet, max: size(value, 'max', DEFAULT_SIZE, LIMITS.text) };
  }
  if (type === 'bytes') return { type, max: size(value, 'max', DEFAULT_SIZE, LIMITS.bytes) };
  if (type === 'choice') {
    if (!Array.isArray(value.values) || value.values.length === 0 || value.values.length > LIMITS.choice) throw new Error(`"values" of a choice must have 1 to ${LIMITS.choice} entries`);
    return { type, values: value.values.map((entry) => encodeConstant(entry)) };
  }
  if (type === 'list') {
    const range = { min: size(value, 'min', 0, LIMITS.list), max: size(value, 'max', DEFAULT_SIZE, LIMITS.list) };
    if (range.min > range.max) throw new Error('"min" of a list is greater than "max"');
    return { type, of: inner(value.of), ...range };
  }
  if (type === 'optional') return { type, of: inner(value.of) };
  if (type === 'record') {
    if (!isFields(value.fields) || Object.keys(value.fields).length > LIMITS.fields) throw new Error(`"fields" of a record must be an object with at most ${LIMITS.fields} entries`);
    return { type, fields: Object.fromEntries(Object.entries(value.fields).map(([name, of]) => [fieldName(name), inner(of)])) };
  }
  if (type === 'result') {
    if (typeof value.of !== 'string' || !stepNames.has(value.of)) throw new Error(`"of" of a result must name a step, not ${JSON.stringify(value.of)}`);
    return { type, of: value.of };
  }
  throw new Error(`there is no input of the type ${JSON.stringify(type)}`);
}

const floatValue = (value: number): Encoded => ({ $float: Object.is(value, -0) ? '-0.0' : Number.isInteger(value) && Math.abs(value) < 1e21 ? `${value}.0` : String(value) });

const range = (from: string, to: string): string[] =>
  Array.from({ length: to.codePointAt(0)! - from.codePointAt(0)! + 1 }, (_, index) => String.fromCodePoint(from.codePointAt(0)! + index));

const CHARACTERS: Readonly<Record<TextKind, () => Arbitrary<string>>> = {
  ascii: () => fc.string({ unit: 'grapheme-ascii', minLength: 1, maxLength: 1 }),
  unicode: () => fc.oneof(fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }), fc.string({ unit: 'binary', minLength: 1, maxLength: 1 })),
  whitespace: () => fc.constantFrom(' ', '\t', '\n', '\r', ' ', ' ', ' '),
  letters: () => fc.constantFrom(...range('a', 'z'), ...range('A', 'Z')),
  digits: () => fc.constantFrom(...range('0', '9')),
};

export function arbitraryOf(spec: InputSpec): Arbitrary<Encoded> {
  switch (spec.type) {
    case 'none': return fc.constant(null);
    case 'boolean': return fc.boolean();
    case 'integer': return fc.bigInt({ min: BigInt(spec.min), max: BigInt(spec.max) })
      .map((value) => Number.isSafeInteger(Number(value)) ? Number(value) : { $int: value.toString() });
    case 'float': return fc.double({ min: spec.special ? -Infinity : spec.min, max: spec.special ? Infinity : spec.max, noNaN: !spec.special }).map(floatValue);
    case 'text': return fc.string({ unit: spec.alphabet ? fc.constantFrom(...spec.alphabet) : CHARACTERS[spec.kind](), maxLength: spec.max });
    case 'bytes': return fc.uint8Array({ maxLength: spec.max }).map((bytes) => ({ $bytes: Buffer.from(bytes).toString('base64') }));
    case 'choice': return fc.constantFrom(...spec.values);
    case 'list': return fc.array(arbitraryOf(spec.of), { minLength: spec.min, maxLength: spec.max });
    case 'optional': return fc.option(arbitraryOf(spec.of), { nil: null });
    case 'record': return fc.record(Object.fromEntries(Object.entries(spec.fields).map(([name, of]) => [name, arbitraryOf(of)])));
    case 'result': return fc.nat({ max: REFERENCED_RESULTS - 1 }).map((index) => ({ $result: [spec.of, index] }));
  }
}

/** The steps whose earlier results a value stands for. */
export function resultStepsIn(value: Encoded): string[] {
  if (value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) return [...new Set(value.flatMap(resultStepsIn))];
  const { $result: result } = value as Readonly<Record<string, Encoded>>;
  return Array.isArray(result) ? [String(result[0])] : [...new Set(Object.values(value).flatMap(resultStepsIn))];
}

const TAGS: Readonly<Record<string, (content: Encoded) => string>> = {
  $int: String, $float: String,
  $bytes: (content) => `bytes ${Buffer.from(String(content), 'base64').toString('hex') || '(empty)'}`,
  $result: (content) => `result ${Number((content as readonly Encoded[])[1]) + 1} of ${String((content as readonly Encoded[])[0])}`,
};

/** For people, in no particular programming language. */
export function showValue(value: Encoded): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(showValue).join(', ')}]`;
  const entries = Object.entries(value);
  const tag = entries.length === 1 && Object.hasOwn(TAGS, entries[0]![0]) ? TAGS[entries[0]![0]] : undefined;
  return tag ? tag(entries[0]![1]) : `{${entries.map(([name, entry]) => `${name}: ${showValue(entry)}`).join(', ')}}`;
}
