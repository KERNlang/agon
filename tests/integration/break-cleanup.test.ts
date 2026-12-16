import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { detectSandbox, runSandboxed } from '../../packages/support-worktree/src/index.js';
import { BUG_LINE, undoRule } from '../fixtures/break-undo/rules.js';
import { contextFor, createBreakFixture, processesMentioning, repositoryState, runFixture, scriptEngines } from '../helpers/break-fixture.js';
import type { BreakFixture } from '../helpers/break-fixture.js';

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
}

const STUBBORN_SCRIPT = `
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
const [marker, ending] = process.argv.slice(2);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => {});
const code = \`
  process.on('SIGTERM', () => {});
  const { spawn } = require('node:child_process');
  const git = spawn('git', ['hash-object', '--stdin', '--path', process.argv[1]], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  git.on('spawn', () => require('node:fs').writeFileSync('git-started', ''));
  setInterval(() => {}, 1000);
\`;
spawn(process.execPath, ['-e', code, marker], { detached: true, stdio: 'ignore' }).unref();
setInterval(() => { if (ending === 'end' && existsSync('git-started')) process.exit(0); }, 10);
`;

describe('what an agon break run leaves behind', () => {
  let fixture: BreakFixture;
  beforeEach(() => {
    fixture = createBreakFixture();
    fixture.useEditor('bug');
    writeFileSync(join(fixture.repo, 'staged.txt'), 'staged');
    fixture.git('add', 'staged.txt');
    writeFileSync(join(fixture.repo, 'untracked.txt'), 'untracked');
  });
  afterEach(() => fixture.cleanup());

  it('AC-4 process or worktree left behind, or a run that exceeds its time limit', async () => {
    const before = repositoryState(fixture);
    const expectNothingLeft = async () => {
      await expect.poll(() => processesMentioning(fixture.root), { timeout: 5000 }).toEqual([]);
      expect(readdirSync(fixture.tmp)).toEqual([]);
      expect(repositoryState(fixture)).toEqual(before);
    };
    const stubborn = undoRule(BUG_LINE, {
      steps: [{ name: 'hang', run: "process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); while (true) {}" }],
    });
    const runFolder = () => readdirSync(fixture.tmp).find((name) => name.startsWith('agon-break-'));

    const finished = await runFixture(fixture, scriptEngines({ maker: { rules: [undoRule(BUG_LINE)] }, judge: {} }));
    expect(finished.exitCode).toBe(10);
    await expectNothingLeft();

    const timedOut = await runFixture(fixture, scriptEngines({ maker: { rules: [stubborn] } }), { processSeconds: 2 });
    expect(timedOut).toMatchObject({ exitCode: 3, rules: [{ outcome: 'SKIPPED', reason: expect.stringContaining('out of time') }] });
    await expectNothingLeft();

    const interruptWhen = async (condition: () => boolean) => {
      const abort = new AbortController();
      const running = runFixture(fixture, scriptEngines({ maker: { rules: [stubborn] } }), {}, { context: contextFor(fixture.repo, abort.signal) });
      await until(condition);
      abort.abort();
      const abortedAt = Date.now();
      expect(await running).toMatchObject({ exitCode: 130, status: 'cancelled' });
      expect(Date.now() - abortedAt).toBeLessThan(10_000);
      await expectNothingLeft();
    };
    const limit = 0.75;
    const started = Date.now();
    const overdue = await runFixture(fixture, scriptEngines({ maker: { rules: [undoRule(BUG_LINE)] }, judge: { deafAsJudge: true } }), { minutes: limit });
    expect(Date.now() - started).toBeLessThan(limit * 60_000);
    expect(overdue).toMatchObject({ exitCode: 3, rules: [{ outcome: 'UNPROVEN', reason: expect.stringContaining('no judge gave a usable answer') }] });
    await expectNothingLeft();

    await interruptWhen(() => processesMentioning(fixture.tmp).some((line) => line.includes('"runs":200')));
    await interruptWhen(() => runFolder() !== undefined);

    const script = join(fixture.root, 'stubborn.mjs');
    writeFileSync(script, STUBBORN_SCRIPT);
    const available = await detectSandbox();
    if (!available.ok) throw new Error(available.reason);
    expect(available.sandbox.gitProblem).toBeNull();
    for (const [ending, stopped] of [['end', null], ['timeout', 'timeout'], ['abort', 'aborted']] as const) {
      const box = join(fixture.root, `box-${ending}`);
      mkdirSync(box);
      const abort = new AbortController();
      const running = runSandboxed(available.sandbox, {
        script, boxDir: box, args: [fixture.root, ending], timeoutMs: ending === 'timeout' ? 3000 : 30_000, memoryMb: 1024, signal: abort.signal,
      });
      await until(() => existsSync(join(box, 'git-started')));
      if (ending === 'abort') abort.abort();
      expect((await running).stopped).toBe(stopped);
      await expect.poll(() => processesMentioning(fixture.root), { timeout: 5000 }).toEqual([]);
    }
    available.sandbox.close();
    await expectNothingLeft();
  }, 180_000);
});
