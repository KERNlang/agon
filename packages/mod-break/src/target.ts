import { extname } from 'node:path';

import { resolveAutoReviewBase, resolveReviewTarget } from '@kernlang/agon-support-verification';
import { parseChangedLines, parsePatch } from '@kernlang/agon-support-worktree';
import type { PatchFile } from '@kernlang/agon-support-worktree';

import { isForbidden } from './project-file.js';
import type { ProjectFile } from './project-file.js';
import { kindOf } from './languages.js';
import { firstParent, git, resolveCommit, withQuietGit } from './git.js';

export interface BreakTarget {
  readonly label: string;
  readonly repoRoot: string;
  readonly commit: string;
  readonly base: string | null;
  /** Local work is part of the target, so the checkout also needs it. */
  readonly uncommitted: boolean;
  readonly diff: string;
  readonly files: readonly PatchFile[];
  /** Changed sources that a rule may use, with their changed lines. */
  readonly modules: Readonly<Record<string, readonly number[]>>;
  /** Changed sources that the project file keeps out of `modules`. */
  readonly forbidden: readonly string[];
  /** Changed code that no rule can be about, with the reason. */
  readonly untested: readonly Untested[];
}

export interface Untested { readonly path: string; readonly reason: string }

const SECRET_NAMES = [
  /^\.env/i, /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^\.(npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials|dockercfg)$/i,
  /(^|[._-])(credentials?|secrets?|service[._-]?account)([._-].*)?(\.(json|ya?ml|toml|ini|txt|cfg|conf|csv|xml|properties)|(^|\/)[^.]*)$/i,
];
const SECRET_FOLDER = /(^|\/)\.(ssh|aws|gnupg|azure|kube)\//i;

export function isLikelySecret(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return SECRET_FOLDER.test(path) || SECRET_NAMES.some((pattern) => pattern.test(name));
}

interface Revisions { readonly label: string; readonly commit: string; readonly base: string | null }

function mergeBase(repoRoot: string, left: string, right: string): string {
  return git(repoRoot, ['merge-base', left, right]).trim();
}

function resolveRevisions(repoRoot: string, target: string, base: string | undefined): Revisions {
  const commitOf = (ref: string) => resolveCommit(repoRoot, ref);
  if (base && !target.startsWith('branch:')) throw new Error('--base applies only to branch:NAME. For two explicit commits use range:BASE...TARGET.');
  if (target.startsWith('commit:')) {
    const commit = commitOf(target.slice(7));
    return { label: `commit ${commit.slice(0, 9)}`, commit, base: firstParent(repoRoot, commit) };
  }
  if (target.startsWith('range:')) {
    const match = /^(.+?)(\.{2,3})(.+)$/.exec(target.slice(6));
    if (!match) throw new Error('Use range:BASE...TARGET or range:BASE..TARGET.');
    const [left, right] = [commitOf(match[1]!), commitOf(match[3]!)];
    return { label: `range ${match[0]}`, commit: right, base: match[2] === '...' ? mergeBase(repoRoot, left, right) : left };
  }
  if (target.startsWith('branch:')) {
    const branch = target.slice(7);
    const [tip, head] = [commitOf(branch), commitOf('HEAD')];
    if (!base && tip !== head) return { label: `HEAD vs ${branch}`, commit: head, base: mergeBase(repoRoot, tip, head) };
    const anchor = base ?? resolveAutoReviewBase(repoRoot, branch);
    if (!anchor) throw new Error(`No base branch found for ${branch}. Use range:BASE...${branch}.`);
    return { label: `branch ${branch} vs ${anchor}`, commit: tip, base: mergeBase(repoRoot, commitOf(anchor), tip) };
  }
  throw new Error(`Unknown target "${target}". Use uncommitted, branch:NAME, commit:SHA or range:BASE...TARGET.`);
}

function refuseUnreadable(files: readonly PatchFile[], label: string): void {
  const unreadable = files.filter((file) => file.hunks.some((hunk) => /^@@ \[/.test(hunk.header)));
  if (unreadable.length === 0) return;
  throw new Error(`Refusing ${label}: these changed files are over 512 KiB, binary or unreadable, so they would not be seen in full: ${unreadable.map((file) => file.path).join(', ')}`);
}

function refuseSecrets(files: readonly PatchFile[], label: string): void {
  const secrets = files.flatMap((file) => [file.path, file.renamedFrom ?? '']).filter((path) => path && isLikelySecret(path));
  if (secrets.length === 0) return;
  throw new Error(`Refusing ${label}: these changed files look like secrets and would be sent to an engine: ${secrets.join(', ')}`);
}

function untestedCode(files: readonly PatchFile[], diff: string, changed: ReadonlySet<string>): Untested[] {
  const deleted = new Set(diff.split(/(?=^diff --git )/m).filter((block) => /^deleted file mode /m.test(block)).map((block) => parsePatch(block)[0]?.path));
  return files.filter(({ path, additions, deletions }) => additions + deletions > 0 && !deleted.has(path) && !changed.has(path)).flatMap(({ path }) => {
    const kind = kindOf(path);
    if (kind === 'not-code') return [];
    return [{ path, reason: kind === 'no-runner' ? `Agon cannot run ${extname(path)} files yet` : 'the change only removes lines from it' }];
  });
}

export function resolveTarget(cwd: string, target: string, base: string | undefined, maxDiffChars?: number, project: ProjectFile | null = null): BreakTarget {
  const repoRoot = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  const uncommitted = target === 'uncommitted';
  const revisions: Revisions = uncommitted && !base
    ? { label: 'uncommitted changes', commit: resolveCommit(repoRoot, 'HEAD'), base: resolveCommit(repoRoot, 'HEAD') }
    : resolveRevisions(repoRoot, target, base);
  const spec = uncommitted ? 'uncommitted'
    : revisions.base ? `range:${revisions.base}..${revisions.commit}` : `commit:${revisions.commit}`;
  const { diff } = withQuietGit(() => resolveReviewTarget(spec, repoRoot, undefined, maxDiffChars));
  const files = parsePatch(diff);
  refuseUnreadable(files, revisions.label);
  refuseSecrets(files, revisions.label);
  const changed = Object.entries(parseChangedLines(diff)).filter(([path]) => kindOf(path) === 'testable');
  return {
    ...revisions, repoRoot, uncommitted, diff, files,
    modules: Object.fromEntries(changed.filter(([path]) => !isForbidden(project, path))),
    untested: untestedCode(files, diff, new Set(changed.map(([path]) => path))),
    forbidden: changed.map(([path]) => path).filter((path) => isForbidden(project, path)),
  };
}
