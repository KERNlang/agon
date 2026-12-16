import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

export const PROJECT_FILE = '.agon/break.json';

export const DEFAULT_LIMITS = { minutes: 10, memoryMb: 2048, runs: 200, rules: 3 } as const;
export type LimitName = keyof typeof DEFAULT_LIMITS;
export type Limits = Readonly<Record<LimitName, number>>;

const LOWEST: Limits = { minutes: 1, memoryMb: 256, runs: 20, rules: 1 };
/** Also for the user, so that a typing error cannot start a run that nobody wants. */
export const HIGHEST: Limits = { minutes: 60, memoryMb: 16_384, runs: 10_000, rules: 10 };

const MAX_FILE_BYTES = 64 * 1024;
const MAX_ENTRIES = 50;
const MAX_TEXT = 500;

/** Comes from the repository under test, so it can only narrow a run, and its texts reach engines as quoted data. */
export interface ProjectFile {
  readonly rules: readonly string[];
  readonly compare: string;
  readonly forbid: readonly string[];
  readonly limits: Partial<Limits>;
  /** Only these engines may see the code. `null` when the file does not say it. */
  readonly engines: readonly string[] | null;
  readonly notes: readonly string[];
}

/** `null` when there is no such file. Never follows a link to another file. */
export function readPlainFile(folder: string, name: string): string | null {
  let file: number;
  try { file = openSync(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new Error(`${name} cannot be read: ${code}`);
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error(`${name} must be a regular file of at most ${MAX_FILE_BYTES} bytes`);
    const buffer = Buffer.alloc(stat.size);
    return buffer.toString('utf8', 0, readSync(file, buffer, 0, buffer.length, 0));
  } finally { closeSync(file); }
}

function textList(value: unknown, key: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ENTRIES || value.some((entry) => typeof entry !== 'string' || !entry.trim() || entry.length > MAX_TEXT)) {
    throw new Error(`${PROJECT_FILE}: "${key}" must be a list of at most ${MAX_ENTRIES} texts of at most ${MAX_TEXT} characters`);
  }
  return value as string[];
}

function readLimits(value: unknown, notes: string[]): Partial<Limits> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${PROJECT_FILE}: "limits" must be an object`);
  const limits: Partial<Record<LimitName, number>> = {};
  for (const [name, limit] of Object.entries(value)) {
    if (!Object.hasOwn(DEFAULT_LIMITS, name)) { notes.push(`${PROJECT_FILE}: the limit ${JSON.stringify(name)} is unknown and was ignored`); continue; }
    const key = name as LimitName;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < LOWEST[key] || (key !== 'minutes' && !Number.isInteger(limit))) {
      throw new Error(`${PROJECT_FILE}: the limit "${key}" must be a number from ${LOWEST[key]}`);
    }
    if (limit > DEFAULT_LIMITS[key]) notes.push(`${PROJECT_FILE} asks for ${key} ${limit}, which was ignored: the file may only lower the default of ${DEFAULT_LIMITS[key]}. Use an option of the command instead`);
    else limits[key] = limit;
  }
  return limits;
}

/** Refuses what could never match, because the author believes that it protects something. */
function forbiddenPath(entry: string): string {
  const path = entry.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (!path || /[*?[\]{}\\]/.test(path) || path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`${PROJECT_FILE}: "forbid" takes files and folders relative to the top of the repository, without wildcards, not ${JSON.stringify(entry)}`);
  }
  return path;
}

const KEYS = new Set(['rules', 'compare', 'forbid', 'limits', 'engines']);

export function readProjectFile(repoRoot: string): ProjectFile | null {
  if (lstatSync(join(repoRoot, '.agon'), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('.agon is a link, so break.json could come from outside the repository');
  const text = readPlainFile(repoRoot, PROJECT_FILE);
  if (text === null) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`${PROJECT_FILE} is not valid JSON`); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${PROJECT_FILE} must hold a JSON object`);
  const fields = value as Record<string, unknown>;
  const notes = Object.keys(fields).filter((key) => !KEYS.has(key))
    .map((key) => `${PROJECT_FILE}: ${JSON.stringify(key.slice(0, 60))} was ignored. Only rules, compare, forbid, limits and engines are read, and commands from a repository are never started`);
  const { compare = '' } = fields;
  if (typeof compare !== 'string' || compare.length > MAX_TEXT) throw new Error(`${PROJECT_FILE}: "compare" must be a text of at most ${MAX_TEXT} characters`);
  return {
    rules: textList(fields.rules, 'rules'), compare: compare.trim(),
    forbid: textList(fields.forbid, 'forbid').map(forbiddenPath),
    limits: readLimits(fields.limits, notes), engines: fields.engines === undefined ? null : textList(fields.engines, 'engines').map((id) => id.trim()), notes,
  };
}

export const isForbidden = (project: ProjectFile | null, path: string): boolean =>
  project?.forbid.some((entry) => path === entry || path.startsWith(`${entry}/`)) ?? false;

/** An option of the user counts more than the file, and the file more than the default. */
export function resolveLimits(chosen: Partial<Limits>, project: ProjectFile | null): Limits {
  const limitOf = (name: LimitName): number => chosen[name] ?? project?.limits[name] ?? DEFAULT_LIMITS[name];
  return { minutes: limitOf('minutes'), memoryMb: limitOf('memoryMb'), runs: limitOf('runs'), rules: limitOf('rules') };
}

export function guessedSettings(project: ProjectFile | null, chosen: Partial<Limits>): string[] {
  const guessed: string[] = [];
  if (!project?.rules.length) guessed.push('what must hold: only from the change, its commit messages and the code around it');
  if (!project?.compare) guessed.push('how to compare state: each rule decides that itself');
  if (!project?.forbid.length) guessed.push('what may be tested: every changed source file that Agon can run');
  const defaults = (Object.keys(DEFAULT_LIMITS) as LimitName[]).filter((name) => chosen[name] === undefined && project?.limits[name] === undefined);
  if (defaults.length > 0) guessed.push(`limits: ${defaults.map((name) => `${name} ${DEFAULT_LIMITS[name]}`).join(', ')}`);
  return guessed;
}
