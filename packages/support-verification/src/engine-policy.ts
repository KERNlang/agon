import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { MAX_PLAIN_FILE_BYTES, readPlainFile } from './plain-file.js';

const SPEC_FILE = '.spec';
const POLICY_FORMAT = 'nero-spec-policy/v1';
/** These presets stand for `agon: full` when the file does not set it. Any other preset leaves the question open. */
const OPEN_PRESETS = new Set(['personal', 'team']);
/** From the strictest to the most open. */
const LEVELS = ['off', 'ask', 'restricted', 'full'];
/** Keys that look like a limit but are none. Ignoring one would send code although its author meant to stop that. */
const MISSPELT = ['agon.engines', 'agon-engines', 'agonengines', 'agon_engine', 'agon.engine', 'agon-engine', 'agon_max', 'agon-max', 'agonmax'];

/** Only these engines may see the code. */
export interface EngineLimit { readonly source: string; readonly allowed: readonly string[] }

/** Where a `.spec` and the policy file it names are read from. */
interface Place { readonly suffix: string; read(path: string): string | null }

/** Git hooks set GIT_DIR and others, which would name their repository for every folder. */
function gitText(cwd: string, args: readonly string[]): string {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))), LC_ALL: 'C' };
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
  });
}

function repositoryRoot(folder: string): string | null {
  try {
    return gitText(folder, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
  } catch (error) {
    const reason = String((error as { stderr?: unknown }).stderr ?? '').trim();
    if (/not a git repository/i.test(reason)) return null;
    throw new Error(`Cannot find out which repository ${folder} belongs to, so no engine may see its code: ${reason || (error instanceof Error ? error.message : String(error))}`);
  }
}

function inFolder(folder: string): Place {
  return {
    suffix: '',
    read(path) {
      const parts = path.split('/');
      for (const [index] of parts.entries()) {
        const part = parts.slice(0, index + 1).join('/');
        if (lstatSync(join(folder, part), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${part} is a link, so ${path} could come from outside the repository. Use a regular file`);
      }
      return readPlainFile(folder, path);
    },
  };
}

/** An untracked `.spec` exists only in the main checkout, but its worktrees hold the same code. */
function inRepository(root: string): Place[] {
  const own = inFolder(root);
  const shared = gitText(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\r?\n$/, '');
  const main = basename(shared) === '.git' ? dirname(shared) : root;
  if (realpathSync(main) === realpathSync(root)) return [own];
  const other = { ...inFolder(main), suffix: ' in the main checkout' };
  if (own.read(SPEC_FILE) === null) return [other];
  return gitText(main, ['ls-files', '--', SPEC_FILE]) === '' ? [own, other] : [own];
}

function outsideGit(folder: string): Place {
  const home = existsSync(homedir()) ? realpathSync(homedir()) : homedir();
  for (let current = folder; ; current = dirname(current)) {
    const place = inFolder(current);
    if (place.read(SPEC_FILE) !== null || current === home || dirname(current) === current) return place;
  }
}

function inCommit(root: string, commit: string, suffix = ` in commit ${commit.slice(0, 9)}`): Place {
  return {
    suffix,
    read(path) {
      const entry = gitText(root, ['ls-tree', '-z', '--full-tree', commit, '--', path]);
      if (!entry) return null;
      const [, mode, type, id] = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(entry) ?? [];
      if (type !== 'blob' || mode === '120000' || !id) throw new Error(`${path}${suffix} must be a regular file, not a link or a folder`);
      if (Number(gitText(root, ['cat-file', '-s', id])) > MAX_PLAIN_FILE_BYTES) throw new Error(`${path}${suffix} must have at most ${MAX_PLAIN_FILE_BYTES} bytes`);
      return gitText(root, ['cat-file', 'blob', id]);
    },
  };
}

/** Reads one setting: undefined when it is absent. A list or a text on the next lines is refused, not ignored. */
function settings(text: readonly string[], source: string): (key: string) => string | undefined {
  const lines = text.map((line) => line.replace(/#.*/, ''));
  const written = (key: string) => lines.filter((line) => new RegExp(`^\\s*["']?${key.replaceAll('.', '\\.')}["']?\\s*:`, 'i').test(line));
  const misspelt = MISSPELT.find((key) => written(key).length > 0);
  if (misspelt) throw new Error(`${source} sets "${misspelt}", which is not a setting. Use "agon" and "agon_engines" in ${SPEC_FILE}, or "agon.max" and "agon_engines" in its policy file`);
  return (key) => {
    const [found, ...more] = written(key);
    if (found === undefined) return undefined;
    if (more.length > 0 || !found.startsWith(key)) throw new Error(`${source} must set "${key}" once, at the start of a line, so that nothing is read in another way than it was meant`);
    const value = found.slice(found.indexOf(':') + 1).trim();
    if (value === '') throw new Error(`${source} sets "${key}" without a value. Write the value on the same line, or remove the line`);
    return value;
  };
}

function engineNames(value: string | undefined, source: string): string[] {
  if (value === undefined) return [];
  const names = value.split(',').map((id) => id.trim()).filter(Boolean);
  if (names.length === 0) throw new Error(`${source} sets "agon_engines", but it names no engine`);
  return names;
}

const linesOf = (text: string) => text.replace(/^﻿/, '').split(/\r?\n/);

interface Ceiling { readonly source: string; readonly max: string; readonly allowed: readonly string[] }

function readCeiling(place: Place, path: string | undefined): Ceiling | null {
  if (path === undefined || path === 'none') return null;
  const parts = path.split('/');
  if (!path.endsWith('.md') || /^~|[\\\0]/.test(path) || parts.some((part) => ['', '.', '..'].includes(part))) {
    throw new Error(`${SPEC_FILE}${place.suffix} names the policy file "${path}". Only a relative path to an .md file inside the repository is allowed, such as rules/policy.md: not absolute, and without "~", "." or ".."`);
  }
  const source = `the policy file ${path}${place.suffix}`;
  const text = place.read(path);
  if (text === null) throw new Error(`${SPEC_FILE}${place.suffix} names the policy file "${path}", which does not exist`);
  const lines = linesOf(text);
  const end = lines.indexOf('---', 1);
  if (lines[0] !== '---' || end < 0) throw new Error(`${source} must start with settings between two "---" lines`);
  const valueOf = settings(lines.slice(1, end), source);
  if (valueOf('format') !== POLICY_FORMAT) throw new Error(`${source} must say "format: ${POLICY_FORMAT}"`);
  if (valueOf('agon') !== undefined) throw new Error(`${source} sets "agon". Use "agon.max" there`);
  const max = valueOf('agon.max') ?? 'full';
  if (!LEVELS.includes(max)) throw new Error(`${source} says "agon.max: ${max}". Use ${LEVELS.join(', ')}`);
  return { source, max, allowed: engineNames(valueOf('agon_engines'), source) };
}

/** Throws when no engine may see the code. */
function limitsAt(place: Place): EngineLimit[] {
  const text = place.read(SPEC_FILE);
  if (text === null) return [];
  const source = `${SPEC_FILE}${place.suffix}`;
  const valueOf = settings(linesOf(text), source);
  if (valueOf('agon.max') !== undefined) throw new Error(`${source} sets "agon.max", which belongs in a policy file. Use "agon" in ${SPEC_FILE}`);
  const setting = valueOf('agon') ?? (OPEN_PRESETS.has(valueOf('preset') ?? '') ? 'full' : 'ask');
  if (setting === 'off') throw new Error(`${source} says "agon: off", so no engine may see the code of this repository`);
  if (setting !== 'full' && setting !== 'restricted') {
    throw new Error(`${source} does not say which engines may see the code of this repository (agon: ${setting}). Set "agon: full", or "agon: restricted" with "agon_engines"`);
  }
  const own = engineNames(valueOf('agon_engines'), source);
  if (setting === 'restricted' && own.length === 0) throw new Error(`${source} says "agon: restricted", but "agon_engines" names no engine`);
  const ceiling = readCeiling(place, valueOf('policy'));
  if (ceiling && LEVELS.indexOf(ceiling.max) < LEVELS.indexOf('restricted')) throw new Error(`${ceiling.source} says "agon.max: ${ceiling.max}", so no engine may see the code of this repository`);
  const limits = [{ source, allowed: own }, ...ceiling ? [ceiling] : []].flatMap(({ source: from, allowed }) => allowed.length > 0 ? [{ source: from, allowed }] : []);
  if (ceiling?.max === 'restricted' && limits.length === 0) throw new Error(`${ceiling.source} says "agon.max: restricted", but no "agon_engines" names an engine`);
  return limits;
}

/** Keeps one of several limits that allow the same engines. */
export function mergeLimits(...lists: readonly (readonly EngineLimit[])[]): EngineLimit[] {
  const kept = new Map<string, EngineLimit>();
  for (const limit of lists.flat()) {
    const key = [...limit.allowed].sort().join();
    if (!kept.has(key)) kept.set(key, limit);
  }
  return [...kept.values()];
}

function lastCommit(root: string): string | null {
  try { return gitText(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).trim(); } catch (error) {
    if ((error as { status?: unknown }).status === 1) return null;
    throw error;
  }
}

/**
 * Which engines the repository of `cwd` lets see its code: those in every list, or any when there is none.
 * The working tree, the last commit and `commits` count, which are the others whose text is sent. Each can only take engines away.
 * Throws when no engine may see the code, or when that cannot be told.
 */
export function repositoryEngineLimits(cwd: string, commits: readonly string[] = []): EngineLimit[] {
  const folder = realpathSync(resolve(cwd));
  const root = repositoryRoot(folder);
  if (root === null) return limitsAt(outsideGit(folder));
  const head = lastCommit(root);
  const committed = [
    ...head === null ? [] : [inCommit(root, head, ' in the last commit (a change to it counts once it is committed)')],
    ...[...new Set(commits)].filter((commit) => commit !== head).map((commit) => inCommit(root, commit)),
  ];
  return mergeLimits(...[...inRepository(root), ...committed].map(limitsAt));
}

export function refusedBy(limits: readonly EngineLimit[], engineId: string): EngineLimit | undefined {
  return limits.find(({ allowed }) => !allowed.includes(engineId));
}

export function describeLimits(limits: readonly EngineLimit[]): string {
  return limits.map(({ source, allowed }) => `${source} allows ${allowed.length > 0 ? `only ${allowed.join(', ')}` : 'no engine'}`).join(' and ');
}

/** Checks every call again right before it is made, whatever chose the engine. */
export function guardEngines<Port extends { dispatch(engineId: string, ...rest: never[]): unknown }>(engines: Port, limits: readonly EngineLimit[]): Port {
  if (limits.length === 0) return engines;
  const dispatch = (engineId: string, ...rest: never[]): unknown => {
    const limit = refusedBy(limits, engineId);
    if (limit) throw new Error(`"${engineId}" was not asked, because ${describeLimits([limit])}`);
    return engines.dispatch(engineId, ...rest);
  };
  const guarded: Record<PropertyKey, unknown> = {};
  for (let level: object = engines; level !== Object.prototype && level !== null; level = Object.getPrototypeOf(level) as object) {
    for (const name of Reflect.ownKeys(level)) {
      if (name in guarded || name === 'constructor') continue;
      const value: unknown = Reflect.get(engines, name);
      guarded[name] = typeof value === 'function' ? value.bind(engines) : value;
    }
  }
  return { ...guarded, dispatch } as unknown as Port;
}

export interface EngineNames<Context> {
  describe?(engineIds: readonly string[], context: Context): PromiseLike<readonly { readonly id: string }[]> | readonly { readonly id: string }[];
}

/** Allowed names that no registered engine has. The registry also finds an engine by a part of its name, which is too loose for a permission. */
export async function unknownEngineNames<Context>(limits: readonly EngineLimit[], active: readonly string[], engines: EngineNames<Context>, context: Context): Promise<string> {
  const names = [...new Set(limits.flatMap(({ allowed }) => allowed))].filter((name) => !active.includes(name));
  if (names.length === 0 || !engines.describe) return '';
  const notes: string[] = [];
  for (const name of names) {
    const found = (await engines.describe([name], context))[0]?.id;
    if (found !== name) notes.push(`"${name}" is not a registered engine${found ? `, write "${found}"` : ''}`);
  }
  return notes.join('; ');
}
