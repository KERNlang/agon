import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandResult, Json, ModServices, Registrar } from '@kernlang/agon-mod-api';
import { createMod, runReview } from './implementation.js';

let cwd = '';
const dispatch = vi.fn(async (engineId: string) => ({
  engineId, exitCode: 0, finishReason: 'stop', timedOut: false, stderr: '',
  stdout: '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```',
}));
const services = {
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  receipts: { record: vi.fn(async () => 'r') },
  engines: {
    listActive: async () => ['alpha'],
    describe: async (ids: readonly string[]) => ids.map(id => ({ id, binary: `${id}-cli`, backend: 'cli' })),
    dispatch,
  },
} as unknown as ModServices;
const context = (config: Record<string, Json> = {}) => ({ invocationId: 'i', cwd, platform: 'darwin-arm64' as const, signal: new AbortController().signal, config });

async function surfaces() {
  const found: Record<string, any> = {};
  const keep = (key: string) => (value: unknown) => { found[key] = value; return () => {}; };
  const ignore = () => () => {};
  const registrar = {
    command: (surface: string, value: unknown) => keep(surface)(value), intent: keep('intent'), planStep: keep('planStep'),
    tool: (surface: string, value: unknown) => keep(`${surface}Tool`)(value), resultType: ignore, config: ignore,
  } as unknown as Registrar;
  await (await createMod(services)).activate(registrar, services);
  return found;
}

async function runIntent(intent: any, text: string, config: Record<string, Json>) {
  const outcome = intent.run(intent.parse(text), context(config));
  if (!(Symbol.asyncIterator in outcome)) return { messages: [], result: await outcome as CommandResult };
  const events: any[] = [];
  for await (const event of outcome) events.push(event);
  return { messages: events.filter(event => event.type === 'progress').map(event => event.message), result: events.at(-1).result as CommandResult };
}

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'agon-review-refusals-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  git('init', '-b', 'main');
  writeFileSync(join(cwd, 'a.ts'), 'export const a = 1;\n');
  git('add', 'a.ts');
  git('-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-m', 'base');
  writeFileSync(join(cwd, 'a.ts'), 'export const a = 2;\n');
  writeFileSync(join(cwd, 'ref.md'), 'reference\n');
});
afterEach(() => { vi.clearAllMocks(); rmSync(cwd, { recursive: true, force: true }); });

describe('a refused review', () => {
  it.each<[string, Record<string, Json>]>([
    ['an invalid diff limit', { 'max-diff-chars': '0' }],
    ['a diff over the limit', { 'max-diff-chars': '10' }],
    ['a diff over the limit in a selected tree', { 'max-diff-chars': '10', worktree: ['.'] }],
    ['an unknown engine', { engine: 'missing' }],
    ['an invalid timeout', { timeout: '0' }],
  ])('claims it is sending the context files although %s stops it', async (_name, input) => {
    const notify = vi.fn();
    const refused = await runReview({ engine: 'alpha', context: ['ref.md'], ...input }, context(), services, { notify });
    expect(refused.exitCode).toBe(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(notify.mock.calls.flat().join('')).not.toContain('sending');
  });

  it('claims in the REPL that it is sending the context files, or recommends a flag that /review and plan steps do not have', async () => {
    const { intent, planStep, cli, mcpTool } = await surfaces();
    const config = { reviewMaxDiffChars: 10 };
    const repl = await runIntent(intent, '/review alpha --context ref.md', config);
    expect(repl.messages).toEqual([]);
    const refusals = [
      repl.result,
      (await runIntent(intent, '/review alpha', config)).result,
      (await runIntent(intent, '/review alpha --worktree .', config)).result,
      await planStep.run({ engine: 'alpha' }, context(config)) as CommandResult,
    ];
    for (const { stderr } of refusals) {
      expect(stderr).toContain('reviewMaxDiffChars in config');
      expect(stderr).not.toContain('--max-diff-chars');
    }
    expect((await cli.run({ engine: 'alpha' }, context(config)) as CommandResult).stderr).toContain('--max-diff-chars');
    await expect(mcpTool.run({ engine: 'alpha' }, context(config))).rejects.toThrow('with max-diff-chars ');
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('the context notice', () => {
  it('is lost or repeated when a split review sends the files in several batches', async () => {
    writeFileSync(join(cwd, 'b.ts'), `export const b = '${'x'.repeat(200)}';\n`);
    const notify = vi.fn();
    const done = await runReview({ engine: 'alpha', context: ['ref.md'], split: true, 'max-diff-chars': '400' }, context(), services, { notify });
    expect(done.exitCode, done.stderr).toBe(0);
    expect(dispatch.mock.calls.length).toBeGreaterThan(1);
    expect(notify.mock.calls.flat().join('').match(/sending 1 file/g)).toHaveLength(1);
  });

  it('claims a send although the review fails while it is being prepared', async () => {
    const notify = vi.fn();
    const broken = { ...services, runs: { start: async () => { throw new Error('disk full'); } } } as unknown as ModServices;
    await expect(runReview({ engine: 'alpha', context: ['ref.md'] }, context(), broken, { notify })).rejects.toThrow('disk full');
    expect(notify).not.toHaveBeenCalled();
  });

  it('leaves the review waiting forever, or lets it send the files, when the REPL stops reading at the notice', async () => {
    const { intent } = await surfaces();
    const finish = vi.fn(async () => {});
    const runs = { start: async () => ({ id: 'r', path: join(cwd, 'run'), startedAt: '' }), finish, writeArtifact: vi.fn(async () => '') };
    (services as any).runs = runs;
    try {
      const events = intent.run(intent.parse('/review alpha --context ref.md'), context());
      expect((await events.next()).value.type).toBe('progress');
      await events.return();
      await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1));
      expect(dispatch.mock.calls.every(call => (call as any[])[2].signal.aborted)).toBe(true);
    } finally { delete (services as any).runs; }
  });
});
