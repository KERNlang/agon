import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetSessionRootForTests, setSessionRoot } from '@kernlang/agon-core';
import { handleReviewMany, handleReviewRoles, runReviewCore, runReviewRepair, selectReviewEngine } from '../../packages/cli/src/handlers/review.js';

// Regression: a goal task's review MUST run the review engine in the per-task
// worktree, not the dir agon was launched from. runReviewCore used to hardcode
// cwd = resolveWorkingDir() (= process.cwd()), so during `agon goal --cwd <X>`
// the review engines ran in — and agentic exec engines wrote scratch/fix files
// into — the PARENT repo, invisible to the goal pipeline (which only diffs the
// worktree). cwdOverride pins the dispatch cwd to the worktree.

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

const VALID_FINDINGS = '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```';

function fakeCtx(record: { cwd?: string }) {
  return {
    config: { reviewFileContext: false },
    registry: { get: () => ({ id: 'fake', name: 'fake' }) },
    adapter: {
      // no dispatchStream → runReviewCore takes the plain dispatch branch
      dispatch: async (opts: { cwd?: string }) => {
        record.cwd = opts.cwd;
        return {
          stdout: `looks fine\n${VALID_FINDINGS}`,
          exitCode: 0,
          usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, source: 'cli-reported' },
        };
      },
    },
  } as any;
}

const diff = 'diff --git a/AGON_GOAL_SMOKE.md b/AGON_GOAL_SMOKE.md\n@@ -0,0 +1 @@\n+smoke';

describe('runReviewCore cwd isolation', () => {
  it('dispatches the review engine in the cwdOverride (goal worktree), not process.cwd()', async () => {
    dir = mkdtempSync(join(tmpdir(), 'agon-wt-'));
    const record: { cwd?: string } = {};
    await runReviewCore(diff, 'goal task', 'fake', fakeCtx(record), undefined, undefined, dir);
    expect(record.cwd).toBe(dir);
    expect(record.cwd).not.toBe(process.cwd());
  });

  it('falls back to the working dir when no cwdOverride is given (interactive/CLI review)', async () => {
    const record: { cwd?: string } = {};
    await runReviewCore(diff, 'interactive review', 'fake', fakeCtx(record));
    // Not the override path — resolves to the active workspace / process.cwd().
    expect(record.cwd).toBeTruthy();
  });

  // Regression: the dispatch's token usage must be surfaced so the goal
  // controller can meter the WHOLE review panel into --budget (not just
  // implement + judge).
  it('surfaces the dispatch token usage on the result', async () => {
    dir = mkdtempSync(join(tmpdir(), 'agon-wt-'));
    const result = await runReviewCore(diff, 'goal task', 'fake', fakeCtx({}), undefined, undefined, dir);
    expect(result.usage?.totalTokens).toBe(120);
  });

  it('the plan review step sends the diff to an engine that the repository does not allow', async () => {
    dir = mkdtempSync(join(tmpdir(), 'agon-wt-'));
    const asked = async (spec: string, requested?: string) => {
      writeFileSync(join(dir!, '.spec'), spec);
      const record: { engine?: string } = {};
      const registry = { get: (id: string) => ({ id, name: id, review: { args: [] } }), resolveId: (id: string) => id, isAvailable: () => true, partitionRoster: (active: string[]) => ({ active, removed: [] }) };
      const adapter = { dispatch: async (call: { engine: { id: string } }) => { record.engine = call.engine.id; return { stdout: VALID_FINDINGS, exitCode: 0 }; } };
      const ctx = { config: { reviewFileContext: false, reviewDefaultEngine: 'closed' }, activeEngines: () => ['closed', 'open'], registry, adapter } as any;
      const outcome = await (async () => runReviewCore(diff, 'plan', selectReviewEngine(requested, ctx, dir), ctx, undefined, undefined, dir))().then(() => 'reviewed', (error: Error) => error.message);
      const engine = record.engine;
      const direct = await runReviewCore(diff, 'doctor', 'closed', ctx, undefined, undefined, dir).then(() => 'reviewed', (error: Error) => error.message);
      expect(await runReviewRepair('prose', 'closed', ctx, undefined, dir).then(() => 'reviewed', (error: Error) => error.message)).toBe(direct);
      return { outcome, direct, engine };
    };
    const off = expect.stringContaining('agon: off');
    const onlyOpen = expect.stringContaining('allows only open');
    expect(await asked('agon: off')).toEqual({ outcome: off, direct: off, engine: undefined });
    expect(await asked('agon: restricted\nagon_engines: open')).toEqual({ outcome: 'reviewed', direct: onlyOpen, engine: 'open' });
    expect(await asked('agon: restricted\nagon_engines: open', 'closed')).toEqual({ outcome: onlyOpen, direct: onlyOpen, engine: undefined });
    expect(await asked('agon: full')).toEqual({ outcome: 'reviewed', direct: 'reviewed', engine: 'closed' });
  });

  it.each([['/review', handleReviewMany], ['/review role', handleReviewRoles]] as const)('%s sends the text of a closed commit, or asks an engine that is not allowed', async (_name, handle) => {
    dir = mkdtempSync(join(tmpdir(), 'agon-wt-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const save = (spec: string) => { writeFileSync(join(dir!, '.spec'), spec); git('add', '-A'); git('commit', '-q', '-m', 'next'); return git('rev-parse', 'HEAD'); };
    mkdirSync(join(process.env.AGON_HOME!, 'chats'), { recursive: true });
    git('init', '-q', '-b', 'main');
    save('agon: full');
    const closed = save('agon: off');
    const open = save('agon: restricted\nagon_engines: one, two');
    const last = save('agon: restricted\nagon_engines: one, two\npreset: team');
    const review = async (target: string, named?: string[]) => {
      const asked: string[] = [];
      const messages: string[] = [];
      const registry = { get: (id: string) => ({ id, name: id, review: { args: [] } }), resolveId: (id: string) => id, isAvailable: () => true, partitionRoster: (active: string[]) => ({ active, removed: [] }) };
      const ctx = { config: { reviewFileContext: false }, activeEngines: () => ['closed', 'one', 'two'], registry, setActiveAbort: () => undefined, chatSession: { id: 'review-policy', messages: [] },
        adapter: { dispatch: async (call: { engine: { id: string } }) => { asked.push(call.engine.id); return { stdout: VALID_FINDINGS, exitCode: 0 }; } } } as any;
      setSessionRoot(dir!);
      try { await handle((event: any) => { if (event.message) messages.push(`${event.type}: ${event.message}`); }, ctx, target, named); } finally { _resetSessionRootForTests(); }
      return { asked: asked.sort(), messages: messages.join('\n') };
    };
    for (const target of [`commit:${closed}`, `commit:${open}`]) expect(await review(target), target).toEqual({ asked: [], messages: expect.stringContaining('agon: off') });
    expect(await review(`commit:${last}`)).toEqual({ asked: ['one', 'two'], messages: expect.stringMatching(/warning: repository policy: .*left out: closed/) });
    expect(await review(`commit:${last}`, ['one', 'closed'])).toEqual({ asked: [], messages: expect.stringContaining('error: Refusing to send this code to closed') });
  });
});
