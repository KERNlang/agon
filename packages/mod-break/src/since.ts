import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

import type { Json, ModServices } from '@kernlang/agon-mod-api';

import type { Untested } from './target.js';
import { firstParent, git, resolveCommit } from './git.js';

export interface NotTested { readonly commit: string; readonly reason: string }

/** Every commit up to the marker was tested or is listed in `notTested`. */
export interface Memory { readonly marker: string | null; readonly notTested: readonly NotTested[] }

export type StatePort = ModServices['state'];

/** `testable` is false for a change without code that can be tested. Throws when the change cannot be read in full. */
export type Probe = (target: string) => { readonly testable: boolean; readonly untested: readonly Untested[] };

export interface SincePlan {
  /** `null` when there is nothing new to test. */
  readonly target: string | null;
  /** Marker before the run, after commits that need no run or cannot be tested. */
  readonly start: string | null;
  /** Marker after a complete run. */
  readonly end: string | null;
  /** A commit from the "not tested" list that is tried again. */
  readonly retried: string | null;
  readonly newerCommits: number;
  /** Commits of the target with code that no rule can be about. They count as not tested after the run too. */
  readonly partly: readonly NotTested[];
  readonly notTested: readonly NotTested[];
  readonly notes: readonly string[];
}

const EMPTY: Memory = { marker: null, notTested: [] };
const HOUR_MS = 3_600_000;

export function parseWindow(text: string): number {
  const match = /^([1-9]\d{0,3})([hd])$/.exec(text.trim());
  if (!match) throw new Error(`--since needs hours or days such as 24h or 7d, not ${JSON.stringify(text)}`);
  return Number(match[1]) * (match[2] === 'h' ? HOUR_MS : 24 * HOUR_MS);
}

/** Worktrees of one repository share the memory of a branch. */
export function memoryKey(repoRoot: string): string {
  const shared = realpathSync(resolve(repoRoot, git(repoRoot, ['rev-parse', '--git-common-dir']).trim()));
  const branch = git(repoRoot, ['rev-parse', '--symbolic-full-name', 'HEAD']).trim();
  return `since/${createHash('sha256').update(`${shared}\0${branch}`).digest('hex')}`;
}

export async function readMemory(state: StatePort, key: string): Promise<Memory> {
  return (await state.read<Json>(key) as unknown as Memory | undefined) ?? EMPTY;
}

const commitsIn = (repoRoot: string, range: readonly string[]): string[] =>
  git(repoRoot, ['rev-list', '--first-parent', '--reverse', ...range]).split('\n').filter(Boolean);

export function isAncestor(repoRoot: string, commit: string, of: string): boolean {
  try { git(repoRoot, ['merge-base', '--is-ancestor', commit, of]); return true; } catch { return false; }
}

const targetFor = (start: string | null, commit: string): string => start ? `range:${start}..${commit}` : `commit:${commit}`;

export function planSince(repoRoot: string, windowMs: number, memory: Memory, probe: Probe, now = Date.now()): SincePlan {
  const head = resolveCommit(repoRoot, 'HEAD');
  const notes: string[] = [];
  const marker = memory.marker && isAncestor(repoRoot, memory.marker, head) ? memory.marker : null;
  if (memory.marker && !marker) {
    notes.push(`The last tested commit ${memory.marker.slice(0, 12)} is no longer part of this branch. Only commits inside the --since window are tested again; older rewritten ones are not`);
  }
  const commits = commitsIn(repoRoot, marker ? [`${marker}..${head}`] : [`--since=${new Date(now - windowMs).toISOString()}`, head]);
  const notTested = memory.notTested.filter(({ commit }) => isAncestor(repoRoot, commit, head));
  const check = (target: string): ReturnType<Probe> | { readonly problem: string } => {
    try { return probe(target); } catch (error) { return { problem: (error instanceof Error ? error.message : String(error)).slice(0, 300) }; }
  };

  const isListed = (commit: string): boolean => notTested.some((entry) => entry.commit === commit);
  const partlyTested = (count: number): NotTested[] => commits.slice(0, count).flatMap((commit) => {
    if (isListed(commit)) return [];
    const checked = check(`commit:${commit}`);
    if (!('untested' in checked) || checked.untested.length === 0) return [];
    const [first, ...others] = checked.untested as [Untested, ...Untested[]];
    return [{ commit, reason: `${first.path}: ${first.reason}${others.length > 0 ? `, and ${others.length} more files` : ''}` }];
  });

  // The marker can be on the merged side of a merge, and then the new commits do not start from it.
  let start = commits[0] ? firstParent(repoRoot, commits[0]) : marker;
  let batch: { readonly end: string; readonly count: number; readonly testable: boolean } | null = null;
  const skipBatch = (end: string, count: number): void => {
    notTested.push(...partlyTested(count));
    start = end;
    batch = null;
  };
  for (let index = 0; index < commits.length; index += 1) {
    const commit = commits[index]!;
    // The root commit has no parent to start a range from, so it is a batch of its own.
    if (batch && start === null) {
      if (batch.testable) break;
      skipBatch(batch.end, batch.count);
    }
    const checked = check(targetFor(start, commit));
    if ('testable' in checked) { batch = { end: commit, count: index + 1, testable: checked.testable }; continue; }
    if (batch?.testable) break;
    if (batch) { skipBatch(batch.end, batch.count); index -= 1; continue; }
    if (!isListed(commit)) notTested.push({ commit, reason: checked.problem });
    start = commit;
  }
  if (batch?.testable) {
    return { target: targetFor(start, batch.end), start, end: batch.end, retried: null, newerCommits: commits.length - batch.count, partly: partlyTested(batch.count), notTested, notes };
  }
  if (batch) {
    skipBatch(batch.end, batch.count);
    notes.push('The newest commits change no code that can be tested');
  }
  const retried = notTested.find(({ commit }) => {
    const checked = check(`commit:${commit}`);
    return 'untested' in checked && checked.untested.length === 0;
  })?.commit ?? null;
  return { target: retried ? `commit:${retried}` : null, start, end: start, retried, newerCommits: 0, partly: [], notTested, notes };
}

/** What to store after the run. An incomplete run stores only what was known before it. */
export function memoryAfter(plan: SincePlan, complete: boolean): Memory {
  return {
    marker: complete ? plan.end : plan.start,
    notTested: complete ? [...plan.notTested.filter(({ commit }) => commit !== plan.retried), ...plan.partly] : plan.notTested,
  };
}

/** Another run may have finished meanwhile. The marker never moves back behind it, and an entry that it removed does not come back. */
export async function storeMemory(state: StatePort, key: string, repoRoot: string, before: Memory, after: Memory): Promise<void> {
  const current = await readMemory(state, key);
  const has = (memory: Memory, commit: string): boolean => memory.notTested.some((entry) => entry.commit === commit);
  const added = current.notTested.filter(({ commit }) => !has(before, commit) && !has(after, commit));
  const kept = after.notTested.filter(({ commit }) => !has(before, commit) || has(current, commit));
  const isAhead = current.marker !== before.marker && current.marker && (!after.marker || isAncestor(repoRoot, after.marker, current.marker));
  await state.write(key, { marker: isAhead ? current.marker : after.marker, notTested: [...kept, ...added] } as unknown as Json);
}

export async function forgetCommit(state: StatePort, key: string, prefix: string): Promise<string> {
  if (!/^[0-9a-f]{7,64}$/i.test(prefix)) throw new Error('--forget needs a commit id of at least 7 characters');
  const memory = await readMemory(state, key);
  const found = memory.notTested.filter(({ commit }) => commit.startsWith(prefix.toLowerCase()));
  if (found.length !== 1) throw new Error(found.length === 0 ? `${prefix} is not on the list of commits that were not tested on this branch` : `${prefix} matches more than one commit`);
  const [{ commit }] = found as [NotTested];
  await state.write(key, { ...memory, notTested: memory.notTested.filter((entry) => entry.commit !== commit) } as unknown as Json);
  return commit;
}
