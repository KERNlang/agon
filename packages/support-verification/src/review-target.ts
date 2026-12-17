import { execFileSync } from 'node:child_process';
import { resolve, sep } from 'node:path';
import { lstatSync, openSync, readSync, closeSync, constants } from 'node:fs';

export const DEFAULT_REVIEW_MAX_DIFF_CHARS = 100_000;

/** The one list of multi-tree review flags: the review schema, REPL /review and `agon call review` all derive from it. */
export const REVIEW_TREE_FLAGS = [
  { key: 'worktree', option: 'worktree', kind: 'list', help: 'a git work tree to review; repeat for more' },
  { key: 'all-worktrees', option: 'allWorktrees', kind: 'switch', help: 'every worktree of this repo, locked ones included' },
  { key: 'max-trees', option: 'maxTrees', kind: 'value', help: 'most trees to review (default 8)' },
  { key: 'context', option: 'context', kind: 'list', help: 'file or directory to send reviewers as read-only reference; repeat for more' },
  { key: 'context-max-chars', option: 'contextMaxChars', kind: 'value', help: 'largest --context total in chars (default 40000)' },
] as const;

export interface ReviewTarget {
  readonly diff: string;
  readonly label: string;
  readonly maxDiffChars: number;
  /** The commits that the diff compares, on either side. The working tree and the last commit are not listed. */
  readonly commits: readonly string[];
}

export function reviewMaxDiffChars(config: unknown): number {
  const configured = (config as { reviewMaxDiffChars?: unknown } | null | undefined)?.reviewMaxDiffChars;
  if (configured === undefined || configured === null) return DEFAULT_REVIEW_MAX_DIFF_CHARS;
  if (!Number.isSafeInteger(configured) || (configured as number) < 1) {
    throw new TypeError('Config reviewMaxDiffChars must be a positive integer.');
  }
  return configured as number;
}

const chars = (value: number) => value.toLocaleString('en-US');

/** Why a gate must not decide on `text`, or null when `text` fits the limit. Callers treat a reason as not-passed. */
export function overLimitReason(subject: string, text: string, limit: number): string | null {
  if (text.length <= limit) return null;
  return `${subject} is ${chars(text.length)} chars, over the reviewMaxDiffChars limit of ${chars(limit)}, so no reviewer judged it. Raise reviewMaxDiffChars in config or make the change smaller.`;
}

/** Only for advisory paths: the kept prefix plus a notice the caller must surface and record. */
export function capAdvisoryDiff(diff: string, limit: number): { readonly diff: string; readonly notice?: string } {
  if (diff.length <= limit) return { diff };
  const notice = `Only the first ${chars(limit)} of ${chars(diff.length)} diff chars were used (reviewMaxDiffChars); the rest was not seen.`;
  return { diff: `${diff.slice(0, limit)}\n... [truncated: ${notice}]`, notice };
}

/** A renamed file's header line is ambiguous when a path contains " b/", so the section's own "rename to" line decides. */
export function gitHeaderPath(paths: string, section = ''): string {
  return /\n(?:rename|copy) to "?([^\r\n]+?)"?(?:\r?\n|$)/.exec(section)?.[1] ?? /^"?a\/(.+?)"? "?b\/\1"?$/.exec(paths)?.[1] ?? /.* "?b\/(.*?)"?$/.exec(paths)?.[1] ?? paths;
}

function filesBeyond(diff: string, limit: number): string[] {
  const headers = [...diff.matchAll(/^diff --(git|cc|combined) (.+)$/gm)];
  return headers.flatMap((header, index) => {
    const end = headers[index + 1]?.index ?? diff.length;
    if (end <= limit) return [];
    return [header[1] === 'git' ? gitHeaderPath(header[2]!, diff.slice(header.index, end)) : header[2]!];
  });
}

function diffOverLimitMessage(label: string, diff: string, limit: number, overrideFlag?: string): string {
  const files = filesBeyond(diff, limit);
  const shown = files.slice(0, 10).join(', ');
  const more = files.length > 10 ? ` and ${files.length - 10} more` : '';
  return `Refusing to review ${label}: the diff is ${chars(diff.length)} chars, over the ${chars(limit)} limit, so reviewers would not fully see: ${shown || '(no file headers found)'}${more}. `
    + (overrideFlag ? `Raise the limit for this run with ${overrideFlag} ${diff.length}, set` : 'Set')
    + ` reviewMaxDiffChars in config, review it in batches with agon review --split, or review a smaller target.`;
}

function assertSafeRef(value: string): void {
  if (!value || value.startsWith('-') || /[\0\r\n]/.test(value)) {
    throw new TypeError(`unsafe Git ref: ${JSON.stringify(value)}`);
  }
}

function resolveCommit(ref: string, cwd: string): string {
  assertSafeRef(ref);
  return execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * True when `ref^{commit}` resolves to a real commit in the given repo (best-effort: a git failure means it does not).
 */
function refResolvesToCommit(ref: string, cwd: string): boolean {
  try {
    resolveCommit(ref, cwd);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Resolve the base ref for reviewing the currently checked-out branch: the repo's default branch via origin/HEAD, falling back to origin/main, origin/master, main, master. Returns null when the only candidates ARE the branch being reviewed (i.e. you are on the default branch) or nothing resolves — callers keep the loud no-base error for that case.
 */
export function resolveAutoReviewBase(cwd: string, branch: string): string|null {
  const branchName = (ref: string) => ref.replace(/^refs\/(?:heads|remotes)\//, '').replace(/^origin\//, '');
  try {
    const sym = execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], { cwd: cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (sym) {
      // origin/main
      const cand = sym.replace(/^refs\/remotes\//, '');
      // A stale origin/HEAD pointing at a pruned ref must not short-circuit the fallback chain — verify it resolves before trusting it.
      if (refResolvesToCommit(cand, cwd)) {
        if (branchName(cand) === branchName(branch)) return null;
        return cand;
      }
    }
  } catch (e) {
    // no origin/HEAD (local-only repo) — fall through to candidates
  }
  for (const fallbackCand of ['origin/main', 'origin/master', 'main', 'master']) {
    if (refResolvesToCommit(fallbackCand, cwd)) {
      if (branchName(fallbackCand) === branchName(branch)) return null;
      return fallbackCand;
    }
  }
  return null;
}

/** `from...to` shows the text of their merge base, not of `from`. */
function diffBetween(from: string, separator: string, to: string, cwd: string): { diff: string; commits: string[] } {
  const [left, right] = [resolveCommit(from, cwd), resolveCommit(to, cwd)];
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }).trim();
  const diff = git('diff', '--no-ext-diff', '--no-textconv', `${left}${separator}${right}`, '--');
  return { diff, commits: [right, left, ...separator === '...' ? git('merge-base', '--all', left, right).split('\n') : []] };
}

export function resolveReviewTarget(target: string|undefined, cwd: string, base?: string, maxDiffChars: number = DEFAULT_REVIEW_MAX_DIFF_CHARS, overrideFlag?: string): ReviewTarget {
  const t = (target ?? 'uncommitted').trim();
  const baseRef = (base ?? '').trim();
  let diff = '';
  let label = '';
  let commits: string[] = [];

  if (baseRef && (t.startsWith('commit:') || t.startsWith('range:'))) {
    throw new Error(`--base does not apply to "${t}" — it composes with "uncommitted" or "branch:NAME". For an explicit two-ref diff use "range:BASE...TARGET".`);
  }
  if (baseRef) {
    assertSafeRef(baseRef);
    try { resolveCommit(baseRef, cwd); }
    catch { throw new Error(`--base "${baseRef}" does not resolve to a commit.`); }
  }

  if (t === 'uncommitted') {
    // With --base, the diff spans base..working-tree (committed-since-base AND
    // uncommitted changes); without it, HEAD..working-tree as before.
    label = baseRef ? `working tree vs ${baseRef}` : 'uncommitted changes';
    try {
      // Use git diff HEAD to get a single consistent diff against HEAD
      // (covers both staged and unstaged changes against the same base)
      const from = resolveCommit(baseRef || 'HEAD', cwd);
      commits = [from];
      diff = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', from, '--'], { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }).trim();

      // Also include untracked files so new files aren't silently omitted.
      // FU-6: read each untracked file directly and synthesize a git-style
      // diff in memory, instead of spawning a
      // `git diff --no-index` process per file. The old path was O(N)
      // sync spawns with a 5MB ExecFileSync buffer per file — both
      // ENOBUFS-prone on large refactors and a hard event-loop stall.
      const untrackedRaw = execFileSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 });
      if (untrackedRaw) {
        const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;   // skip files > 512KB
        const untrackedFiles = untrackedRaw.split('\0').filter(Boolean);
        const untrackedDiffs: string[] = [];
        const repoRoot = resolve(cwd);
        for (const f of untrackedFiles) {
          const quotePath = (path: string) => /[\s"\\]/.test(path) ? JSON.stringify(path) : path;
          const header = `diff --git ${quotePath('a/' + f)} ${quotePath('b/' + f)}\nnew file mode 100644\nindex 0000000..0000000\n--- /dev/null\n+++ ${quotePath('b/' + f)}\n`;
          try {
            const fullPath = resolve(repoRoot, f);
            if (fullPath !== repoRoot && !fullPath.startsWith(repoRoot + sep)) continue;
            const stat = lstatSync(fullPath);
            if (!stat.isFile()) continue;
            if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
              untrackedDiffs.push(`${header}@@ [untracked file ${JSON.stringify(f)} skipped — ${stat.size} bytes exceeds ${MAX_UNTRACKED_FILE_BYTES} byte cap] @@`);
              continue;
            }
            let content: string;
            let fd: number | undefined;
            try {
              fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
              const buffer = Buffer.alloc(MAX_UNTRACKED_FILE_BYTES + 1);
              const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
              if (bytesRead > MAX_UNTRACKED_FILE_BYTES) {
                untrackedDiffs.push(`${header}@@ [untracked file ${JSON.stringify(f)} skipped — exceeds ${MAX_UNTRACKED_FILE_BYTES} byte cap] @@`);
                continue;
              }
              content = buffer.subarray(0, bytesRead).toString('utf-8');
            } catch {
              untrackedDiffs.push(`${header}@@ [binary or unreadable] @@`);
              continue;
            } finally {
              if (fd !== undefined) {
                try { closeSync(fd); } catch { /* ignore close failures */ }
              }
            }
            if (content.includes('\u0000')) {
              untrackedDiffs.push(`${header}@@ [binary or unreadable] @@`);
              continue;
            }
            const lines = content.split('\n');
            // Drop a trailing empty line from the final newline so the
            // synthesized diff doesn't show a phantom blank-line addition.
            if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
            const plusBlock = lines.map((l) => `+${l}`).join('\n');
            untrackedDiffs.push(`${header}@@ -0,0 +1,${lines.length} @@\n${plusBlock}`);
          } catch { /* skip files we can't stat */ }
        }
        if (untrackedDiffs.length > 0) {
          diff = diff ? `${diff}\n\n${untrackedDiffs.join('\n\n')}` : untrackedDiffs.join('\n\n');
        }
      }
    } catch (err) {
      throw new Error(`Failed to get uncommitted diff: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (t.startsWith('range:')) {
    // Explicit two-ref scope: range:BASE...TARGET (merge-base diff) or
    // range:BASE..TARGET (direct diff). Checkout-independent — the diff base
    // is exactly what the caller named, never the current branch's state.
    const spec = t.slice(6);
    const sep = spec.includes('...') ? '...' : (spec.includes('..') ? '..' : '');
    const endpoints = sep ? spec.split(sep) : [];
    const [from, to] = endpoints;
    if (!sep || endpoints.length !== 2 || !from || !to) {
      throw new Error(`Bad range "${spec}". Use range:BASE...TARGET (merge-base diff) or range:BASE..TARGET (direct diff).`);
    }
    for (const ref of [from, to]) {
      assertSafeRef(ref);
      try { resolveCommit(ref, cwd); }
      catch { throw new Error(`range ref "${ref}" does not resolve to a commit.`); }
    }
    label = `range ${from}${sep}${to}`;
    try {
      ({ diff, commits } = diffBetween(from, sep, to, cwd));
    } catch (err) {
      throw new Error(`Failed to diff ${from}${sep}${to}: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (t.startsWith('branch:')) {
    const branch = t.slice(7);
    assertSafeRef(branch);
    label = baseRef ? `branch ${branch} vs ${baseRef}` : `branch ${branch}`;
    if (baseRef) {
      // Explicit base: review BRANCH's changes relative to BASE, regardless of
      // what is currently checked out. No self-diff guard — an empty diff with
      // deliberate refs is a real answer, surfaced by the no-diff warning.
      try {
        ({ diff, commits } = diffBetween(baseRef, '...', branch, cwd));
      } catch (err) {
        throw new Error(`Failed to diff ${baseRef}...${branch}: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      // `git diff BRANCH...HEAD` reviews HEAD's changes relative to BRANCH as the
      // base — correct when BRANCH is the base (e.g. branch:main). The footgun:
      // when BRANCH resolves to the same commit as HEAD (targeting the branch you
      // are currently on), it's an empty self-diff that surfaces as a silent
      // "No changes to review" — which a caller (or Cesar) can mistake for a clean
      // review. Detect that and fail LOUDLY with the right targets instead.
      let branchSha = '';
      let headSha = '';
      try {
        branchSha = resolveCommit(branch, cwd);
        headSha = resolveCommit('HEAD', cwd);
      } catch (err) {
        throw new Error(`Failed to resolve branch "${branch}": ${err instanceof Error ? err.message : String(err)}`);
      }
      if (branchSha && branchSha === headSha) {
        // Targeting the branch you are currently on. The previous behavior
        // was a loud error (itself a fix for the silent empty self-diff that
        // read as "clean review"), but the caller's question is unambiguous —
        // "this branch's commits vs its base" — so ANSWER it: auto-resolve
        // the base to the repo default branch and diff merge-base...branch.
        // The loud error remains only when no base can be resolved (you are
        // on the default branch itself, or there is no main/master anchor).
        const autoBase = resolveAutoReviewBase(cwd, branch);
        if (!autoBase) {
          throw new Error(`branch:${branch} points at the commit you are currently on and no base branch could be auto-resolved (are you on the default branch?). Use "range:BASE...${branch}" for an explicit two-ref diff, or "uncommitted" to review working-tree changes.`);
        }
        label = `branch ${branch} vs ${autoBase} (auto-base)`;
        try {
          ({ diff, commits } = diffBetween(autoBase, '...', branchSha, cwd));
        } catch (err) {
          throw new Error(`Failed to diff ${autoBase}...${branch}: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        try {
          ({ diff, commits } = diffBetween(branchSha, '...', headSha, cwd));
        } catch (err) {
          throw new Error(`Failed to get branch diff for ${branch}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  } else if (t.startsWith('commit:')) {
    const sha = t.slice(7);
    assertSafeRef(sha);
    label = `commit ${sha.slice(0, 8)}`;
    try {
      const commit = resolveCommit(sha, cwd);
      commits = execFileSync('git', ['rev-parse', commit, `${commit}^@`], { cwd, encoding: 'utf-8' }).trim().split('\n');
      diff = execFileSync('git', ['show', '--no-ext-diff', '--no-textconv', commit, '--'], { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }).trim();
    } catch (err) {
      throw new Error(`Failed to get commit ${sha}: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    throw new Error(`Unknown review target: "${t}". Use "uncommitted", "branch:NAME", "commit:SHA", or "range:BASE...TARGET".`);
  }

  // Engine CLIs receive the review prompt as an argv string; Node refuses
  // argv entries containing NUL, so never let binary diff content through.
  diff = diff.replace(/\u0000/g, '');

  if (diff.length > maxDiffChars) throw new Error(diffOverLimitMessage(label, diff, maxDiffChars, overrideFlag));

  return { diff, label, maxDiffChars, commits };
}
