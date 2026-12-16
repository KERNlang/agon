import type { Json } from '@kernlang/agon-mod-api';

import { HIGHEST } from './project-file.js';
import type { LimitName, Limits } from './project-file.js';

type Field = { readonly type: 'string' | 'boolean'; readonly description: string };

const FIELDS = {
  target: { type: 'string', description: 'What to test: uncommitted (default), branch:NAME, commit:SHA or range:BASE...TARGET' },
  base: { type: 'string', description: 'For branch:NAME: the commit or branch to compare with' },
  since: { type: 'string', description: 'Test what is new on this branch since the last complete run, oldest first. The value, such as 24h or 7d, is used only when no tested commit is remembered' },
  again: { type: 'boolean', description: 'With --since: ignore the remembered commit and leave it as it is' },
  forget: { type: 'string', description: 'Drop this commit from the list of commits that could not be tested' },
  replay: { type: 'string', description: 'Run a saved failure again, by the id that the report shows. Asks no engine' },
  current: { type: 'boolean', description: "With --replay: run the saved rule on today's code, to see whether a fix works" },
  keep: { type: 'string', description: 'Write the test file for a confirmed BUG, by the id that the report shows. Nothing is committed' },
  rules: { type: 'string', description: `Rules per engine (default 3, at most ${HIGHEST.rules})` },
  minutes: { type: 'string', description: `Time limit of the whole run (default 10, at most ${HIGHEST.minutes})` },
  runs: { type: 'string', description: `Random runs per rule (default 200, at most ${HIGHEST.runs})` },
  memory: { type: 'string', description: `Memory limit in MB for the code under test (default 2048, at most ${HIGHEST.memoryMb})` },
  'max-diff-chars': { type: 'string', description: 'Refuse a larger diff (default 100000)' },
  seed: { type: 'string', description: 'Seed for the random values, to repeat a run' },
  engines: { type: 'string', description: 'Ask only these engines, separated by commas. A BUG needs two: one that proposes and one that judges' },
  models: { type: 'string', description: 'Models for this run only, as engine=model, separated by commas' },
  json: { type: 'boolean', description: 'Print only the report, as one JSON document' },
  label: { type: 'string', description: 'Text to add to the name of the run folder' },
} as const satisfies Record<string, Field>;

export const inputSchema = Object.freeze({
  type: 'object', additionalProperties: true,
  properties: { ...Object.fromEntries(Object.entries(FIELDS).map(([name, { type }]) => [name, { type }])), _: { type: 'array', items: { type: 'string' } } },
}) as Readonly<Record<string, Json>>;

export const cli = Object.freeze({
  positionals: ['target'], aliases: { engines: 'e' },
  descriptions: Object.fromEntries(Object.entries(FIELDS).map(([name, { description }]) => [name, description])),
});

/** Turns the text after /break into the same input as the command line. `problem` is reported by the run. */
export function parseSlashInput(text: string): Record<string, Json> {
  const input: Record<string, Json> = {};
  const words = [...text.replace(/^\/break\b/i, '').matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)].map(([word]) => word.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
  while (words.length > 0) {
    const word = words.shift()!;
    const option = /^(?:--([a-z-]+)|-(e))(?:=(.*))?$/s.exec(word);
    if (!option) {
      if (word.startsWith('-') || input.target !== undefined) return { problem: `Unexpected ${JSON.stringify(word)}` };
      input.target = word;
      continue;
    }
    const name = option[2] ? 'engines' : option[1]!;
    const field = (FIELDS as Record<string, Field>)[name];
    if (!field || !Object.hasOwn(FIELDS, name)) return { problem: `Unknown option --${name}` };
    if (field.type === 'boolean') {
      if (option[3] !== undefined && !['true', 'false'].includes(option[3])) return { problem: `--${name} takes no value` };
      input[name] = option[3] !== 'false';
      continue;
    }
    const value = option[3] ?? words.shift();
    if (value === undefined) return { problem: `--${name} needs a value` };
    input[name] = value;
  }
  return input;
}

export type Action = 'test' | 'since' | 'forget' | 'replay' | 'keep';

export interface Command {
  readonly action: Action;
  readonly target?: string;
  readonly base?: string;
  /** The window of --since, or the id for --forget, --replay and --keep. */
  readonly value: string;
  readonly again: boolean;
  readonly current: boolean;
  readonly json: boolean;
  readonly limits: Partial<Limits>;
  readonly maxDiffChars?: number;
  readonly seed?: number;
  readonly engineIds?: readonly string[];
  readonly models?: Readonly<Record<string, string>>;
  readonly label?: string;
}

function list(name: string, value: string): string[] {
  const entries = value.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) throw new Error(`--${name} is empty`);
  return entries;
}

function parseModels(value: string): Record<string, string> {
  return Object.fromEntries(list('models', value).map((entry) => {
    const separator = entry.indexOf('=');
    if (separator < 1 || separator === entry.length - 1) throw new Error(`--models needs engine=model, not ${JSON.stringify(entry)}`);
    return [entry.slice(0, separator).trim(), entry.slice(separator + 1).trim()];
  }));
}

export function readCommand(raw: Json): Command {
  const input = raw as Readonly<Record<string, Json | undefined>>;
  if (typeof input.problem === 'string') throw new Error(input.problem);
  const text = (name: keyof typeof FIELDS): string | undefined => {
    const value = input[name];
    if (value === undefined) return undefined;
    if (!String(value).trim()) throw new Error(`--${name} is empty`);
    return String(value).trim();
  };
  const number = (name: keyof typeof FIELDS, lowest: number, highest: number, whole = true): number | undefined => {
    const value = text(name);
    if (value === undefined) return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < lowest || parsed > highest || (whole && !Number.isInteger(parsed))) {
      throw new Error(`--${name} must be a${whole ? ' whole' : ''} number from ${lowest} to ${highest}`);
    }
    return parsed;
  };
  const words = Array.isArray(input._) ? input._ : [];
  const extra = words.filter((_, index) => index !== words.indexOf(input.target ?? null));
  if (extra.length > 0) throw new Error(`Only one target can be tested at a time, so ${JSON.stringify(extra[0])} is unexpected`);

  const actions = (['since', 'forget', 'replay', 'keep'] as const).filter((name) => input[name] !== undefined);
  if (actions.length > 1) throw new Error(`Use only one of ${actions.map((name) => `--${name}`).join(', ')}`);
  const action: Action = actions.length > 0 ? actions[0]! : 'test';
  const [target, base] = [text('target'), text('base')];
  if (action !== 'test' && (target || base)) throw new Error(`--${action} does not take a target or --base`);
  if (input.again === true && action !== 'since') throw new Error('--again belongs to --since');
  if (input.current === true && action !== 'replay') throw new Error('--current belongs to --replay');

  const chosen: Record<LimitName, number | undefined> = {
    rules: number('rules', 1, HIGHEST.rules), minutes: number('minutes', 1, HIGHEST.minutes, false),
    runs: number('runs', 1, HIGHEST.runs), memoryMb: number('memory', 256, HIGHEST.memoryMb),
  };
  const limits = Object.fromEntries(Object.entries(chosen).filter(([, value]) => value !== undefined)) as Partial<Limits>;
  const optional = {
    target, base, label: text('label'), seed: number('seed', 0, 2 ** 31 - 2), maxDiffChars: number('max-diff-chars', 1000, 10_000_000),
    engineIds: input.engines === undefined ? undefined : list('engines', text('engines')!),
    models: input.models === undefined ? undefined : parseModels(text('models')!),
  };
  return {
    action, value: action === 'test' ? '' : text(action)!, limits,
    again: input.again === true, current: input.current === true, json: input.json === true,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  };
}
