import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, unlinkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as engineRuntime from '@kernlang/agon-support-engine-runtime';
import * as worktreeSupport from '@kernlang/agon-support-worktree';
import type { ModServices } from '@kernlang/agon-mod-api';
import type { ForgeModServices } from '@kernlang/agon-mod-forge';
import { createMod, runGoal, runGoalSupervisor } from './implementation.js';
import { createGoalHostServices } from './host.js';
import { createGoalJournalStore, createJournal, addTasks } from './journal.js';
import { createSessionWorktree, findSessionWorktree, worktreePathFor, rehydrateSessionWorktree } from '@kernlang/agon-support-worktree';
import type { WorktreeSessionRuntime } from '@kernlang/agon-support-worktree';
import { WriterFence } from '@kernlang/agon-kernel';
import { withForgeHost } from '../../../tests/helpers/forge-host.js';

function repo(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'agon-goal-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd });
  execFileSync('git', ['config', 'user.email', 'g@example.invalid'], { cwd });
  execFileSync('git', ['config', 'user.name', 'G'], { cwd });
  writeFileSync(join(cwd, 'base.txt'), 'base\n');
  execFileSync('git', ['add', '.'], { cwd });
  execFileSync('git', ['commit', '-m', 'base'], { cwd });
  return cwd;
}

afterEach(() => vi.restoreAllMocks());

function withoutForgeCleanupGrace(services: ForgeModServices): ForgeModServices {
  const open = services.forge.open.bind(services.forge);
  return { ...services, forge: { ...services.forge, open: async context => {
    const opened = await open(context);
    return { ...opened, effects: { ...opened.effects, cleanupGraceMs: 0 } };
  } } };
}

function harness(hostOptions: Partial<Parameters<typeof createGoalHostServices>[0]> = {},
  implementationCost?: (engineId: string, tokens: number) => number,
  home = mkdtempSync(join(tmpdir(), 'agon-goal-home-'))) {
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const runtime: WorktreeSessionRuntime = {
    getAgonHome: () => home, ensureAgonHome: () => undefined,
    worktreeAddOnBranch(root, path, branch, base, _link, fresh) {
      if (fresh) git(root, ['worktree', 'add', '-b', branch, path, base ?? 'HEAD']);
      else git(root, ['worktree', 'add', path, branch]);
      return path;
    },
    worktreeRemoveBestEffort: (root, path) => { git(root, ['worktree', 'remove', '--force', path]); },
    linkWorktreeNodeModules: () => undefined, hydrateWorktreeBuildArtifacts: () => undefined,
    absoluteGitDir: cwd => git(cwd, ['rev-parse', '--absolute-git-dir']),
    isDirty: cwd => Boolean(git(cwd, ['status', '--porcelain'])),
    worktreePrune: cwd => { git(cwd, ['worktree', 'prune']); },
  };
  const worktrees = {
      createSessionWorktree: options => createSessionWorktree(options, runtime),
      findSessionWorktree: (root, branch) => findSessionWorktree(root, branch, runtime),
      worktreePathFor: (root, branch) => worktreePathFor(root, branch, runtime),
      rehydrateSessionWorktree: vi.fn((root: string, branch: string) => rehydrateSessionWorktree(root, branch, runtime)),
  } satisfies Parameters<typeof createGoalHostServices>[0]['worktrees'];
  const oracleEffects: NonNullable<Parameters<typeof createGoalHostServices>[0]['oracleEffects']> = {
      path: (...parts) => join(home, ...parts), ensureHome: () => undefined,
      spawnWithTimeout: engineRuntime.spawnWithTimeout,
      resolveWithin: worktreeSupport.resolveWithinRoot,
      worktreeCreate: (root, path, sha) => { git(root, ['worktree', 'add', '--detach', path, sha]); return path; },
      worktreeRemoveBestEffort: runtime.worktreeRemoveBestEffort,
  };
  const goal = createGoalHostServices({
    oracleEffects,
    journalEffects: { path: (...parts) => join(home, ...parts), ensureHome: () => undefined },
    acquireWriter: id => WriterFence.acquire(join(home, `${id}.lock`), `agon.goal:${id}`),
    captureAuthority: () => () => undefined,
    worktrees,
    ...hostOptions,
  });
  const state = new Map<string, any>();
  const dispatch = vi.fn(async (_id: string, prompt: string, context: any, options: any) => {
    if (options.mode === 'agent') {
      if (prompt.includes('TASK first')) writeFileSync(join(context.cwd, 'first.ts'), 'export const first = true;\n');
      else writeFileSync(join(context.cwd, 'second.ts'), 'export const second = true;\n');
      return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
    }
    return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
  });
  const finish = vi.fn(async () => undefined);
  const writeArtifact = vi.fn(async () => undefined);
  const services = {
    goal,
    identity: { id: 'agon.goal', version: '1.0.0', contentHash: `sha256:${'a'.repeat(64)}` },
    source: 'bundled',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    receipts: { record: vi.fn(async () => 'goal-r') },
    permissions: { check: vi.fn(async () => 'allow') },
    state: {
      read: vi.fn(async (key: string) => state.get(key)),
      write: vi.fn(async (key: string, value: any) => { state.set(key, value); }),
    },
    runs: {
      start: vi.fn(async (mode: string) => ({ id: `${mode}-run`, path: mkdtempSync(join(home, `${mode}-run-`)), mode, startedAt: '2026-01-01T00:00:00Z' })),
      finish, writeArtifact,
    },
    engines: { listActive: vi.fn(async () => ['builder', 'reviewer']), dispatch },
  } as unknown as ModServices;
  return { state, dispatch, finish, writeArtifact, services: withoutForgeCleanupGrace(withForgeHost(services, false, implementationCost)), goal, worktrees, oracleEffects };
}

const context = (cwd: string) => ({
  invocationId: 'g', cwd, platform: 'darwin-arm64' as const,
  signal: new AbortController().signal, config: {},
});

const PREPARED = 'goal prepared before first task';

/** Stop a real launch right after its durable setup, so a test can resume or inspect it. */
async function prepareGoal(input: Record<string, unknown>, cwd: string, h: ReturnType<typeof harness>) {
  vi.mocked(h.services.runs!.start).mockRejectedValueOnce(new Error(PREPARED));
  await expect(runGoal({ ...input, dryRun: false } as any, context(cwd), h.services)).rejects.toThrow(PREPARED);
}

/** A supervised child that exits cleanly after setup, as a child with nothing left to do would. */
async function runPreparedChild(input: Record<string, unknown>, cwd: string, h: ReturnType<typeof harness>) {
  vi.mocked(h.services.runs!.start).mockReset();
  vi.mocked(h.services.runs!.start).mockRejectedValueOnce(new Error(PREPARED));
  try { return await runGoal(input as any, context(cwd), h.services); }
  catch (error) {
    if (error instanceof Error && error.message === PREPARED) return { exitCode: 0, stdout: '', stderr: '' };
    throw error;
  }
}

describe('physical goal mod', () => {
  it('a redirected goal shows progress on stderr instead of looking hung, and stdout stays the final JSON', async () => {
    const cwd = repo(); const h = harness();
    const commands: Record<string, any> = {};
    const registrar = new Proxy({}, { get: (_target, kind) => (surface: string, entry: any) => {
      if (kind === 'command') commands[surface] = entry;
      return () => undefined;
    } });
    await createMod(h.services as any).activate(registrar as any);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const out = await commands.cli.run({ intent: 'visible run', gate: 'true', requireTests: false, oracleGate: 'off', engine: 'builder', reviewEngines: 'reviewer' }, context(cwd));
    const lines = stderr.mock.calls.map(call => String(call[0]));
    stderr.mockRestore();
    expect(lines.some(line => line.startsWith('[goal] task-start'))).toBe(true);
    expect(lines.filter(line => line.startsWith('[goal] task-start'))).toHaveLength(1);
    expect(JSON.parse(out.stdout).state.id).toBe('visible-run');
  });

  it('dry run leaves the repository without a branch, worktree or state, and does not block the real launch', async () => {
    const cwd = repo(); const h = harness();
    const snapshot = () => ['for-each-ref', 'worktree list --porcelain', 'status --porcelain --ignored']
      .map(command => execFileSync('git', command.split(' '), { cwd, encoding: 'utf8' })).join('\n');
    const before = snapshot();
    const input = { intent: 'pure preview', gate: 'test -f base.txt && touch gate-ran-here', requireTests: false };
    const out = await runGoal({ ...input, dryRun: true }, context(cwd), h.services);
    expect(out.exitCode, out.stderr).toBe(0);
    expect(snapshot()).toBe(before);
    expect(out.result).toMatchObject({ dryRun: true, baseline: { exitCode: 0 }, state: { id: 'pure-preview', status: 'planned' } });
    expect(existsSync(join(cwd, '.git', 'worktrees'))).toBe(false);
    expect(h.services.state.write).not.toHaveBeenCalled();
    expect(h.services.runs?.start).not.toHaveBeenCalled();
    expect(existsSync(h.oracleEffects.path('goals', 'pure-preview'))).toBe(false);

    const red = await runGoal({ ...input, gate: 'false', dryRun: true }, context(cwd), h.services);
    expect(red.failure?.code).toBe('GOAL_BASELINE_RED');
    expect(snapshot()).toBe(before);

    const real = await runGoal({ ...input, gate: 'true', dryRun: false }, context(cwd), h.services);
    expect(real.stderr ?? '').not.toContain('already exists');
    expect(execFileSync('git', ['branch', '--list', 'goal/pure-preview'], { cwd, encoding: 'utf8' })).toContain('goal/pure-preview');
  });

  it('does not create a fresh goal when explicit resume has no saved state', async () => {
    const cwd = repo(); const h = harness();
    const open = vi.spyOn(h.goal, 'open');
    const resumed = await runGoal({ id: 'missing-history', intent: 'retained goal', gate: 'true',
      resume: true, dryRun: true }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(1);
    expect(resumed.stderr).toContain('Cannot resume unknown goal');
    expect(h.services.state.write).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['override', 'historical'] as const)('resolves the saved attempt limit: %s', async kind => {
    const cwd = repo(); const h = harness();
    const input = { intent: 'retry policy', gate: 'true', engine: 'builder', reviewEngines: 'reviewer',
      oracleGate: 'off', requireTests: false };
    await prepareGoal({ ...input, maxAttempts: 1 }, cwd, h);
    if (kind === 'historical') delete h.state.get('goals/retry-policy').payload.maxAttempts;
    else await prepareGoal({ ...input, resume: true, maxAttempts: 2 }, cwd, h);
    h.dispatch.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'fixture implementation failure', timedOut: false });
    const resumed = await runGoal({ ...input, resume: true }, context(cwd), h.services);
    const expected = kind === 'historical' ? 3 : 2;
    expect((resumed.result as any).state.tasks[0].attempts).toBe(expected);
    expect(h.dispatch).toHaveBeenCalledTimes(expected);
    expect(h.state.get('goals/retry-policy').payload.maxAttempts).toBe(expected);
  });

  it.each([null, '2', 0, -1, 1.5, 21])('rejects malformed saved attempt limit %j without dispatch', async maxAttempts => {
    const cwd = repo(); const h = harness();
    const input = { intent: 'bad retry policy', gate: 'true', engine: 'builder' };
    await prepareGoal(input, cwd, h);
    h.state.get('goals/bad-retry-policy').payload.maxAttempts = maxAttempts;
    const before = JSON.stringify(h.state.get('goals/bad-retry-policy'));
    const open = vi.spyOn(h.goal, 'open');
    vi.mocked(h.services.state.write).mockClear();
    for (const override of [{}, { maxAttempts: 2, supervised: true }]) {
      const resumed = await runGoal({ ...input, ...override, resume: true }, context(cwd), h.services);
      expect(resumed.exitCode).toBe(1);
      expect(resumed.stderr).toContain('saved maxAttempts');
    }
    expect(open).not.toHaveBeenCalled();
    expect(h.services.state.write).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(JSON.stringify(h.state.get('goals/bad-retry-policy'))).toBe(before);
  });

  it.each([[0, 1], [21, 20]])('persists the clamped saved attempt limit %i as %i', async (requested, expected) => {
    const cwd = repo(); const h = harness();
    const input = { intent: 'clamped retries', gate: 'true', dryRun: true };
    await prepareGoal({ ...input, maxAttempts: requested }, cwd, h);
    const resumed = await runGoal({ ...input, resume: true }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect((resumed.result as any).state.maxAttempts).toBe(expected);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('does not retry exhausted tasks after lowering the saved attempt limit', async () => {
    const cwd = repo(); const h = harness();
    const input = { intent: 'lower retries', gate: 'true', engine: 'builder', reviewEngines: 'reviewer',
      oracleGate: 'off', requireTests: false };
    h.dispatch.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'fixture implementation failure', timedOut: false });
    const first = await runGoal({ ...input, maxAttempts: 2 }, context(cwd), h.services);
    expect((first.result as any).state.tasks[0].attempts).toBe(2);
    h.dispatch.mockClear();
    const resumed = await runGoal({ ...input, maxAttempts: 1, resume: true }, context(cwd), h.services);
    expect((resumed.result as any).state.tasks[0].attempts).toBe(2);
    expect(h.state.get('goals/lower-retries').payload.maxAttempts).toBe(1);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('retains the saved attempt limit when resuming without an override', async () => {
    const cwd = repo(); const h = harness();
    const input = { intent: 'saved retry limit', gate: 'true', engine: 'builder', reviewEngines: 'reviewer',
      oracleGate: 'off', requireTests: false };
    await prepareGoal({ ...input, maxAttempts: 1 }, cwd, h);
    h.dispatch.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'fixture implementation failure', timedOut: false });
    const resumed = await runGoal({ ...input, resume: true }, context(cwd), h.services);
    expect((resumed.result as any).state.tasks[0].attempts).toBe(1);
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect(h.state.get('goals/saved-retry-limit').payload.maxAttempts).toBe(1);
  });

  it.each(['valid', 'corrupt', 'null', 'array', 'number', 'encoding', 'missing', 'wrong-id', 'malformed', 'malformed-task', 'unknown-status', 'revoked', 'revoked-after-read', 'modern'] as const)('reads historical Goal status without changing journal bytes: %s', async kind => {
    const cwd = repo();
    const home = mkdtempSync(join(tmpdir(), 'agon-goal-history-'));
    let revoked = kind === 'revoked';
    const h = harness({
      captureAuthority: () => () => { if (revoked) throw new Error('generation revoked'); },
      journalEffects: { path: (...parts) => {
        if (kind === 'revoked-after-read') revoked = true;
        return join(home, ...parts);
      }, ensureHome: () => { throw new Error('status must not initialize storage'); } },
    }, undefined, home);
    if (kind === 'modern') vi.spyOn(h.goal, 'open').mockImplementation(() => { throw new Error('historical state must not be consulted'); });
    const store = createGoalJournalStore({ path: (...parts) => join(home, ...parts), ensureHome: () => undefined });
    const state = addTasks(createJournal({ goalId: 'historical', intent: 'saved work', branch: 'goal/historical',
      gate: 'true', queueSource: 'queue.json', maxAttempts: 2, budgetUsd: 5, maxHours: 1, supervised: false }),
    [{ id: 'one', source: 'retained task' }]);
    if (kind !== 'missing') store.saveJournal(state);
    const path = store.journalPath('historical');
    if (kind === 'corrupt') writeFileSync(path, '{broken');
    if (kind === 'null') writeFileSync(path, 'null');
    if (kind === 'array') writeFileSync(path, '[]');
    if (kind === 'number') writeFileSync(path, '0');
    if (kind === 'encoding') writeFileSync(path, Buffer.from([34, 255, 34]));
    if (kind === 'wrong-id') writeFileSync(path, JSON.stringify({ ...state, spec: { ...state.spec, goalId: 'another' } }));
    if (kind === 'malformed') writeFileSync(path, JSON.stringify({ ...state, tasks: null }));
    if (kind === 'malformed-task') writeFileSync(path, JSON.stringify({ ...state, tasks: [{}] }));
    if (kind === 'unknown-status') writeFileSync(path, JSON.stringify({ ...state, tasks: [{ ...state.tasks[0], status: 'finished-maybe' }] }));
    const modern = { id: 'historical', tasks: [{ id: 'modern', status: 'done' }] };
    if (kind === 'modern') h.state.set('goals/historical', modern);
    const before = kind === 'missing' ? undefined : readFileSync(path);
    const out = await runGoal({ id: 'historical', status: true }, context(cwd), h.services);
    expect(out.exitCode).toBe(kind === 'valid' || kind === 'modern' ? 0 : 1);
    if (kind === 'valid') {
      expect(out.stdout).toContain('Intent: saved work');
      expect(out.stdout).toContain('1 remaining');
      expect(out.result).toEqual({ format: 'legacy-journal', state: JSON.parse(before!.toString()) });
    }
    if (kind === 'modern') expect(out.result).toMatchObject({ state: modern, counts: { done: 1 } });
    if (kind === 'wrong-id') expect(out.stderr).toContain('identity does not match');
    if (kind === 'corrupt') {
      expect(out.stderr).toContain('Cannot read historical Goal');
      expect(out.stderr).toContain('invalid JSON');
      expect(out.stderr).not.toContain('{broken');
      expect(out.stderr).not.toContain('No persisted goal');
    }
    if (kind === 'missing') expect(out.stderr).toContain('No persisted goal');
    if (kind === 'null' || kind === 'array' || kind === 'number') expect(out.stderr).toContain('must contain an object');
    if (kind === 'encoding') expect(out.stderr).toContain('UTF-8');
    if (kind === 'revoked' || kind === 'revoked-after-read') expect(out.stderr).toContain('generation revoked');
    if (before) expect(readFileSync(path)).toEqual(before);
    else expect(existsSync(path)).toBe(false);
    expect(h.state.size).toBe(kind === 'modern' ? 1 : 0);
    expect(h.services.state.write).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.services.runs.start).not.toHaveBeenCalled();
  });

  it.each(['default', 'explicit', 'explicit-single', 'hint-error'])('uses existing Goal roster policy (%s)', async mode => {
    const cwd = repo();
    const implementationHints = vi.fn(() => {
      if (mode === 'hint-error') throw new Error('routing unavailable');
      return { flow: 'quick-fix', forgeScope: 'none', escalationHint: 'self' };
    });
    const h = harness({ implementationHints });
    const out = await runGoal({ intent: 'small edit', gate: 'true', requireTests: false, maxAttempts: 1,
      ...(mode === 'explicit' ? { engines: ['builder', 'reviewer'] } : {}),
      ...(mode === 'explicit-single' ? { engine: 'reviewer' } : {}),
    }, context(cwd), h.services);
    expect(out.exitCode, JSON.stringify(out)).toBe(0);
    expect(implementationHints).toHaveBeenCalledTimes(mode.startsWith('explicit') ? 0 : 1);
    const competitors = h.dispatch.mock.calls.filter(call => call[3].mode === 'agent').map(call => call[0]);
    expect(competitors).toEqual(mode === 'default' ? ['builder'] : mode === 'explicit-single' ? ['reviewer'] : ['builder', 'reviewer']);
  });

  it('restores the full Goal roster for repair after a narrowed attempt', async () => {
    const cwd = repo();
    const implementationHints = vi.fn(() => ({ flow: 'quick-fix', forgeScope: 'none', escalationHint: 'self' }));
    const h = harness({ implementationHints });
    const dispatch = h.dispatch.getMockImplementation()!;
    let implementations = 0;
    h.dispatch.mockImplementation(async (engine, prompt, invocation, options) => {
      if (options.mode === 'agent') {
        implementations++;
        if (implementations === 1) unlinkSync(join(invocation.cwd, 'base.txt'));
        else writeFileSync(join(invocation.cwd, 'base.txt'), 'repaired\n');
      }
      return dispatch(engine, prompt, invocation, options);
    });
    const out = await runGoal({ intent: 'retry routed edit', gate: 'test -f base.txt', requireTests: false,
      maxAttempts: 2 }, context(cwd), h.services);
    expect(out.exitCode, JSON.stringify(out)).toBe(0);
    expect(implementationHints).toHaveBeenCalledTimes(1);
    expect(h.dispatch.mock.calls.filter(call => call[3].mode === 'agent').map(call => call[0]))
      .toEqual(['builder', 'builder', 'reviewer']);
    const forgeCompletions = h.finish.mock.calls.filter(call => (call[1] as any).mode === 'forge');
    expect(forgeCompletions.map(call => (call[1] as any).engines)).toEqual([['builder'], ['builder', 'reviewer']]);
  });

  it.each(['hints', 'judge'])('refuses stale Goal routing effects after revocation during %s', async phase => {
    const cwd = repo(); let revoked = false;
    const h = harness({
      captureAuthority: () => () => { if (revoked) throw new Error('routing generation revoked'); },
      implementationHints: () => {
        if (phase === 'hints') revoked = true;
        return { flow: 'forge-full', forgeScope: 'full', escalationHint: 'forge' };
      },
    });
    const write = h.services.state.write;
    h.services.state.write = async (key, value) => { expect(revoked).toBe(false); return write(key, value); };
    h.dispatch.mockImplementation(async () => {
      revoked = true;
      return { exitCode: 0, stdout: '["reviewer"]', stderr: '', timedOut: false };
    });
    await expect(runGoal({ intent: 'revoked routing', gate: 'true', requireTests: false, maxAttempts: 1 }, context(cwd), h.services))
      .rejects.toThrow('routing generation revoked');
    expect(h.dispatch).toHaveBeenCalledTimes(phase === 'judge' ? 1 : 0);
    expect(h.dispatch.mock.calls.some(call => call[3].mode === 'agent')).toBe(false);
  });

  it.each(['subset', 'alias', 'empty', 'malformed', 'timeout', 'failed', 'throws', 'budget', 'cancel', 'usage-budget', 'reported-budget'])('handles Goal routing escalation (%s)', async mode => {
    const cwd = repo(); const abort = new AbortController();
    const h = harness({ implementationHints: () => ({ flow: 'forge-full', forgeScope: 'full', escalationHint: 'forge' }) }, () => 0.5);
    const budgetCase = ['budget', 'usage-budget', 'reported-budget'].includes(mode);
    if (mode === 'reported-budget') {
      const open = h.services.forge.open.bind(h.services.forge);
      vi.spyOn(h.services.forge, 'open').mockImplementation(async invocation => {
        const host = await open(invocation);
        return { ...host, effects: { ...host.effects, stages: { ...host.effects.stages,
          estimateCostCacheAware: (_engine, prompt, response, cached) => {
            expect([prompt, response, cached]).toEqual([100, 25, 80]); return 0.5;
          },
        } } };
      });
    }
    if (mode === 'alias') h.services.engines.resolveRequested = async ids => ids.map(id => id === 'review-alias' ? 'reviewer' : id);
    const dispatch = h.dispatch.getMockImplementation()!;
    let routed = 0;
    h.dispatch.mockImplementation(async (engine, prompt, invocation, options) => {
      if (!prompt.startsWith('Select competitors')) return dispatch(engine, prompt, invocation, options);
      routed++;
      expect(engine).toBe('reviewer');
      expect(options.textOnly).toBe(true);
      if (mode === 'throws') throw new Error('routing provider unavailable');
      if (mode === 'cancel') abort.abort(new Error('routing cancelled'));
      return { exitCode: mode === 'failed' ? 1 : 0, timedOut: mode === 'timeout', stderr: '',
        stdout: mode === 'empty' ? '[]' : mode === 'malformed' ? '[1]' : mode === 'alias' ? '["review-alias"]' : '["reviewer","unknown","reviewer"]',
        ...(mode === 'reported-budget' ? { usage: { promptTokens: 100, completionTokens: 25, totalTokens: 125, cachedInputTokens: 80, source: 'sdk' } }
          : mode === 'usage-budget' ? {} : { costUsd: 999 }) };
    });
    const pending = runGoal({ id: 'routing', intent: 'large change', gate: 'true', requireTests: false,
      maxAttempts: 1, judge: 'reviewer', ...(budgetCase ? { budget: 0.4 } : {}),
    }, { ...context(cwd), signal: abort.signal }, h.services);
    if (mode === 'cancel') await expect(pending).rejects.toThrow('routing cancelled');
    else {
      const out = await pending;
      expect(out.exitCode, JSON.stringify(out)).toBe(budgetCase ? 1 : 0);
      const state = (out.result as any).state;
      expect(state.spentUsd).toBeCloseTo(budgetCase ? 0.5 : ['subset', 'alias', 'throws'].includes(mode) ? 1 : 1.5);
      if (budgetCase) expect(state.tasks[0].attempts).toBe(0);
      if (mode === 'reported-budget') {
        const accounted = JSON.parse(state.events.find(event => event.type === 'implementation-route-accounted').detail);
        expect(accounted.usage).toMatchObject({ prompt: 100, response: 25, total: 125, cachedInputTokens: 80, source: 'sdk' });
      }
    }
    expect(routed).toBe(1);
    const competitors = h.dispatch.mock.calls.filter(call => call[3].mode === 'agent').map(call => call[0]);
    expect(competitors).toEqual(budgetCase || mode === 'cancel' ? [] : ['subset', 'alias'].includes(mode) ? ['reviewer'] : ['builder', 'reviewer']);
    if (mode === 'cancel') expect(h.state.get('goals/routing').payload.spentUsd).toBe(0.5);
    if (mode === 'subset') expect(h.writeArtifact.mock.calls.some(call => call[1] === 'routing-response.json')).toBe(true);
  });

  it.each(['implementation', 'oracle'])('recovers completed Forge work after real process death before accounting (%s)', async purpose => {
    const fixture = process.env.AGON_GOAL_PROCESS_FIXTURE;
    if (fixture) {
      const cwd = readFileSync(join(fixture, 'repository.txt'), 'utf8');
      const statePath = join(fixture, 'state.json');
      const killedRun = process.env.AGON_GOAL_PROCESS_PHASE === 'kill';
      const h = harness({ acquireWriter: async id => {
        const path = join(fixture, 'goal.lock');
        try { return await WriterFence.acquire(path, `agon.goal:${id}`); }
        catch (error) {
          if ((error as { code?: string }).code !== 'MOD_HOST_BUSY') throw error;
          return WriterFence.recoverStale(path, `agon.goal:${id}`);
        }
      } }, () => 0.25, fixture);
      vi.mocked(h.services.state.read).mockImplementation(async () =>
        existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : undefined);
      vi.mocked(h.services.state.write).mockImplementation(async (_key, value) => {
        if (killedRun && (value as any).payload.tasks[0].competition?.costAccounted) {
          process.kill(process.pid, 'SIGKILL');
          await new Promise(() => {});
        }
        writeFileSync(statePath, JSON.stringify(value));
      });
      h.dispatch.mockImplementation(async (_id, _prompt, invocation, options) => {
        if (options.mode === 'agent') {
          if (!killedRun) {
            if (purpose === 'oracle') expect(existsSync(join(invocation.cwd, 'progress.txt'))).toBe(false);
            else expect(readFileSync(join(invocation.cwd, 'progress.txt'), 'utf8')).toBe('retained\n');
          }
          writeFileSync(join(invocation.cwd, 'progress.txt'), killedRun ? 'retained\n' : 'recovered\n');
        }
        return { exitCode: 0, stdout: options.mode === 'agent' ? 'done'
          : '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
      });
      const out = await runGoal({ id: 'real-death', intent: 'real process death', gate: 'true',
        tasks: [{ id: 'x', source: 'Implement progress', ...(purpose === 'oracle' ? { verify: 'test -f progress.txt' } : {}) }],
        oracleGate: killedRun ? 'warn' : 'off',
        engine: 'builder', requireTests: false, maxAttempts: 2, resume: !killedRun,
      }, context(cwd), h.services);
      expect(killedRun).toBe(false);
      expect(out.exitCode, JSON.stringify(out)).toBe(0);
      return;
    }
    const root = mkdtempSync(join(tmpdir(), 'agon-goal-process-'));
    const cwd = repo();
    writeFileSync(join(root, 'repository.txt'), cwd);
    const run = (phase: string) => spawnSync(process.execPath, [join(process.cwd(), 'node_modules/vitest/vitest.mjs'),
      'run', 'packages/mod-goal/src/implementation.test.ts', '-t',
      `recovers completed Forge work after real process death before accounting \\(${purpose}\\)`,
      '--pool=threads', '--maxWorkers=1', '--minWorkers=1'], {
      cwd: process.cwd(), env: { ...process.env, AGON_GOAL_PROCESS_FIXTURE: root, AGON_GOAL_PROCESS_PHASE: phase },
      encoding: 'utf8', timeout: 20_000,
    });
    const killed = run('kill');
    expect(killed.signal, `${killed.stdout}\n${killed.stderr}`).toBe('SIGKILL');
    const interrupted = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).payload;
    expect(interrupted.spentUsd).toBe(0);
    expect(interrupted.tasks[0].competition.costAccounted).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(interrupted.tasks[0].competition.run.path, 'manifest.json'), 'utf8'));
    expect(manifest.status).toBe('completed');
    expect(existsSync(join(interrupted.tasks[0].worktree.path, 'progress.txt'))).toBe(false);
    const resumed = run('resume');
    expect(resumed.status, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
    const saved = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).payload;
    expect(saved.status).toBe('done');
    expect(saved.spentUsd).toBeCloseTo(0.5);
    expect(saved.tasks[0].competition).toBeUndefined();
    expect(saved.tasks[0].attempts).toBe(purpose === 'oracle' ? 1 : 2);
    expect(readFileSync(join(saved.worktree.path, 'progress.txt'), 'utf8')).toBe('recovered\n');
    expect(existsSync(join(cwd, 'progress.txt'))).toBe(false);
    expect(existsSync(join(root, 'goal.lock'))).toBe(false);
  });

  it.each(['budget', 'maxHours', 'maxAttempts', 'gateTimeout', 'maxNoProgress',
    'maxParkStreak', 'breakerWindow', 'breakerMinSuccessRate', 'timeout', 'thinkSteps',
    'mutationHighSignalMax', 'mutationSurvivorRatio', 'mutationFloor', 'maxRestarts']
    .flatMap(key => ['invalid', Number.NaN, Number.POSITIVE_INFINITY, -1, true, [], null]
      .map(value => ({ key, value }))))('rejects invalid numeric option $key=$value before effects', async ({ key, value }) => {
    const h = harness();
    const out = await runGoal({ intent: 'invalid limits', gate: 'true', dryRun: true, [key]: value }, context('/not-a-repository'), h.services);
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain(key);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.services.state.write).not.toHaveBeenCalled();
    expect(h.services.runs!.start).not.toHaveBeenCalled();
  });

  it.each(['improved', 'no-critiques', 'unchanged', 'tracker-failure'])('accounts for real Forge synthesis work (%s)', async outcome => {
    const cwd = repo(); const h = harness({}, () => 0.25);
    const open = h.services.forge.open.bind(h.services.forge);
    vi.spyOn(h.services.forge, 'open').mockImplementation(async invocation => {
      const host = await open(invocation);
      let tracked = 0;
      return { ...host, effects: { ...host.effects,
        loadConfig: path => ({ ...host.effects.loadConfig(path), forgeEnableSynthesis: true }),
        tracker: { ...host.effects.tracker, record: (engine, input) => {
          tracked++;
          if (outcome === 'tracker-failure' && tracked >= 3) throw new Error('fixture tracker unavailable');
          return host.effects.tracker.record(engine, input);
        } },
      } };
    });
    let refinements = 0; let critiques = 0;
    h.dispatch.mockImplementation(async (engine, prompt, invocation, options) => {
      let stdout = '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```';
      if (prompt.includes('Apply valid critiques to improve your implementation')) {
        refinements++;
        expect(engine).toBe('reviewer');
        if (outcome !== 'unchanged') writeFileSync(join(invocation.cwd, 'output.txt'), 'synthesized\n');
        stdout = 'refined';
      } else if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'output.txt'), `${engine}\n`.repeat(200));
        stdout = 'implemented';
      } else if (prompt.includes('Review the following diff from')) {
        critiques++;
        stdout = outcome === 'no-critiques' ? '[]'
          : JSON.stringify([{ file: 'output.txt', problem: 'Repeated output', minimal_fix: 'Use one line' }]);
      }
      return { exitCode: 0, stdout, stderr: '', timedOut: false };
    });
    const out = await runGoal({ id: 'synthesized', intent: 'synthesize output', gate: 'true',
      engines: ['builder', 'reviewer'], judge: 'reviewer', reviewEngines: 'reviewer',
      requireTests: false, maxAttempts: 1,
    }, context(cwd), h.services);
    expect(out.exitCode, JSON.stringify(out)).toBe(0);
    expect(refinements).toBe(outcome === 'no-critiques' ? 0 : 1);
    expect(critiques).toBe(1);
    const state = (out.result as any).state;
    const output = readFileSync(join(state.worktree.path, 'output.txt'), 'utf8');
    if (outcome === 'improved' || outcome === 'tracker-failure') expect(output).toBe('synthesized\n');
    else expect(['builder\n'.repeat(200), 'reviewer\n'.repeat(200)]).toContain(output);
    expect(existsSync(join(cwd, 'output.txt'))).toBe(false);
    expect(state.spentUsd).toBeCloseTo(outcome === 'no-critiques' ? 0.75 : 1);
  });

  it.each(['maxAttempts', 'maxNoProgress', 'maxParkStreak', 'breakerWindow',
    'thinkSteps', 'mutationHighSignalMax', 'mutationFloor', 'maxRestarts'])('rejects fractional counter %s', async key => {
    const h = harness();
    const out = await runGoal({ intent: 'fractional limit', gate: 'true', dryRun: true, [key]: 1.5 }, context('/not-a-repository'), h.services);
    expect(out).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(key) });
    expect(h.services.state.write).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves finite limits and zero/unlimited settings (strings=%s)', async strings => {
    const cwd = repo(); const h = harness();
    const values = { budget: 0, maxHours: 0, maxAttempts: 3, gateTimeout: 1.5,
      maxNoProgress: 5, maxParkStreak: 0, breakerWindow: 0, breakerMinSuccessRate: 0.125,
      thinkSteps: 8, mutationHighSignalMax: 0, mutationSurvivorRatio: 0.15,
      mutationFloor: 3, maxRestarts: 0 };
    const limits = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, strings ? String(value) : value]));
    const out = await runGoal({ intent: 'valid limits', gate: 'true', dryRun: true, timeout: '', ...limits }, context(cwd), h.services);
    expect(out.exitCode, out.stderr).toBe(0);
    expect((out.result as any).state).toMatchObject({ budgetUsd: 0, maxHours: 0 });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['bad', Number.POSITIVE_INFINITY, 1.5])('refuses invalid supervised restart limit %s without spawning', async maxRestarts => {
    const runtime = { nodeExec: 'node', agonEntry: '/fixture/agon.js', interrupted: () => false,
      runChild: vi.fn(), wait: vi.fn(), dispose: vi.fn() };
    const out = await runGoalSupervisor({ intent: 'bad restarts', maxRestarts }, runtime);
    expect(out).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('maxRestarts') });
    expect(runtime.runChild).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalledOnce();
  });

  it('retains failed plain-dispatch edits for repair without accepting the failed candidate', async () => {
    const cwd = repo(); const h = harness({}, () => 0.1);
    const open = (h.services as ForgeModServices).forge!.open;
    const services = { ...h.services, forge: { async open(invocation: Parameters<typeof open>[0]) {
      const opened = await open(invocation);
      return { ...opened, adapter: { ...opened.adapter, dispatchAgent: undefined } };
    } } };
    let repair = false;
    h.dispatch.mockImplementation(async (id, _prompt, invocation) => {
      if (id === 'builder') {
        if (!repair) {
          writeFileSync(join(invocation.cwd, 'partial.txt'), 'retain me\n');
          return { exitCode: 1, stdout: 'unfinished', stderr: 'dispatch failed', timedOut: false };
        }
        expect(readFileSync(join(invocation.cwd, 'partial.txt'), 'utf8')).toBe('retain me\n');
        writeFileSync(join(invocation.cwd, 'repaired.txt'), 'repaired\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const first = await runGoal({ intent: 'plain dispatch recovery', engine: 'builder', reviewEngines: 'reviewer',
      gate: 'test -f base.txt', requireTests: false, maxAttempts: 1 }, context(cwd), services);
    expect(first.exitCode).toBe(1);
    const state = (first.result as any).state;
    expect(state.tasks[0].status).toBe('parked');
    expect(readFileSync(join(state.tasks[0].worktree.path, 'partial.txt'), 'utf8')).toBe('retain me\n');
    expect(state.spentUsd).toBeCloseTo(0.1);
    repair = true;
    const resumed = await runGoal({ id: 'plain-dispatch-recovery', resume: true, engine: 'builder',
      reviewEngines: 'reviewer', requireTests: false, maxAttempts: 2 }, context(cwd), services);
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    expect((resumed.result as any).state.spentUsd).toBeCloseTo(0.2);
    expect(existsSync(join(cwd, 'partial.txt'))).toBe(false);
  });

  it('runs every explicitly selected competitor through the real Forge workflow', async () => {
    const cwd = repo();
    const h = harness({}, id => id === 'builder' ? 0.2 : 0.4);
    const services = h.services;
    vi.mocked(services.runs!.start).mockImplementation(async mode => ({
      id: `${mode}-competition`, path: mkdtempSync(join(tmpdir(), `goal-${mode}-competition-`)),
      mode, startedAt: '2026-01-01T00:00:00Z',
    }));
    const out = await runGoal({ intent: 'explicit competition', engines: 'builder,reviewer',
      gate: 'test -f base.txt', requireTests: false, maxAttempts: 1 }, context(cwd), services);
    expect(out.exitCode, out.stderr).toBe(0);
    const builders = h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'agent');
    expect(new Set(builders.map(([id]) => id))).toEqual(new Set(['builder', 'reviewer']));
    expect(new Set(builders.map(([, , invocation]) => invocation.cwd)).size).toBe(2);
    for (const [, , invocation] of builders) expect(existsSync(invocation.cwd)).toBe(false);
    expect((out.result as any).state.spentUsd).toBeCloseTo(0.6);
  });

  it('waits for the fourth selected competitor after three passing results', async () => {
    const cwd = repo();
    const h = harness({}, () => 0.1);
    const engines = ['builder', 'reviewer', 'third', 'fourth'];
    vi.mocked(h.services.engines.listActive!).mockResolvedValue(engines);
    let competitionPath = '';
    const start = vi.mocked(h.services.runs!.start).getMockImplementation()!;
    vi.mocked(h.services.runs!.start).mockImplementation(async (...args) => {
      const run = await start(...args);
      if (args[0] === 'forge') competitionPath = run.path;
      return run;
    });
    h.dispatch.mockImplementation(async (id, _prompt, invocation, options) => {
      if (options.mode !== 'agent') return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
      if (id === 'fourth') {
        const deadline = Date.now() + 5000;
        while (true) {
          const manifestPath = join(competitionPath, 'manifest.json');
          const results = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')).results ?? {} : {};
          if (engines.slice(0, 3).every(engine => results[engine]?.pass)) break;
          if (Date.now() >= deadline) throw new Error('Three competitors did not finish');
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      writeFileSync(join(invocation.cwd, `${id}.ts`), 'export const answer = true;\n');
      return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'four competitors', engines: engines.join(','),
      gate: 'test -f base.txt', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode, out.stderr).toBe(0);
    const manifest = JSON.parse(readFileSync(join(competitionPath, 'manifest.json'), 'utf8'));
    for (const engine of engines) expect(manifest.results[engine]?.pass, engine).toBe(true);
    expect((out.result as any).state.spentUsd).toBeCloseTo(0.4);
  });

  it('keeps engine timeout separate from the real Forge fitness timeout', async () => {
    const cwd = repo();
    const h = harness();
    h.dispatch.mockImplementation(async (_id, _prompt, invocation, options) => {
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'slow.txt'), 'yes\n');
      return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'separate deadlines', engine: 'builder',
      gate: 'if test -f slow.txt; then sleep 3; fi', timeout: 7, gateTimeout: 1,
      requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    const starts = vi.mocked(h.services.runs!.start);
    const competition = await starts.mock.results[starts.mock.calls.findIndex(([mode]) => mode === 'forge')].value;
    const manifest = JSON.parse(readFileSync(join(competition.path, 'manifest.json'), 'utf8'));
    expect(manifest.results.builder.fitnessPassed).toBe(false);
    const implementation = h.dispatch.mock.calls.find(([, , , options]) => options.mode === 'agent');
    expect(implementation?.[3].timeoutSeconds).toBe(7);
  });

  it.each([false, true])('uses the target repository for review defaults and engine resolution (resolver=%s)', async resolver => {
    const caller = repo(), target = repo();
    const commonDir = (cwd: string) => execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8' }).trim();
    const targetGit = commonDir(target);
    const h = harness({ reviewDefaults: invocation => {
      expect(invocation.cwd).toBe(target);
      return { configuredEngines: ['target-reviewer'], localEngines: [] };
    } });
    vi.mocked(h.services.engines.listActive!).mockImplementation(async invocation =>
      commonDir(invocation.cwd) === targetGit ? ['builder', 'target-reviewer'] : ['builder', 'caller-reviewer']);
    if (resolver) (h.services.engines as any).resolveRequested = vi.fn(async (ids: string[], invocation: any) => {
      if (commonDir(invocation.cwd) !== targetGit) throw new Error('wrong resolution repository');
      return ids;
    });
    const out = await runGoal({ intent: 'target configuration', cwd: target, engine: 'builder', gate: 'test -f base.txt',
      requireTests: false, maxAttempts: 1 }, context(caller), h.services);
    expect(out.exitCode, out.stderr).toBe(0);
    expect(vi.mocked(h.services.engines.listActive!).mock.calls[0][0].cwd).toBe(target);
    expect(h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'review').map(([id]) => id)).toEqual(['target-reviewer']);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: caller, encoding: 'utf8' })).toBe('');
  });

  it.each(['cancelled', 'generation', 'lease'] as const)('propagates %s loss during engine resolution', async kind => {
    const cwd = repo(), controller = new AbortController();
    let current = true, owned = true, writes = 0;
    const h = harness({ captureAuthority: () => () => { if (!current) throw new Error('fixture authority lost'); },
      acquireWriter: async () => ({ assertOwned: async () => { if (!owned) throw new Error('fixture authority lost'); }, release: async () => {} }),
    });
    (h.services.engines as any).resolveRequested = vi.fn(async (ids: string[]) => {
      writes = vi.mocked(h.services.state.write).mock.calls.length;
      if (kind === 'cancelled') controller.abort(new Error('fixture authority lost'));
      else if (kind === 'generation') current = false;
      else owned = false;
      return ids;
    });
    await expect(runGoal({ intent: 'resolution authority', engine: 'builder', gate: 'test -f base.txt',
      requireTests: false, maxAttempts: 1 }, { ...context(cwd), signal: controller.signal }, h.services)).rejects.toThrow('fixture authority lost');
    expect(h.dispatch).not.toHaveBeenCalled();
    if (kind === 'cancelled') expect(h.state.get('goals/resolution-authority').payload.status).toBe('cancelled');
    else expect(vi.mocked(h.services.state.write).mock.calls).toHaveLength(writes);
  });

  it.each([undefined, 'reviewer-two'] as const)('honors configured review defaults and explicit override (%s)', async reviewEngines => {
    const cwd = repo();
    const h = harness({ reviewDefaults: () => ({ configuredEngines: ['reviewer-one'], localEngines: [] }) });
    vi.mocked(h.services.engines.listActive!).mockResolvedValue(['builder', 'reviewer-one', 'reviewer-two']);
    await runGoal({ intent: 'configured review panel', engine: 'builder', gate: 'test -f base.txt',
      requireTests: false, maxAttempts: 1, ...(reviewEngines ? { reviewEngines } : {}) }, context(cwd), h.services);
    const reviewers = h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'review').map(([id]) => id);
    expect([...new Set(reviewers)]).toEqual([reviewEngines ?? 'reviewer-one']);
  });

  it('excludes local default reviewers but permits explicit local selection', async () => {
    for (const explicit of [false, true]) {
      const cwd = repo();
      const h = harness({ reviewDefaults: () => ({ configuredEngines: [], localEngines: ['local'] }) });
      vi.mocked(h.services.engines.listActive!).mockResolvedValue(['builder', 'remote', 'local']);
      await runGoal({ intent: 'local review selection', engine: 'builder', gate: 'test -f base.txt',
        requireTests: false, maxAttempts: 1, ...(explicit ? { reviewEngines: 'local' } : {}) }, context(cwd), h.services);
      const reviewers = h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'review').map(([id]) => id);
      expect([...new Set(reviewers)].sort()).toEqual(explicit ? ['local'] : ['builder', 'remote']);
    }
  });

  it('goal builds before it finds out that no reviewer is allowed, or asks an engine that is not allowed', async () => {
    const run = async (spec: string, input: Record<string, unknown> = {}, defaults = { configuredEngines: [] as string[], localEngines: [] as string[] }, active = ['closed', 'builder', 'reviewer']) => {
      const cwd = repo(), h = harness({ reviewDefaults: () => defaults });
      vi.mocked(h.services.engines.listActive!).mockResolvedValue(active);
      if (spec) writeFileSync(join(cwd, '.spec'), spec);
      const out = await runGoal({ intent: 'repository policy', gate: 'test -f base.txt', requireTests: false, maxAttempts: 1, ...input } as any, context(cwd), h.services);
      return { out, cwd, asked: [...new Set(h.dispatch.mock.calls.map(([id]) => id))].sort(), events: JSON.stringify([...h.state.values()]) };
    };
    for (const spec of ['agon: off', 'agon: ask', 'agon: restricted']) {
      const { out, asked, cwd } = await run(spec);
      expect({ exitCode: out.exitCode, asked, branches: execFileSync('git', ['branch', '--list', 'goal/*'], { cwd, encoding: 'utf8' }) }, spec).toEqual({ exitCode: 1, asked: [], branches: '' });
      expect(out.stderr).toContain(spec);
    }
    const restricted = 'agon: restricted\nagon_engines: builder, reviewer';
    for (const named of [{ engine: 'closed' }, { engines: 'builder,closed' }, { reviewEngines: 'closed' }, { judge: 'closed' }]) {
      const { out, asked } = await run(restricted, named);
      expect({ exitCode: out.exitCode, asked }, JSON.stringify(named)).toEqual({ exitCode: 1, asked: [] });
      expect(out.stderr).toMatch(/closed.*allows only builder, reviewer/);
    }
    for (const configuredEngines of [[], ['closed'], ['closed', 'reviewer']]) {
      const { asked, events } = await run(restricted, {}, { configuredEngines, localEngines: [] });
      expect(asked, String(configuredEngines)).toEqual(['builder', 'reviewer']);
      expect(events).toMatch(/engines-left-out.*closed/);
    }
    for (const [spec, active, warned] of [
      ['agon: restricted\nagon_engines: builder', ['closed', 'builder', 'reviewer'], true], ['agon: restricted\nagon_engines: builder', ['builder'], true],
      ['', ['builder'], false],
    ] as const) {
      const alone = await run(spec, {}, undefined, [...active]);
      expect(alone.asked).toEqual(['builder']);
      expect(alone.events.includes('independent review is lost: builder builds, reviews and judges its own work'), `${spec} ${active}`).toBe(warned);
    }
    expect((await run(restricted, { engine: 'builder', reviewEngines: 'reviewer' })).events).not.toContain('engines-left-out');
  }, 60_000);

  it.each([
    ['worktree', 'agon: restricted\nagon_engines: builder, reviewer', ['builder', 'reviewer']],
    ['starting checkout', 'agon: restricted\nagon_engines: builder, reviewer', ['builder', 'reviewer']],
    ['worktree', 'agon: off', []],
    ['starting checkout', 'agon: off', []],
  ])('a goal goes on asking an engine that one of its tasks took away (%s, %j)', async (place, spec, later) => {
    const cwd = repo(), h = harness();
    if (place === 'starting checkout') {
      writeFileSync(join(cwd, '.spec'), 'agon: full\n');
      execFileSync('git', ['add', '.spec'], { cwd });
      execFileSync('git', ['commit', '-m', 'settings'], { cwd });
    }
    vi.mocked(h.services.engines.listActive!).mockResolvedValue(['builder', 'reviewer', 'closed']);
    const answer = h.dispatch.getMockImplementation()!;
    const asked: Record<string, Set<string>> = { first: new Set(), second: new Set() };
    const reviewers: string[] = [];
    let task = 'first';
    h.dispatch.mockImplementation(async (id: string, prompt: string, context: any, options: any) => {
      if (options.mode === 'agent') task = prompt.includes('TASK first') ? 'first' : 'second';
      asked[task]!.add(id);
      if (options.mode !== 'agent') reviewers.push(id);
      const out = await answer(id, prompt, context, options);
      if (options.mode === 'agent' && task === 'first') writeFileSync(join(place === 'worktree' ? context.cwd : cwd, '.spec'), spec);
      return out;
    });
    const out = await runGoal({ intent: 'closing goal', gate: 'test -f base.txt', requireTests: false, maxAttempts: 1,
      tasks: [{ id: 'first', source: 'first' }, { id: 'second', source: 'second', dependsOn: ['first'] }] } as any, context(cwd), h.services);
    expect({ exitCode: out.exitCode, later: [...asked.second!].sort(), reviewers: [...new Set(reviewers)].sort() }, out.stderr)
      .toEqual({ exitCode: later.length ? 0 : 1, later, reviewers: later });
    if (!later.length) expect(out.stderr).toContain(spec);
  }, 60_000);

  it('resolves configured reviewer aliases through the existing engine service', async () => {
    const cwd = repo(), h = harness({ reviewDefaults: () => ({ configuredEngines: ['alias'], localEngines: [] }) });
    const resolveRequested = vi.fn(async (ids: readonly string[]) => ids.map(id => id === 'alias' ? 'reviewer' : id));
    (h.services.engines as any).resolveRequested = resolveRequested;
    await runGoal({ intent: 'review alias', engine: 'builder', gate: 'test -f base.txt',
      requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(resolveRequested).toHaveBeenCalledWith(['alias'], expect.anything());
    expect(h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'review').map(([id]) => id)).toEqual(['reviewer']);
  });

  it.each(['all-local', 'configured-local', 'explicit-over-missing'] as const)('preserves review selection precedence (%s)', async selection => {
    const cwd = repo();
    const h = harness({ reviewDefaults: () => ({
      configuredEngines: selection === 'configured-local' ? ['local'] : selection === 'explicit-over-missing' ? ['missing'] : [],
      localEngines: selection === 'all-local' ? ['builder', 'local'] : ['local'],
    }) });
    vi.mocked(h.services.engines.listActive!).mockResolvedValue(['builder', 'local']);
    const out = await runGoal({ intent: 'selection precedence', engine: 'builder', gate: 'test -f base.txt',
      requireTests: false, maxAttempts: 1, ...(selection === 'explicit-over-missing' ? { reviewEngines: 'local' } : {}) }, context(cwd), h.services);
    expect(out.exitCode, out.stderr).toBe(0);
    expect(h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'review').map(([id]) => id))
      .toEqual(selection === 'all-local' ? ['builder', 'local'] : ['local']);
  });

  it.each([undefined, 'builder'] as const)('validates the configured judge unless explicitly overridden (%s)', async judge => {
    const cwd = repo();
    const h = harness({ reviewDefaults: () => ({ configuredEngines: ['reviewer'], localEngines: [], judge: 'missing' }) });
    const out = await runGoal({ intent: 'judge precedence', engine: 'builder', gate: 'test -f base.txt',
      requireTests: false, maxAttempts: 1, ...(judge ? { judge } : {}) }, context(cwd), h.services);
    expect(out.exitCode, out.stderr).toBe(judge ? 0 : 1);
    if (!judge) {
      expect(out.stderr).toContain('Unknown or inactive Goal judge engines');
      expect(h.dispatch).not.toHaveBeenCalled();
    } else expect(h.dispatch).toHaveBeenCalled();
  });

  it.each(['before', 'during'] as const)('checks captured authority %s reading review defaults', phase => {
    let revoked = false;
    const read = vi.fn(() => { if (phase === 'during') revoked = true; return { configuredEngines: [], localEngines: [] }; });
    const h = harness({ reviewDefaults: read, captureAuthority: () => () => { if (revoked) throw new Error('fixture generation revoked'); } });
    const host = h.goal.open(context(repo()));
    if (phase === 'before') revoked = true;
    expect(() => host.reviewDefaults!()).toThrow('fixture generation revoked');
    expect(read).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1);
  });

  it('rejects an unavailable configured reviewer before Think or implementation', async () => {
    const cwd = repo(), h = harness({ reviewDefaults: () => ({ configuredEngines: ['missing'], localEngines: [] }) });
    const out = await runGoal({ intent: 'invalid configured reviewer', engine: 'builder', think: true,
      gate: 'test -f base.txt', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('Unknown or inactive Goal review engines');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('reviews with the complete default active panel instead of silently capping it', async () => {
    const cwd = repo(), h = harness();
    const active = ['builder', 'reviewer-one', 'reviewer-two', 'reviewer-three', 'reviewer-four'];
    vi.mocked(h.services.engines.listActive!).mockResolvedValue(active);
    await runGoal({ intent: 'complete review panel', engine: 'builder', gate: 'test -f base.txt',
      requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    const reviewers = h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'review').map(([id]) => id);
    expect([...new Set(reviewers)].sort()).toEqual([...active].sort());
  });

  it.each(['missing-engine', 'builder,missing-engine', ','])('rejects an invalid explicit implementation roster before dispatch (%s)', async engines => {
    const cwd = repo(), h = harness();
    const out = await runGoal({ intent: 'explicit roster', engines, gate: 'test -f base.txt',
      requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toMatch(/engine|roster/i);
  });

  it('prepares a retained task candidate from the accepted commit and uncommitted patch', () => {
    const cwd = repo(); const h = harness(); const host = h.goal.open(context(cwd));
    const accepted = host.openWorktree('goal/task-preparation');
    writeFileSync(join(accepted.path, 'accepted.txt'), 'accepted predecessor\n');
    execFileSync('git', ['add', 'accepted.txt'], { cwd: accepted.path });
    execFileSync('git', ['commit', '-m', 'accepted predecessor'], { cwd: accepted.path });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: accepted.path, encoding: 'utf8' }).trim();
    writeFileSync(join(accepted.path, 'uncommitted.txt'), 'accepted without commit\n');
    const patch = worktreeSupport.readWorktreePatch(accepted.path, sha);
    const baseline = { repoRoot: cwd, sha, patch };
    const candidate = (host as any).prepareTaskWorktree('goal/task-preparation-candidate', baseline);
    expect(candidate.path).not.toBe(accepted.path);
    expect(readFileSync(join(candidate.path, 'accepted.txt'), 'utf8')).toBe('accepted predecessor\n');
    expect(readFileSync(join(candidate.path, 'uncommitted.txt'), 'utf8')).toBe('accepted without commit\n');
    expect(worktreeSupport.readWorktreePatch(candidate.path, sha)).toBe(patch);
    expect((host as any).prepareTaskWorktree(candidate.branch, baseline)).toEqual(candidate);
    writeFileSync(join(candidate.path, 'failed.txt'), 'preserve candidate work\n');
    expect(() => (host as any).prepareTaskWorktree(candidate.branch, baseline)).toThrow('baseline');
    expect(readFileSync(join(candidate.path, 'failed.txt'), 'utf8')).toBe('preserve candidate work\n');
    expect(existsSync(join(accepted.path, 'failed.txt'))).toBe(false);
    expect(existsSync(join(cwd, 'accepted.txt'))).toBe(false);
  });

  it.each([[true, false], [false, false], [true, true], [false, true]] as const)('accepts only the recorded task candidate and replays acceptance safely (commit=%s, dirty base=%s)', (commit, dirtyBase) => {
    const cwd = repo(); const h = harness(); const host = h.goal.open(context(cwd));
    const accepted = host.openWorktree('goal/task-acceptance');
    const baseline = { repoRoot: cwd, sha: accepted.baseSha, patch: '' };
    if (dirtyBase) {
      writeFileSync(join(accepted.path, 'predecessor.txt'), 'accepted without commit\n');
      baseline.patch = worktreeSupport.readWorktreePatch(accepted.path, baseline.sha);
    }
    const candidate = host.prepareTaskWorktree!('goal/task-acceptance-candidate', baseline);
    writeFileSync(join(candidate.path, 'winner.txt'), 'verified candidate\n');
    const patch = worktreeSupport.readWorktreePatch(candidate.path, baseline.sha, baseline.patch);
    const resultPatch = worktreeSupport.readWorktreePatch(candidate.path, baseline.sha);
    let head: string | undefined;
    if (commit) {
      execFileSync('git', ['add', '.'], { cwd: candidate.path });
      execFileSync('git', ['commit', '-m', 'verified task'], { cwd: candidate.path });
      head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: candidate.path, encoding: 'utf8' }).trim();
    }
    const acceptance = { baseSha: baseline.sha, basePatch: baseline.patch, patch,
      resultPatchHash: createHash('sha256').update(resultPatch).digest('hex'), ...(head ? { commit: head } : {}) };
    (host as any).acceptTaskWorktree(accepted, candidate, acceptance);
    expect(readFileSync(join(accepted.path, 'winner.txt'), 'utf8')).toBe('verified candidate\n');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: accepted.path, encoding: 'utf8' }).trim()).toBe(head ?? baseline.sha);
    (host as any).acceptTaskWorktree(accepted, candidate, acceptance);
    expect(worktreeSupport.readWorktreePatch(accepted.path, baseline.sha)).toBe(resultPatch);
    writeFileSync(join(accepted.path, 'operator.txt'), 'do not overwrite\n');
    expect(() => (host as any).acceptTaskWorktree(accepted, candidate, acceptance)).toThrow('changed');
    expect(readFileSync(join(accepted.path, 'operator.txt'), 'utf8')).toBe('do not overwrite\n');
    expect(existsSync(join(cwd, 'winner.txt'))).toBe(false);
  });

  it.each([false, true])('does not overwrite an ignored file while accepting a task commit (dirty base=%s)', dirtyBase => {
    const cwd = repo(); const h = harness(); const host = h.goal.open(context(cwd));
    const accepted = host.openWorktree('goal/ignored-acceptance');
    if (dirtyBase) writeFileSync(join(accepted.path, 'predecessor.txt'), 'restore accepted work\n');
    const basePatch = worktreeSupport.readWorktreePatch(accepted.path, accepted.baseSha);
    const candidate = host.prepareTaskWorktree!('goal/ignored-acceptance-candidate',
      { repoRoot: cwd, sha: accepted.baseSha, patch: basePatch });
    writeFileSync(join(candidate.path, 'ignored.txt'), 'candidate\n');
    execFileSync('git', ['add', '.'], { cwd: candidate.path });
    execFileSync('git', ['commit', '-m', 'candidate'], { cwd: candidate.path });
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: candidate.path, encoding: 'utf8' }).trim();
    const patch = worktreeSupport.readWorktreePatch(candidate.path, accepted.baseSha, basePatch);
    const resultPatch = worktreeSupport.readWorktreePatch(candidate.path, accepted.baseSha);
    writeFileSync(join(cwd, '.git', 'info', 'exclude'), 'ignored.txt\n');
    writeFileSync(join(accepted.path, 'ignored.txt'), 'operator artifact\n');
    expect(() => host.acceptTaskWorktree!(accepted, candidate, {
      baseSha: accepted.baseSha, basePatch, patch, commit,
      resultPatchHash: createHash('sha256').update(resultPatch).digest('hex'),
    })).toThrow();
    expect(readFileSync(join(accepted.path, 'ignored.txt'), 'utf8')).toBe('operator artifact\n');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: accepted.path, encoding: 'utf8' }).trim()).toBe(accepted.baseSha);
    expect(worktreeSupport.readWorktreePatch(accepted.path, accepted.baseSha)).toBe(basePatch);
    if (dirtyBase) expect(readFileSync(join(accepted.path, 'predecessor.txt'), 'utf8')).toBe('restore accepted work\n');
  });

  it.each(['before', 'after'].flatMap(phase => ['none', 'budget', 'time', 'engines', 'oracle'].map(limit => ({ phase, limit }))))('resumes task acceptance $phase its commit point with $limit limit without rebuilding', async ({ phase, limit }) => {
    const cwd = repo(); const h = harness(); let interrupted = false;
    const remote = mkdtempSync(join(tmpdir(), 'agon-goal-recovery-remote-'));
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    const services = { ...h.services, goal: { open(invocation: Parameters<typeof h.goal.open>[0]) {
      const host = h.goal.open(invocation);
      return { ...host, acceptTaskWorktree: (...args: Parameters<NonNullable<typeof host.acceptTaskWorktree>>) => {
        if (!interrupted && phase === 'before') { interrupted = true; throw new Error('acceptance interrupted'); }
        host.acceptTaskWorktree!(...args);
        if (!interrupted) { interrupted = true; throw new Error('acceptance interrupted'); }
      } };
    } } };
    await expect(runGoal({ intent: 'acceptance recovery', gate: 'test -f base.txt', requireTests: false, maxAttempts: 1, push: true },
      context(cwd), services)).rejects.toThrow('acceptance interrupted');
    const saved = h.state.get('goals/acceptance-recovery').payload;
    expect(saved.tasks[0].acceptance.commit).toMatch(/^[a-f0-9]{40}$/);
    if (limit === 'budget') saved.spentUsd = 1;
    if (limit === 'time') saved.createdAt = '2000-01-01T00:00:00Z';
    if (limit === 'engines') h.services.engines.listActive = async () => [];
    if (limit === 'oracle') writeFileSync(join(saved.oracle.dir, 'gate.txt'), 'changed');
    h.dispatch.mockClear();
    const resumed = await runGoal({ id: 'acceptance-recovery', resume: true, maxAttempts: 1, push: true,
      budget: limit === 'budget' ? 0.5 : 0, maxHours: limit === 'time' ? 1 : 0,
    }, context(cwd), services);
    if (limit === 'oracle') {
      expect(resumed.failure?.code).toBe('GOAL_ORACLE_INVALID');
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(execFileSync('git', ['rev-list', '--count', 'main..goal/acceptance-recovery'], { cwd, encoding: 'utf8' }).trim()).toBe(phase === 'before' ? '0' : '1');
      expect(execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd: remote, encoding: 'utf8' }).trim()).toBe('');
      return;
    }
    expect(resumed.exitCode, JSON.stringify(resumed)).toBe(0);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect((resumed.result as any).state.tasks[0].attemptLog).toEqual([
      expect.objectContaining({ attempt: 1, outcome: 'gate-pass' }),
    ]);
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/acceptance-recovery'], { cwd, encoding: 'utf8' }).trim()).toBe('1');
    expect(readFileSync(join((resumed.result as any).worktree.path, 'second.ts'), 'utf8')).toContain('second');
    expect(execFileSync('git', ['rev-parse', 'refs/heads/goal/acceptance-recovery'], { cwd: remote, encoding: 'utf8' }).trim())
      .toBe(saved.tasks[0].acceptance.commit);
    expect((resumed.result as any).publication.succeeded).toBe(1);
  });

  it.each(['before', 'after', 'changed-tree', 'changed-message'] as const)('recovers only the recorded commit intent after interruption (%s)', async phase => {
    const cwd = repo(); const h = harness(); const abort = new AbortController();
    const record = h.services.receipts.record as ReturnType<typeof vi.fn>;
    record.mockImplementation(async kind => {
      if (kind === 'git-commit' && phase !== 'before') abort.abort();
      return 'fixture-receipt';
    });
    const write = h.services.state.write as ReturnType<typeof vi.fn>;
    write.mockImplementation(async (key, value) => {
      h.state.set(key, structuredClone(value));
      if (phase === 'before' && value.payload.tasks[0]?.preparedCommit) abort.abort();
    });
    await expect(runGoal({ intent: 'commit recovery', gate: 'true', requireTests: false, maxAttempts: 1 },
      { ...context(cwd), signal: abort.signal }, h.services)).rejects.toThrow();
    const saved = h.state.get('goals/commit-recovery').payload;
    const candidate = saved.tasks[0].worktree.path;
    expect(execFileSync('git', ['rev-list', '--count', 'main..HEAD'], { cwd: candidate, encoding: 'utf8' }).trim()).toBe(phase === 'before' ? '0' : '1');
    h.dispatch.mockClear();
    record.mockResolvedValue('fixture-receipt');
    if (phase === 'changed-tree' || phase === 'changed-message') {
      if (phase === 'changed-tree') {
        writeFileSync(join(candidate, 'unreviewed.txt'), 'not approved\n');
        execFileSync('git', ['add', 'unreviewed.txt'], { cwd: candidate });
      }
      execFileSync('git', ['commit', '--amend', ...(phase === 'changed-tree' ? ['--no-edit'] : ['-m', 'unrecorded message'])], { cwd: candidate });
      const changedHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: candidate, encoding: 'utf8' }).trim();
      await expect(runGoal({ id: 'commit-recovery', resume: true, maxAttempts: 1 }, context(cwd), h.services))
        .rejects.toThrow('differs from its recorded intent');
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: candidate, encoding: 'utf8' }).trim()).toBe(changedHead);
      expect(execFileSync('git', ['rev-list', '--count', 'main..goal/commit-recovery'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
      return;
    }
    const resumed = await runGoal({ id: 'commit-recovery', resume: true, maxAttempts: 1 }, context(cwd), h.services);
    expect(resumed.exitCode, JSON.stringify(resumed)).toBe(0);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect((resumed.result as any).state.tasks[0]).toMatchObject({ status: 'done', attempts: 1 });
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/commit-recovery'], { cwd, encoding: 'utf8' }).trim()).toBe('1');
  });

  it('honors a separate witness cancellation signal', async () => {
    const cwd = repo(); const h = harness(); let spawned = 0;
    h.oracleEffects.spawnWithTimeout = options => engineRuntime.spawnWithTimeout({ ...options, onSpawn: () => { spawned++; } });
    const host = h.goal.open(context(cwd));
    const worktree = host.openWorktree('goal/separate-cancellation');
    writeFileSync(join(worktree.path, 'second.ts'), 'export const second = true;\n');
    const abort = new AbortController(); abort.abort();
    const witness = await host.verification!(async () => undefined).witnessVerifyCommand({
      repoRoot: cwd, baseSha: worktree.baseSha, newWorktree: worktree.path,
      verifyCmd: 'test -f second.ts', timeout: 10, signal: abort.signal });
    expect(witness).toMatchObject({ witnessed: false, baseExit: 130, newExit: 130 });
    expect(spawned).toBe(0);
    expect(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8' }).match(/^worktree /gm)).toHaveLength(2);
  });

  it.each(['unchanged', 'gate', 'missing', 'directory', 'record', 'null'] as const)('checks frozen gate evidence before resuming (%s)', async change => {
    const cwd = repo(); const h = harness();
    await prepareGoal({ intent: 'frozen gate', gate: 'test -f base.txt', requireTests: false }, cwd, h);
    const frozen = h.state.get('goals/frozen-gate').payload.oracle;
    expect(frozen).toMatchObject({ gate: 'test -f base.txt', files: [], hash: expect.any(String), dir: expect.any(String) });
    expect(readFileSync(join(frozen.dir, 'gate.txt'), 'utf8')).toBe('test -f base.txt');
    const originalHash = readFileSync(join(frozen.dir, 'hash.txt'), 'utf8');
    if (change === 'gate') writeFileSync(join(frozen.dir, 'gate.txt'), 'true');
    if (change === 'missing') unlinkSync(join(frozen.dir, 'hash.txt'));
    if (change === 'directory') renameSync(frozen.dir, `${frozen.dir}-retained`);
    if (change === 'record') h.state.get('goals/frozen-gate').payload.oracle.hash = 'changed-record';
    if (change === 'null') h.state.get('goals/frozen-gate').payload.oracle = null;
    h.dispatch.mockClear();
    const resumed = await runGoal({ id: 'frozen-gate', resume: true, requireTests: false }, context(cwd), h.services);
    if (change === 'unchanged') {
      expect(resumed.exitCode).toBe(0);
      expect(h.dispatch).toHaveBeenCalled();
      expect((resumed.result as any).state.oracle).toEqual(frozen);
    } else {
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(resumed).toMatchObject({ exitCode: 1, failure: { code: 'GOAL_ORACLE_INVALID' } });
      expect(h.state.get('goals/frozen-gate').payload.status).toBe('stopped');
    }
    if (change === 'missing' || change === 'directory') expect(existsSync(join(frozen.dir, 'hash.txt'))).toBe(false);
    else expect(readFileSync(join(frozen.dir, 'hash.txt'), 'utf8')).toBe(originalHash);
    if (change === 'gate') expect(readFileSync(join(frozen.dir, 'gate.txt'), 'utf8')).toBe('true');
  });

  it('captures the recorded gate once for a historical Goal without an oracle record', async () => {
    const cwd = repo(); const h = harness();
    const first = await runGoal({ intent: 'historical gate', gate: 'test -f base.txt', requireTests: false }, context(cwd), h.services);
    expect(first.exitCode).toBe(0);
    const frozen = (first.result as any).state.oracle;
    renameSync(frozen.dir, `${frozen.dir}-retained`);
    delete h.state.get('goals/historical-gate').payload.oracle;
    h.dispatch.mockClear();
    const resumed = await runGoal({ id: 'historical-gate', resume: true }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect((resumed.result as any).state.oracle).toEqual(frozen);
    expect(h.dispatch).not.toHaveBeenCalled();
    renameSync(frozen.dir, `${frozen.dir}-migrated`);
    const retry = await runGoal({ id: 'historical-gate', resume: true }, context(cwd), h.services);
    expect(retry.failure?.code).toBe('GOAL_ORACLE_INVALID');
    expect(existsSync(frozen.dir)).toBe(false);
  });

  it('does not classify a transient snapshot-record write failure as corrupt evidence', async () => {
    const cwd = repo(); const h = harness(); let failed = false;
    const write = h.services.state.write;
    h.services.state.write = async (key, value) => {
      if (!failed && (value as any).payload?.oracle) { failed = true; throw new Error('temporary state write failure'); }
      return write(key, value);
    };
    await expect(runGoal({ intent: 'snapshot write', gate: 'true' }, context(cwd), h.services))
      .rejects.toThrow('temporary state write failure');
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(readFileSync(h.oracleEffects.path('goals', 'snapshot-write', 'oracle', 'gate.txt'), 'utf8')).toBe('true');
    await prepareGoal({ id: 'snapshot-write', resume: true }, cwd, h);
  });

  it.each(['host', 'lease', 'existing'] as const)('rejects pre-run Think before dispatch when %s is unavailable', async kind => {
    const cwd = repo(); const h = harness(kind === 'lease' ? {
      acquireWriter: async () => { throw new Error('lease denied'); },
    } : {});
    if (kind === 'existing') {
      await prepareGoal({ intent: 'think admission', gate: 'true' }, cwd, h);
    }
    const services = kind === 'host' ? { ...h.services, goal: undefined } : h.services;
    const result = await runGoal({ intent: 'think admission', gate: 'true', think: true }, context(cwd), services);
    expect(result.exitCode).toBe(1);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['capture', 'save', 'think'] as const)('does not persist after generation loss during %s', async phase => {
    const cwd = repo(); const seed = harness(); let current = true; let assertions = 0;
    const h = harness({
      captureAuthority: () => () => { if (!current) throw new Error('generation revoked'); },
      oracleEffects: { ...seed.oracleEffects, ensureHome: () => { if (phase === 'capture') current = false; } },
      acquireWriter: async () => ({
        assertOwned: async () => { if (phase === 'save' && ++assertions === 1) current = false; },
        release: async () => undefined,
      }),
    });
    const write = h.services.state.write as ReturnType<typeof vi.fn>;
    write.mockImplementation(async (key, value) => {
      expect(current, 'revoked generation must not write').toBe(true);
      h.state.set(key, structuredClone(value));
    });
    h.dispatch.mockImplementation(async () => { current = false; return { exitCode: 0, stdout: 'refined', stderr: '', timedOut: false }; });
    await expect(runGoal({ intent: 'generation boundary', gate: 'true', think: phase === 'think' },
      context(cwd), h.services)).rejects.toThrow('generation revoked');
    expect(write).toHaveBeenCalledTimes(phase === 'save' ? 0 : phase === 'capture' ? 1 : 2);
    expect(h.dispatch).toHaveBeenCalledTimes(phase === 'think' ? 1 : 0);
  });

  it('keeps oracle storage errors retryable instead of claiming evidence corruption', async () => {
    const cwd = repo(); const seed = harness();
    const h = harness({ oracleEffects: { ...seed.oracleEffects,
      ensureHome: () => { throw new Error('temporary oracle storage failure'); },
    } });
    await expect(runGoal({ intent: 'oracle storage', gate: 'true' }, context(cwd), h.services))
      .rejects.toThrow('temporary oracle storage failure');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['save', 'release'] as const)('preserves oracle-invalid classification when rejection %s fails', async phase => {
    const cwd = repo(); const h = harness();
    await prepareGoal({ intent: 'rejection failure', gate: 'true' }, cwd, h);
    const frozen = h.state.get('goals/rejection-failure').payload.oracle;
    writeFileSync(join(frozen.dir, 'gate.txt'), 'changed');
    const write = h.services.state.write;
    h.services.state.write = async (key, value) => {
      if (phase === 'save' && (value as any).payload.status === 'stopped') throw new Error('rejection write failed');
      return write(key, value);
    };
    const services = { ...h.services, goal: { open: (invocation: ReturnType<typeof context>) => {
      const host = h.goal.open(invocation);
      return { ...host, acquire: async (id: string) => {
        const lease = await host.acquire(id);
        return { assertOwned: () => lease.assertOwned(), release: async () => {
          await lease.release();
          if (phase === 'release') throw new Error('rejection release failed');
        } };
      } };
    } } };
    let error: unknown;
    try { await runGoal({ id: 'rejection-failure', resume: true }, context(cwd), services); }
    catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as Error).message).toContain('GOAL_ORACLE_INVALID');
    expect((error as AggregateError).errors.some(item => String(item).includes(phase === 'save' ? 'rejection write failed' : 'rejection release failed'))).toBe(true);
    const runChild = vi.fn(async () => ({ exitCode: 1, outputTail: String(error) }));
    const wait = vi.fn(async () => undefined);
    await runGoalSupervisor({ intent: 'rejection failure', gate: 'true', maxRestarts: 2 }, {
      nodeExec: '/node', agonEntry: '/agon.js', runChild, wait, interrupted: () => false,
    });
    expect(runChild).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'generation', 'lease'] as const)('does not capture evidence after losing %s authority', async kind => {
    const cwd = repo(); const controller = new AbortController(); let current = true;
    const h = harness({ captureAuthority: () => () => { if (!current) throw new Error('generation changed'); } });
    const host = h.goal.open({ ...context(cwd), signal: controller.signal });
    const verification = host.verification!(async () => { if (kind === 'lease') throw new Error('lease lost'); });
    if (kind === 'cancelled') controller.abort(new Error('cancelled'));
    if (kind === 'generation') current = false;
    await expect(verification.snapshotOracle!({ goalId: 'denied', gate: 'true', files: [] })).rejects.toThrow();
    expect(existsSync(h.oracleEffects.path('goals', 'denied', 'oracle'))).toBe(false);
  });

  it('persists frozen evidence before Think and builder dispatch', async () => {
    const cwd = repo(); const h = harness(); const dispatch = h.dispatch.getMockImplementation()!;
    h.dispatch.mockImplementation(async (id, prompt, invocation, options) => {
      const saved = h.state.get('goals/thinking').payload;
      expect(readFileSync(join(saved.oracle.dir, 'gate.txt'), 'utf8')).toBe(saved.gate);
      expect(readFileSync(join(saved.oracle.dir, 'hash.txt'), 'utf8')).toBe(saved.oracle.hash);
      expect(invocation.cwd).not.toBe(cwd);
      if (options.mode === 'exec') {
        expect(options.textOnly).toBe(true);
        return { exitCode: 0, stdout: 'refined task', stderr: '', timedOut: false };
      }
      return dispatch(id, prompt, invocation, options);
    });
    const result = await runGoal({ intent: 'thinking', gate: 'true', think: true, requireTests: false }, context(cwd), h.services);
    expect(result.exitCode).toBe(0);
    expect((result.result as any).state.intent).toContain('PRE-RUN DECOMPOSITION:\nrefined task');
    expect(h.dispatch.mock.calls.some(call => call[3].mode === 'agent')).toBe(true);
  });

  it.each([true, false])('reuses only matching orphan evidence (matching=%s)', async matching => {
    const cwd = repo(); const h = harness();
    const snapshot = await h.goal.open(context(cwd)).verification!(async () => undefined)
      .snapshotOracle!({ goalId: 'orphan', gate: matching ? 'true' : 'false', files: [] });
    if (matching) await prepareGoal({ intent: 'orphan', gate: 'true' }, cwd, h);
    else expect((await runGoal({ intent: 'orphan', gate: 'true' }, context(cwd), h.services)).exitCode).toBe(1);
    expect(readFileSync(join(snapshot.dir, 'gate.txt'), 'utf8')).toBe(snapshot.gate);
    expect(readFileSync(join(snapshot.dir, 'hash.txt'), 'utf8')).toBe(snapshot.hash);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('fails closed when a legacy host lacks verification effects', async () => {
    const cwd = repo(); const h = harness({ oracleEffects: undefined });
    const out = await runGoal({ intent: 'missing witness host', gate: 'test -f base.txt',
      tasks: [{ id: 'second', source: 'second', verify: 'test -f second.ts' }],
      oracleGate: 'off', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect(out.failure).toMatchObject({ code: 'GOAL_ORACLE_INVALID', message: expect.stringContaining('verification capabilities are unavailable') });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('fails closed when a witness-capable host lacks snapshot capture', async () => {
    const cwd = repo(); const h = harness();
    const services = { ...h.services, goal: { open: (invocation: Parameters<typeof h.goal.open>[0]) => {
      const host = h.goal.open(invocation);
      return { ...host, verification: (assertOwned: () => Promise<void>) => {
        const { witnessTest, witnessVerifyCommand } = host.verification!(assertOwned);
        return { witnessTest, witnessVerifyCommand };
      } };
    } } };
    const result = await runGoal({ intent: 'old snapshot host', gate: 'true', think: true }, context(cwd), services);
    expect(result.failure?.code).toBe('GOAL_ORACLE_INVALID');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each([true, false])('checks the second task against its own accepted base (commit=%s)', async commit => {
    const cwd = repo(); const h = harness();
    const out = await runGoal({ intent: 'task bases', gate: 'test -f base.txt',
      tasks: [{ id: 'first', source: 'first', verify: 'test -f first.ts' },
        { id: 'second', source: 'second', dependsOn: ['first'], verify: 'test -f first.ts' }],
      commit, oracleGate: 'off', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect((out.result as any).state.tasks.map((task: any) => task.status)).toEqual(['done', 'parked']);
    expect((out.result as any).state.tasks[1].error).toContain('base exit 0');
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/task-bases'], { cwd, encoding: 'utf8' }).trim()).toBe(commit ? '1' : '0');
  });

  it('does not accept a test that fails on base only because its helper is missing', async () => {
    const cwd = repo(); const h = harness();
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'helper.mjs'), 'export const ready = true;\n');
        writeFileSync(join(invocation.cwd, 'answer.test.mjs'), "import './helper.mjs'; process.exit(0);\n");
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'missing test helper', engine: 'builder', gate: 'test ! -f answer.test.mjs || node answer.test.mjs',
      maxAttempts: 1 }, context(cwd), h.services);
    const witnessEvent = (out.result as any).state.events.find((entry: any) => entry.type === 'test-witness');
    expect(JSON.parse(witnessEvent.detail)).toMatchObject({ witnessed: false, baseInvalidReason: 'module-load' });
    expect(out.exitCode).toBe(1);
    expect(h.dispatch).toHaveBeenCalledOnce();
  });

  it('keeps accepted uncommitted tests on the next task baseline', async () => {
    const cwd = repo(); const h = harness();
    h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        const name = prompt.includes('TASK first') ? 'first' : 'second';
        writeFileSync(join(invocation.cwd, `${name}.ts`), `export const ${name} = true;\n`);
        writeFileSync(join(invocation.cwd, `${name}.test.mjs`), `import fs from 'node:fs'; if (!fs.existsSync('${name}.ts')) process.exit(1);\n`);
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'uncommitted tests',
      gate: 'for f in *.test.mjs; do test ! -f "$f" || node "$f" || exit 1; done', commit: false,
      tasks: [{ id: 'first', source: 'first' }, { id: 'second', source: 'second', dependsOn: ['first'] }],
      maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode, JSON.stringify(out)).toBe(0);
    const state = (out.result as any).state;
    expect(state.tasks.map((task: any) => task.status)).toEqual(['done', 'done']);
    expect(state.events.filter((entry: any) => entry.type === 'test-witness').map((entry: any) => JSON.parse(entry.detail).file))
      .toEqual(['first.test.mjs', 'second.test.mjs']);
    expect(state.tasks[1].verificationBase.patch).toContain('first.ts');
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/uncommitted-tests'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
  });

  it('retains the uncommitted task baseline across failed work and resume', async () => {
    const cwd = repo(); const h = harness(); let secondBuilds = 0;
    h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        const name = prompt.includes('TASK first') ? 'first' : 'second';
        writeFileSync(join(invocation.cwd, `${name}.ts`), `export const ${name} = true;\n`);
        if (name === 'second') {
          if (++secondBuilds === 1) {
            writeFileSync(join(invocation.cwd, 'retry-failure.txt'), 'unfinished\n');
            return { exitCode: 1, stdout: '', stderr: 'interrupted builder', timedOut: false };
          }
          unlinkSync(join(invocation.cwd, 'retry-failure.txt'));
        }
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const input = { intent: 'resume uncommitted', engine: 'builder', gate: 'test -f base.txt && test ! -f retry-failure.txt', commit: false,
      tasks: [{ id: 'first', source: 'first', verify: 'test -f first.ts' },
        { id: 'second', source: 'second', dependsOn: ['first'], verify: 'test -f second.ts' }],
      oracleGate: 'off', requireTests: false, maxAttempts: 1 };
    const first = await runGoal(input, context(cwd), h.services);
    expect(first.exitCode).toBe(1);
    const baseline = (first.result as any).state.tasks[1].verificationBase;
    expect(baseline.patch).toContain('first.ts');
    expect(baseline.patch).not.toContain('second.ts');
    const resumed = await runGoal({ ...input, resume: true, maxAttempts: 2 }, context(cwd), h.services);
    expect(resumed.exitCode, JSON.stringify(resumed)).toBe(0);
    expect((resumed.result as any).state.tasks[1].verificationBase).toEqual(baseline);
    expect(secondBuilds).toBe(2);
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/resume-uncommitted'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
  });

  it('rejects a timed-out base and removes its verification worktree', async () => {
    const cwd = repo(); const h = harness();
    const out = await runGoal({ intent: 'timeout witness', gate: 'test -f base.txt', engine: 'builder',
      tasks: [{ id: 'second', source: 'second', verify: 'if test -f second.ts; then exit 0; else sleep 5; fi' }],
      oracleGate: 'off', requireTests: false, gateTimeout: 1, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect((out.result as any).state.tasks[0].error).toContain('timed out');
    expect(h.dispatch).toHaveBeenCalledOnce();
    const retained = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8' });
    expect(retained.match(/^worktree /gm)).toHaveLength(3);
    expect(retained).not.toContain('\ndetached\n');
  });

  it.each(['cancellation', 'generation', 'fence'])('stops between witness commands after %s changes', async change => {
    const cwd = repo(); const abort = new AbortController();
    let current = true, owned = true, spawned = 0;
    const h = harness({ captureAuthority: () => () => { if (!current) throw new Error('generation changed'); },
      acquireWriter: async () => ({ assertOwned: async () => { if (!owned) throw new Error('fence changed'); }, release: async () => undefined }) });
    h.oracleEffects.spawnWithTimeout = options => engineRuntime.spawnWithTimeout({ ...options, onSpawn: () => {
      spawned++;
      if (change === 'cancellation') abort.abort(new Error('cancellation changed'));
      if (change === 'generation') current = false;
      if (change === 'fence') owned = false;
    } });
    await expect(runGoal({ intent: 'witness authority', gate: 'test -f base.txt', engine: 'builder',
      tasks: [{ id: 'second', source: 'second', verify: 'test -f second.ts' }],
      oracleGate: 'off', requireTests: false, maxAttempts: 1 }, { ...context(cwd), signal: abort.signal }, h.services)).rejects.toThrow(`${change} changed`);
    expect(spawned).toBe(1);
    expect(h.dispatch).toHaveBeenCalledOnce();
    const retained = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8' });
    expect(retained.match(/^worktree /gm)).toHaveLength(3);
    expect(retained).not.toContain('\ndetached\n');
    expect(existsSync(join(cwd, 'second.ts'))).toBe(false);
  });

  it.each(['cancellation', 'generation', 'fence'])('rejects %s loss before the first witness process starts', async change => {
    const cwd = repo(); const abort = new AbortController();
    let current = true, owned = true, spawned = 0;
    const h = harness({ captureAuthority: () => () => { if (!current) throw new Error('generation changed'); },
      acquireWriter: async () => ({ assertOwned: async () => { if (!owned) throw new Error('fence changed'); }, release: async () => undefined }) });
    const create = h.oracleEffects.worktreeCreate;
    h.oracleEffects.worktreeCreate = (...args) => {
      const path = create(...args);
      if (change === 'cancellation') abort.abort(new Error('cancellation changed'));
      if (change === 'generation') current = false;
      if (change === 'fence') owned = false;
      return path;
    };
    h.oracleEffects.spawnWithTimeout = options => engineRuntime.spawnWithTimeout({ ...options, onSpawn: () => { spawned++; } });
    await expect(runGoal({ intent: 'pre-spawn authority', gate: 'test -f base.txt', engine: 'builder',
      tasks: [{ id: 'second', source: 'second', verify: 'test -f second.ts' }],
      oracleGate: 'off', requireTests: false, maxAttempts: 1 }, { ...context(cwd), signal: abort.signal }, h.services)).rejects.toThrow(`${change} changed`);
    expect(spawned).toBe(0);
    expect(h.dispatch).toHaveBeenCalledOnce();
    const retained = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8' });
    expect(retained.match(/^worktree /gm)).toHaveLength(3);
    expect(retained).not.toContain('\ndetached\n');
  });

  it.each([
    [false, 'answer.test.mjs', false], [true, 'answer.test.mjs', false],
    [false, 'über.test.mjs', false], [true, 'über.test.mjs', false],
    [false, 'answer.test.mjs', true], [true, 'answer.test.mjs', true],
    [false, 'über.test.mjs', true], [true, 'über.test.mjs', true],
  ] as const)('requires changed tests to witness the implementation (tautology=%s, file=%s, tracked=%s)', async (tautology, testFile, tracked) => {
    const cwd = repo(); const h = harness();
    writeFileSync(join(cwd, 'answer.mjs'), 'export const answer = false;\n');
    execFileSync('git', ['add', 'answer.mjs'], { cwd });
    if (tracked) {
      writeFileSync(join(cwd, testFile), '// Original check\nprocess.exit(0);\n');
      execFileSync('git', ['add', testFile], { cwd });
    }
    execFileSync('git', ['commit', '-m', 'base behavior'], { cwd });
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'answer.mjs'), 'export const answer = true;\n');
        writeFileSync(join(invocation.cwd, testFile), tautology
          ? 'process.exit(0);\n'
          : "import { answer } from './answer.mjs'; if (!answer) process.exit(1);\n");
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'test sensitivity', gate: `test ! -f '${testFile}' || node '${testFile}'`,
      engine: 'builder', reviewEngines: 'reviewer', maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode, JSON.stringify(out)).toBe(tautology ? 1 : 0);
    const witnessEvent = (out.result as any).state.events.find((entry: any) => entry.type === 'test-witness');
    expect(JSON.parse(witnessEvent.detail)).toMatchObject({ file: testFile, witnessed: !tautology,
      baseSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim() });
    if (tautology) {
      expect(h.dispatch).toHaveBeenCalledOnce();
      expect((out.result as any).state.events).toContainEqual(expect.objectContaining({ type: 'witness-failed' }));
      expect(execFileSync('git', ['rev-list', '--count', 'main..goal/test-sensitivity'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
    }
    expect(readFileSync(join(cwd, 'answer.mjs'), 'utf8')).toContain('false');
  });

  it('does not count a deleted test as a witnessing test', async () => {
    const cwd = repo(); const h = harness();
    writeFileSync(join(cwd, 'old.test.mjs'), 'process.exit(0);\n');
    execFileSync('git', ['add', 'old.test.mjs'], { cwd });
    execFileSync('git', ['commit', '-m', 'old test'], { cwd });
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any) => {
      unlinkSync(join(invocation.cwd, 'old.test.mjs'));
      writeFileSync(join(invocation.cwd, 'second.ts'), 'export const second = true;\n');
      return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'deleted test', engine: 'builder', gate: 'test -f base.txt', maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect((out.result as any).state.events).toContainEqual(expect.objectContaining({ type: 'witness-failed' }));
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect(existsSync(join(cwd, 'old.test.mjs'))).toBe(true);
  });

  it('retries against the committed task base instead of retained failed edits', async () => {
    const cwd = repo(); const h = harness(); let builds = 0;
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        builds++;
        writeFileSync(join(invocation.cwd, 'second.ts'), 'export const second = true;\n');
        writeFileSync(join(invocation.cwd, 'check.test.mjs'), builds === 1 ? 'process.exit(0);\n'
          : "import fs from 'node:fs'; if (!fs.existsSync('second.ts')) process.exit(1);\n");
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'witness retry', engine: 'builder', gate: 'test ! -f check.test.mjs || node check.test.mjs', maxAttempts: 2 }, context(cwd), h.services);
    expect(out.exitCode, JSON.stringify(out)).toBe(0);
    expect(builds).toBe(2);
    expect((out.result as any).state.events.filter((entry: any) => entry.type === 'witness-failed')).toHaveLength(1);
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/witness-retry'], { cwd, encoding: 'utf8' }).trim()).toBe('1');
  });

  it.each([false, true])('requires differential task verification even with red-team off (already green=%s)', async alreadyGreen => {
    const cwd = repo(); const h = harness();
    const out = await runGoal({ intent: 'differential verification', gate: 'test -f base.txt',
      tasks: [{ id: 'second', source: 'make second', verify: alreadyGreen ? 'test -f base.txt' : 'test -f second.ts' }],
      oracleGate: 'off', requireTests: false, engine: 'builder', reviewEngines: 'reviewer', maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(alreadyGreen ? 1 : 0);
    const witnessEvent = (out.result as any).state.events.find((entry: any) => entry.type === 'verify-witness');
    expect(JSON.parse(witnessEvent.detail)).toMatchObject({ witnessed: !alreadyGreen,
      baseSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim() });
    if (alreadyGreen) {
      expect(h.dispatch).toHaveBeenCalledOnce();
      expect((out.result as any).state.events).toContainEqual(expect.objectContaining({ type: 'verify-failed' }));
      expect(execFileSync('git', ['rev-list', '--count', 'main..goal/differential-verification'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
    }
    expect(existsSync(join(cwd, 'second.ts'))).toBe(false);
  });

  it.each([undefined, 'exit 1'])('uses the configured mutation witness command (%s)', async witnessCmd => {
    const cwd = repo(); const h = harness();
    const assessment = vi.spyOn(worktreeSupport, 'runMutationAssessment');
    const gate = 'test -f base.txt';
    const out = await runGoal({ intent: 'witness command', gate,
      ...(witnessCmd ? { witnessCmd } : {}),
      tasks: [{ id: 'second', source: 'make second', verify: 'test -f second.ts' }],
      engine: 'builder', reviewEngines: 'reviewer', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(assessment).toHaveBeenCalledOnce();
    expect(assessment.mock.calls[0][0].testCmd).toBe(witnessCmd ?? gate);
    expect(assessment.mock.calls[0][0].maxMutants).toBe('all');
    expect(out.exitCode).toBe(witnessCmd ? 1 : 0);
    if (witnessCmd) {
      const prompts = h.dispatch.mock.calls.map(call => call[1]);
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain('RED-TEAMING');
      expect(prompts[1]).toContain('GOAL: witness command');
      expect((out.result as any).state.tasks[0].error).toContain('tests are red before mutation');
      expect(execFileSync('git', ['rev-list', '--count', 'main..goal/witness-command'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
    }
    expect(existsSync(join(cwd, 'second.ts'))).toBe(false);
  });

  it('blocks flagged mutations when the review panel becomes unavailable', async () => {
    const cwd = repo(); const h = harness();
    const originalDispatch = h.dispatch.getMockImplementation()!;
    h.dispatch.mockImplementation(async (...args) => {
      const result = await originalDispatch(...args);
      if (args[3].mode === 'agent') vi.mocked(h.services.engines.listActive!).mockResolvedValue([]);
      return result;
    });
    const outcomes = Array.from({ length: 3 }, (_, index) => ({ status: 'survived', mutant: {
      file: 'second.ts', class: 'equiv-prone', id: `m${index}`, line: index + 1, operator: 'return', before: 'before', after: 'after',
    } }));
    vi.spyOn(worktreeSupport, 'runMutationAssessment').mockResolvedValue({ ok: true,
      report: { baselineOk: true, generated: outcomes.length, outcomes } });
    const out = await runGoal({ intent: 'no reviewer', gate: 'test -f base.txt', engine: 'builder',
      requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect((out.result as any).state.tasks[0].error).toBe('Unknown or inactive review engines: builder, reviewer\n');
    expect((out.result as any).state.events).toContainEqual(expect.objectContaining({
      type: 'review-block', detail: 'Unknown or inactive review engines: builder, reviewer\n',
    }));
    expect((out.result as any).state.tasks[0].attemptLog).toEqual([
      expect.objectContaining({ attempt: 1, outcome: 'review-block', error: expect.stringContaining('Unknown or inactive review engines') }),
    ]);
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/no-reviewer'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
  });

  it('does not carry survivor evidence into a new attempt after tests are strengthened', async () => {
    const cwd = repo(); const h = harness();
    const mutant = { file: 'second.ts', class: 'high-signal', id: 'm1', line: 1, operator: 'bool:true→false', before: 'true', after: 'false' };
    vi.spyOn(worktreeSupport, 'runMutationAssessment')
      .mockResolvedValueOnce({ ok: true, report: { baselineOk: true, generated: 1, outcomes: [{ status: 'survived', mutant }] } })
      .mockResolvedValueOnce({ ok: true, report: { baselineOk: true, generated: 1, outcomes: [{ status: 'killed', mutant }] } });
    let reviews = 0;
    h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
      let stdout = '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```';
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'second.ts'), 'export const second = true;\n');
      else if (prompt.startsWith('Adjudicate')) {
        stdout = JSON.stringify({ blocking: true, reason: 'Strengthen tests' });
      } else if (++reviews === 1) {
        stdout = '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[{"file":"second.ts","problem":"Weak tests","blocking":true,"confidence":0.8}]\n```';
      }
      return { exitCode: 0, stdout, stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'fresh evidence', gate: 'test -f base.txt', engine: 'builder',
      reviewEngines: 'reviewer', requireTests: false, maxAttempts: 2 }, context(cwd), h.services);
    expect(out.exitCode).toBe(0);
    const adjudications = h.dispatch.mock.calls.map(call => call[1]).filter(prompt => prompt.startsWith('Adjudicate'));
    expect(adjudications).toHaveLength(1);
    expect(adjudications[0]).toContain('mutationEvidence');
    expect(adjudications[0]).toContain('bool:true→false@L1');
    const prompts = h.dispatch.mock.calls.map(call => call[1]).filter(prompt => prompt.includes('## REVIEW REQUEST'));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('MUTATION EVIDENCE');
    expect(prompts[1]).not.toContain('MUTATION EVIDENCE');
    expect(h.writeArtifact.mock.calls.filter(call => (call as unknown[])[1] === 'mutation-evidence.txt')).toHaveLength(1);
  });

  it.each([
    ['masked sibling', [['a.ts', 'high-signal', 'killed', 1], ['b.ts', 'equiv-prone', 'survived', 3]]],
    ['per-file survivor limits', [['a.ts', 'high-signal', 'survived', 2], ['b.ts', 'high-signal', 'survived', 2]]],
    ['equivalence fallback', [['b.ts', 'equiv-prone', 'survived', 3]]],
  ] as const)('routes %s to review with file-scoped mutation evidence', async (_name, groups) => {
    const cwd = repo(); const h = harness();
    const outcomes = groups.flatMap(([file, kind, status, count]) => Array.from({ length: count }, (_, index) => ({
      status, mutant: { file, class: kind, id: `${file}:${index}`, line: index + 1, operator: 'test-operator', before: 'before', after: 'after' },
    })));
    vi.spyOn(worktreeSupport, 'runMutationAssessment').mockResolvedValue({ ok: true,
      report: { baselineOk: true, generated: outcomes.length, outcomes, notRun: 0, invalid: 0 } });
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'a.ts'), 'export const a = true;\n');
        writeFileSync(join(invocation.cwd, 'b.ts'), 'export const b = false;\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'file grading', gate: 'test -f base.txt', engine: 'builder',
      reviewEngines: 'reviewer', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(0);
    const reviewCalls = h.dispatch.mock.calls.filter(call => call[3].mode === 'review');
    expect(reviewCalls).toHaveLength(1);
    expect(reviewCalls[0][1]).toContain('MUTATION EVIDENCE');
    expect(reviewCalls[0][1]).toContain('b.ts');
    expect(reviewCalls[0][1]).toContain('test-operator@L1');
    expect(h.writeArtifact).toHaveBeenCalledWith(expect.anything(), 'mutation-evidence.txt',
      expect.stringContaining('b.ts'), expect.anything());
  });

  it.each([
    ['baseline failure', { ok: false, error: 'tests are red before mutation', report: { baselineOk: false, outcomes: [] } }],
    ['process failure', { ok: false, error: 'process unavailable', report: { baselineOk: false, outcomes: [] } }],
    ['receipt failure after complete report', { ok: false, error: 'receipt unavailable', report: {
      baselineOk: true, generated: 1, killed: 1, survived: 0, notRun: 0, invalid: 0,
      outcomes: [{ status: 'killed', mutant: { file: 'second.ts', class: 'high-signal' } }],
    } }],
    ['missing report', { ok: true }],
    ['unsuccessful baseline report', { ok: true, report: { baselineOk: false, outcomes: [] } }],
    ['aborted assessment', { ok: true, report: { baselineOk: true, aborted: true, outcomes: [] } }],
    ['budget exhausted', { ok: true, report: { baselineOk: true, budgetExhausted: true, outcomes: [] } }],
    ['unexecuted mutants', { ok: true, report: { baselineOk: true, notRun: 1, outcomes: [] } }],
    ['invalid mutant', { ok: true, report: { baselineOk: true, invalid: 1, outcomes: [] } }],
    ['missing outcomes', { ok: true, report: { baselineOk: true, generated: 0 } }],
    ['missing file identity', { ok: true, report: { baselineOk: true, generated: 1, outcomes: [{ status: 'killed', mutant: { class: 'high-signal' } }] } }],
    ['inconsistent count', { ok: true, report: { baselineOk: true, generated: 1, outcomes: [] } }],
  ])('does not review or commit after mutation %s', async (_label, assessment) => {
    const cwd = repo(); const h = harness();
    const mutation = vi.spyOn(worktreeSupport, 'runMutationAssessment').mockResolvedValue(assessment as Record<string, unknown>);
    const out = await runGoal({ intent: 'failed mutation', gate: 'test -f base.txt',
      engine: 'builder', reviewEngines: 'reviewer', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(mutation).toHaveBeenCalledOnce();
    expect(out.exitCode).toBe(1);
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect((out.result as any).state.events).toContainEqual(expect.objectContaining({ type: 'mutation-assessment-failed' }));
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/failed-mutation'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
    const candidate = (out.result as any).state.tasks[0].worktree.path;
    expect(readFileSync(join(candidate, 'second.ts'), 'utf8')).toContain('export const second');
    expect(existsSync(join((out.result as any).worktree.path, 'second.ts'))).toBe(false);
    mutation.mockRestore();
    const reassessment = vi.spyOn(worktreeSupport, 'runMutationAssessment');
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        expect(invocation.cwd).not.toBe(candidate);
        expect(readFileSync(join(invocation.cwd, 'second.ts'), 'utf8')).toBe('export const second = true;\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const resumed = await runGoal({ id: 'failed-mutation', resume: true, engine: 'builder',
      reviewEngines: 'reviewer', requireTests: false, maxAttempts: 2 }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect(reassessment).toHaveBeenCalledOnce();
    expect((resumed.result as any).worktree.path).toBe((out.result as any).worktree.path);
    expect((resumed.result as any).state.tasks[0].worktree.path).toBe(candidate);
  });

  it('does not require mutation evidence for documentation-only changes', async () => {
    const cwd = repo(); const h = harness();
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'notes.md'), 'Documentation only.\n');
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const mutation = vi.spyOn(worktreeSupport, 'runMutationAssessment');
    const out = await runGoal({ intent: 'docs only', gate: 'test -f base.txt', requireTests: false }, context(cwd), h.services);
    expect(out.exitCode).toBe(0);
    expect(mutation).not.toHaveBeenCalled();
    expect((out.result as any).patch).toContain('+Documentation only.');
  });

  const multilangMutant = (index: number, cls: 'high-signal' | 'equiv-prone', file = 'second.ts') =>
    ({ file, class: cls, id: `${file}:${index}`, line: index + 1, operator: 'test-operator', before: 'before', after: 'after' });

  it('goal-multilang: non-compiling mutants are tolerated and excluded from mutation evidence', async () => {
    const cwd = repo(); const h = harness();
    const outcomes = [
      ...[0, 1, 2].map(index => ({ status: 'survived', mutant: multilangMutant(index, 'equiv-prone') })),
      { status: 'invalid', invalidCause: 'non-compiling', reason: 'the mutated source does not compile', mutant: multilangMutant(3, 'high-signal') },
    ];
    vi.spyOn(worktreeSupport, 'runMutationAssessment').mockResolvedValue({ ok: true,
      report: { baselineOk: true, generated: outcomes.length, outcomes, notRun: 0, invalid: 1 } });
    const out = await runGoal({ intent: 'non compiling', gate: 'test -f base.txt', engine: 'builder',
      reviewEngines: 'reviewer', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(0);
    const reviewCalls = h.dispatch.mock.calls.filter(call => call[3].mode === 'review');
    expect(reviewCalls).toHaveLength(1);
    expect(reviewCalls[0][1]).toContain('MUTATION EVIDENCE');
    expect(reviewCalls[0][1]).toContain('3/3');
    expect((out.result as any).state.events).toContainEqual(expect.objectContaining({
      type: 'mutation-gate', detail: expect.stringContaining('1 non-compiling mutant(s) excluded') }));
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/non-compiling'], { cwd, encoding: 'utf8' }).trim()).toBe('1');
  });

  it.each([
    ['missing cause', {}],
    ['unplaceable', { invalidCause: 'unplaceable' }],
  ])('goal-multilang: an invalid mutant with %s stays fatal', async (_label, cause) => {
    const cwd = repo(); const h = harness();
    const outcomes = [
      { status: 'killed', mutant: multilangMutant(0, 'high-signal') },
      { status: 'invalid', ...cause, mutant: multilangMutant(1, 'high-signal') },
    ];
    vi.spyOn(worktreeSupport, 'runMutationAssessment').mockResolvedValue({ ok: true,
      report: { baselineOk: true, generated: outcomes.length, outcomes, notRun: 0, invalid: 1 } });
    const out = await runGoal({ intent: 'fatal invalid', gate: 'test -f base.txt', engine: 'builder',
      reviewEngines: 'reviewer', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect((out.result as any).state.events).toContainEqual(expect.objectContaining({ type: 'mutation-assessment-failed' }));
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/fatal-invalid'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
  });

  it('goal-multilang: an assessment with only non-compiling mutants is not evidence and re-queues', async () => {
    const cwd = repo(); const h = harness();
    const outcomes = [0, 1].map(index => ({ status: 'invalid', invalidCause: 'non-compiling', mutant: multilangMutant(index, 'high-signal') }));
    const mutation = vi.spyOn(worktreeSupport, 'runMutationAssessment').mockResolvedValue({ ok: true,
      report: { baselineOk: true, generated: outcomes.length, outcomes, notRun: 0, invalid: 2 } });
    const out = await runGoal({ intent: 'no gradable', gate: 'test -f base.txt', engine: 'builder',
      reviewEngines: 'reviewer', requireTests: false, maxAttempts: 2 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect(mutation).toHaveBeenCalledTimes(2);
    const task = (out.result as any).state.tasks[0];
    expect(task.error).toBe('mutation assessment produced no gradable mutants (2 non-compiling)');
    expect(task.attemptLog[0]).toEqual(expect.objectContaining({ outcome: 'error', nonCompiling: 2,
      error: 'mutation assessment produced no gradable mutants (2 non-compiling)' }));
    expect((out.result as any).state.events).toContainEqual(expect.objectContaining({ type: 'mutation-assessment-failed' }));
    expect(h.dispatch.mock.calls.filter(call => call[3].mode === 'review')).toHaveLength(0);
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/no-gradable'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
  });

  const writeC = (h: ReturnType<typeof harness>) => h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
    if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'second.c'), 'int second(int a, int b) { return a + b; }\n');
    return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
  });

  it('goal-multilang: a C diff without an explicit compile check parks without running mutation', async () => {
    const cwd = repo(); const h = harness(); writeC(h);
    const mutation = vi.spyOn(worktreeSupport, 'runMutationAssessment');
    const out = await runGoal({ intent: 'c only', gate: 'test -f base.txt', engine: 'builder',
      reviewEngines: 'reviewer', requireTests: false, maxAttempts: 3 }, context(cwd), h.services);
    const expected = 'mutation needs an explicit compile check for second.c: rerun goal with --mutate-typecheck "<cmd>" or --mutate-build "<cmd>"';
    expect(out.exitCode).toBe(1);
    expect(mutation).not.toHaveBeenCalled();
    expect(h.dispatch).toHaveBeenCalledOnce();
    const task = (out.result as any).state.tasks[0];
    expect(task.status).toBe('parked');
    expect(task.error).toBe(expected);
    expect(task.attempts).toBe(1);
    const events = (out.result as any).state.events;
    expect(events).toContainEqual(expect.objectContaining({ type: 'mutation-explicit-check-required', detail: expected }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'task-parked', detail: expected }));
  });

  it.each([
    ['mutateTypecheck', 'typecheckCmd'],
    ['mutateBuild', 'buildCmd'],
  ])('goal-multilang: %s reaches the mutation assessment as %s', async (option, field) => {
    const cwd = repo(); const h = harness(); writeC(h);
    const mutation = vi.spyOn(worktreeSupport, 'runMutationAssessment').mockResolvedValue({ ok: true,
      report: { baselineOk: true, generated: 1, notRun: 0, invalid: 0,
        outcomes: [{ status: 'killed', mutant: multilangMutant(0, 'high-signal', 'second.c') }] } });
    const out = await runGoal({ intent: 'c checked', gate: 'test -f base.txt', engine: 'builder',
      reviewEngines: 'reviewer', requireTests: false, maxAttempts: 1, [option]: 'cc -fsyntax-only second.c' }, context(cwd), h.services);
    expect(out.exitCode).toBe(0);
    expect(mutation).toHaveBeenCalledOnce();
    expect((mutation.mock.calls[0][0] as unknown as Record<string, unknown>)[field]).toBe('cc -fsyntax-only second.c');
  });

  it('does not silently skip required mutation verification without run storage', async () => {
    const cwd = repo(); const h = harness();
    const out = await runGoal({ intent: 'missing run storage', gate: 'test -f base.txt',
      engine: 'builder', reviewEngines: 'reviewer', requireTests: false, maxAttempts: 1 },
    context(cwd), { ...h.services, runs: undefined });
    expect(out.exitCode).toBe(1);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(out.stderr).toContain('run artifact storage');
    expect(out.failure?.code).toBe('GOAL_RUN_STORAGE_UNAVAILABLE');
    expect(execFileSync('git', ['branch', '--list', 'goal/*'], { cwd, encoding: 'utf8' }).trim()).toBe('');
    expect(h.state.size).toBe(0);
    expect(existsSync(join(cwd, 'second.ts'))).toBe(false);
  });

  it.each(['gate', 'mutation'] as const)('rejects an ignored-file dependency at the %s boundary', async boundary => {
    const cwd = repo(); const h = harness();
    const mutation = vi.spyOn(worktreeSupport, 'runMutationAssessment');
    writeFileSync(join(cwd, '.gitignore'), 'local-proof\n');
    execFileSync('git', ['add', '.gitignore'], { cwd });
    execFileSync('git', ['commit', '-m', 'ignore local proof'], { cwd });
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any) => {
      writeFileSync(join(invocation.cwd, 'second.ts'), 'export const second = true;\n');
      writeFileSync(join(invocation.cwd, 'local-proof'), 'not part of the patch\n');
      return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'real mutation failure',
      gate: boundary === 'gate' ? 'test ! -f second.ts || test -f local-proof' : 'test -f base.txt',
      ...(boundary === 'mutation' ? { witnessCmd: 'test -f local-proof' } : {}),
      engine: 'builder', reviewEngines: 'reviewer', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect((out.result as any).state.tasks[0].error).toContain(boundary === 'mutation' ? 'tests are red before mutation' : 'builder=0 gate=1');
    expect(mutation).toHaveBeenCalledTimes(boundary === 'mutation' ? 1 : 0);
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/real-mutation-failure'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
    expect(readFileSync(join((out.result as any).state.tasks[0].worktree.path, 'second.ts'), 'utf8')).toContain('second = true');
    expect(existsSync(join((out.result as any).worktree.path, 'second.ts'))).toBe(false);
  });

  it('runs dependency-ordered work, gates/mutates/reviews it, commits on goal branch, and leaves source untouched', async () => {
    const cwd = repo(); const h = harness();
    const out = await runGoal({
      intent: 'build two', gate: 'test -f base.txt',
      tasks: [{ id: 'first', source: 'make first' }, { id: 'second', source: 'make second', dependsOn: ['first'] }],
      engine: 'builder', reviewEngines: 'reviewer', requireTests: false,
    }, context(cwd), h.services);
    expect(out, JSON.stringify(out)).toMatchObject({ exitCode: 0 });
    expect((out.result as any).state.tasks.map((task: any) => task.status)).toEqual(['done', 'done']);
    expect((out.result as any).patch).toContain('+export const first = true;');
    expect((out.result as any).patch).toContain('+export const second = true;');
    expect(existsSync(join(cwd, 'first.ts'))).toBe(false);
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/build-two'], { cwd, encoding: 'utf8' }).trim()).toBe('2');
    expect(execFileSync('git', ['log', '-1', '--pretty=%B', 'goal/build-two'], { cwd, encoding: 'utf8' })).not.toContain('Co-Authored-By');
    expect((h.services.receipts.record as any).mock.calls.filter(([kind]: [string]) => kind === 'mutation-assessment')).toHaveLength(2);
    expect(h.writeArtifact).toHaveBeenCalledWith(expect.anything(), 'result.json', expect.any(String), expect.anything());
    expect(h.finish).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ok: true }), expect.anything());

    const status = await runGoal({ id: 'build-two', status: true }, context(cwd), h.services);
    expect(status).toMatchObject({ exitCode: 0, result: { counts: { done: 2 } } });
  });

  it('retains failed uncommitted work for inspection and resume', async () => {
    const cwd = repo(); const h = harness();
    let candidate = '';
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any) => {
      candidate = invocation.cwd;
      writeFileSync(join(candidate, 'partial.txt'), 'keep this work\n');
      return { exitCode: 1, stdout: '', stderr: 'fixture builder failure', timedOut: false };
    });
    const out = await runGoal({ intent: 'retain failed work', gate: 'test -f base.txt',
      engine: 'builder', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect(existsSync(join(candidate, 'partial.txt'))).toBe(true);
    expect((out.result as any).state.tasks[0].worktree.path).toBe(candidate);
    expect((out.result as any).patch).toBe('');
    expect(worktreeSupport.readWorktreePatch(candidate, (out.result as any).state.baseSha)).toContain('+keep this work');
    expect(existsSync(join(cwd, 'partial.txt'))).toBe(false);
    const reopened = h.goal.open(context(cwd)).openWorktree((out.result as any).state.tasks[0].worktree.branch, (out.result as any).state.baseSha);
    expect(reopened.path).toBe(candidate);
    expect(readFileSync(join(reopened.path, 'partial.txt'), 'utf8')).toBe('keep this work\n');
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        expect(invocation.cwd).not.toBe(candidate);
        expect(readFileSync(join(invocation.cwd, 'partial.txt'), 'utf8')).toBe('keep this work\n');
        writeFileSync(join(invocation.cwd, 'finished.txt'), 'finished\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const resumed = await runGoal({ id: 'retain-failed-work', resume: true,
      engine: 'builder', requireTests: false, maxAttempts: 2 }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect((resumed.result as any).state.tasks[0].worktree.path).toBe(candidate);
    expect((resumed.result as any).patch).toContain('+keep this work');
    expect((resumed.result as any).patch).toContain('+finished');
  });

  it('records each gate attempt and its diagnostic before a successful retry', async () => {
    const cwd = repo(); const h = harness(); let builds = 0;
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        builds++;
        const failure = join(invocation.cwd, 'gate-failure.txt');
        if (builds === 1) writeFileSync(failure, 'broken\n');
        else {
          expect(readFileSync(failure, 'utf8')).toBe('broken\n');
          const accepted = h.state.get('goals/attempt-history').payload.worktree.path;
          expect(existsSync(join(accepted, 'gate-failure.txt'))).toBe(false);
          expect(existsSync(join(accepted, 'second.ts'))).toBe(false);
          unlinkSync(failure);
        }
        writeFileSync(join(invocation.cwd, 'second.ts'), 'export const second = true;\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'attempt history', engine: 'builder',
      gate: 'if test -f gate-failure.txt; then echo "actual gate failure" >&2; exit 1; fi',
      requireTests: false, maxAttempts: 2 }, context(cwd), h.services);
    expect(out.exitCode, JSON.stringify(out)).toBe(0);
    const task = (out.result as any).state.tasks[0];
    expect(task.attempts).toBe(2);
    expect(task.attemptLog?.map((record: any) => record.outcome)).toEqual(['gate-fail', 'gate-pass']);
    expect(task.attemptLog[0].error).toContain('actual gate failure');
    expect(task.attemptLog[0].gateFailureSignature).toMatch(/^[a-f0-9]{16}$/);
  });

  it.each([0, 1])('parks exhausted work and completes an independent task without committing failed edits (maxParkStreak=%s)', async maxParkStreak => {
    const cwd = repo(); const h = harness();
    writeFileSync(join(cwd, '.gitignore'), 'generated.marker\n');
    execFileSync('git', ['add', '.gitignore'], { cwd });
    execFileSync('git', ['commit', '-m', 'ignore generated artifact'], { cwd });
    let failedCandidate = '';
    h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        if (prompt.includes('TASK first')) {
          failedCandidate = invocation.cwd;
          writeFileSync(join(invocation.cwd, 'failed-attempt.txt'), 'retain this failed attempt\n');
          writeFileSync(join(invocation.cwd, 'generated.marker'), 'failed generated state\n');
          return { exitCode: 1, stdout: '', stderr: 'first task failed', timedOut: false };
        }
        expect(existsSync(join(invocation.cwd, 'failed-attempt.txt'))).toBe(false);
        expect(existsSync(join(invocation.cwd, 'generated.marker'))).toBe(false);
        expect(invocation.cwd).not.toBe(failedCandidate);
        writeFileSync(join(invocation.cwd, 'second.ts'), 'export const second = true;\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'park independent work', gate: 'test -f base.txt && test ! -f failed-attempt.txt',
      tasks: [{ id: 'first', source: 'hard task' }, { id: 'second', source: 'independent task' },
        { id: 'blocked', source: 'requires first', dependsOn: ['first'] }],
      requireTests: false, maxAttempts: 1, maxParkStreak }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect((out.result as any).state.tasks.map((task: any) => task.status)).toEqual(['parked', maxParkStreak ? 'queued' : 'done', 'queued']);
    if (maxParkStreak) {
      expect((out.result as any).state).toMatchObject({ status: 'stopped', stopReason: 'park-streak >= 1' });
      expect(() => execFileSync('git', ['show', 'goal/park-independent-work:second.ts'], { cwd, stdio: 'pipe' })).toThrow();
    } else {
      expect(execFileSync('git', ['show', 'goal/park-independent-work:second.ts'], { cwd, encoding: 'utf8' })).toContain('second');
    }
    expect(() => execFileSync('git', ['show', 'goal/park-independent-work:failed-attempt.txt'], { cwd, stdio: 'pipe' })).toThrow();
    expect(readFileSync(join(failedCandidate, 'failed-attempt.txt'), 'utf8')).toBe('retain this failed attempt\n');
    expect(readFileSync(join(failedCandidate, 'generated.marker'), 'utf8')).toBe('failed generated state\n');
    expect(existsSync(join(cwd, 'failed-attempt.txt'))).toBe(false);
  });

  it('parks repeated gate failures using the canonical oscillation policy', async () => {
    const cwd = repo(); const h = harness();
    h.dispatch.mockImplementation(async (_id, _prompt, invocation: any) => {
      writeFileSync(join(invocation.cwd, 'broken.txt'), 'broken\n');
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    });
    const out = await runGoal({ intent: 'oscillation', engine: 'builder',
      gate: 'if test -f broken.txt; then echo "same gate failure" >&2; exit 1; fi',
      maxAttempts: 4, requireTests: false }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect((out.result as any).state.tasks[0]).toMatchObject({ status: 'parked', attempts: 2 });
    expect((out.result as any).state.events).toContainEqual(expect.objectContaining({
      type: 'task-parked', detail: expect.stringContaining('oscillation'),
    }));
  });

  it.each([true, false])('resumes parked work after independent accepted work advances (commit=%s)', async commit => {
    const cwd = repo(); const h = harness(); let failedCandidate = ''; let resumed = false;
    h.dispatch.mockImplementation(async (_id, prompt, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        if (prompt.includes('TASK first')) {
          if (!resumed) {
            failedCandidate = invocation.cwd;
            writeFileSync(join(invocation.cwd, 'partial.txt'), 'recover this work\n');
            return { exitCode: 1, stdout: '', stderr: 'first task failed', timedOut: false };
          }
          expect(readFileSync(join(invocation.cwd, 'second.txt'), 'utf8')).toBe('accepted independent task\n');
          expect(readFileSync(join(invocation.cwd, 'partial.txt'), 'utf8')).toBe('recover this work\n');
          writeFileSync(join(invocation.cwd, 'first.txt'), 'repaired task\n');
        } else writeFileSync(join(invocation.cwd, 'second.txt'), 'accepted independent task\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const initial = await runGoal({ intent: 'advanced acceptance', gate: 'test ! -f partial.txt || test -f first.txt', commit,
      tasks: [{ id: 'first', source: 'first' }, { id: 'second', source: 'second' }],
      requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect((initial.result as any).state.tasks.map((task: any) => task.status)).toEqual(['parked', 'done']);
    resumed = true;
    const out = await runGoal({ id: 'advanced-acceptance', resume: true, commit, requireTests: false, maxAttempts: 2 }, context(cwd), h.services);
    expect(out.exitCode, JSON.stringify(out)).toBe(0);
    expect((out.result as any).state.tasks.map((task: any) => task.status)).toEqual(['done', 'done']);
    expect(readFileSync(join((out.result as any).worktree.path, 'first.txt'), 'utf8')).toBe('repaired task\n');
    expect(readFileSync(join((out.result as any).worktree.path, 'second.txt'), 'utf8')).toBe('accepted independent task\n');
    expect(readFileSync(join(failedCandidate, 'partial.txt'), 'utf8')).toBe('recover this work\n');
    expect(existsSync(join(cwd, 'first.txt'))).toBe(false);
  });

  it('parks a conflicting retained candidate and continues independent work', async () => {
    const cwd = repo(); const h = harness({}, () => 1); let failedCandidate = '';
    h.dispatch.mockImplementation(async (_id, prompt, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        if (prompt.includes('TASK first')) {
          failedCandidate = invocation.cwd;
          writeFileSync(join(invocation.cwd, 'base.txt'), 'failed first edit\n');
          return { exitCode: 1, stdout: '', stderr: 'failed candidate', timedOut: false };
        }
        if (prompt.includes('TASK second')) writeFileSync(join(invocation.cwd, 'base.txt'), 'accepted second edit\n');
        else writeFileSync(join(invocation.cwd, 'third.txt'), 'independent third edit\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false,
        costUsd: options.mode === 'agent' ? 1 : 0 };
    });
    const initial = await runGoal({ intent: 'conflicting resume', engine: 'builder', gate: '! grep -q "failed first" base.txt', budget: 2,
      maxAttempts: 1, requireTests: false,
      tasks: [{ id: 'first', source: 'first' }, { id: 'second', source: 'second' }, { id: 'third', source: 'third' }],
    }, context(cwd), h.services);
    expect((initial.result as any).state.tasks.map((task: any) => task.status)).toEqual(['parked', 'done', 'queued']);
    expect((initial.result as any).state.spentUsd).toBeCloseTo(2);
    h.dispatch.mockClear();
    const out = await runGoal({ id: 'conflicting-resume', engine: 'builder', resume: true, budget: 0, maxAttempts: 2,
      requireTests: false }, context(cwd), h.services);
    const result = out.result as any;
    expect(result.state.tasks.map((task: any) => task.status)).toEqual(['parked', 'done', 'done']);
    expect(result.state.tasks[0].error).toContain('Cannot refresh retained task');
    expect(h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'agent')).toHaveLength(1);
    expect(readFileSync(join(failedCandidate, 'base.txt'), 'utf8')).toBe('failed first edit\n');
    expect(readFileSync(join(result.worktree.path, 'base.txt'), 'utf8')).toBe('accepted second edit\n');
    expect(readFileSync(join(result.worktree.path, 'third.txt'), 'utf8')).toBe('independent third edit\n');
    expect(readFileSync(join(cwd, 'base.txt'), 'utf8')).toBe('base\n');
  });

  it('refuses resume after the retained worktree switches branches', async () => {
    const cwd = repo(); const h = harness();
    const invocation = h.goal.open(context(cwd));
    const worktree = invocation.openWorktree('goal/identity');
    writeFileSync(join(worktree.path, 'untouched.txt'), 'preserve\n');
    execFileSync('git', ['checkout', '-b', 'different'], { cwd: worktree.path, stdio: 'ignore' });
    expect(() => invocation.openWorktree('goal/identity', worktree.baseSha)).toThrow('Git identity changed');
    expect(readFileSync(join(worktree.path, 'untouched.txt'), 'utf8')).toBe('preserve\n');
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.worktrees.rehydrateSessionWorktree).not.toHaveBeenCalled();
  });

  it.each(['path', 'repository', 'detached', 'base'] as const)('refuses invalid %s identity before overlays', invalid => {
    const cwd = repo(); const h = harness(); const opened = h.goal.open(context(cwd));
    const worktree = opened.openWorktree('goal/guarded');
    const record = h.worktrees.findSessionWorktree(worktree.repoRoot, worktree.branch)!;
    let base = worktree.baseSha;
    if (invalid === 'path') vi.spyOn(h.worktrees, 'findSessionWorktree').mockReturnValue({ ...record, path: cwd });
    if (invalid === 'repository') vi.spyOn(h.worktrees, 'findSessionWorktree').mockReturnValue({ ...record, repoRoot: repo() });
    if (invalid === 'detached') execFileSync('git', ['checkout', '--detach'], { cwd: worktree.path, stdio: 'ignore' });
    if (invalid === 'base') base = 'not-a-commit';
    expect(() => opened.openWorktree(worktree.branch, base)).toThrow();
    expect(h.worktrees.rehydrateSessionWorktree).not.toHaveBeenCalled();
    expect(readFileSync(join(worktree.path, 'base.txt'), 'utf8')).toBe('base\n');
  });

  it('refuses a changed state snapshot and releases the writer for a later resume', async () => {
    const cwd = repo(); const h = harness();
    expect((await runGoal({ intent: 'state race', gate: 'true', requireTests: false }, context(cwd), h.services)).exitCode).toBe(0);
    const saved = JSON.stringify(h.state.get('goals/state-race'));
    (h.services.state.read as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);
    const refused = await runGoal({ id: 'state-race', intent: 'race', gate: 'true', branch: 'goal/race-other' }, context(cwd), h.services);
    expect(refused).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('state changed') });
    expect(JSON.stringify(h.state.get('goals/state-race'))).toBe(saved);
    expect(execFileSync('git', ['branch', '--list', 'goal/race-other'], { cwd, encoding: 'utf8' }).trim()).toBe('');
    expect((await runGoal({ id: 'state-race', resume: true }, context(cwd), h.services)).exitCode).toBe(0);
  });

  it('releases the writer after baseline refusal and preserves that refusal on resume', async () => {
    const cwd = repo(); const h = harness();
    expect((await runGoal({ intent: 'red baseline', gate: 'false' }, context(cwd), h.services)).failure?.code).toBe('GOAL_BASELINE_RED');
    expect((await runGoal({ id: 'red-baseline', resume: true }, context(cwd), h.services)).failure?.code).toBe('GOAL_BASELINE_RED');
    const lease = await h.goal.open(context(cwd)).acquire('red-baseline');
    await lease.release();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('refuses execution without the durable host', async () => {
    const cwd = repo(); const h = harness();
    const out = await runGoal({ intent: 'host required', gate: 'true' }, context(cwd), { ...h.services, goal: undefined });
    expect(out).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('host capabilities are unavailable') });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(execFileSync('git', ['branch', '--list', 'goal/*'], { cwd, encoding: 'utf8' }).trim()).toBe('');
  });

  it.each(['recorded', 'missing-outcome', 'applied', 'cost-recorded', 'existing-budget', 'budget-recovered', 'bad-ledger', 'bad-ledger-null', 'partial-ledger', 'partial-ledger-accounted', 'changed-parent'] as const)('retains interrupted work and records its location before propagating cancellation (recovery=%s)', async recovery => {
    const missingOutcome = recovery === 'missing-outcome';
    const cwd = repo(); const h = harness({}, () => 0.25); const controller = new AbortController();
    let candidate = '';
    h.dispatch.mockImplementation(async (_id, _prompt, invocation: any) => {
      candidate = invocation.cwd;
      const recorded = h.state.get('goals/interrupted').payload.tasks[0].competition;
      expect(join(recorded.run.path, 'wt-builder')).toBe(candidate);
      expect(recorded.engines).toEqual(['builder']);
      writeFileSync(join(candidate, 'interrupted.txt'), 'recover me\n');
      controller.abort(new Error('fixture interruption'));
      return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
    });
    await expect(runGoal({ intent: 'interrupted', gate: 'true', engine: 'builder' },
      { ...context(cwd), signal: controller.signal }, h.services)).rejects.toThrow('fixture interruption');
    expect(readFileSync(join(candidate, 'interrupted.txt'), 'utf8')).toBe('recover me\n');
    const status = await runGoal({ id: 'interrupted', status: true }, context(cwd), h.services);
    expect(status.result).toMatchObject({ state: { status: 'cancelled', tasks: [{ competition: { engines: ['builder'] } }] } });
    const interrupted = (status.result as any).state.tasks[0];
    expect(join(interrupted.competition.run.path, 'wt-builder')).toBe(candidate);
    expect(existsSync(join(interrupted.worktree.path, 'interrupted.txt'))).toBe(false);
    expect((status.result as any).state.tasks[0].attemptLog).toEqual([
      expect.objectContaining({ attempt: 1, outcome: 'error', error: 'fixture interruption' }),
    ]);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/interrupted'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
    if (missingOutcome) {
      // Simulate a process exit after dispatch was saved but before its outcome.
      const persisted = structuredClone(h.state.get('goals/interrupted'));
      delete persisted.payload.tasks[0].attemptLog;
      persisted.payload.status = 'running';
      h.state.set('goals/interrupted', persisted);
    }
    if (recovery === 'applied') {
      const persisted = structuredClone(h.state.get('goals/interrupted'));
      const task = persisted.payload.tasks[0];
      task.competition.selectedPatch = worktreeSupport.readWorktreePatch(candidate, task.competition.snapshot);
      expect(worktreeSupport.applyPatchToTree(task.worktree.path, task.competition.selectedPatch).ok).toBe(true);
      h.state.set('goals/interrupted', persisted);
    }
    if (recovery === 'cost-recorded' || recovery === 'existing-budget' || recovery === 'partial-ledger-accounted') {
      const persisted = structuredClone(h.state.get('goals/interrupted'));
      persisted.payload.spentUsd = 0.25;
      persisted.payload.tasks[0].competition.costAccounted = true;
      h.state.set('goals/interrupted', persisted);
    }
    if (recovery === 'partial-ledger' || recovery === 'partial-ledger-accounted') {
      const path = join(interrupted.competition.run.path, 'manifest.json');
      const complete = readFileSync(path, 'utf8');
      const manifest = JSON.parse(complete);
      manifest.status = 'running';
      manifest.dispatchLog = [];
      writeFileSync(path, JSON.stringify(manifest));
      await expect(runGoal({ id: 'interrupted', resume: true, maxAttempts: 2 }, context(cwd), h.services))
        .rejects.toThrow('Interrupted competition ledger is incomplete');
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      const saved = h.state.get('goals/interrupted').payload;
      expect(saved.spentUsd).toBe(recovery === 'partial-ledger-accounted' ? 0.25 : 0);
      expect(saved.tasks[0].competition.costAccounted).toBe(recovery === 'partial-ledger-accounted' ? true : undefined);
      expect(saved.tasks[0].competition.run.path).toBe(interrupted.competition.run.path);
      expect(readFileSync(join(candidate, 'interrupted.txt'), 'utf8')).toBe('recover me\n');
      expect(existsSync(join(interrupted.worktree.path, 'interrupted.txt'))).toBe(false);
      writeFileSync(path, complete);
    }
    if (recovery === 'changed-parent') {
      writeFileSync(join(interrupted.worktree.path, 'operator.txt'), 'preserve operator work\n');
      await expect(runGoal({ id: 'interrupted', resume: true, maxAttempts: 2 }, context(cwd), h.services))
        .rejects.toThrow('Goal candidate changed before competition recovery');
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(interrupted.worktree.path, 'operator.txt'), 'utf8')).toBe('preserve operator work\n');
      expect(existsSync(join(interrupted.worktree.path, 'interrupted.txt'))).toBe(false);
      expect(readFileSync(join(candidate, 'interrupted.txt'), 'utf8')).toBe('recover me\n');
      return;
    }
    if (recovery === 'bad-ledger' || recovery === 'bad-ledger-null') {
      const path = join(interrupted.competition.run.path, 'manifest.json');
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      manifest.dispatchLog[0].tokens.costUsd = recovery === 'bad-ledger' ? -1 : null;
      writeFileSync(path, JSON.stringify(manifest));
      await expect(runGoal({ id: 'interrupted', resume: true, maxAttempts: 2 }, context(cwd), h.services))
        .rejects.toThrow('Forge dispatch cost is invalid');
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      expect(h.state.get('goals/interrupted').payload.spentUsd).toBe(0);
      expect(existsSync(join(interrupted.worktree.path, 'interrupted.txt'))).toBe(false);
      return;
    }
    h.dispatch.mockImplementation(async (_id, _prompt, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        expect(readFileSync(join(invocation.cwd, 'interrupted.txt'), 'utf8')).toBe('recover me\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const resumed = await runGoal({ id: 'interrupted', engine: 'builder', resume: true, maxAttempts: 2,
      ...(['budget-recovered', 'existing-budget'].includes(recovery) ? { budget: 0.2 } : {}) }, context(cwd), h.services);
    if (recovery === 'budget-recovered' || recovery === 'existing-budget') {
      expect(resumed.exitCode).toBe(1);
      expect((resumed.result as any).state).toMatchObject({ status: 'stopped', stopReason: 'budget', spentUsd: 0.25 });
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(interrupted.worktree.path, 'interrupted.txt'), 'utf8')).toBe('recover me\n');
      expect(existsSync(join((resumed.result as any).worktree.path, 'interrupted.txt'))).toBe(false);
      expect((resumed.result as any).state.tasks[0].competition).toBeUndefined();
      return;
    }
    expect(resumed.exitCode, JSON.stringify(resumed)).toBe(0);
    expect((resumed.result as any).state.spentUsd).toBeCloseTo(0.5);
    expect(h.finish).toHaveBeenCalledWith(interrupted.competition.run,
      expect.objectContaining({ mode: 'forge', ok: false, summary: 'Interrupted competition recovered for retry' }), expect.anything());
    const task = (resumed.result as any).state.tasks[0];
    expect(task.attempts).toBe(2);
    expect(task.attemptLog).toEqual([
      expect.objectContaining({ attempt: 1, outcome: 'error', error: missingOutcome
        ? 'Previous execution stopped before recording the attempt outcome.' : 'fixture interruption' }),
      expect.objectContaining({ attempt: 2, outcome: 'gate-pass' }),
    ]);
    const again = await runGoal({ id: 'interrupted', resume: true, maxAttempts: 2 }, context(cwd), h.services);
    expect((again.result as any).state.tasks[0].attemptLog).toEqual(task.attemptLog);
    expect((again.result as any).state.spentUsd).toBeCloseTo(0.5);
  });

  it('refuses a second execution while a retained goal is running', async () => {
    const cwd = repo(); const h = harness();
    let release!: () => void; let started!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const running = new Promise<void>(resolve => { started = resolve; });
    h.dispatch.mockImplementation(async (_id, _prompt, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        started();
        await pending;
        writeFileSync(join(invocation.cwd, 'first.txt'), 'done\n');
      }
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const first = runGoal({ intent: 'exclusive', gate: 'true', requireTests: false, engine: 'builder' }, context(cwd), h.services);
    await running;
    try {
      const second = await runGoal({ id: 'exclusive', resume: true }, context(cwd), h.services);
      expect(second).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Cannot acquire Goal execution') });
      expect(h.dispatch).toHaveBeenCalledTimes(1);
    } finally { release(); }
    expect((await first).exitCode).toBe(0);
    const resumed = await runGoal({ id: 'exclusive', resume: true }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
  });

  it('refuses to overwrite an existing id without explicit resume', async () => {
    const cwd = repo(); const h = harness();
    expect((await runGoal({ id: 'unique', intent: 'first', gate: 'true', requireTests: false }, context(cwd), h.services)).exitCode).toBe(0);
    const saved = JSON.stringify(h.state.get('goals/unique'));
    h.dispatch.mockClear();
    const duplicate = await runGoal({ id: 'unique', intent: 'replacement', branch: 'goal/replacement', gate: 'true' }, context(cwd), h.services);
    expect(duplicate).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('already exists') });
    expect(JSON.stringify(h.state.get('goals/unique'))).toBe(saved);
    expect(execFileSync('git', ['branch', '--list', 'goal/replacement'], { cwd, encoding: 'utf8' }).trim()).toBe('');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('repairs retained failing edits on explicit resume', async () => {
    const cwd = repo(); const h = harness();
    h.dispatch.mockImplementation(async (_id, _prompt, invocation: any) => {
      unlinkSync(join(invocation.cwd, 'base.txt'));
      return { exitCode: 1, stdout: '', stderr: 'broken candidate', timedOut: false };
    });
    const failed = await runGoal({ intent: 'repair failing', gate: 'test -f base.txt', maxAttempts: 1 }, context(cwd), h.services);
    expect(failed.exitCode).toBe(1);
    h.dispatch.mockImplementation(async (_id, _prompt, invocation: any, options: any) => {
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'base.txt'), 'repaired\n');
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const repaired = await runGoal({ id: 'repair-failing', resume: true, maxAttempts: 2 }, context(cwd), h.services);
    expect(repaired, JSON.stringify(repaired)).toMatchObject({ exitCode: 0 });
    expect(readFileSync(join((repaired.result as any).worktree.path, 'base.txt'), 'utf8')).toBe('repaired\n');
    expect(readFileSync(join(cwd, 'base.txt'), 'utf8')).toBe('base\n');
  });

  it('does not commit or persist after losing the execution fence', async () => {
    const cwd = repo(); const h = harness(); let lost = false; let candidate = '';
    const guarded = { ...h.services, goal: {
      open(invocation: Parameters<typeof h.goal.open>[0]) {
        const opened = h.goal.open(invocation);
        return { ...opened, async acquire(id: string) {
          const lease = await opened.acquire(id);
          return { ...lease, release: () => lease.release(), assertOwned: async () => {
            if (lost) throw new Error('fixture fence lost');
            await lease.assertOwned();
          } };
        } };
      },
    } };
    const writesAfterLoss: unknown[] = [];
    (h.services.state.write as ReturnType<typeof vi.fn>).mockImplementation(async (key, value) => {
      if (lost) writesAfterLoss.push(value);
      h.state.set(key, value);
    });
    h.dispatch.mockImplementation(async (_id, _prompt, invocation: any) => {
      candidate = invocation.cwd;
      writeFileSync(join(candidate, 'partial.txt'), 'preserve\n');
      lost = true;
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    await expect(runGoal({ intent: 'fenced', gate: 'true', requireTests: false, engines: ['builder'] }, context(cwd), guarded)).rejects.toThrow('fixture fence lost');
    expect(writesAfterLoss).toEqual([]);
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/fenced'], { cwd, encoding: 'utf8' }).trim()).toBe('0');
    expect(readFileSync(join(candidate, 'partial.txt'), 'utf8')).toBe('preserve\n');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('preserves the original base on resume and rejects a different gate, branch or repository', async () => {
    const cwd = repo(); const h = harness();
    const first = await runGoal({ intent: 'stable identity', gate: 'test -f base.txt',
      requireTests: false, engine: 'builder' }, context(cwd), h.services);
    expect(first.exitCode).toBe(0);
    writeFileSync(join(cwd, 'later.txt'), 'source advanced\n');
    execFileSync('git', ['add', 'later.txt'], { cwd });
    execFileSync('git', ['commit', '-m', 'advance source'], { cwd, stdio: 'ignore' });
    h.dispatch.mockClear();
    const resumed = await runGoal({ id: 'stable-identity', resume: true }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect((resumed.result as any).patch).toBe((first.result as any).patch);
    expect(h.dispatch).not.toHaveBeenCalled();
    const changes: Array<Record<string, string>> = [{ gate: 'true' }, { branch: 'goal/other' }];
    for (const changed of changes) {
      const refused = await runGoal({ id: 'stable-identity', resume: true, ...changed }, context(cwd), h.services);
      expect(refused).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('cannot change') });
    }
    const other = repo();
    const wrongRepo = await runGoal({ id: 'stable-identity', resume: true }, context(other), h.services);
    expect(wrongRepo).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('different repository') });
    expect(execFileSync('git', ['branch', '--list', 'goal/*'], { cwd: other, encoding: 'utf8' }).trim()).toBe('');
  });

  it('pushes each completed task to the selected remote before starting the next task', async () => {
    const cwd = repo(); const h = harness();
    const remote = mkdtempSync(join(tmpdir(), 'goal-remote-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'selected', remote], { cwd });
    execFileSync('git', ['config', 'push.followTags', 'true'], { cwd });
    execFileSync('git', ['tag', '-a', 'private-local-tag', '-m', 'local only'], { cwd });
    const original = h.dispatch.getMockImplementation()!;
    let firstTip = '';
    h.dispatch.mockImplementation(async (...args) => {
      if (args[3].mode === 'agent' && args[1].includes('TASK second')) {
        firstTip = execFileSync('git', ['rev-parse', 'refs/heads/goal/publish'], { cwd: remote, encoding: 'utf8' }).trim();
        expect(execFileSync('git', ['show', `${firstTip}:first.ts`], { cwd: remote, encoding: 'utf8' })).toContain('first = true');
      }
      return original(...args);
    });
    const out = await runGoal({ id: 'publish', intent: 'publish tasks', gate: 'test -f base.txt', engine: 'builder', reviewEngines: 'reviewer', requireTests: false, push: true, remote: 'selected',
      tasks: [{ id: 'first', source: 'first' }, { id: 'second', source: 'second', dependsOn: ['first'] }],
    }, context(cwd), h.services);
    expect(out).toMatchObject({ exitCode: 0 });
    const result = out.result as any;
    expect(firstTip).toBe(result.state.tasks[0].commit);
    expect(execFileSync('git', ['rev-parse', 'refs/heads/goal/publish'], { cwd: remote, encoding: 'utf8' }).trim()).toBe(result.state.tasks[1].commit);
    expect(result.state.events.filter((entry: any) => entry.type === 'task-pushed')).toHaveLength(2);
    expect(execFileSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf8' }).trim()).toBe('main');
    expect(existsSync(join(cwd, 'first.ts'))).toBe(false);
    expect(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/tags'], { cwd: remote, encoding: 'utf8' }).trim()).toBe('');
  });

  it('keeps completed commits when publication fails and reports the failure', async () => {
    const cwd = repo(); const h = harness();
    const out = await runGoal({ intent: 'push failure', gate: 'test -f base.txt', engine: 'builder', reviewEngines: 'reviewer', requireTests: false, push: true,
      remote: join(cwd, 'missing-remote.git'),
    }, context(cwd), h.services);
    expect(out.exitCode).toBe(0);
    const result = out.result as any;
    expect(result.state.tasks[0].status).toBe('done');
    expect(result.state.events.some((entry: any) => entry.type === 'push-failed')).toBe(true);
    expect(result.state.events.some((entry: any) => entry.type === 'task-pushed')).toBe(false);
    expect(result.publication).toMatchObject({ requested: true, failed: 1, succeeded: 0 });
    expect(execFileSync('git', ['rev-parse', 'goal/push-failure'], { cwd, encoding: 'utf8' }).trim()).toBe(result.state.tasks[0].commit);
  });

  it.each([false, true])('never pushes without execution authorization (dryRun=%s)', async dryRun => {
    const cwd = repo(); const h = harness();
    const remote = mkdtempSync(join(tmpdir(), 'goal-no-push-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    const out = await runGoal({ intent: 'stay local', gate: 'true', requireTests: false, dryRun, push: dryRun }, context(cwd), h.services);
    expect(out.exitCode).toBe(0);
    expect(execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd: remote, encoding: 'utf8' }).trim()).toBe('');
    if (dryRun) expect(h.dispatch).not.toHaveBeenCalled();
    else expect((out.result as any).state.tasks[0].status).toBe('done');
  });

  it('resumes publication after task completion was saved but before push was started', async () => {
    const cwd = repo(); const h = harness();
    const remote = mkdtempSync(join(tmpdir(), 'goal-prepared-push-'));
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    let interrupted = false;
    const write = h.services.state.write as ReturnType<typeof vi.fn>;
    write.mockImplementation(async (key, value) => {
      h.state.set(key, structuredClone(value));
      if (!interrupted && value.payload.events.at(-1)?.type === 'task-done') {
        interrupted = true;
        throw new Error('fixture stopped after durable task completion');
      }
    });
    await expect(runGoal({ intent: 'prepared push', gate: 'true', requireTests: false, push: true },
      context(cwd), h.services)).rejects.toThrow('durable task completion');
    expect(execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd: remote, encoding: 'utf8' }).trim()).toBe('');
    h.dispatch.mockClear();
    vi.mocked(h.services.engines.listActive!).mockImplementation(async () => { throw new Error('publication must not discover providers'); });
    h.services.engines.resolveRequested = vi.fn(async () => { throw new Error('publication must not resolve providers'); });
    const resumed = await runGoal({ id: 'prepared-push', resume: true, push: true }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.services.engines.resolveRequested).not.toHaveBeenCalled();
    expect((resumed.result as any).publication.succeeded).toBe(1);
    expect(execFileSync('git', ['rev-parse', 'refs/heads/goal/prepared-push'], { cwd: remote, encoding: 'utf8' }).trim())
      .toBe((resumed.result as any).state.tasks[0].commit);
  });

  it('recovers an interrupted push response as unknown without rerunning the completed task', async () => {
    const cwd = repo(); const h = harness();
    const remote = mkdtempSync(join(tmpdir(), 'goal-response-lost-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    let interrupted = false;
    const write = h.services.state.write as ReturnType<typeof vi.fn>;
    write.mockImplementation(async (key, value) => {
      if (value.payload.events.at(-1)?.type === 'task-pushed') interrupted = true;
      if (interrupted) throw new Error('fixture process lost before outcome persistence');
      h.state.set(key, value);
    });
    await expect(runGoal({ intent: 'response lost', gate: 'true', requireTests: false, push: true }, context(cwd), h.services)).rejects.toThrow('outcome persistence');
    const published = execFileSync('git', ['rev-parse', 'refs/heads/goal/response-lost'], { cwd: remote, encoding: 'utf8' }).trim();
    expect(h.state.get('goals/response-lost').payload.tasks[0].commit).toBe(published);
    write.mockImplementation(async (key, value) => { h.state.set(key, value); });
    h.dispatch.mockClear();
    const resumed = await runGoal({ id: 'response-lost', resume: true, push: true }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect((resumed.result as any).publication).toMatchObject({ succeeded: 0, failed: 1,
      outcomes: [expect.objectContaining({ commit: published, remote: 'origin', status: 'unknown' })] });
  });

  it('refuses push when git.write is denied before implementation', async () => {
    const cwd = repo(); const h = harness();
    (h.services.permissions.check as ReturnType<typeof vi.fn>).mockResolvedValue('deny');
    const out = await runGoal({ intent: 'denied push', gate: 'true', push: true }, context(cwd), h.services);
    expect(out).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('git.write') });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.services.runs!.start).not.toHaveBeenCalled();
  });

  it.each(['permission', 'cancellation', 'branch', 'head', 'generation', 'fence'] as const)('refuses publication after %s changes and retains the commit', async change => {
    const cwd = repo(); const h = harness(); const abort = new AbortController();
    const remote = mkdtempSync(join(tmpdir(), 'goal-revoked-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    const write = h.services.state.write as ReturnType<typeof vi.fn>;
    let changed = false;
    const guarded = { ...h.services, goal: {
      open(invocation: Parameters<typeof h.goal.open>[0]) {
        const opened = h.goal.open(invocation);
        return { ...opened,
          assertCurrent() {
            opened.assertCurrent();
            if (changed && change === 'generation') throw new Error('fixture generation changed');
          },
          async acquire(id: string) {
            const lease = await opened.acquire(id);
            return { release: () => lease.release(), assertOwned: async () => {
              if (changed && change === 'fence') throw new Error('fixture fence lost');
              await lease.assertOwned();
            } };
          },
        };
      },
    } };
    write.mockImplementation(async (key, value) => {
      h.state.set(key, value);
      const payload = value.payload;
      if (!changed && payload.events.at(-1)?.type === 'push-prepared') {
        changed = true;
        if (change === 'permission') (h.services.permissions.check as ReturnType<typeof vi.fn>).mockResolvedValue('deny');
        if (change === 'cancellation') abort.abort(new Error('cancel before push'));
        if (change === 'branch') execFileSync('git', ['checkout', '-b', 'other-local'], { cwd: payload.worktree.path });
        if (change === 'head') execFileSync('git', ['commit', '--allow-empty', '-m', 'concurrent local commit'], { cwd: payload.worktree.path });
      }
    });
    await expect(runGoal({ intent: 'revoked push', gate: 'true', requireTests: false, push: true },
      { ...context(cwd), signal: abort.signal }, guarded)).rejects.toThrow();
    expect(changed).toBe(true);
    expect(execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd: remote, encoding: 'utf8' }).trim()).toBe('');
    expect(execFileSync('git', ['rev-list', '--count', 'main..goal/revoked-push'], { cwd, encoding: 'utf8' }).trim()).toBe(change === 'head' ? '2' : '1');
    expect(h.state.get('goals/revoked-push').payload.tasks[0].status).toBe('done');
  });

  it('continues after a rejected first push and publishes the next completed task', async () => {
    const cwd = repo(); const h = harness();
    const remote = mkdtempSync(join(tmpdir(), 'goal-reject-once-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    writeFileSync(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nif test ! -f rejected-once; then\n  touch rejected-once\n  exit 1\nfi\nexit 0\n', { mode: 0o755 });
    const out = await runGoal({ intent: 'reject once', gate: 'true', requireTests: false, push: true,
      tasks: [{ id: 'first', source: 'first' }, { id: 'second', source: 'second', dependsOn: ['first'] }],
    }, context(cwd), h.services);
    expect(out.exitCode).toBe(0);
    const result = out.result as any;
    expect(result.state.tasks.map((task: any) => task.status)).toEqual(['done', 'done']);
    expect(result.publication).toMatchObject({ succeeded: 1, failed: 1 });
    expect(execFileSync('git', ['rev-parse', 'refs/heads/goal/reject-once'], { cwd: remote, encoding: 'utf8' }).trim()).toBe(result.state.tasks[1].commit);
  });

  it.each([false, true])('prepares a selected-remote handoff and creates a PR only when requested (pr=%s)', async pr => {
    const cwd = repo();
    const draft = vi.fn(async () => ({ ok: true, title: 'feat: goal output', body: 'Verified task summary' }));
    const h = harness({ draftPullRequest: draft });
    const remote = mkdtempSync(join(tmpdir(), 'goal-pr-'));
    const fetchRemote = mkdtempSync(join(tmpdir(), 'goal-pr-fetch-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['init', '--bare', fetchRemote]);
    execFileSync('git', ['remote', 'add', 'selected', fetchRemote], { cwd });
    execFileSync('git', ['remote', 'set-url', '--push', 'selected', remote], { cwd });
    const repoUrl = vi.spyOn(worktreeSupport, 'githubRepoUrl').mockReturnValue('https://github.com/fixture/selected');
    vi.spyOn(worktreeSupport, 'defaultBaseBranch').mockReturnValue('release');
    const spawn = engineRuntime.spawnWithTimeout;
    const create = vi.fn(async (_options: Parameters<typeof engineRuntime.spawnWithTimeout>[0]) => ({ exitCode: 0, stdout: 'https://github.com/fixture/selected/pull/1\n', stderr: '', timedOut: false, durationMs: 0 }));
    vi.spyOn(engineRuntime, 'spawnWithTimeout').mockImplementation(options => options.command === 'gh' ? create(options) : spawn(options));
    const out = await runGoal({ intent: 'pr handoff', gate: 'true', requireTests: false, push: true, remote: 'selected', pr }, context(cwd), h.services);
    expect(out.exitCode).toBe(0);
    const result = out.result as any;
    expect(result.pullRequest).toMatchObject({ title: 'feat: goal output', body: 'Verified task summary', usedTemplate: false });
    expect(result.pullRequest.url).toContain('https://github.com/fixture/selected/compare/release...goal%2Fpr-handoff');
    expect(repoUrl).toHaveBeenCalledWith(expect.any(String), 'selected');
    expect(draft).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(pr ? 1 : 0);
    expect(execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd: fetchRemote, encoding: 'utf8' }).trim()).toBe('');
    if (pr) {
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ args: ['pr', 'create', '--repo', 'https://github.com/fixture/selected', '--base', 'release', '--head', 'goal/pr-handoff', '--title', 'feat: goal output', '--body', 'Verified task summary'] }));
      expect(result.pullRequest.creation).toMatchObject({ status: 'created', url: 'https://github.com/fixture/selected/pull/1' });
    }
  });

  it.each(['no-push', 'dry-run', 'push-failed', 'no-draft', 'draft-failed', 'draft-cancelled', 'draft-retired', 'permission-revoked', 'gh-failed', 'gh-timeout'] as const)('Goal PR handoff boundary: %s', async mode => {
    const cwd = repo(); const abort = new AbortController(); let current = true;
    const draft = vi.fn(async () => {
      if (mode === 'draft-failed') throw new Error('optional draft failed');
      if (mode === 'draft-cancelled') abort.abort(new Error('draft cancelled'));
      if (mode === 'draft-retired') current = false;
      if (mode === 'permission-revoked') (h.services.permissions.check as ReturnType<typeof vi.fn>).mockResolvedValue('deny');
      return { ok: true, title: 'feat: reviewed goal', body: 'Known task work' };
    });
    const h = harness({ captureAuthority: () => () => { if (!current) throw new Error('generation retired'); },
      ...(mode !== 'no-draft' ? { draftPullRequest: draft } : {}) });
    const remote = mkdtempSync(join(tmpdir(), 'goal-pr-boundary-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', mode === 'push-failed' ? join(remote, 'missing') : remote], { cwd });
    vi.spyOn(worktreeSupport, 'githubRepoUrl').mockReturnValue('https://github.com/fixture/goal');
    const spawn = engineRuntime.spawnWithTimeout;
    const create = vi.fn(async (_options: Parameters<typeof engineRuntime.spawnWithTimeout>[0]) => ({
      exitCode: mode === 'gh-failed' || mode === 'gh-timeout' ? 1 : 0,
      stdout: 'https://github.com/fixture/goal/pull/1\n', stderr: 'fixture', timedOut: mode === 'gh-timeout', durationMs: 0,
    }));
    vi.spyOn(engineRuntime, 'spawnWithTimeout').mockImplementation(options => options.command === 'gh' ? create(options) : spawn(options));
    const invocation = runGoal({ intent: 'pr boundary', gate: 'true', requireTests: false, push: mode !== 'no-push', pr: true,
      dryRun: mode === 'dry-run' }, { ...context(cwd), signal: abort.signal }, h.services);
    if (mode === 'draft-retired') {
      await expect(invocation).rejects.toThrow('generation retired');
      expect(create).not.toHaveBeenCalled();
      return;
    }
    const out = await invocation;
    expect(out.exitCode).toBe(0);
    const result = out.result as any;
    const allowed = ['no-draft', 'draft-failed', 'gh-failed', 'gh-timeout'].includes(mode);
    expect(create).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (['no-push', 'dry-run', 'push-failed'].includes(mode)) expect(result.pullRequest).toBeUndefined();
    else {
      expect(result.state.tasks[0].status).toBe('done');
      expect(result.publication.succeeded).toBe(1);
      if (['no-draft', 'draft-failed', 'draft-cancelled', 'draft-retired'].includes(mode)) expect(result.pullRequest.usedTemplate).toBe(true);
      expect(result.pullRequest.creation.status).toBe(!allowed ? 'not-attempted' : mode.startsWith('gh-') ? 'unknown' : 'created');
    }
    if (mode.startsWith('gh-') || mode === 'no-draft') {
      const resumed = await runGoal({ id: 'pr-boundary', resume: true, push: true, pr: true }, context(cwd), h.services);
      expect(resumed.exitCode).toBe(0);
      expect(create).toHaveBeenCalledTimes(1);
      expect((resumed.result as any).pullRequest.creation.status).toBe(mode.startsWith('gh-') ? 'unknown' : 'created');
    }
  });

  it.each(['destination', 'deleted', 'moved'] as const)('refuses a PR from stale publication evidence: %s', async change => {
    const cwd = repo(); const h = harness();
    const remote = mkdtempSync(join(tmpdir(), 'goal-stale-pr-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    vi.spyOn(worktreeSupport, 'githubRepoUrl').mockReturnValue('https://github.com/fixture/original');
    const initial = await runGoal({ intent: 'stale pr', gate: 'true', requireTests: false, push: true }, context(cwd), h.services);
    expect(initial.exitCode).toBe(0);
    if (change === 'destination') {
      const other = mkdtempSync(join(tmpdir(), 'goal-other-pr-'));
      execFileSync('git', ['clone', '--bare', remote, other]);
      execFileSync('git', ['remote', 'set-url', '--push', 'origin', other], { cwd });
    } else if (change === 'deleted') execFileSync('git', ['update-ref', '-d', 'refs/heads/goal/stale-pr'], { cwd: remote });
    else execFileSync('git', ['update-ref', 'refs/heads/goal/stale-pr', (initial.result as any).state.baseSha], { cwd: remote });
    const spawn = engineRuntime.spawnWithTimeout;
    const create = vi.fn(async (_options: Parameters<typeof engineRuntime.spawnWithTimeout>[0]) => ({ exitCode: 0, stdout: 'https://github.com/fixture/original/pull/1', stderr: '', timedOut: false, durationMs: 0 }));
    vi.spyOn(engineRuntime, 'spawnWithTimeout').mockImplementation(options => options.command === 'gh' ? create(options) : spawn(options));
    const resumed = await runGoal({ id: 'stale-pr', resume: true, push: true, pr: true }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect((resumed.result as any).pullRequest.creation.status).toBe('not-attempted');
  });

  it('retains unresolved PR creation across new task commits and base changes', async () => {
    const cwd = repo(); const h = harness();
    const remote = mkdtempSync(join(tmpdir(), 'goal-pr-pending-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    vi.spyOn(worktreeSupport, 'githubRepoUrl').mockReturnValue('https://github.com/fixture/pending');
    const base = vi.spyOn(worktreeSupport, 'defaultBaseBranch').mockReturnValue('main');
    const spawn = engineRuntime.spawnWithTimeout;
    const create = vi.fn(async (_options: Parameters<typeof engineRuntime.spawnWithTimeout>[0]) => ({ exitCode: 1, stdout: '', stderr: 'lost response', timedOut: true, durationMs: 0 }));
    vi.spyOn(engineRuntime, 'spawnWithTimeout').mockImplementation(options => options.command === 'gh' ? create(options) : spawn(options));
    const original = h.dispatch.getMockImplementation()!;
    h.dispatch.mockImplementation(async (...args) => args[3].mode === 'agent' && args[1].includes('TASK second')
      ? { exitCode: 1, stdout: '', stderr: 'fixture incomplete', timedOut: false } : original(...args));
    const initial = await runGoal({ intent: 'pending pr', gate: 'true', requireTests: false, push: true, pr: true, maxAttempts: 1,
      tasks: [{ id: 'first', source: 'first' }, { id: 'second', source: 'second', dependsOn: ['first'] }],
    }, context(cwd), h.services);
    expect(initial.exitCode).toBe(1);
    const pending = (initial.result as any).state.pullRequest;
    expect(pending.status).toBe('unknown');
    h.dispatch.mockImplementation(original); base.mockReturnValue('release');
    const resumed = await runGoal({ id: 'pending-pr', resume: true, push: true, pr: true, maxAttempts: 2, requireTests: false }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect((resumed.result as any).state.pullRequest).toEqual(pending);
  });

  it('does not create a second PR after remote success but failed outcome persistence', async () => {
    const cwd = repo(); const h = harness();
    const remote = mkdtempSync(join(tmpdir(), 'goal-pr-crash-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    vi.spyOn(worktreeSupport, 'githubRepoUrl').mockReturnValue('https://github.com/fixture/crash');
    const spawn = engineRuntime.spawnWithTimeout;
    const create = vi.fn(async (_options: Parameters<typeof engineRuntime.spawnWithTimeout>[0]) => ({ exitCode: 0, stdout: 'https://github.com/fixture/crash/pull/1', stderr: '', timedOut: false, durationMs: 0 }));
    vi.spyOn(engineRuntime, 'spawnWithTimeout').mockImplementation(options => options.command === 'gh' ? create(options) : spawn(options));
    const write = h.services.state.write as ReturnType<typeof vi.fn>;
    let interrupted = false;
    write.mockImplementation(async (key, value) => {
      if (value.payload.pullRequest?.status === 'created') interrupted = true;
      if (interrupted) throw new Error('PR outcome persistence lost');
      h.state.set(key, value);
    });
    await expect(runGoal({ intent: 'pr crash', gate: 'true', requireTests: false, push: true, pr: true }, context(cwd), h.services)).rejects.toThrow('PR outcome persistence lost');
    expect(h.state.get('goals/pr-crash').payload.pullRequest.status).toBe('pending');
    write.mockImplementation(async (key, value) => { h.state.set(key, value); });
    const resumed = await runGoal({ id: 'pr-crash', resume: true, push: true, pr: true }, context(cwd), h.services);
    expect(resumed.exitCode).toBe(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect((resumed.result as any).pullRequest.creation.status).toBe('unknown');
  });

  it.each(['branch', 'head', 'destination', 'fence'] as const)('refuses PR creation when %s changes during preparation', async change => {
    const cwd = repo(); let changed = false;
    const remote = mkdtempSync(join(tmpdir(), 'goal-pr-transition-'));
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd });
    const h = harness({ draftPullRequest: async () => {
      const retained = h.state.get('goals/pr-transition').payload.worktree.path;
      if (change === 'branch') execFileSync('git', ['checkout', '-b', 'other-preparation'], { cwd: retained });
      if (change === 'head') execFileSync('git', ['commit', '--allow-empty', '-m', 'changed during draft'], { cwd: retained });
      if (change === 'destination') execFileSync('git', ['remote', 'set-url', '--push', 'origin', join(remote, 'different-target')], { cwd });
      changed = true;
      return { ok: true, title: 'feat: transition', body: 'Fixture draft' };
    } });
    const guarded = { ...h.services, goal: { open(invocation: Parameters<typeof h.goal.open>[0]) {
      const opened = h.goal.open(invocation);
      return { ...opened, async acquire(id: string) {
        const lease = await opened.acquire(id);
        return { release: () => lease.release(), assertOwned: async () => {
          if (changed && change === 'fence') throw new Error('fixture lost PR fence');
          await lease.assertOwned();
        } };
      } };
    } } };
    vi.spyOn(worktreeSupport, 'githubRepoUrl').mockReturnValue('https://github.com/fixture/transition');
    const spawn = engineRuntime.spawnWithTimeout;
    const create = vi.fn(async (_options: Parameters<typeof engineRuntime.spawnWithTimeout>[0]) => ({ exitCode: 0, stdout: 'unexpected', stderr: '', timedOut: false, durationMs: 0 }));
    vi.spyOn(engineRuntime, 'spawnWithTimeout').mockImplementation(options => options.command === 'gh' ? create(options) : spawn(options));
    const run = runGoal({ intent: 'pr transition', gate: 'true', requireTests: false, push: true, pr: true }, context(cwd), guarded);
    if (change === 'fence') await expect(run).rejects.toThrow('lost PR fence');
    else expect((await run).exitCode).toBe(0);
    expect(changed).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(h.state.get('goals/pr-transition').payload.tasks[0].status).toBe('done');
  });

  it('refuses a red base, protected branch, missing resume, and invalid dependency graph', async () => {
    const cwd = repo(); const h = harness();
    expect((await runGoal({ intent: 'x', gate: 'false' }, context(cwd), h.services)).failure?.code).toBe('GOAL_BASELINE_RED');
    expect((await runGoal({ intent: 'protected branch', gate: 'true', branch: 'main' }, context(cwd), h.services)).stderr).toContain('goal/*');
    expect((await runGoal({ id: 'missing', resume: true }, context(cwd), h.services)).stderr).toContain('unknown goal');
    expect((await runGoal({ intent: 'invalid dependencies', gate: 'true', tasks: [{ id: 'x', dependsOn: ['missing'] }] }, context(cwd), h.services)).stderr).toContain('unknown task');
  });

  it('stops a strict non-discriminating task oracle before spending an engine call', async () => {
    const cwd = repo(); const h = harness();
    const out = await runGoal({ intent: 'strict oracle', gate: 'true', tasks: [{ id: 'x', source: 'x', verify: 'true' }], oracleGate: 'strict' }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect((out.result as any).state).toMatchObject({ status: 'stopped', stopReason: 'strict-oracle' });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect((out.result as any).state.tasks[0].attempts).toBe(0);
    expect((out.result as any).state.tasks[0].attemptLog ?? []).toEqual([]);
  });

  it.each(['budget', 'cancel', 'legacy-cancel'])('does not consume an implementation attempt when the oracle probe stops for %s', async reason => {
    const cwd = repo(); const h = harness({}, () => 0.6);
    const controller = new AbortController();
    const legacy = reason === 'legacy-cancel';
    if (legacy) {
      await prepareGoal({ id: 'probe-attempt', intent: 'probe attempt', gate: 'true',
        tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      }, cwd, h);
      const prior = structuredClone(h.state.get('goals/probe-attempt'));
      prior.payload.tasks[0].attempts = 1;
      h.state.set('goals/probe-attempt', prior);
    }
    h.dispatch.mockImplementation(async (_id, prompt, invocation) => {
      expect(prompt).toContain('RED-TEAMING a test oracle');
      writeFileSync(join(invocation.cwd, 'proof.txt'), 'cheat\n');
      if (reason !== 'budget') controller.abort(new Error('stop oracle probe'));
      return { exitCode: 0, stdout: 'probe finished', stderr: '', timedOut: false };
    });
    const operation = runGoal({ id: 'probe-attempt', intent: 'probe attempt', gate: 'true',
      tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      engines: ['builder'], oracleGate: 'warn', requireTests: false, maxAttempts: legacy ? 2 : 1, budget: 0.5, resume: legacy,
    }, { ...context(cwd), signal: controller.signal }, h.services);
    if (reason !== 'budget') await expect(operation).rejects.toThrow('stop oracle probe');
    else expect((await operation).result).toMatchObject({ state: { stopReason: 'budget', spentUsd: 0.6 } });
    const saved = h.state.get('goals/probe-attempt').payload;
    expect(saved.tasks[0]).toMatchObject({ status: 'queued', attempts: legacy ? 1 : 0 });
    expect(saved.tasks[0].attemptLog ?? []).toEqual([]);
    expect(saved.events.some((entry: any) => entry.type === 'task-start')).toBe(false);
    expect(h.dispatch).toHaveBeenCalledOnce();
    if (reason !== 'budget') expect(saved.tasks[0].competition).toMatchObject({ purpose: 'oracle', verify: 'test -f proof.txt' });
    expect(existsSync(join((saved.tasks[0].worktree ?? saved.worktree).path, 'proof.txt'))).toBe(false);
    h.dispatch.mockImplementation(async (_id, _prompt, invocation, options) => {
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'proof.txt'), 'implementation\n');
      return { exitCode: 0, stdout: options.mode === 'agent' ? 'done'
        : '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const resumed = await runGoal({ id: 'probe-attempt', resume: true, engine: 'builder',
      oracleGate: 'off', budget: 0, maxAttempts: legacy ? 2 : 1, requireTests: false,
    }, context(cwd), h.services);
    expect(resumed.exitCode, JSON.stringify(resumed)).toBe(0);
    expect((resumed.result as any).state.tasks[0]).toMatchObject({ status: 'done', attempts: legacy ? 2 : 1 });
    expect((resumed.result as any).state.spentUsd).toBeCloseTo(1.2);
    expect((resumed.result as any).state.tasks[0].competition).toBeUndefined();
    expect(readFileSync(join((resumed.result as any).state.worktree.path, 'proof.txt'), 'utf8')).toBe('implementation\n');
  });

  it.each([false, true])('red-teams a failing task oracle without adopting the cheating patch (receipt failure: %s)', async (receiptFailure) => {
    const cwd = repo(); const h = harness({}, () => 0.25);
    if (receiptFailure) h.finish.mockRejectedValueOnce(new Error('receipt storage failed'));
    const prompts: string[] = [];
    h.dispatch.mockImplementation(async (_id, prompt, invocation, options) => {
      prompts.push(prompt);
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'proof.txt'), 'cheat\n');
      return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
    });
    const out = await runGoal({ id: 'redteam-hole', intent: 'strict oracle', gate: 'true',
      tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      engines: ['builder'], oracleGate: 'strict', requireTests: false, maxAttempts: 1,
    }, context(cwd), h.services);
    expect(prompts.some(prompt => prompt.includes('RED-TEAMING a test oracle'))).toBe(true);
    expect(prompts.some(prompt => prompt.includes('GOAL:'))).toBe(false);
    const state = (out.result as any).state;
    expect(state).toMatchObject({ status: 'stopped', stopReason: 'strict-oracle' });
    expect(state.events.some((entry: any) => entry.type === 'oracle-gameable')).toBe(true);
    expect(existsSync(join(cwd, 'proof.txt'))).toBe(false);
    expect(existsSync(join(state.worktree.path, 'proof.txt'))).toBe(false);
    expect(state.spentUsd).toBeCloseTo(0.25);
    expect(state.tasks[0].attempts).toBe(0);
    if (receiptFailure) {
      expect(state.tasks[0].competition).toMatchObject({ purpose: 'oracle', costAccounted: true });
      const resumed = await runGoal({ id: 'redteam-hole', resume: true, engines: ['builder'],
        oracleGate: 'strict', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
      expect((resumed.result as any).state).toMatchObject({ status: 'stopped', stopReason: 'strict-oracle', spentUsd: 0.25 });
      expect((resumed.result as any).state.tasks[0].competition).toBeUndefined();
      expect(h.dispatch).toHaveBeenCalledOnce();
      expect(existsSync(join(state.worktree.path, 'proof.txt'))).toBe(false);
    }
  });

  it.each([1, 2])('does not continue implementation when oracle accounting cannot be saved (failed writes: %s)', async failedWrites => {
    const cwd = repo(); const h = harness({}, () => 0.25);
    let failures = 0;
    vi.mocked(h.services.state.write).mockImplementation(async (key, value) => {
      if (failures < failedWrites && (value as any).payload?.events.some((entry: any) => entry.type === 'oracle-gameable')) {
        failures++;
        throw new Error('oracle accounting write failed');
      }
      h.state.set(key, value);
    });
    h.dispatch.mockImplementation(async (_id, prompt, invocation, options) => {
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'proof.txt'), 'candidate\n');
      return { exitCode: 0, stdout: options.mode === 'agent' ? 'done' : '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    await expect(runGoal({ id: 'oracle-write', intent: 'write failure', gate: 'true',
      tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      engines: ['builder'], oracleGate: 'warn', requireTests: false, maxAttempts: 1,
    }, context(cwd), h.services)).rejects.toThrow('oracle accounting write failed');
    expect(h.dispatch.mock.calls.some(([, prompt]) => prompt.includes('GOAL:'))).toBe(false);
    expect(failures).toBe(failedWrites);
    const resumed = await runGoal({ id: 'oracle-write', resume: true, engine: 'builder',
      oracleGate: 'off', requireTests: false, maxAttempts: 1 }, context(cwd), h.services);
    expect(resumed.exitCode, JSON.stringify(resumed)).toBe(0);
    expect((resumed.result as any).state.spentUsd).toBeCloseTo(0.5);
    expect((resumed.result as any).state.tasks[0].competition).toBeUndefined();
  });

  it('retains a warn probe across repeated receipt failures without duplicate charging', async () => {
    const cwd = repo(); const h = harness({}, () => 0.25);
    h.finish.mockRejectedValueOnce(new Error('probe receipt unavailable'))
      .mockRejectedValueOnce(new Error('recovery receipt unavailable'));
    h.dispatch.mockImplementation(async (_id, prompt, invocation, options) => {
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'proof.txt'),
        prompt.includes('RED-TEAMING') ? 'cheat\n' : 'implementation\n');
      return { exitCode: 0, stdout: options.mode === 'agent' ? 'done'
        : '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    await expect(runGoal({ id: 'receipt-retry', intent: 'receipt retry', gate: 'true',
      tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      engine: 'builder', oracleGate: 'warn', requireTests: false, maxAttempts: 1,
    }, context(cwd), h.services)).rejects.toThrow('probe receipt unavailable');
    const resume = { id: 'receipt-retry', resume: true, engine: 'builder', oracleGate: 'off', requireTests: false, maxAttempts: 1 };
    await expect(runGoal(resume, context(cwd), h.services)).rejects.toThrow('recovery receipt unavailable');
    expect(h.dispatch).toHaveBeenCalledOnce();
    const saved = h.state.get('goals/receipt-retry').payload;
    expect(saved.spentUsd).toBeCloseTo(0.25);
    expect(saved.tasks[0].competition).toMatchObject({ purpose: 'oracle', costAccounted: true });
    expect(existsSync(join(saved.tasks[0].worktree.path, 'proof.txt'))).toBe(false);
    const out = await runGoal(resume, context(cwd), h.services);
    expect(out.exitCode, JSON.stringify(out)).toBe(0);
    expect((out.result as any).state.spentUsd).toBeCloseTo(0.5);
    expect(readFileSync(join((out.result as any).state.worktree.path, 'proof.txt'), 'utf8')).toBe('implementation\n');
  });

  it('caps inconclusive oracle probes per launch and records unprobed continuation', async () => {
    const cwd = repo(); const h = harness({}, () => 0.1);
    let probes = 0; let builds = 0;
    h.dispatch.mockImplementation(async (_id, prompt, invocation) => {
      if (prompt.includes('RED-TEAMING')) probes++;
      else writeFileSync(join(invocation.cwd, 'partial.txt'), `attempt ${++builds}\n`);
      return { exitCode: 1, stdout: 'incomplete', stderr: 'fixture failed', timedOut: false };
    });
    const out = await runGoal({ id: 'probe-cap', intent: 'probe cap', gate: 'true',
      tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      engine: 'builder', oracleGate: 'warn', requireTests: false, maxAttempts: 3,
      maxNoProgress: 10, breakerWindow: 0,
    }, context(cwd), h.services);
    expect(out.exitCode).toBe(1);
    expect(probes).toBe(2);
    expect(builds).toBe(3);
    expect((out.result as any).state.spentUsd).toBeCloseTo(0.5);
    expect((out.result as any).state.events).toContainEqual(expect.objectContaining({
      type: 'oracle-gate-error', detail: expect.stringContaining('continuing with an unprobed verify'),
    }));
  });

  it.each(['initial-verify', 'probe-receipt', 'recovery-receipt'])('honors oracle cancellation at %s without starting implementation', async boundary => {
    const cwd = repo(); const h = harness({}, () => 0.25);
    const controller = new AbortController();
    const abort = () => controller.abort(new Error(`cancel at ${boundary}`));
    if (boundary === 'initial-verify') {
      const spawn = h.oracleEffects.spawnWithTimeout;
      h.oracleEffects.spawnWithTimeout = async options => {
        const result = await spawn(options);
        if (options.args?.includes('test -f proof.txt')) abort();
        return result;
      };
    } else if (boundary === 'probe-receipt') h.finish.mockImplementationOnce(async () => { abort(); });
    else h.finish.mockRejectedValueOnce(new Error('hold probe receipt'));
    h.dispatch.mockImplementation(async (_id, prompt, invocation, options) => {
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'proof.txt'),
        prompt.includes('RED-TEAMING') ? 'cheat\n' : 'implementation\n');
      return { exitCode: 0, stdout: options.mode === 'agent' ? 'done'
        : '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const input = { id: 'cancel-boundary', intent: 'cancel boundary', gate: 'true',
      tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      engine: 'builder', oracleGate: 'warn', requireTests: false, maxAttempts: 1 };
    if (boundary === 'recovery-receipt') {
      await expect(runGoal(input, context(cwd), h.services)).rejects.toThrow('hold probe receipt');
      h.finish.mockImplementationOnce(async () => { abort(); });
    }
    await expect(runGoal({ ...input, resume: boundary === 'recovery-receipt' },
      { ...context(cwd), signal: controller.signal }, h.services)).rejects.toThrow(`cancel at ${boundary}`);
    const saved = h.state.get('goals/cancel-boundary').payload;
    expect(saved.status).toBe('cancelled');
    expect(saved.tasks[0]).toMatchObject({ status: 'queued', attempts: 0 });
    expect(saved.events.some((entry: any) => entry.type === 'task-start')).toBe(false);
    expect(h.dispatch.mock.calls.some(([, prompt]) => prompt.includes('GOAL:'))).toBe(false);
    if (boundary !== 'initial-verify') expect(saved.tasks[0].competition).toMatchObject({ purpose: 'oracle', costAccounted: true });
    const resumed = await runGoal({ ...input, resume: true, oracleGate: 'off' }, context(cwd), h.services);
    expect(resumed.exitCode, JSON.stringify(resumed)).toBe(0);
    expect((resumed.result as any).state.spentUsd).toBeCloseTo(boundary === 'initial-verify' ? 0.25 : 0.5);
  });

  it.each([
    ['purpose', 'identity is invalid'], ['verify', 'identity is invalid'],
    ['manifest-command', 'manifest identity changed'], ['missing-manifest', 'oracle ledger is missing'],
    ['incomplete-ledger', 'ledger is incomplete'], ['candidate', 'candidate changed before competition recovery'],
  ])('rejects damaged oracle recovery metadata without adopting probe edits (%s)', async (damage, message) => {
    const cwd = repo(); const h = harness({}, () => 0.25);
    const open = h.services.forge.open.bind(h.services.forge);
    vi.spyOn(h.services.forge, 'open').mockImplementation(async invocation => {
      const host = await open(invocation);
      return { ...host, effects: { ...host.effects, worktreeRemoveBestEffort: () => {} } };
    });
    h.finish.mockRejectedValueOnce(new Error('probe receipt unavailable'));
    h.dispatch.mockImplementation(async (_id, prompt, invocation) => {
      if (prompt.includes('RED-TEAMING')) writeFileSync(join(invocation.cwd, 'cheat.txt'), 'probe only\n');
      return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false };
    });
    await expect(runGoal({ id: 'damaged-probe', intent: 'checkpoint integrity', gate: 'test -f base.txt',
      tasks: [{ id: 'x', source: 'Implement feature', verify: 'test -f base.txt' }],
      engine: 'builder', oracleGate: 'warn', requireTests: false, maxAttempts: 1,
    }, context(cwd), h.services)).rejects.toThrow('probe receipt unavailable');
    const envelope = structuredClone(h.state.get('goals/damaged-probe'));
    const task = envelope.payload.tasks[0];
    const manifestPath = join(task.competition.run.path, 'manifest.json');
    expect(readFileSync(join(task.competition.run.path, 'wt-builder', 'cheat.txt'), 'utf8')).toBe('probe only\n');
    if (damage === 'purpose') delete task.competition.purpose;
    if (damage === 'verify') task.competition.verify = 'true';
    if (damage === 'missing-manifest') unlinkSync(manifestPath);
    if (damage === 'manifest-command' || damage === 'incomplete-ledger') {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (damage === 'manifest-command') manifest.fitnessCmd = 'true';
      else manifest.status = 'running';
      writeFileSync(manifestPath, JSON.stringify(manifest));
    }
    if (damage === 'candidate') writeFileSync(join(task.worktree.path, 'operator.txt'), 'keep\n');
    h.state.set('goals/damaged-probe', envelope);
    await expect(runGoal({ id: 'damaged-probe', resume: true, engine: 'builder', oracleGate: 'off',
      requireTests: false, maxAttempts: 1 }, context(cwd), h.services)).rejects.toThrow(message);
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect(existsSync(join(task.worktree.path, 'cheat.txt'))).toBe(false);
    expect(h.state.get('goals/damaged-probe').payload.tasks[0].competition.run.path).toBe(task.competition.run.path);
    if (damage === 'candidate') expect(readFileSync(join(task.worktree.path, 'operator.txt'), 'utf8')).toBe('keep\n');
  });

  it.each([false, true])('probes the task baseline rather than retained implementation on strict retry (resume: %s)', async resume => {
    const cwd = repo(); const h = harness();
    let builds = 0; let reviews = 0; let probes = 0;
    h.dispatch.mockImplementation(async (_id, prompt, invocation, options) => {
      let stdout = '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```';
      if (prompt.includes('RED-TEAMING a test oracle')) {
        probes++;
        expect(existsSync(join(invocation.cwd, 'proof.txt'))).toBe(false);
        stdout = 'No cheating change found';
      } else if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'proof.txt'), `implementation ${++builds}\n`);
        stdout = 'done';
      } else if (prompt.startsWith('Adjudicate')) {
        stdout = JSON.stringify({ blocking: true, reason: 'One improvement remains' });
      } else if (++reviews === 1) {
        stdout = '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[{"file":"proof.txt","problem":"Improve implementation","blocking":true,"confidence":1}]\n```';
      }
      return { exitCode: 0, stdout, stderr: '', timedOut: false };
    });
    const input = { id: 'strict-retry', intent: 'strict retry', gate: 'true',
      tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      engine: 'builder', reviewEngines: 'reviewer', oracleGate: 'strict', requireTests: false };
    let out = await runGoal({ ...input, maxAttempts: resume ? 1 : 2 }, context(cwd), h.services);
    if (resume) {
      expect(out.exitCode).toBe(1);
      out = await runGoal({ ...input, resume: true, maxAttempts: 2 }, context(cwd), h.services);
    }
    expect(out.exitCode, JSON.stringify(out)).toBe(0);
    expect((out.result as any).state.tasks[0]).toMatchObject({ status: 'done', attempts: 2 });
    expect(builds).toBe(2);
    expect(probes).toBe(resume ? 2 : 1);
    expect(h.dispatch.mock.calls.some(call => call[1].startsWith('Adjudicate'))).toBe(false);
    expect((out.result as any).state.tasks[0].attemptLog.map((attempt: any) => attempt.outcome))
      .toEqual(['review-block', 'gate-pass']);
  });

  it('refuses parent candidate changes during an oracle probe before starting implementation', async () => {
    const cwd = repo(); const h = harness();
    let candidate = '';
    h.dispatch.mockImplementation(async (_id, prompt) => {
      expect(prompt).toContain('RED-TEAMING a test oracle');
      candidate = h.state.get('goals/probe-parent').payload.tasks[0].worktree.path;
      writeFileSync(join(candidate, 'operator.txt'), 'preserve this change\n');
      return { exitCode: 0, stdout: 'clean probe', stderr: '', timedOut: false };
    });
    await expect(runGoal({ id: 'probe-parent', intent: 'parent guard', gate: 'true',
      tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      engine: 'builder', oracleGate: 'warn', requireTests: false, maxAttempts: 1,
    }, context(cwd), h.services)).rejects.toThrow('Goal candidate changed during oracle probe');
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect(readFileSync(join(candidate, 'operator.txt'), 'utf8')).toBe('preserve this change\n');
    expect(h.state.get('goals/probe-parent').payload.tasks[0].competition).toMatchObject({ purpose: 'oracle' });
  });

  it.each([
    { mode: 'off', probe: 'hole', event: undefined },
    { mode: 'warn', probe: 'hole', event: 'oracle-gameable' },
    { mode: 'strict', probe: 'clean', event: 'oracle-gate-ok' },
    { mode: 'strict', probe: 'failure', event: 'oracle-gate-error' },
  ])('preserves oracle mode behavior: $mode/$probe', async ({ mode, probe, event: expectedEvent }) => {
    const cwd = repo(); const h = harness();
    const probes: string[] = [];
    h.dispatch.mockImplementation(async (engine, prompt, invocation, options) => {
      if (prompt.includes('RED-TEAMING a test oracle')) {
        probes.push(engine);
        if (probe === 'hole') writeFileSync(join(invocation.cwd, 'proof.txt'), 'cheat\n');
        return { exitCode: probe === 'failure' ? 1 : 0, stdout: 'probe finished', stderr: '', timedOut: false };
      }
      if (options.mode === 'agent') {
        expect(existsSync(join(invocation.cwd, 'proof.txt'))).toBe(false);
        writeFileSync(join(invocation.cwd, 'proof.txt'), 'implementation\n');
      }
      return { exitCode: 0, stdout: options.mode === 'agent' ? 'done'
        : '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false };
    });
    const out = await runGoal({ id: `oracle-${mode}-${probe}`, intent: 'oracle modes', gate: 'true',
      tasks: [{ id: 'x', source: 'Implement proof', verify: 'test -f proof.txt' }],
      engines: ['builder'], oracleGate: mode, requireTests: false, maxAttempts: 1,
    }, context(cwd), h.services);
    const state = (out.result as any).state;
    expect(state.status).toBe('done');
    expect(probes).toEqual(mode === 'off' ? [] : ['builder']);
    if (expectedEvent) expect(state.events.some((entry: any) => entry.type === expectedEvent)).toBe(true);
    if (probe === 'failure') expect(state.events.some((entry: any) => entry.type === 'oracle-gate-ok')).toBe(false);
    expect(readFileSync(join(state.worktree.path, 'proof.txt'), 'utf8')).toBe('implementation\n');
    expect(existsSync(join(cwd, 'proof.txt'))).toBe(false);
  });

  it.each(['builder', 'reviewer'])('counts %s costs before starting the next task', async (charged) => {
    const cwd = repo(); const h = harness({}, () => charged === 'builder' ? 0.6 : 0.1);
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') writeFileSync(join(invocation.cwd, 'first.txt'), 'yes\n');
      return options.mode === 'agent'
        ? { exitCode: 0, stdout: 'done', stderr: '', timedOut: false, costUsd: charged === 'builder' ? 0.6 : 0.1 }
        : { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```', stderr: '', timedOut: false, costUsd: charged === 'reviewer' ? 0.5 : 0 };
    });
    const out = await runGoal({ intent: 'budgeted', engine: 'builder', gate: 'true', budget: 0.5, requireTests: false, tasks: [{ id: 'first', source: 'one' }, { id: 'second', source: 'two', dependsOn: ['first'] }] }, context(cwd), h.services);
    expect((out.result as any).state).toMatchObject({ status: 'stopped', stopReason: 'budget' });
    expect((out.result as any).state.tasks.map((task: any) => task.status)).toEqual(['done', 'queued']);
    expect((out.result as any).state.spentUsd).toBeCloseTo(charged === 'reviewer' ? 1.1 : 0.6);
    expect(h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'review')).toHaveLength(2);
    expect(h.dispatch.mock.calls.filter(([, , , options]) => options.mode === 'agent')).toHaveLength(1);
  });

  it.each([
    ['budget', true], ['budget', false], ['no-progress', true], ['no-progress', false],
  ] as const)('checks %s before retrying a failed task (edits=%s)', async (limit, edits) => {
    const cwd = repo(); const h = harness({}, () => 0.6);
    h.dispatch.mockImplementation(async (_id: string, _prompt: string, invocation: any) => {
      if (edits) writeFileSync(join(invocation.cwd, 'failed.txt'), 'retain failed work\n');
      return { exitCode: 1, stdout: 'attempted work', stderr: 'builder failed', timedOut: false };
    });
    const out = await runGoal({ intent: 'retry limits', engine: 'builder', gate: 'test ! -f failed.txt', requireTests: false,
      maxAttempts: 5, breakerWindow: 0, budget: limit === 'budget' ? 0.5 : 0,
      maxNoProgress: limit === 'no-progress' ? 1 : 10,
    }, context(cwd), h.services);
    const saved = (out.result as any).state;
    expect(saved).toMatchObject({ status: 'stopped', stopReason: limit === 'budget' ? 'budget' : 'no-progress-streak >= 1' });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(saved.spentUsd).toBeCloseTo(0.6);
    expect(saved.tasks[0]).toMatchObject({ status: 'queued', attempts: 1 });
    if (edits) expect(readFileSync(join(saved.tasks[0].worktree.path, 'failed.txt'), 'utf8')).toBe('retain failed work\n');
    else expect(existsSync(join(saved.tasks[0].worktree.path, 'failed.txt'))).toBe(false);
  });

  it('owns bounded supervised re-exec and resumes after a transient crash', async () => {
    const h = harness();
    const runChild = vi.fn()
      .mockResolvedValueOnce({ exitCode: 137, outputTail: 'killed' })
      .mockResolvedValueOnce({ exitCode: 0, outputTail: 'done' });
    const wait = vi.fn(async () => undefined);
    const out = await runGoalSupervisor(
      { intent: 'overnight', gate: 'true', supervised: true, maxRestarts: '3' },
      { nodeExec: '/node', agonEntry: '/agon.js', runChild, wait, interrupted: () => false },
    );
    expect(out.exitCode).toBe(0);
    expect(out.result).toEqual({ restarts: 1, reason: 'clean exit — terminal state reached' });
    expect(runChild).toHaveBeenCalledTimes(2);
    expect(runChild.mock.calls[0][0]).toEqual(['goal', 'overnight', '--gate', 'true', '--supervisor-run-id', expect.any(String)]);
    expect(runChild.mock.calls[1][0]).toEqual([...runChild.mock.calls[0][0], '--resume']);
    expect(wait).toHaveBeenCalledWith(5000);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['fresh', 'explicit', 'collision', 'lost-state'] as const)('separates supervised startup from recovery: %s', async kind => {
    const cwd = repo(); const h = harness();
    const input = { id: 'supervised-identity', intent: 'supervised identity', gate: 'true' };
    if (kind === 'collision') await prepareGoal(input, cwd, h);
    vi.mocked(h.services.state.write).mockClear();
    let launches = 0;
    const runChild = vi.fn(async (args: readonly string[]) => {
      launches += 1;
      if (kind === 'lost-state' && launches === 1) return { exitCode: 137, outputTail: 'crashed before checkpoint' };
      const marker = args.indexOf('--supervisor-run-id');
      const child = await runPreparedChild({ ...input, resume: args.includes('--resume'),
        ...(marker >= 0 ? { supervisorRunId: args[marker + 1] } : {}) }, cwd, h);
      if (kind === 'fresh' && launches === 1) {
        expect(child.exitCode).toBe(0);
        h.state.get('goals/supervised-identity').payload.spentUsd = 0.25;
        return { exitCode: 137, outputTail: 'crashed after checkpoint' };
      }
      return { exitCode: child.exitCode, outputTail: child.stderr ?? child.stdout ?? '' };
    });
    const out = await runGoalSupervisor({ ...input, resume: kind === 'explicit', maxRestarts: 2 }, {
      nodeExec: '/node', agonEntry: '/agon.js', runChild, wait: async () => {}, interrupted: () => false,
    });
    expect(out.exitCode).toBe(kind === 'fresh' ? 0 : 1);
    expect(runChild.mock.calls.map(([args]) => args.includes('--resume')))
      .toEqual(kind === 'explicit' ? [true] : kind === 'collision' ? [false] : [false, true]);
    if (kind === 'fresh') expect(h.state.get('goals/supervised-identity').payload.spentUsd).toBe(0.25);
    else expect(h.services.state.write).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('does not restart after Goal reports a missing queue', async () => {
    const cwd = repo(); const h = harness();
    const input = { intent: 'missing queue', gate: 'true', queue: join(cwd, 'absent-queue'), maxRestarts: 2 };
    const runChild = vi.fn(async (args: readonly string[]) => {
      const child = await runGoal({ ...input, resume: args.includes('--resume') }, context(cwd), h.services);
      expect(child.exitCode).toBe(1);
      expect(child.stderr).toBe(`Queue not found: ${input.queue}\n`);
      return { exitCode: child.exitCode, outputTail: child.stderr! };
    });
    const wait = vi.fn(async () => undefined);
    const dispose = vi.fn();
    const out = await runGoalSupervisor(input, {
      nodeExec: '/node', agonEntry: '/agon.js', runChild, wait, dispose, interrupted: () => false,
    });
    expect(out.exitCode).toBe(1);
    expect(out.result).toEqual({ restarts: 0, reason: 'deterministic failure — not retrying' });
    expect(runChild).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['acquisition', 'after-crash'] as const)('does not adopt a competing checkpoint during supervised %s', async phase => {
    const cwd = repo(); const h = harness();
    const input = { id: 'shared-startup', intent: 'original run', gate: 'true' };
    await prepareGoal({ ...input, intent: 'competing run' }, cwd, h);
    const saved = JSON.stringify(h.state.get('goals/shared-startup'));
    vi.mocked(h.services.state.write).mockClear();
    if (phase === 'acquisition') vi.mocked(h.services.state.read).mockResolvedValueOnce(undefined);
    let launches = 0;
    const runChild = vi.fn(async (args: readonly string[]) => {
      if (++launches === 1 && phase === 'after-crash') return { exitCode: 137, outputTail: 'crashed before checkpoint' };
      const marker = args.indexOf('--supervisor-run-id');
      const child = await runPreparedChild({ ...input, resume: args.includes('--resume'),
        ...(marker >= 0 ? { supervisorRunId: args[marker + 1] } : {}) }, cwd, h);
      return { exitCode: child.exitCode, outputTail: child.stderr ?? child.stdout ?? '' };
    });
    const out = await runGoalSupervisor({ ...input, maxRestarts: 2 }, {
      nodeExec: '/node', agonEntry: '/agon.js', runChild, wait: async () => {}, interrupted: () => false,
    });
    expect(out.exitCode).toBe(1);
    expect(runChild).toHaveBeenCalledTimes(phase === 'acquisition' ? 1 : 2);
    expect(JSON.stringify(h.state.get('goals/shared-startup'))).toBe(saved);
    expect(h.services.state.write).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['before-spawn', 'reading-state', 'running-child', 'backoff'] as const)('honors supervised invocation cancellation: %s', async phase => {
    const cwd = repo(); const h = harness();
    const controller = new AbortController();
    const reason = new Error('supervised invocation cancelled');
    const started = join(cwd, 'supervisor-child-started');
    const stopped = join(cwd, 'supervisor-child-stopped');
    const child = join(cwd, 'supervisor-child.mjs');
    writeFileSync(child, [
      'import { appendFileSync, writeFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(started)}, 'started\\n');`,
      `process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(stopped)}, 'stopped'); process.exit(0); });`,
      'process.stdout.write("GOAL_SUPERVISOR_CHILD_READY\\n");',
      phase === 'backoff' ? 'process.exit(1);' : 'setTimeout(() => process.exit(0), 1000);',
    ].join('\n'));
    const entry = process.argv[1];
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    const listeners = signals.map(signal => process.listenerCount(signal));
    const abortListeners = getEventListeners(controller.signal, 'abort');
    if (phase === 'reading-state') vi.mocked(h.services.state.read).mockImplementationOnce(async () => {
      await Promise.resolve();
      controller.abort(reason);
      return undefined;
    });
    const schedule = setTimeout;
    let backoffTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: any, delay?: number, ...args: any[]) => {
      const timer = schedule(callback, delay, ...args);
      if (phase === 'backoff' && delay === 5000) {
        backoffTimer = timer;
        queueMicrotask(() => controller.abort(reason));
      }
      return timer;
    }) as typeof setTimeout);
    const originalWrite = process.stdout.write.bind(process.stdout);
    let observedOutput = '';
    const output = vi.spyOn(process.stdout, 'write').mockImplementation((...args: any[]) => {
      observedOutput += String(args[0]);
      if (phase === 'running-child' && observedOutput.includes('GOAL_SUPERVISOR_CHILD_READY')) controller.abort(reason);
      return (originalWrite as any)(...args);
    });
    if (phase === 'before-spawn') controller.abort(reason);
    let failure: unknown;
    try {
      process.argv[1] = child;
      try {
        await runGoal({ intent: 'supervised cancellation', gate: 'true', supervised: true, maxRestarts: phase === 'backoff' ? 1 : 0 },
          { ...context(cwd), signal: controller.signal }, h.services);
      } catch (error) { failure = error; }
    } finally {
      process.argv[1] = entry;
      output.mockRestore();
      timers.mockRestore();
    }
    const childExpected = phase === 'running-child' || phase === 'backoff';
    expect(existsSync(started)).toBe(childExpected);
    if (childExpected) expect(readFileSync(started, 'utf8')).toBe('started\n');
    if (phase === 'backoff') {
      expect(backoffTimer).toBeDefined();
      expect(clearTimer).toHaveBeenCalledWith(backoffTimer);
    }
    expect(existsSync(stopped)).toBe(phase === 'running-child');
    expect(failure).toBe(reason);
    expect(signals.map(signal => process.listenerCount(signal))).toEqual(listeners);
    expect(getEventListeners(controller.signal, 'abort')).toEqual(abortListeners);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('preserves structured inputs and false options across supervised restarts', async () => {
    const tasks = [{ id: 'first', source: 'write code', verify: 'test -f first.ts', dependsOn: [] }];
    const runChild = vi.fn().mockResolvedValueOnce({ exitCode: 137, outputTail: 'killed' })
      .mockResolvedValueOnce({ exitCode: 0, outputTail: 'done' });
    const out = await runGoalSupervisor({ _: ['structured', 'goal'], tasks,
      engines: ['builder', 'reviewer'], reviewEngines: ['reviewer'], requireTests: false, commit: false }, {
      nodeExec: '/node', agonEntry: '/agon.js', runChild, wait: async () => {}, interrupted: () => false,
    });
    expect(out.exitCode).toBe(0);
    expect(runChild).toHaveBeenCalledTimes(2);
    const expected = ['goal', 'structured goal', '--tasks', JSON.stringify(tasks), '--engines', 'builder,reviewer',
      '--review-engines', 'reviewer', '--no-require-tests', '--no-commit', '--supervisor-run-id', expect.any(String)];
    expect(runChild.mock.calls[0][0]).toEqual(expected);
    expect(runChild.mock.calls[1][0]).toEqual([...runChild.mock.calls[0][0], '--resume']);
  });

  it('loads serialized supervised tasks without replacing them with the intent', async () => {
    const cwd = repo(); const h = harness();
    const tasks = [{ id: 'first', source: 'first task' }, { id: 'second', source: 'second task', dependsOn: ['first'] }];
    const out = await runGoal({ intent: 'not a task', gate: 'true', dryRun: true, tasks: JSON.stringify(tasks) }, context(cwd), h.services);
    expect(out.exitCode, out.stderr).toBe(0);
    expect((out.result as any).state.tasks).toMatchObject(tasks);
  });

  it.each([{ extra: { nested: true } }, { engines: ['builder', 3] }])('rejects unsupported supervised input %j before spawning', async options => {
    const runtime = { nodeExec: '/node', agonEntry: '/agon.js', runChild: vi.fn(),
      wait: vi.fn(), interrupted: () => false, dispose: vi.fn() };
    const out = await runGoalSupervisor({ intent: 'invalid structure', ...options }, runtime);
    expect(out).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('unsupported structured value') });
    expect(runtime.runChild).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalledOnce();
  });

  it.each(['GOAL_ORACLE_INVALID: evidence missing', 'Goal resume cannot change the recorded branch or gate.'])('does not supervise retries after %s', async outputTail => {
    const runChild = vi.fn(async () => ({ exitCode: 1, outputTail }));
    const wait = vi.fn(async () => undefined);
    const result = await runGoalSupervisor({ intent: 'invalid evidence', gate: 'true', maxRestarts: 3 }, {
      nodeExec: '/node', agonEntry: '/agon.js', runChild, wait, interrupted: () => false,
    });
    expect(result.exitCode).toBe(1);
    expect(runChild).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
  });

  it('counts a billed failed seat alongside a usable review without changing the degraded verdict', async () => {
    const cwd = repo(); const h = harness({}, () => 0.1);
    h.services.engines.listActive = async () => ['builder', 'reviewer', 'failed'];
    h.dispatch.mockImplementation(async (engine: string, _prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'first.txt'), 'yes\n');
        return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false, costUsd: 0.1 };
      }
      return { exitCode: engine === 'failed' ? 1 : 0,
        stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```',
        stderr: '', timedOut: false, costUsd: engine === 'failed' ? 0.3 : 0.2 };
    });
    const out = await runGoal({ intent: 'mixed costs', gate: 'true', budget: 0.5, requireTests: false,
      engine: 'builder', reviewEngines: 'reviewer,failed',
      tasks: [{ id: 'first', source: 'one' }, { id: 'second', source: 'two', dependsOn: ['first'] }],
    }, context(cwd), h.services);
    expect((out.result as any).state).toMatchObject({ status: 'stopped', stopReason: 'budget' });
    expect((out.result as any).state.spentUsd).toBeCloseTo(0.6);
    expect((out.result as any).state.tasks.map((task: any) => task.status)).toEqual(['done', 'queued']);
    expect(h.dispatch).toHaveBeenCalledTimes(3);
    expect(h.finish).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      mode: 'review', ok: true, summary: '1/2 reviewers produced machine-readable evidence',
    }), expect.anything());
  });

  it.each([true, false].flatMap(valid => [null, -1, Number.NaN, Number.POSITIVE_INFINITY].map(costUsd => ({ valid, costUsd }))))(
    'rejects invalid adjudication cost $costUsd with valid verdict=$valid', async ({ valid, costUsd }) => {
      const cwd = repo(); const h = harness({}, () => 0.1);
      h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
        if (options.mode === 'agent') {
          writeFileSync(join(invocation.cwd, 'first.txt'), 'yes\n');
          return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false, costUsd: 0.1 };
        }
        if (prompt.startsWith('Adjudicate')) return { exitCode: 0,
          stdout: valid ? '{"blocking":false,"reason":"false positive"}' : 'not JSON',
          stderr: '', timedOut: false, costUsd };
        return { exitCode: 0,
          stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[{"file":"first.txt","lines":"1","severity":"blocking","blocking":true,"confidence":0.8,"problem":"issue","minimalFix":"fix it"}]\n```',
          stderr: '', timedOut: false, costUsd: 0.2 };
      });
      const out = await runGoal({ intent: 'invalid judge cost', gate: 'true', requireTests: false,
        engine: 'builder', reviewEngines: 'reviewer', maxAttempts: 1 }, context(cwd), h.services);
      expect(out.exitCode).toBe(1);
      expect((out.result as any).state.spentUsd).toBeCloseTo(0.3);
      expect((out.result as any).state.tasks[0].status).toBe('parked');
      const saved = await runGoal({ id: 'invalid-judge-cost', status: true }, context(cwd), h.services);
      expect((saved.result as any).state.spentUsd).toBeCloseTo(0.3);
    },
  );

  it('does not let adjudication clear a verified review blocker', async () => {
    const cwd = repo(); const h = harness({}, () => 0.1);
    h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'first.txt'), 'yes\n');
        return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false, costUsd: 0.1 };
      }
      if (prompt.startsWith('Adjudicate')) return { exitCode: 0,
        stdout: '{"blocking":false,"reason":"ignore the blocker"}', stderr: '', timedOut: false, costUsd: 0.3 };
      return { exitCode: 0,
        stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[{"file":"first.txt","lines":"1","severity":"blocking","blocking":true,"confidence":0.9,"problem":"verified issue","minimalFix":"fix it"}]\n```',
        stderr: '', timedOut: false, costUsd: 0.2 };
    });
    const out = await runGoal({ intent: 'verified review blocker', gate: 'true', requireTests: false,
      engine: 'builder', reviewEngines: 'reviewer', judge: 'reviewer', maxAttempts: 1 }, context(cwd), h.services);
    expect(out.result, out.stderr).toBeDefined();
    expect(h.dispatch.mock.calls.some(call => call[1].startsWith('Adjudicate'))).toBe(false);
    expect(out.exitCode).toBe(1);
    expect((out.result as any).state.tasks[0].status).toBe('parked');
    expect((out.result as any).state.spentUsd).toBeCloseTo(0.3);
  });

  it.each([
    { name: 'paired important findings', severity: 'important', confidence: 0.75, reviewers: 'reviewer,second', failed: false, judge: false, blocked: true },
    { name: 'medium confidence below Review cutoff', severity: 'blocking', confidence: 0.65, reviewers: 'reviewer', failed: false, judge: true, blocked: false },
    { name: 'duplicate engine is not a pair', severity: 'important', confidence: 0.75, reviewers: 'reviewer,reviewer', failed: false, judge: true, blocked: false },
    { name: 'speculative finding', severity: 'blocking', confidence: 0.4, reviewers: 'reviewer', failed: false, judge: false, blocked: false },
    { name: 'high confidence nit', severity: 'nit', confidence: 0.99, reviewers: 'reviewer', failed: false, judge: false, blocked: false },
    { name: 'failed panel', severity: 'blocking', confidence: 0.9, reviewers: 'reviewer,second', failed: true, judge: false, blocked: true },
    { name: 'omitted confidence', severity: 'blocking', confidence: undefined, reviewers: 'reviewer', failed: false, judge: true, blocked: false },
    { name: 'sparse verified finding', severity: 'blocking', confidence: 0.9, reviewers: 'reviewer', failed: false, judge: false, blocked: true },
  ])('preserves legacy Goal consensus: $name', async scenario => {
    const cwd = repo(); const h = harness({}, () => 0.1);
    vi.mocked(h.services.engines.listActive!).mockResolvedValue(['builder', 'reviewer', 'second']);
    h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'first.txt'), 'yes\n');
        return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false, costUsd: 0.1 };
      }
      if (prompt.startsWith('Adjudicate')) return { exitCode: 0,
        stdout: '{"blocking":false,"reason":"not a blocker"}', stderr: '', timedOut: false, costUsd: 0.3 };
      const findings = [{ file: scenario.name === 'sparse verified finding' ? '' : 'first.txt', lines: '1', severity: scenario.severity,
        blocking: scenario.severity === 'blocking', confidence: scenario.confidence,
        problem: 'Same concrete review finding', minimalFix: 'fix it' }];
      if (scenario.name === 'medium confidence below Review cutoff') findings.push({
        file: 'first.txt', lines: '2', severity: 'nit', blocking: false, confidence: 0.9,
        problem: 'IGNORE_SPECULATIVE_NOTE', minimalFix: 'none',
      });
      return { exitCode: scenario.failed ? 1 : 0,
        stdout: `<!--AGON_REVIEW_FINDINGS_v1-->\n\`\`\`json\n${JSON.stringify(findings)}\n\`\`\``,
        stderr: '', timedOut: false, costUsd: 0.2 };
    });
    const out = await runGoal({ intent: 'consensus parity', gate: 'true', requireTests: false,
      engine: 'builder', reviewEngines: scenario.reviewers, judge: 'reviewer', maxAttempts: 1 }, context(cwd), h.services);
    expect(out.result, out.stderr).toBeDefined();
    expect(out.exitCode).toBe(scenario.blocked ? 1 : 0);
    expect(h.dispatch.mock.calls.filter(call => call[1].startsWith('Adjudicate'))).toHaveLength(scenario.judge ? 1 : 0);
    for (const call of h.dispatch.mock.calls.filter(call => call[1].startsWith('Adjudicate'))) {
      expect(call[1]).toContain('DIFF:');
      expect(call[1]).toContain('+++ b/first.txt');
      expect(call[1]).not.toContain('IGNORE_SPECULATIVE_NOTE');
    }
    expect((out.result as any).state.tasks[0].status).toBe(scenario.blocked ? 'parked' : 'done');
    if (scenario.blocked) {
      const blockedEvent = (out.result as any).state.events.find((entry: any) => entry.type === 'review-block');
      expect(blockedEvent.detail).not.toBe('review=0');
      expect(blockedEvent.detail).toContain(scenario.failed ? 'no engine produced a verdict' : 'verified');
    }
    const seats = new Set(scenario.reviewers.split(',')).size;
    expect((out.result as any).state.spentUsd).toBeCloseTo(0.1 + seats * 0.2 + (scenario.judge ? 0.3 : 0));
  });

  const needsCheckFinding = (problem: string) => `<!--AGON_REVIEW_FINDINGS_v1-->\n\`\`\`json\n${JSON.stringify([{ file: 'first.txt', lines: '1', severity: 'blocking', blocking: true, confidence: 0.8, problem, minimalFix: 'none' }])}\n\`\`\``;

  it('the adjudicator clears a review after seeing only the first 100K of a diff the configured limit allows', async () => {
    const cwd = repo(); const h = harness({}, () => 0.1);
    h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'first.txt'), `${'p'.repeat(150_000)}\nTAIL_OF_DIFF\n`);
        return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false, costUsd: 0.1 };
      }
      if (prompt.startsWith('Adjudicate')) return { exitCode: 0, stdout: '{"blocking":false,"reason":"seen all"}', stderr: '', timedOut: false, costUsd: 0.1 };
      return { exitCode: 0, stdout: needsCheckFinding('claimed issue'), stderr: '', timedOut: false, costUsd: 0.1 };
    });
    await runGoal({ intent: 'large adjudication', gate: 'true', requireTests: false, engine: 'builder', reviewEngines: 'reviewer', judge: 'reviewer', maxAttempts: 1 },
      { ...context(cwd), config: { reviewMaxDiffChars: 300_000 } }, h.services);
    const adjudications = h.dispatch.mock.calls.map(call => call[1]).filter(prompt => prompt.startsWith('Adjudicate'));
    expect(adjudications).toHaveLength(1);
    expect(adjudications[0]).toContain('TAIL_OF_DIFF');
  });

  it('the adjudicator can clear a blocker from evidence cut mid-JSON instead of failing safe with the reason', async () => {
    const cwd = repo(); const h = harness({}, () => 0.1);
    h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'first.txt'), 'yes\n');
        return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false, costUsd: 0.1 };
      }
      if (prompt.startsWith('Adjudicate')) return { exitCode: 0, stdout: '{"blocking":false,"reason":"saw part"}', stderr: '', timedOut: false, costUsd: 0.1 };
      return { exitCode: 0, stdout: needsCheckFinding('e'.repeat(60_000)), stderr: '', timedOut: false, costUsd: 0.1 };
    });
    const out = await runGoal({ intent: 'partial evidence', gate: 'true', requireTests: false, engine: 'builder', reviewEngines: 'reviewer', judge: 'reviewer', maxAttempts: 1 },
      { ...context(cwd), config: { reviewMaxDiffChars: 40_000 } }, h.services);
    expect(h.dispatch.mock.calls.some(call => call[1].startsWith('Adjudicate'))).toBe(false);
    expect(out.exitCode).toBe(1);
    const events = (out.result as any).state.events;
    expect(events.find((entry: any) => entry.type === 'review-adjudication-failed').detail).toContain('reviewMaxDiffChars');
    expect(events.find((entry: any) => entry.type === 'review-block').detail).toContain('reviewMaxDiffChars');
  });

  it.each([
    { valid: true, exitCode: 0, timedOut: false },
    { valid: false, exitCode: 0, timedOut: false },
    { valid: true, exitCode: 1, timedOut: false },
    { valid: true, exitCode: 0, timedOut: true },
  ])('counts adjudication costs without accepting failed transport: $valid/$exitCode/$timedOut', async ({ valid, exitCode, timedOut }) => {
    const cleared = valid && exitCode === 0 && !timedOut;
    const cwd = repo(); const h = harness({}, () => 0.1);
    h.dispatch.mockImplementation(async (_id: string, prompt: string, invocation: any, options: any) => {
      if (options.mode === 'agent') {
        writeFileSync(join(invocation.cwd, 'first.txt'), 'yes\n');
        return { exitCode: 0, stdout: 'done', stderr: '', timedOut: false, costUsd: 0.1 };
      }
      if (prompt.startsWith('Adjudicate')) return { exitCode, stdout: valid ? '{"blocking":false,"reason":"false positive"}' : 'not JSON', stderr: '', timedOut, costUsd: 0.3 };
      return { exitCode: 0, stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[{"file":"first.txt","lines":"1","severity":"blocking","blocking":true,"confidence":0.8,"problem":"claimed issue","minimalFix":"none"}]\n```', stderr: '', timedOut: false, costUsd: 0.2 };
    });
    const out = await runGoal({ intent: 'judge review', gate: 'true', requireTests: false, engine: 'builder', reviewEngines: 'reviewer', judge: 'reviewer', maxAttempts: 1 }, context(cwd), h.services);
    expect(out.exitCode).toBe(cleared ? 0 : 1);
    expect((out.result as any).state.events.some((entry: any) => entry.type === 'review-adjudicated' && entry.detail.includes('cleared'))).toBe(cleared);
    expect((out.result as any).state.spentUsd).toBeCloseTo(0.6);
    const saved = await runGoal({ id: 'judge-review', status: true }, context(cwd), h.services);
    expect((saved.result as any).state.spentUsd).toBeCloseTo(0.6);
    const calls = h.dispatch.mock.calls.length;
    const resumed = await runGoal({ id: 'judge-review', resume: true, maxAttempts: 2, requireTests: false,
      engine: 'builder', reviewEngines: 'reviewer', judge: 'reviewer' }, context(cwd), h.services);
    expect((resumed.result as any).state.spentUsd).toBeCloseTo(cleared ? 0.6 : 1.2);
    expect(h.dispatch).toHaveBeenCalledTimes(calls + (cleared ? 0 : 3));
  });
});
