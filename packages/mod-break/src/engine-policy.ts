import { basename, dirname } from 'node:path';

import { git } from './git.js';
import { PROJECT_FILE, readPlainFile } from './project-file.js';
import type { ProjectFile } from './project-file.js';

const SPEC_FILE = '.spec';
/** These presets stand for `agon: full` when the file does not set it. Any other preset leaves the question open. */
const OPEN_PRESETS = new Set(['personal', 'team']);

/** Only these engines may see the code. */
export interface EngineLimit { readonly source: string; readonly allowed: readonly string[] }

/** An untracked `.spec` exists only in the main checkout, but its worktrees hold the same code. */
function readSpec(repoRoot: string): string | null {
  const own = readPlainFile(repoRoot, SPEC_FILE);
  if (own !== null) return own;
  const shared = git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  return basename(shared) === '.git' ? readPlainFile(dirname(shared), SPEC_FILE) : null;
}

function specLimit(repoRoot: string): EngineLimit | null {
  const text = readSpec(repoRoot);
  if (text === null) return null;
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).map((line) => line.replace(/#.*/, ''));
  const valueOf = (key: string): string => {
    const written = lines.filter((line) => new RegExp(`^\\s*["']?${key}["']?\\s*:`, 'i').test(line));
    if (written.length > 1 || written.some((line) => !line.startsWith(key))) throw new Error(`${SPEC_FILE} must set "${key}" once, at the start of a line, so that nothing is read in another way than it was meant`);
    return written[0]?.slice(written[0].indexOf(':') + 1).trim() ?? '';
  };
  const setting = valueOf('agon') || (OPEN_PRESETS.has(valueOf('preset')) ? 'full' : 'ask');
  if (setting === 'full') return null;
  if (setting === 'off') throw new Error(`${SPEC_FILE} says "agon: off", so no engine may see the code of this repository`);
  if (setting !== 'restricted') {
    throw new Error(`${SPEC_FILE} does not say which engines may see the code of this repository (agon: ${setting}). Set "agon: full", or "agon: restricted" with "agon_engines"`);
  }
  const allowed = valueOf('agon_engines').split(',').map((id) => id.trim()).filter(Boolean);
  if (allowed.length === 0) throw new Error(`${SPEC_FILE} says "agon: restricted", but "agon_engines" names no engine`);
  return { source: SPEC_FILE, allowed };
}

/** Both files can only take engines away. Throws when no engine may see the code. */
export function engineLimits(repoRoot: string, project: ProjectFile | null): EngineLimit[] {
  const own = project?.engines ? { source: PROJECT_FILE, allowed: project.engines } : null;
  return [specLimit(repoRoot), own].filter((limit) => limit !== null);
}
