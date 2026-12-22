import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readdir, rm, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DurableModHost, createFirstPartyModCatalog, createFullCompatDesiredState, planDesiredStateChange } from '../../packages/mod-kernel/src/index.js';
import { surfaceLockFor } from '../helpers/modular-surface-lock.js';
import { AGON_RUNTIME_VERSION } from '../../packages/mod-kernel/src/runtime-version.js';
import { GenerationLeaseStore } from '../../packages/mod-kernel/src/generation-leases.js';
import { assertProcessPlanStepAvailable, disposeProcessSurfaceAuthority, guardProcessEngineAdapter, initializeProcessSurfaceAuthority, processSurfaceCatalog, withProcessSurfaceAuthority, withProcessInvocationScope } from '../../packages/cli/src/surface-authority-runtime.js';
import { DurableModHost as RuntimeDurableModHost, ModRegistry, SurfaceGeneration, currentInvocationOwnerAvailable } from '@kernlang/agon-kernel';
import type { CesarPlanStep } from '@kernlang/agon-mod-plan';
import type { HandlerContext } from '../../packages/cli/src/handlers/types.js';
import type { DispatchOptions, EngineAdapter, EngineDefinition } from '@kernlang/agon-core';
import { tracker, setSessionRoot, _resetSessionRootForTests } from '@kernlang/agon-core';

const effects = vi.hoisted(() => ({ brainstorm: vi.fn(), brain: vi.fn(), delegate: vi.fn(), other: vi.fn(), verify: vi.fn() }));
const composition = vi.hoisted(() => ({
  real: false, realTribunal: false, realCampfire: false, seed: vi.fn(), ratings: vi.fn(() => ({ global: {}, byMode: { brainstorm: {} } })),
  update: vi.fn(), classify: vi.fn(() => 'code'), config: vi.fn(() => ({})),
}));
vi.mock('@kernlang/agon-mod-ratings', async original => {
  const actual = await original<typeof import('@kernlang/agon-mod-ratings')>();
  return { ...actual, glicko: { ...actual.glicko, getRatings: composition.ratings,
    seedNewEnginesFromRegistry: composition.seed, updateGlickoRanked: composition.update } };
});
vi.mock('@kernlang/agon-support-dedup', async original => ({
  ...await original<object>(), classifyTask: composition.classify,
  dedupBrainstormDrafts: async () => ({ groups: null, status: { status: 'unavailable', detail: 'isolated fixture' } }),
}));
vi.mock('../../packages/cli/src/cesar/brain.js', () => ({ handleCesarBrain: effects.brain }));
vi.mock('@kernlang/agon-core', async original => {
  const core = await original<typeof import('@kernlang/agon-core')>();
  return { ...core, loadConfig: composition.config, spawnWithTimeout: effects.verify.mockImplementation(core.spawnWithTimeout) };
});
vi.mock('@kernlang/agon-forge', async original => ({
  ...await original<Record<string, unknown>>(), runBrainstorm: effects.brainstorm,
  runDelegate: effects.delegate, runForge: effects.other, runTribunal: effects.other, runCampfire: effects.other,
}));
vi.mock('../../packages/cli/src/handlers/agent.js', async original => ({
  ...await original<Record<string, unknown>>(), runAgentMode: effects.other, runAgentTeam: effects.other,
}));
vi.mock('../../packages/cli/src/handlers/review.js', async original => ({
  ...await original<Record<string, unknown>>(), runReviewCore: effects.other,
  resolveReviewTarget: () => ({ diff: 'fixture diff', label: 'fixture' }),
  selectReviewEngine: () => 'fixture',
}));
import { buildStepExecutors } from '../../packages/cli/src/handlers/plan-mode.js';
import { routeWithCesar } from '../../packages/cli/src/signals/dispatch/cesar-router.js';
import type { DispatchCallbacks } from '../../packages/cli/src/signals/dispatch.js';
vi.mock('@kernlang/agon-mod-brainstorm', async original => {
  const actual = await original<typeof import('@kernlang/agon-mod-brainstorm')>();
  return { ...actual, createBrainstormRuntime: (...args: Parameters<typeof actual.createBrainstormRuntime>) => {
    const runtime = actual.createBrainstormRuntime(...args);
    return { ...runtime, runBrainstorm: (...input: Parameters<typeof runtime.runBrainstorm>) =>
      composition.real ? runtime.runBrainstorm(...input) : effects.brainstorm(...input) };
  } };
});
vi.mock('@kernlang/agon-mod-tribunal', async original => {
  const actual = await original<typeof import('@kernlang/agon-mod-tribunal')>();
  return { ...actual, createTribunalRuntime: (...args: Parameters<typeof actual.createTribunalRuntime>) => {
    const runtime = actual.createTribunalRuntime(...args);
    return (...input: Parameters<typeof runtime>) =>
      composition.realTribunal ? runtime(...input) : effects.other(...input);
  } };
});
vi.mock('@kernlang/agon-mod-campfire', async original => {
  const actual = await original<typeof import('@kernlang/agon-mod-campfire')>();
  return { ...actual, runCampfireRuntime: (...args: Parameters<typeof actual.runCampfireRuntime>) =>
    composition.realCampfire ? actual.runCampfireRuntime(...args) : effects.other(...args) };
});

const NOW = '2026-10-10T00:00:00.000Z';
let root: string;
let host: DurableModHost;
beforeEach(async () => {
  vi.clearAllMocks();
  composition.real = false;
  composition.realTribunal = false;
  composition.realCampfire = false;
  composition.seed.mockReset();
  composition.update.mockReset();
  composition.config.mockReset().mockReturnValue({});
  effects.verify.mockImplementation((await vi.importActual<typeof import('@kernlang/agon-core')>('@kernlang/agon-core')).spawnWithTimeout);
  effects.brainstorm.mockResolvedValue({ winner: 'fixture', response: 'answer' });
  effects.brain.mockReset().mockResolvedValue({ terminalState: 'completed', responded: true });
  effects.delegate.mockResolvedValue({ response: 'answer' });
  root = await mkdtemp(join(tmpdir(), 'agon-step-admission-'));
  await writeFile(join(root, 'empty.patch'), '');
  effects.other.mockResolvedValue({ winner: 'fixture', patches: { fixture: join(root, 'empty.patch') }, summary: 'review', status: 'completed' });
  vi.stubEnv('AGON_HOME', join(root, 'execution-home'));
  host = new DurableModHost(root, { kernelVersion: AGON_RUNTIME_VERSION, processIdentity: 'step-admission-test' });
});
afterEach(async () => {
  _resetSessionRootForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await disposeProcessSurfaceAuthority();
  vi.unstubAllEnvs();
  const generations = await readdir(join(root, 'generations')).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const generation of generations) await chmod(join(root, 'generations', generation), 0o755);
  await rm(root, { recursive: true, force: true });
});
async function install(disabled?: string) {
  const catalog = createFirstPartyModCatalog();
  const full = createFullCompatDesiredState(catalog, NOW);
  const desired = disabled ? planDesiredStateChange(catalog, full, { kind: 'disable', id: disabled }, NOW).nextState : full;
  await host.commitGeneration({ operation: disabled ? 'disable' : 'install', lock: await surfaceLockFor(desired), desiredState: desired, installedIndex: {} });
}
function context(): HandlerContext { return { config: {}, adapter: {} } as HandlerContext; }
function step(type: string): CesarPlanStep {
  return { id: 'step', type, description: 'fixture', state: 'pending', estimatedTokens: 0, estimatedCostUsd: 0 };
}

it.each(['healthy', 'generation', 'cancellation'])('runs physical Campfire through Plan / %s', async transition => {
  composition.realCampfire = true;
  vi.stubEnv('AGON_DISABLE_FORGE_HEALTH_CHECK', '1');
  await install();
  await initializeProcessSurfaceAuthority(root);
  setSessionRoot(root);
  const controller = new AbortController();
  const dispatch = vi.fn(async () => {
    if (transition === 'generation') await install('agon.campfire');
    if (transition === 'cancellation') controller.abort(new Error('cancelled physical Campfire'));
    return { exitCode: 0, stderr: '', timedOut: false, stdout: 'Physical Campfire answer' };
  });
  const ctx = { ...context(), registry: { get: (id: string) => ({ id }) },
    adapter: { dispatch }, activeEngines: () => ['fixture'] } as unknown as HandlerContext;
  const executors = buildStepExecutors(ctx);
  setSessionRoot(join(root, 'later-session'));
  const output = await executors.campfire.execute({ ...step('campfire'), imports: ['prior'] }, { prior: 'Imported evidence' }, controller.signal);
  expect(effects.other).not.toHaveBeenCalled();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch.mock.calls[0]).toEqual([expect.objectContaining({
    cwd: root, textOnly: true, prompt: expect.stringContaining('Topic: fixture\n\n## prior\nImported evidence'),
  })]);
  if (transition === 'healthy') {
    expect(output.result).toMatchObject({ status: 'success', output: 'fixture: Physical Campfire answer' });
    expect(output.contextExport).toBe('fixture: Physical Campfire answer');
  } else {
    expect(output.result.status).toBe('failure');
    expect(output.result.error).toMatch(transition === 'generation' ? /restart/ : /cancelled physical Campfire/);
    expect(output).not.toHaveProperty('contextExport');
  }
});

it.each([false, true])('carries selected Ratings availability through host callbacks (disabled=%s)', async disabled => {
  await install(disabled ? 'agon.ratings' : undefined);
  await initializeProcessSurfaceAuthority(root);
  expect(currentInvocationOwnerAvailable('agon.ratings')).toBeUndefined();
  const result = await withProcessSurfaceAuthority(undefined, () => {}, async () => {
    expect(currentInvocationOwnerAvailable('agon.ratings')).toBe(!disabled);
    await Promise.resolve();
    expect(currentInvocationOwnerAvailable('agon.ratings')).toBe(!disabled);
    return 'completed';
  });
  expect(result).toBe('completed');
  expect(currentInvocationOwnerAvailable('agon.ratings')).toBeUndefined();
});

it.each([false, true])('carries Ratings selection into a legacy Plan delegate (disabled=%s)', async disabled => {
  await install(disabled ? 'agon.ratings' : undefined);
  await initializeProcessSurfaceAuthority(root);
  effects.delegate.mockImplementationOnce(async () => {
    await Promise.resolve();
    expect(currentInvocationOwnerAvailable('agon.ratings')).toBe(!disabled);
    return { response: 'delegated output' };
  });
  const output = await buildStepExecutors(context()).delegate.execute(step('delegate'), {});
  expect(effects.delegate).toHaveBeenCalledOnce();
  expect(output.result).toMatchObject({ status: 'success', output: 'delegated output' });
  expect(currentInvocationOwnerAvailable('agon.ratings')).toBeUndefined();
});

it.each([false, true])('carries Ratings selection into ordinary TUI routing (disabled=%s)', async disabled => {
  await install(disabled ? 'agon.ratings' : undefined);
  await initializeProcessSurfaceAuthority(root);
  const seen: Array<boolean | undefined> = [];
  effects.brain.mockImplementationOnce(async () => {
    await Promise.resolve();
    seen.push(currentInvocationOwnerAvailable('agon.ratings'));
    return { responded: true, delegated: false };
  });
  const ctx = { ...context(), activeEngines: () => ['fixture'], cesar: {} } as HandlerContext;
  const callbacks = { ctx, dispatch: vi.fn(), setPendingImages: vi.fn() } as unknown as DispatchCallbacks;
  expect(await routeWithCesar('hello', [], callbacks)).toBe(false);
  expect(effects.brain).toHaveBeenCalledOnce();
  expect(seen).toEqual([!disabled]);
  expect(currentInvocationOwnerAvailable('agon.ratings')).toBeUndefined();
});

it('retains the caller registry through nested host scope and rejection', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const caller = new ModRegistry({ generation: 'caller-without-ratings', activeOwners: [] });
  await expect(caller.runWithInvocationScope(() => withProcessInvocationScope(async () => {
    await Promise.resolve();
    expect(currentInvocationOwnerAvailable('agon.ratings')).toBe(false);
    throw new Error('fixture rejection');
  }))).rejects.toThrow('fixture rejection');
  expect(currentInvocationOwnerAvailable('agon.ratings')).toBeUndefined();
  await withProcessInvocationScope(async () => {
    expect(currentInvocationOwnerAvailable('agon.ratings')).toBe(true);
  });
});

it('refuses a stale host before entering an invocation scope', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  await install('agon.ratings');
  const run = vi.fn(async () => 'must not run');
  await expect(withProcessInvocationScope(run)).rejects.toMatchObject({ code: 'MOD_GENERATION_MISMATCH' });
  expect(run).not.toHaveBeenCalled();
  expect(currentInvocationOwnerAvailable('agon.ratings')).toBeUndefined();
});

it.each(['brainstorm', 'pipeline'].flatMap(type =>
  ['healthy', 'after-probe', 'after-draft'].map(transition => ({ type, transition })),
))('runs the physical Brainstorm composition through Plan $type / $transition', async ({ type, transition }) => {
  composition.real = true;
  vi.stubEnv('AGON_FORCE_HEALTH_PROBE', '1');
  vi.stubEnv('AGON_DISABLE_FORGE_HEALTH_CHECK', '');
  await install();
  await initializeProcessSurfaceAuthority(root);
  let calls = 0;
  const dispatch = vi.fn(async (options: DispatchOptions) => {
    calls++;
    if (calls === (transition === 'after-probe' ? 2 : transition === 'after-draft' ? 4 : -1)) {
      await install('agon.brainstorm');
    }
    return {
    exitCode: 0, stderr: '', timedOut: false,
    stdout: options.prompt.includes('Multiple AI engines analyzed') ? 'physical synthesis' :
      JSON.stringify({ approach: 'A sufficiently detailed fixture approach', confidence: 75,
        reasoning: 'Test the physical owner', tradeoffs: [], keyFiles: [], steps: ['Verify the result'] }),
    };
  });
  const registry = { get: (id: string) => ({ id }) } as HandlerContext['registry'];
  const ctx = { ...context(), registry, adapter: { dispatch }, activeEngines: () => ['fixture', 'second'] } as HandlerContext;
  const executors = buildStepExecutors(ctx);
  expect(composition.seed).not.toHaveBeenCalled();
  expect(composition.ratings).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  const result = await executors[type].execute(step(type), {});
  expect(effects.brainstorm).not.toHaveBeenCalled();
  expect(composition.seed).toHaveBeenCalledExactlyOnceWith(registry);
  if (transition !== 'healthy') {
    expect(result.result.status).toBe('failure');
    expect(dispatch).toHaveBeenCalledTimes(transition === 'after-probe' ? 2 : 4);
    expect(effects.other).not.toHaveBeenCalled();
    return;
  }
  expect(result.result.status).toBe('success');
  expect(composition.ratings).toHaveBeenCalled();
  expect(composition.config).toHaveBeenCalled();
  expect(composition.classify).toHaveBeenCalledExactlyOnceWith('fixture');
  expect(composition.update).toHaveBeenCalledWith(
    [{ engineId: 'fixture', score: expect.any(Number) }, { engineId: 'second', score: expect.any(Number) }], 'code', 'brainstorm', {},
  );
  expect(dispatch).toHaveBeenCalledTimes(5);
  expect(dispatch.mock.calls[0][0].prompt).toBe('Reply with just: ok');
  expect(dispatch.mock.calls[2][0]).toMatchObject({ engine: { id: 'fixture' }, textOnly: true, mode: 'exec' });
  expect(dispatch.mock.calls[4][0].prompt).toContain('Multiple AI engines analyzed');
});

it.each(['tribunal', 'pipeline'].flatMap(type =>
  ['healthy', 'ratings-disabled', 'after-round', 'after-summary', 'cancel-summary'].map(transition => ({ type, transition })),
))('runs the physical Tribunal composition through Plan $type / $transition', async ({ type, transition }) => {
  composition.realTribunal = true;
  composition.config.mockReturnValue({ ratingJudging: 'off' });
  // Prove boundary checks without relying on the periodic generation monitor.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.stubEnv('AGON_FORCE_HEALTH_PROBE', '');
  vi.stubEnv('AGON_DISABLE_FORGE_HEALTH_CHECK', '1');
  await install(transition === 'ratings-disabled' ? 'agon.ratings' : undefined);
  await initializeProcessSurfaceAuthority(root);
  const controller = new AbortController();
  const scopes: Array<boolean | undefined> = [];
  composition.seed.mockImplementation(() => { scopes.push(currentInvocationOwnerAvailable('agon.ratings')); });
  composition.update.mockImplementation(() => { scopes.push(currentInvocationOwnerAvailable('agon.ratings')); });
  const dispatch = vi.fn(async (_options: DispatchOptions) => {
    const call = dispatch.mock.calls.length;
    if ((transition === 'after-round' && call === 2) || (transition === 'after-summary' && call === 5)) {
      await install('agon.tribunal');
    }
    if (transition === 'cancel-summary' && call === 5) controller.abort(new Error('cancelled at summary'));
    return { exitCode: 0, stderr: '', timedOut: false, durationMs: 1,
      stdout: call === 5 ? 'physical Tribunal verdict' : 'A substantive fixture argument with evidence.' };
  });
  const registry = { get: (id: string) => ({ id }) } as HandlerContext['registry'];
  const ctx = { ...context(), registry, adapter: { dispatch }, activeEngines: () => ['fixture', 'second'] } as HandlerContext;
  const executors = buildStepExecutors(ctx);
  expect(composition.seed).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  const result = await executors[type].execute(step(type), {}, controller.signal);
  expect(composition.seed).toHaveBeenCalledExactlyOnceWith(registry);
  expect(effects.other).toHaveBeenCalledTimes(type === 'pipeline' ? 1 : 0);
  const directory = dispatch.mock.calls[0][0].outputDir!;
  expect(directory).toMatch(new RegExp(`/plan-exec-\\d+/step${type === 'pipeline' ? '/tribunal' : ''}$`));
  const files = await readdir(directory);
  expect(files).toEqual([expect.stringMatching(/^tribunal_.*\.jsonl$/)]);
  const events = (await readFile(join(directory, files[0]), 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line).type);
  if (transition === 'after-round' || transition === 'after-summary' || transition === 'cancel-summary') {
    expect(result.result.status).toBe('failure');
    expect(dispatch).toHaveBeenCalledTimes(transition === 'after-round' ? 2 : 5);
    expect(composition.update).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('contextExport');
    expect(events).not.toContain('tribunal:done');
    return;
  }
  expect(result.result.status).toBe('success');
  expect(result.result.output).toContain('physical Tribunal verdict');
  expect(dispatch).toHaveBeenCalledTimes(5);
  expect(dispatch.mock.calls[4][0].engine.id).toBe('claude');
  expect(composition.classify).not.toHaveBeenCalled();
  expect(composition.update).not.toHaveBeenCalled();
  expect(scopes).toEqual([transition !== 'ratings-disabled']);
  expect(events.at(-1)).toBe('tribunal:done');
  for (const [options] of dispatch.mock.calls) {
    expect(options.outputDir).toBe(directory);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.signal?.aborted).toBe(false);
  }
});

it.each(['tribunal', 'pipeline'].flatMap(type =>
  [
    ...['on', 'shadow', 'off', 'disabled'].map(mode => ({ type, mode, fault: 'none' })),
    ...['cancel', 'generation'].map(fault => ({ type, mode: 'on', fault })),
  ],
))('uses owned Tribunal judging through Plan $type: $mode / $fault', async ({ type, mode, fault }) => {
  composition.realTribunal = true;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  composition.config.mockReturnValue({ ratingJudging: mode === 'disabled' ? 'on' : mode,
    ratingJudgeTimeoutSec: 1, ratingMinBallots: 2 });
  vi.stubEnv('AGON_DISABLE_FORGE_HEALTH_CHECK', '1');
  await install(mode === 'disabled' ? 'agon.ratings' : undefined);
  await initializeProcessSurfaceAuthority(root);
  setSessionRoot(root);
  const ids = ['alpha', 'beta', 'gamma'];
  const get = (id: string) => ({ id, displayName: id, api: { type: 'openai', model: 'fixture' } });
  const registry = { get, activeEngines: () => ids.map(get), list: () => ids.map(get) } as unknown as HandlerContext['registry'];
  const controller = new AbortController();
  let firstBallot = true;
  let retiredEvidence: string | undefined;
  const dispatch = vi.fn(async (options: DispatchOptions) => {
    const ballot = options.outputDir?.endsWith('/ballots');
    if (ballot && firstBallot) {
      firstBallot = false;
      if (fault === 'cancel') controller.abort(new Error('cancel active ballots'));
      if (fault === 'generation') {
        await install('agon.tribunal');
        retiredEvidence = await readFile(join(options.outputDir!, '..', 'ballots.json'), 'utf8');
      }
    }
    return { exitCode: 0, stderr: '', timedOut: false, durationMs: 1,
      stdout: ballot ? 'RANK: P1 > P2' : 'Substantive fixture response.' };
  });
  const ctx = { ...context(), registry, adapter: { dispatch }, activeEngines: () => ids } as HandlerContext;
  const executors = buildStepExecutors(ctx);
  setSessionRoot(join(root, 'later-session'));
  const result = await executors[type].execute(step(type), {}, controller.signal);
  const directory = dispatch.mock.calls[0][0].outputDir!;
  if (fault !== 'none') {
    expect(firstBallot).toBe(false);
    expect(result.result.status).toBe('failure');
    expect(result.result.error).toMatch(fault === 'cancel' ? /cancel active ballots/ : /generation.*changed|restart/i);
    expect(result).not.toHaveProperty('contextExport');
    expect(composition.update).not.toHaveBeenCalled();
    if (fault === 'generation') {
      expect(retiredEvidence).toBeDefined();
      expect(await readFile(join(directory, 'ballots.json'), 'utf8')).toBe(retiredEvidence);
    }
    return;
  }
  expect(result.result.status).toBe('success');
  for (const [options] of dispatch.mock.calls) expect(options.cwd).toBe(root);
  expect(composition.config).toHaveBeenCalledWith(root);
  const ballots = dispatch.mock.calls.filter(([options]) => options.outputDir?.endsWith('/ballots'));
  const judges = mode === 'on' || mode === 'shadow';
  expect(ballots).toHaveLength(judges ? 3 : 0);
  if (judges) expect(ballots.map(([options]) => options.engine.id).sort()).toEqual(ids);
  expect(existsSync(join(directory, 'ballots.json'))).toBe(judges);
  expect(composition.update).toHaveBeenCalledTimes(mode === 'on' ? 2 : 0);
  if (mode === 'on') {
    expect(composition.update).toHaveBeenCalledWith(expect.arrayContaining(ids.map(engineId => ({ engineId, score: expect.any(Number), ballots: 2 }))), 'code', 'tribunal', {});
  }
});

it.each(['failed', 'timed_out', 'cancelled', 'superseded'])('rejects a live self-step brain outcome of %s', async terminalState => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  effects.brain.mockResolvedValue({ terminalState, decisionReason: 'fixture stop' });
  effects.verify.mockResolvedValue({ exitCode: 0, timedOut: false, stdout: '', stderr: '' });
  const result = await buildStepExecutors(context(), vi.fn()).self.execute({ ...step('self'), verifyCmd: 'must-not-run' }, {});
  expect(result.result.status).toBe('failure');
  expect(result.result.error).toContain(terminalState);
  expect(result).not.toHaveProperty('contextExport');
  expect(effects.brain).toHaveBeenCalledOnce();
  expect(effects.verify).not.toHaveBeenCalled();
});

it('binds a live self-step brain to the Plan signal and generation', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const controller = new AbortController();
  const ctx = context();
  effects.brain.mockImplementationOnce(async (_prompt, _emit, boundContext, images, signal, assertAvailable) => {
    expect(boundContext).toBe(ctx);
    expect(images).toEqual([]);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
    expect(() => assertAvailable()).not.toThrow();
    await install('agon.plan');
    expect(() => assertAvailable()).toThrow(/restart/);
    return { terminalState: 'completed' };
  });
  const result = await buildStepExecutors(ctx, vi.fn()).self.execute({ ...step('self'), verifyCmd: 'must-not-run' }, {}, controller.signal);
  expect(result.result).toMatchObject({ status: 'failure', error: expect.stringMatching(/restart/) });
  expect(effects.brain).toHaveBeenCalledOnce();
  expect(effects.verify).not.toHaveBeenCalled();
  expect(result).not.toHaveProperty('contextExport');
});

it.each(['agent', 'team-agent'].flatMap(type =>
  ['missing', 'failed', 'cancelled', 'budget_exceeded', 'no-winner', 'completed'].map(status => ({ type, status })),
))('keeps the real Agent outcome in Plan: $type / $status', async ({ type, status }) => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const stats = tracker.getStats();
  vi.spyOn(tracker, 'getStats').mockReturnValueOnce({ ...stats, totalTokens: 10, meteredCostUsd: 1 })
    .mockReturnValue({ ...stats, totalTokens: 17, meteredCostUsd: 1.25 });
  effects.other.mockImplementationOnce(async (_task, dispatch) => {
    dispatch({ type: 'info', message: `observed ${status}` });
    return status === 'missing' ? null : { status, summary: `backend ${status}` };
  });
  const result = await buildStepExecutors(context())[type].execute(step(type), {});
  expect(effects.other).toHaveBeenCalledOnce();
  expect(result.result).toMatchObject({
    status: status === 'completed' ? 'success' : 'failure',
    actualTokens: 7, actualCostUsd: 0.25, output: `observed ${status}`,
  });
  if (status === 'completed') expect(result.contextExport).toBe('observed completed');
  else {
    expect(result).not.toHaveProperty('contextExport');
    expect(result.result.error).toBeTruthy();
  }
});

it.each(['agent', 'team-agent'].flatMap(type =>
  ['agon.agent', 'agon.plan', 'healthy'].map(owner => ({ type, owner })),
))('passes live Plan authority into a running $type: $owner', async ({ type, owner }) => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  let received = false;
  let initial: string | undefined;
  let after: string | undefined;
  effects.other.mockImplementationOnce(async (_task, _dispatch, _ctx, options) => {
    received = typeof options.executionRefusal === 'function';
    if (!received) return null;
    initial = options.executionRefusal();
    if (owner !== 'healthy') await install(owner);
    after = options.executionRefusal();
    return { status: 'completed' };
  });
  const result = await buildStepExecutors(context())[type].execute(step('self'), {});
  expect(received).toBe(true);
  expect(initial).toBeUndefined();
  if (owner === 'healthy') {
    expect(after).toBeUndefined();
    expect(result.result.status).toBe('success');
  } else {
    expect(after).toEqual(expect.stringMatching(/restart|unavailable/));
    expect(result.result.status).toBe('failure');
  }
});

it('refuses disabled Plan before creating output storage', async () => {
  await install('agon.plan');
  await initializeProcessSurfaceAuthority(root);
  expect(() => buildStepExecutors(context())).toThrow('unavailable');
  expect(existsSync(join(root, 'execution-home', 'runs'))).toBe(false);
});

it.each(['generation', 'enabled-generation', 'host', 'disposal'] as const)('refuses a cached executor after its %s changes', async transition => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const executors = buildStepExecutors(context());
  if (transition === 'generation') await install('agon.plan');
  else if (transition === 'enabled-generation') await install('agon.review');
  else if (transition === 'disposal') await disposeProcessSurfaceAuthority();
  else { await disposeProcessSurfaceAuthority(); await initializeProcessSurfaceAuthority(root); }
  await expect(executors.brainstorm.execute(step('brainstorm'), {})).rejects.toThrow(/restart|disposed|replaced/);
  expect(effects.brainstorm).not.toHaveBeenCalled();
});

it.each([
  ['forge', 'agon.forge'], ['teamforge', 'agon.team-forge'], ['brainstorm', 'agon.brainstorm'],
  ['tribunal', 'agon.tribunal'], ['campfire', 'agon.campfire'], ['delegate', 'agon.agent'],
  ['pipeline', 'agon.pipeline-delivery'], ['review', 'agon.review'],
  ['agent', 'agon.agent'], ['team-agent', 'agon.agent'],
])('refuses disabled %s using its executor owner, not the supplied type', async (type, owner) => {
  await install(owner);
  await initializeProcessSurfaceAuthority(root);
  const executors = buildStepExecutors(context());
  await expect(executors[type].execute(step('self'), {})).rejects.toThrow('unavailable');
  expect(effects.brainstorm).not.toHaveBeenCalled();
  expect(effects.delegate).not.toHaveBeenCalled();
  expect(effects.other).not.toHaveBeenCalled();
});

it('does not delegate a self step through a disabled Agent owner', async () => {
  await install('agon.agent');
  await initializeProcessSurfaceAuthority(root);
  const result = await buildStepExecutors(context()).self.execute(step('self'), {});
  expect(result.result).toMatchObject({ status: 'failure', error: expect.stringContaining('unavailable') });
  expect(effects.delegate).not.toHaveBeenCalled();
});

it('preserves enabled brainstorming and self delegation', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const leases = new GenerationLeaseStore({
    directory: host.paths.leases,
    writerLockPath: host.paths.writerLock,
    processIdentity: 'observer',
    validateGeneration: generation => host.validateGeneration(generation),
  });
  const observed: number[] = [];
  effects.brainstorm.mockImplementationOnce(async () => {
    observed.push((await leases.active(1)).length);
    return { winner: 'fixture', response: 'answer' };
  });
  effects.delegate.mockImplementationOnce(async () => {
    observed.push((await leases.active(1)).length);
    return { response: 'answer' };
  });
  const executors = buildStepExecutors(context());
  expect((await executors.brainstorm.execute(step('unknown-caller-type'), {})).result.status).toBe('success');
  expect((await executors.self.execute(step('self'), {})).result.status).toBe('success');
  expect(effects.brainstorm).toHaveBeenCalledOnce();
  expect(effects.delegate).toHaveBeenCalledOnce();
  expect(observed).toEqual([1, 1]);
  expect(await leases.active(1)).toEqual([]);
});

it('accepts all enabled step keys and rejects an unknown key', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const keys = Object.keys(buildStepExecutors(context()));
  expect(keys).toEqual(['self', 'forge', 'teamforge', 'brainstorm', 'tribunal', 'campfire', 'delegate', 'pipeline', 'review', 'agent', 'team-agent']);
  for (const key of keys) {
    expect(() => assertProcessPlanStepAvailable(key), key).not.toThrow();
  }
  expect(() => assertProcessPlanStepAvailable('unknown-step')).toThrow('unavailable');
});

it('rejects a catalog collision across owners', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const entry = processSurfaceCatalog('cesar').find(value => value.kind === 'plan-step' && value.publicId === 'self')!;
  expect(entry).toBeDefined();
  vi.spyOn(SurfaceGeneration.prototype, 'catalog').mockReturnValue([
    entry, { ...entry, owner: { ...entry.owner, id: 'different.owner' } },
  ]);
  expect(() => assertProcessPlanStepAvailable('self')).toThrow('ambiguous owners');
});

it('accepts same-owner duplicate declarations and alias-only lookup', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const entry = processSurfaceCatalog('cesar').find(value => value.kind === 'plan-step' && value.publicId === 'self')!;
  expect(entry).toBeDefined();
  const aliasEntry = { ...entry, publicId: 'renamed-self', aliases: ['self'] };
  vi.spyOn(SurfaceGeneration.prototype, 'catalog').mockReturnValue([aliasEntry, aliasEntry]);
  expect(() => assertProcessPlanStepAvailable('self')).not.toThrow();
});

it('rejects an alias collision across owners', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const entry = processSurfaceCatalog('cesar').find(value => value.kind === 'plan-step' && value.publicId === 'self')!;
  expect(entry).toBeDefined();
  vi.spyOn(SurfaceGeneration.prototype, 'catalog').mockReturnValue([
    entry, { ...entry, publicId: 'other-step', aliases: ['self'], owner: { ...entry.owner, id: 'different.owner' } },
  ]);
  expect(() => assertProcessPlanStepAvailable('self')).toThrow('ambiguous owners');
});

it.each(['brainstorm', 'forge', 'tribunal'])('refuses a disabled nested %s phase', async phase => {
  await install('agon.' + phase);
  await initializeProcessSurfaceAuthority(root);
  const result = await buildStepExecutors(context()).pipeline.execute(step('pipeline'), {});
  expect(result.result).toMatchObject({ status: 'failure', error: expect.stringContaining('unavailable') });
  if (phase === 'brainstorm') expect(effects.brainstorm).not.toHaveBeenCalled();
  else expect(effects.brainstorm).toHaveBeenCalledOnce();
  expect(effects.other).toHaveBeenCalledTimes(phase === 'tribunal' ? 1 : 0);
});

it.each(['brainstorm', 'forge', 'tribunal'])('refuses continuation after authority changes during %s', async phase => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const revoke = async () => {
    await install('agon.plan');
    return { winner: 'fixture', summary: 'review', response: 'answer' };
  };
  if (phase === 'brainstorm') effects.brainstorm.mockImplementationOnce(revoke);
  else if (phase === 'forge') effects.other.mockImplementationOnce(revoke);
  else effects.other.mockResolvedValueOnce({ winner: 'fixture', patches: { fixture: join(root, 'empty.patch') } }).mockImplementationOnce(revoke);
  const dispatch = vi.fn();
  const result = await buildStepExecutors(context(), dispatch).pipeline.execute(step('pipeline'), {});
  expect(result.result).toMatchObject({ status: 'failure', error: expect.stringContaining('restart') });
  expect(effects.other).toHaveBeenCalledTimes(phase === 'brainstorm' ? 0 : phase === 'forge' ? 1 : 2);
  expect(result.contextExport).toBeUndefined();
  const events = dispatch.mock.calls.map(([event]) => event);
  expect(events).not.toContainEqual(expect.objectContaining({ type: 'workflow-phase-completed', phaseId: phase }));
  const terminal = events.filter(event => event.type === 'workflow-run-completed');
  expect(terminal).toHaveLength(1);
  expect(terminal[0]).toMatchObject({ status: 'failed' });
  expect(events).not.toContainEqual(expect.objectContaining({ type: 'workflow-run-conformance-failed' }));
  const next = phase === 'brainstorm' ? 'forge' : phase === 'forge' ? 'tribunal' : null;
  if (next) expect(events).not.toContainEqual(expect.objectContaining({ type: 'workflow-phase-started', phaseId: next }));
});

it('preserves the enabled three-phase workflow', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const result = await buildStepExecutors(context()).pipeline.execute(step('pipeline'), {});
  expect(result.result.status).toBe('success');
  expect(result.contextExport).toContain('Tribunal: review');
  expect(effects.brainstorm).toHaveBeenCalledOnce();
  expect(effects.other).toHaveBeenCalledTimes(2);
});

it('does not start a cancelled step', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const controller = new AbortController();
  controller.abort(new Error('cancel fixture'));
  await expect(buildStepExecutors(context()).brainstorm.execute(step('brainstorm'), {}, controller.signal)).rejects.toThrow('cancel fixture');
  expect(effects.brainstorm).not.toHaveBeenCalled();
});

it.each(['brainstorm', 'forge', 'tribunal'])('stops after cancellation during %s', async phase => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const controller = new AbortController();
  const cancel = async () => {
    controller.abort(new Error('cancel fixture'));
    return { winner: 'fixture', summary: 'review', response: 'answer' };
  };
  if (phase === 'brainstorm') effects.brainstorm.mockImplementationOnce(cancel);
  else if (phase === 'forge') effects.other.mockImplementationOnce(cancel);
  else effects.other.mockResolvedValueOnce({ winner: 'fixture', patches: { fixture: join(root, 'empty.patch') } }).mockImplementationOnce(cancel);
  const dispatch = vi.fn();
  const result = await buildStepExecutors(context(), dispatch).pipeline.execute(step('pipeline'), {}, controller.signal);
  expect(result.result).toMatchObject({ status: 'failure', error: 'cancel fixture' });
  expect(effects.other).toHaveBeenCalledTimes(phase === 'brainstorm' ? 0 : phase === 'forge' ? 1 : 2);
  expect(result.contextExport).toBeUndefined();
  const events = dispatch.mock.calls.map(([event]) => event);
  expect(events).not.toContainEqual(expect.objectContaining({ type: 'workflow-phase-completed', phaseId: phase }));
  const terminal = events.filter(event => event.type === 'workflow-run-completed');
  expect(terminal).toHaveLength(1);
  expect(terminal[0]).toMatchObject({ status: 'cancelled' });
  expect(events).not.toContainEqual(expect.objectContaining({ type: 'workflow-run-conformance-failed' }));
  const next = phase === 'brainstorm' ? 'forge' : phase === 'forge' ? 'tribunal' : null;
  if (next) expect(events).not.toContainEqual(expect.objectContaining({ type: 'workflow-phase-started', phaseId: next }));
});

it('refuses a nested continuation after host replacement', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  effects.brainstorm.mockImplementationOnce(async () => {
    await disposeProcessSurfaceAuthority();
    await initializeProcessSurfaceAuthority(root);
    return { winner: 'fixture', response: 'stale answer' };
  });
  const result = await buildStepExecutors(context()).pipeline.execute(step('pipeline'), {});
  expect(result.result).toMatchObject({ status: 'failure', error: expect.stringContaining('disposed or replaced') });
  expect(effects.other).not.toHaveBeenCalled();
});

it.each(['brainstorm', 'forge', 'tribunal'])('honors cancellation from the %s start event', async phase => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const controller = new AbortController();
  const intervals = vi.spyOn(globalThis, 'setInterval');
  const clear = vi.spyOn(globalThis, 'clearInterval');
  const dispatch = vi.fn(event => {
    if (event.type === 'workflow-phase-started' && event.phaseId === phase) controller.abort(new Error('event cancellation'));
  });
  const ctx = context();
  ctx.activeEngines = () => ['fixture'];
  const result = await buildStepExecutors(ctx, dispatch).pipeline.execute(step('pipeline'), {}, controller.signal);
  expect(result.result).toMatchObject({ status: 'failure', error: 'event cancellation' });
  expect(effects.brainstorm).toHaveBeenCalledTimes(phase === 'brainstorm' ? 0 : 1);
  expect(effects.other).toHaveBeenCalledTimes(phase === 'tribunal' ? 1 : 0);
  for (const interval of intervals.mock.results) expect(clear).toHaveBeenCalledWith(interval.value);
  const terminal = dispatch.mock.calls.map(([event]) => event).filter(event => event.type === 'workflow-run-completed');
  expect(terminal).toHaveLength(1);
  expect(terminal[0]).toMatchObject({ status: 'cancelled' });
});

it.each(['brainstorm', 'tribunal', 'campfire', 'delegate', 'self', 'forge', 'teamforge'])('blocks a late provider dispatch inside %s', async type => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const dispatch = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false }));
  const ctx = context();
  ctx.adapter = { dispatch } as EngineAdapter;
  const run = async (...args: any[]) => {
    const adapter = type === 'forge' || type === 'teamforge' ? args[2] : args[0].adapter;
    await install('agon.plan');
    await adapter.dispatch({ signal: args[0].signal } as DispatchOptions);
    return { winner: 'fixture', response: 'answer', summary: 'review', rounds: [] };
  };
  if (type === 'brainstorm') effects.brainstorm.mockImplementationOnce(run);
  else if (type === 'delegate' || type === 'self') effects.delegate.mockImplementationOnce(run);
  else effects.other.mockImplementationOnce(run);
  const result = await buildStepExecutors(ctx)[type].execute(step(type), {});
  expect(dispatch).not.toHaveBeenCalled();
  expect(result.result).toMatchObject({ status: 'failure', error: expect.stringContaining('restart') });
  expect(ctx.adapter.dispatch).toBe(dispatch);
});

it.each(['dispatch', 'dispatchAgent', 'dispatchStream', 'dispatchAgentStream', 'isAvailable', 'getVersion'] as const)('preserves and guards adapter %s', async method => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const calls: { receiver: unknown; options: unknown }[] = [];
  const value = { exitCode: 0, stdout: 'fixture', stderr: '', durationMs: 1, timedOut: false, diff: '', diffLines: 0, filesChanged: 0 };
  const call = async function(this: unknown, options: unknown) { calls.push({ receiver: this, options }); return value; };
  const stream = async function*(this: unknown, options: unknown) { calls.push({ receiver: this, options }); yield 'chunk'; return value; };
  const adapter: EngineAdapter = { dispatch: call, dispatchAgent: call, dispatchStream: stream, dispatchAgentStream: stream,
    isAvailable: async function(options) { calls.push({ receiver: this, options }); return true; },
    getVersion: async function(options) { calls.push({ receiver: this, options }); return 'fixture-version'; } };
  const guarded = guardProcessEngineAdapter(adapter, () => assertProcessPlanStepAvailable('brainstorm'));
  const options = {} as DispatchOptions & EngineDefinition;
  const streaming = method === 'dispatchStream' || method === 'dispatchAgentStream';
  if (streaming) {
    const iterator = guarded[method]!(options);
    expect(await iterator.next()).toEqual({ done: false, value: 'chunk' });
    expect(await iterator.next()).toEqual({ done: true, value });
  } else {
    expect(await guarded[method]!(options)).toBe(method === 'isAvailable' ? true : method === 'getVersion' ? 'fixture-version' : value);
  }
  expect(calls).toEqual([{ receiver: adapter, options }]);
  const deferred = streaming ? guarded[method]!(options) : undefined;
  await install('agon.plan');
  if (deferred) await expect(deferred.next()).rejects.toThrow('restart');
  else await expect(guarded[method]!(options)).rejects.toThrow('restart');
  expect(calls).toHaveLength(1);
});

it('retains absent optional adapter methods and the bootstrap adapter identity', async () => {
  const adapter = { dispatch: vi.fn(), isAvailable: vi.fn(), getVersion: vi.fn() };
  expect(guardProcessEngineAdapter(adapter, () => {})).toBe(adapter);
  await install();
  await initializeProcessSurfaceAuthority(root);
  const guarded = guardProcessEngineAdapter(adapter, () => {});
  for (const key of ['dispatchAgent', 'dispatchStream', 'dispatchAgentStream']) expect(guarded).not.toHaveProperty(key);
});

it('cancels an outstanding cooperative backend after generation revocation', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let observedSignal: AbortSignal | undefined;
  effects.brainstorm.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
    observedSignal = signal;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    entered();
  }));
  const parent = new AbortController();
  const pending = buildStepExecutors(context()).brainstorm.execute(step('brainstorm'), {}, parent.signal);
  await started;
  await install('agon.plan');
  const result = await pending;
  expect(observedSignal?.aborted).toBe(true);
  expect(parent.signal.aborted).toBe(false);
  expect(result.result).toMatchObject({ status: 'failure', error: expect.stringContaining('restart') });
});

it.each(['agent', 'team-agent'])('revokes the retained %s callback and cleans up its monitor', async type => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let observedSignal: AbortSignal | undefined;
  let refusal: (() => string | undefined) | undefined;
  const parent = new AbortController();
  const intervals = vi.spyOn(globalThis, 'setInterval');
  const clear = vi.spyOn(globalThis, 'clearInterval');
  const add = vi.spyOn(parent.signal, 'addEventListener');
  const remove = vi.spyOn(parent.signal, 'removeEventListener');
  effects.other.mockImplementationOnce((_task, _dispatch, _ctx, options) => new Promise((_resolve, reject) => {
    observedSignal = options.parentSignal;
    refusal = options.executionRefusal;
    observedSignal!.addEventListener('abort', () => reject(observedSignal!.reason), { once: true });
    entered();
  }));
  const pending = buildStepExecutors(context())[type].execute(step(type), {}, parent.signal);
  await started;
  expect(refusal).toEqual(expect.any(Function));
  expect(refusal!()).toBeUndefined();
  await install('agon.agent');
  const result = await pending;
  expect(observedSignal?.aborted).toBe(true);
  expect(parent.signal.aborted).toBe(false);
  expect(refusal!()).toMatch(/restart|unavailable/);
  expect(result.result).toMatchObject({ status: 'failure', error: expect.stringMatching(/restart|unavailable/) });
  expect(result).not.toHaveProperty('contextExport');
  expect(intervals).toHaveBeenCalledOnce();
  expect(clear).toHaveBeenCalledWith(intervals.mock.results[0].value);
  expect(add).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
});

it.each([false, true])('rejects a captured adapter after disposal (restart=%s)', async restart => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const adapter = { dispatch: vi.fn(), isAvailable: vi.fn(), getVersion: vi.fn() };
  const guarded = guardProcessEngineAdapter(adapter, () => {});
  await disposeProcessSurfaceAuthority();
  if (restart) await initializeProcessSurfaceAuthority(root);
  await expect(guarded.dispatch({} as DispatchOptions)).rejects.toThrow('disposed or replaced');
  expect(adapter.dispatch).not.toHaveBeenCalled();
});

it.each(['return', 'throw'] as const)('preserves stream cleanup on consumer %s', async exit => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const cleanup = vi.fn();
  const value = { exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false };
  const adapter: EngineAdapter = { dispatch: vi.fn(), isAvailable: vi.fn(), getVersion: vi.fn(),
    dispatchStream: async function*() { try { yield 'chunk'; return value; } finally { cleanup(); } } };
  const stream = guardProcessEngineAdapter(adapter, () => {}).dispatchStream!({} as DispatchOptions);
  expect(await stream.next()).toEqual({ done: false, value: 'chunk' });
  if (exit === 'return') expect(await stream.return(value)).toEqual({ done: true, value });
  else await expect(stream.throw(new Error('consumer stopped'))).rejects.toThrow('consumer stopped');
  expect(cleanup).toHaveBeenCalledOnce();
});

it.each(['success', 'rejection', 'parent cancellation'])('removes monitor resources after %s', async outcome => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const parent = new AbortController();
  const intervals = vi.spyOn(globalThis, 'setInterval');
  const clear = vi.spyOn(globalThis, 'clearInterval');
  const add = vi.spyOn(parent.signal, 'addEventListener');
  const remove = vi.spyOn(parent.signal, 'removeEventListener');
  const pending = withProcessSurfaceAuthority(parent.signal, () => {}, async signal => {
    if (outcome === 'rejection') throw new Error('backend rejected');
    if (outcome === 'parent cancellation') {
      parent.abort(new Error('parent cancelled'));
      signal!.throwIfAborted();
    }
    return 'done';
  });
  if (outcome === 'success') await expect(pending).resolves.toBe('done');
  else await expect(pending).rejects.toThrow(outcome === 'rejection' ? 'backend rejected' : 'parent cancelled');
  expect(intervals).toHaveBeenCalledOnce();
  expect(clear).toHaveBeenCalledWith(intervals.mock.results[0].value);
  expect(add).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
});

it.each([false, true])('preserves the invocation outcome when lease cleanup fails: %s', async failed => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const executionError = new Error('fixture execution failed');
  const cleanupError = new Error('fixture lease cleanup failed');
  const release = vi.spyOn(RuntimeDurableModHost.prototype, 'releaseGenerationLease').mockRejectedValueOnce(cleanupError);
  const pending = withProcessSurfaceAuthority(undefined, () => {}, async () => {
    if (failed) throw executionError;
    return 'effects completed';
  });
  if (failed) await expect(pending).rejects.toMatchObject({ errors: [executionError, cleanupError] });
  else await expect(pending).rejects.toMatchObject({
    code: 'MOD_RESTART_REQUIRED', details: { outcome: 'invocation-completed', leaseId: expect.any(String) },
  });
  expect(release).toHaveBeenCalledOnce();
});

it.each([false, true])('does not repeat catalog effects after lease cleanup fails (backend failed=%s)', async failed => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const release = vi.spyOn(RuntimeDurableModHost.prototype, 'releaseGenerationLease')
    .mockRejectedValueOnce(new Error('fixture lease cleanup failed'));
  if (failed) effects.brainstorm.mockRejectedValueOnce(new Error('fixture backend failed'));
  await expect(buildStepExecutors(context()).brainstorm.execute(step('brainstorm'), {})).rejects.toMatchObject({
    code: 'MOD_RESTART_REQUIRED', details: { outcome: 'invocation-completed', leaseId: expect.any(String) },
  });
  expect(effects.brainstorm).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it.each(['acquisition', 'release'])('recovers a failed lease %s while the process stays alive', async phase => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const failure = new Error(`fixture ${phase} durability failed`);
  const acquire = RuntimeDurableModHost.prototype.leaseGeneration;
  let broken = phase === 'acquisition';
  let runtimeHost: RuntimeDurableModHost | undefined;
  vi.spyOn(RuntimeDurableModHost.prototype, 'leaseGeneration').mockImplementation(function (...args) {
    runtimeHost = this;
    const io = this.hostIo;
    const leases = this.paths.leases;
    const sync = io.syncDirectory;
    const rename = io.rename;
    vi.spyOn(io, 'syncDirectory').mockImplementation(async path => {
      if (broken && phase === 'acquisition' && path === leases) { broken = false; throw failure; }
      await sync(path);
    });
    vi.spyOn(io, 'rename').mockImplementation(async (from, to) => {
      if (broken && phase === 'release' && to.startsWith(leases + '/')) { broken = false; throw failure; }
      await rename(from, to);
    });
    return acquire.apply(this, args);
  });
  const run = vi.fn(async () => { broken = true; return 'effects completed'; });
  const pending = withProcessSurfaceAuthority(undefined, () => {}, run);
  if (phase === 'acquisition') await expect(pending).rejects.toBe(failure);
  else await expect(pending).rejects.toMatchObject({ code: 'MOD_RESTART_REQUIRED' });
  expect(run).toHaveBeenCalledTimes(phase === 'acquisition' ? 0 : 1);
  const paths = await readdir(runtimeHost!.paths.leases);
  expect(paths).toHaveLength(1);
  const path = join(runtimeHost!.paths.leases, paths[0]);
  expect(JSON.parse(await readFile(path, 'utf8')).releasedAt).toBeNull();
  await vi.waitFor(async () => {
    expect(JSON.parse(await readFile(path, 'utf8')).releasedAt).not.toBeNull();
  }, { timeout: 4_000, interval: 50 });
  expect(run).toHaveBeenCalledTimes(phase === 'acquisition' ? 0 : 1);
});

it('preserves a structured cancellation result after backend cleanup', async () => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const parent = new AbortController();
  const reason = new Error('fixture cancelled');
  let cleaned = false;
  const result = { status: 'failure', error: reason.message };
  const pending = withProcessSurfaceAuthority(parent.signal, () => {}, async signal => {
    parent.abort(reason);
    expect(signal?.aborted).toBe(true);
    cleaned = true;
    return result;
  });
  await expect(pending).resolves.toBe(result);
  expect(cleaned).toBe(true);
  const leases = await readdir(host.paths.leases);
  expect(leases.length).toBe(1);
  expect(JSON.parse(await readFile(join(host.paths.leases, leases[0]), 'utf8')).releasedAt).not.toBeNull();
});

it.each(['success', 'rejection', 'parent cancellation'])('retains a durable generation lease until invocation cleanup: %s', async outcome => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const leases = new GenerationLeaseStore({
    directory: host.paths.leases,
    writerLockPath: host.paths.writerLock,
    processIdentity: 'observer',
    validateGeneration: generation => host.validateGeneration(generation),
  });
  const parent = new AbortController();
  const observed: number[] = [];
  const pending = withProcessSurfaceAuthority(parent.signal, () => {}, async signal => {
    observed.push((await leases.active(1)).length);
    try {
      if (outcome === 'rejection') throw new Error('backend rejected');
      if (outcome === 'parent cancellation') {
        parent.abort(new Error('parent cancelled'));
        signal!.throwIfAborted();
      }
      return 'done';
    } finally {
      observed.push((await leases.active(1)).length);
    }
  });
  if (outcome === 'success') await expect(pending).resolves.toBe('done');
  else await expect(pending).rejects.toThrow(outcome === 'rejection' ? 'backend rejected' : 'parent cancelled');
  expect(observed).toEqual([1, 1]);
  expect(await leases.active(1)).toEqual([]);
});

it.each(['brainstorm', 'forge', 'tribunal'])('blocks late provider dispatch inside nested %s', async phase => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const ctx = context();
  const dispatch = vi.fn();
  ctx.adapter = { dispatch } as EngineAdapter;
  const run = async (...args: any[]) => {
    const adapter = phase === 'forge' ? args[2] : args[0].adapter;
    await install('agon.plan');
    await adapter.dispatch({ signal: args[0].signal } as DispatchOptions);
    return { winner: 'fixture', response: 'answer', summary: 'review' };
  };
  if (phase === 'brainstorm') effects.brainstorm.mockImplementationOnce(run);
  else if (phase === 'forge') effects.other.mockImplementationOnce(run);
  else effects.other.mockResolvedValueOnce({ winner: 'fixture', patches: { fixture: join(root, 'empty.patch') } }).mockImplementationOnce(run);
  const result = await buildStepExecutors(ctx).pipeline.execute(step('pipeline'), {});
  expect(dispatch).not.toHaveBeenCalled();
  expect(result.result).toMatchObject({ status: 'failure', error: expect.stringContaining('restart') });
});

it.each(['brainstorm', 'tribunal', 'campfire', 'delegate'].flatMap(type =>
  ['generation', 'replacement', 'cancellation'].map(fault => ({ type, fault }))))('does not publish stale panel output: $type / $fault', async ({ type, fault }) => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  // Keep the monitor pending so only the post-return check can refuse output.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const stats = tracker.getStats();
  vi.spyOn(tracker, 'getStats').mockReturnValueOnce({ ...stats, totalTokens: 10, meteredCostUsd: 1 })
    .mockReturnValue({ ...stats, totalTokens: 17, meteredCostUsd: 1.25 });
  const controller = new AbortController();
  const run = async () => {
    if (fault === 'generation') await install('agon.plan');
    else if (fault === 'replacement') { await disposeProcessSurfaceAuthority(); await initializeProcessSurfaceAuthority(root); }
    else controller.abort(new Error('cancelled fixture'));
    return { winner: 'fixture', response: 'stale output', summary: 'stale output', rounds: [{ engineId: 'fixture', content: 'stale output' }] };
  };
  if (type === 'brainstorm') effects.brainstorm.mockImplementationOnce(run);
  else if (type === 'delegate') effects.delegate.mockImplementationOnce(run);
  else effects.other.mockImplementationOnce(run);
  const output = await buildStepExecutors(context())[type].execute(step(type), {}, controller.signal);
  expect(output.result).toMatchObject({ status: 'failure', output: '', actualTokens: 7, actualCostUsd: 0.25 });
  expect(output.result.error).toMatch(fault === 'generation' ? /restart/ : fault === 'replacement' ? /disposed or replaced/ : /cancelled fixture/);
  expect(output).not.toHaveProperty('contextExport');
});

it.each(['brainstorm', 'tribunal', 'campfire', 'delegate'])('preserves healthy %s output formatting', async type => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  const text = 'x'.repeat(650);
  const value = { winner: 'fixture', response: text, summary: text, rounds: [{ engineId: 'speaker', content: text }] };
  if (type === 'brainstorm') effects.brainstorm.mockResolvedValueOnce(value);
  else if (type === 'delegate') effects.delegate.mockResolvedValueOnce(value);
  else effects.other.mockResolvedValueOnce(value);
  const output = await buildStepExecutors(context())[type].execute(step(type), {});
  expect(output.result.status).toBe('success');
  expect(output.result.output).toBe(type === 'brainstorm' ? `Winner: fixture\n${text}` : type === 'campfire' ? `speaker: ${text.slice(0, 200)}` : text);
  expect(output.contextExport).toBe(type === 'delegate' ? text.slice(0, 500) : type === 'campfire' ? `speaker: ${text.slice(0, 200)}` : text);
});

it.each(['forge', 'teamforge'].flatMap(type =>
  ['generation', 'replacement', 'cancellation'].flatMap(fault =>
    ['winner', 'already-satisfied'].map(result => ({ type, fault, result })))))('refuses stale Forge results before patch access: $type / $fault / $result', async ({ type, fault, result }) => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const stats = tracker.getStats();
  vi.spyOn(tracker, 'getStats').mockReturnValueOnce({ ...stats, totalTokens: 10, meteredCostUsd: 1 })
    .mockReturnValue({ ...stats, totalTokens: 17, meteredCostUsd: 1.25 });
  const controller = new AbortController();
  const patchAccess = vi.fn(() => ({}));
  effects.other.mockImplementationOnce(async () => {
    if (fault === 'generation') await install('agon.plan');
    else if (fault === 'replacement') { await disposeProcessSurfaceAuthority(); await initializeProcessSurfaceAuthority(root); }
    else controller.abort(new Error('cancelled fixture'));
    return { winner: result === 'winner' ? 'fixture' : null,
      alreadySatisfied: result === 'already-satisfied', results: {}, get patches() { return patchAccess(); } };
  });
  const output = await buildStepExecutors(context())[type].execute(step(type), {}, controller.signal);
  expect(patchAccess).not.toHaveBeenCalled();
  expect(output.result).toMatchObject({ status: 'failure', output: '', actualTokens: 7, actualCostUsd: 0.25 });
  expect(output.result.error).toMatch(fault === 'generation' ? /restart/ : fault === 'replacement' ? /disposed or replaced/ : /cancelled fixture/);
  expect(output).not.toHaveProperty('contextExport');
});

it.each(['forge', 'teamforge'].flatMap(type =>
  ['healthy', 'generation', 'cancellation'].map(fault => ({ type, fault }))))('applies a real patch only with current authority: $type / $fault', async ({ type, fault }) => {
  const workspace = await mkdtemp(join(root, 'patch-workspace-'));
  execFileSync('git', ['init', '-q', workspace]);
  await writeFile(join(workspace, 'result.txt'), 'before\n');
  const patch = join(root, 'winner.patch');
  await writeFile(patch, 'diff --git a/result.txt b/result.txt\n--- a/result.txt\n+++ b/result.txt\n@@ -1 +1 @@\n-before\n+after\n');
  setSessionRoot(workspace);
  await install();
  await initializeProcessSurfaceAuthority(root);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const controller = new AbortController();
  effects.other.mockImplementationOnce(async () => {
    if (fault === 'generation') await install('agon.plan');
    if (fault === 'cancellation') controller.abort(new Error('cancelled fixture'));
    return { winner: 'fixture', patches: { fixture: patch } };
  });
  const output = await buildStepExecutors(context())[type].execute(step(type), {}, controller.signal);
  expect(output.result.status).toBe(fault === 'healthy' ? 'success' : 'failure');
  expect(await readFile(join(workspace, 'result.txt'), 'utf8')).toBe(fault === 'healthy' ? 'after\n' : 'before\n');
});

it.each(['self', 'review', 'agent', 'team-agent'].flatMap(type =>
  ['healthy', 'generation', 'replacement', 'cancellation'].map(fault => ({ type, fault }))))('publishes step output only with current authority: $type / $fault', async ({ type, fault }) => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const stats = tracker.getStats();
  vi.spyOn(tracker, 'getStats').mockReturnValueOnce({ ...stats, totalTokens: 10, meteredCostUsd: 1 })
    .mockReturnValue({ ...stats, totalTokens: 17, meteredCostUsd: 1.25 });
  const controller = new AbortController();
  const run = vi.fn(async () => {
    if (fault === 'generation') await install('agon.plan');
    else if (fault === 'replacement') { await disposeProcessSurfaceAuthority(); await initializeProcessSurfaceAuthority(root); }
    else if (fault === 'cancellation') controller.abort(new Error('cancelled fixture'));
    return { response: 'fixture output', blocking: false, parseFailed: false,
      ...(['agent', 'team-agent'].includes(type) ? { status: 'completed' } : {}) };
  });
  if (type === 'self') effects.delegate.mockImplementationOnce(run);
  else effects.other.mockImplementationOnce(run);
  const verificationMarker = join(root, 'verified');
  const selectedStep = { ...step(type), ...(type === 'self' ? { verifyCmd: `touch '${verificationMarker}'` } : {}) };
  const output = await buildStepExecutors(context())[type].execute(selectedStep, {}, controller.signal);
  expect(run).toHaveBeenCalledOnce();
  if (type === 'self') expect(existsSync(verificationMarker)).toBe(fault === 'healthy');
  expect(output.result).toMatchObject({ status: fault === 'healthy' ? 'success' : 'failure', actualTokens: 7, actualCostUsd: 0.25 });
  if (fault === 'healthy') expect(output).toHaveProperty('contextExport');
  else {
    expect(output).not.toHaveProperty('contextExport');
    expect(output.result.error).toMatch(fault === 'generation' ? /restart/ : fault === 'replacement' ? /disposed or replaced/ : /cancelled fixture/);
  }
});

it.each(['generation', 'replacement', 'cancellation'])('rejects self completion after authority changes during verification: %s', async fault => {
  await install();
  await initializeProcessSurfaceAuthority(root);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const stats = tracker.getStats();
  vi.spyOn(tracker, 'getStats').mockReturnValueOnce({ ...stats, totalTokens: 10, meteredCostUsd: 1 })
    .mockReturnValue({ ...stats, totalTokens: 17, meteredCostUsd: 1.25 });
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const finish = new Promise<void>(resolve => { release = resolve; });
  effects.verify.mockImplementationOnce(async () => {
    entered();
    await finish;
    return { exitCode: 0, timedOut: false, stdout: 'verified', stderr: '' };
  });
  const controller = new AbortController();
  const pending = buildStepExecutors(context()).self.execute({ ...step('self'), verifyCmd: 'fixture command' }, {}, controller.signal);
  await started;
  try {
    if (fault === 'generation') await install('agon.plan');
    else if (fault === 'replacement') { await disposeProcessSurfaceAuthority(); await initializeProcessSurfaceAuthority(root); }
    else controller.abort(new Error('cancelled fixture'));
  } finally { release(); }
  const output = await pending;
  expect(effects.verify).toHaveBeenCalledOnce();
  expect(output.result).toMatchObject({ status: 'failure', actualTokens: 7, actualCostUsd: 0.25 });
  expect(output).not.toHaveProperty('contextExport');
  expect(output.result.error).toMatch(fault === 'generation' ? /restart/ : fault === 'replacement' ? /disposed or replaced/ : /cancelled fixture/);
});
