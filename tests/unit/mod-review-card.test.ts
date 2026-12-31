import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandResult, InvocationContext, Json, ModServices } from '@kernlang/agon-mod-api';
import { buildReviewPrompt } from '../../packages/support-verification/src/review-prompt.js';
import { renderCard, saveReport } from '../../packages/mod-review/src/card.js';
import { buildConsensus, type ConsensusFinding, type ConsensusReport } from '../../packages/mod-review/src/consensus.js';
import { runReview } from '../../packages/mod-review/src/implementation.js';
import { buildRepairPrompt, parseFindings } from '../../packages/mod-review/src/repair.js';
import type { ReportSeat, ReviewReport } from '../../packages/mod-review/src/report.js';

const TOKEN = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function repo(files: Record<string, string> = { 'src/a.ts': 'export const a = maybe!.value;\n' }): string {
  const cwd = mkdtempSync(join(tmpdir(), 'agon-review-card-'));
  roots.push(cwd);
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'user.email', 'test@example.invalid');
  git(cwd, 'config', 'user.name', 'Test');
  for (const path of Object.keys(files)) {
    mkdirSync(join(cwd, dirname(path)), { recursive: true });
    writeFileSync(join(cwd, path), 'export const base = 1;\n');
  }
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'base');
  for (const [path, content] of Object.entries(files)) writeFileSync(join(cwd, path), content);
  return cwd;
}

const block = (findings: unknown[]) =>
  `Review prose.\n<!--AGON_REVIEW_FINDINGS_v1-->\n\`\`\`json\n${JSON.stringify(findings)}\n\`\`\``;

const rawFinding = (extra: Record<string, unknown> = {}) => ({
  file: 'src/a.ts', lines: '1', severity: 'blocking', blocking: true, confidence: 0.95,
  title: 'Null dereference crashes handler',
  problem: 'Unsafe non-null assertion on maybe causes a runtime crash. Add a guard before reading value.',
  minimalFix: 'Check maybe before reading maybe.value.',
  ...extra,
});

interface HostOptions {
  withRuns?: boolean;
  dispatch?: (engineId: string, prompt: string) => Record<string, Json>;
  writeArtifact?: (run: { path: string }, name: string, content: string) => Promise<void> | void;
}

function host(options: HostOptions = {}) {
  let runCount = 0;
  const dispatch = vi.fn(async (engineId: string, prompt: string) => ({
    engineId, exitCode: 0, stdout: block([rawFinding()]), cleanedText: block([rawFinding()]),
    stderr: '', timedOut: false, finishReason: 'stop',
    ...(options.dispatch ? options.dispatch(engineId, prompt) : {}),
  }));
  const artifacts: Array<{ runPath: string; name: string; content: string }> = [];
  const writeArtifact = vi.fn(async (run: { path: string }, name: string, content: string) => {
    if (options.writeArtifact) await options.writeArtifact(run, name, content);
    artifacts.push({ runPath: run.path, name, content });
  });
  const warn = vi.fn();
  const runs = options.withRuns === false ? {} : {
    runs: {
      start: vi.fn(async () => {
        runCount += 1;
        return { id: `run-${runCount}`, path: `/runs/review-${runCount}`, mode: 'review', startedAt: '2026-01-01T00:00:00Z' };
      }),
      finish: vi.fn(async () => undefined),
      writeArtifact,
    },
  };
  const services = {
    logger: { debug: vi.fn(), info: vi.fn(), warn },
    receipts: { record: vi.fn(async () => 'receipt') },
    ...runs,
    engines: { listActive: vi.fn(async () => ['alpha', 'beta']), dispatch },
  } as unknown as ModServices;
  return { services, dispatch, writeArtifact, artifacts, warn };
}

const context = (cwd: string): InvocationContext => ({
  invocationId: 'i', cwd, platform: 'darwin-arm64', signal: new AbortController().signal, config: {},
});

const seat = (engineId: string, status: string, extra: Partial<ReportSeat> = {}): ReportSeat =>
  ({ engineId, status, ...extra });

const finding = (extra: Partial<ConsensusFinding> & { tree?: string; batch?: number } = {}) => ({
  key: 'src/a.ts#0#unsafe', engines: ['alpha'],
  perEngineSeverity: [{ engine: 'alpha', stance: 'important', detail: 'problem detail' }],
  maxConfidence: 0.75, pairVotes: 0, severity: 'important', reconciledSeverity: 'important',
  consensusLevel: 'agreed', conflictDetails: [], tier: 'needs-check', blocks: false,
  problem: 'First sentence of problem. Second sentence with more detail.',
  minimalFix: 'Apply the guard.', file: 'src/a.ts', lines: '10-12', ...extra,
});

function makeConsensus(findings: Array<ConsensusFinding & { tree?: string; batch?: number }>, panelSize = 2, okCount = 2): ConsensusReport {
  return {
    findings,
    verified: findings.filter((f) => f.tier === 'verified'),
    needsCheck: findings.filter((f) => f.tier === 'needs-check'),
    speculative: findings.filter((f) => f.tier === 'speculative'),
    nits: findings.filter((f) => f.tier === 'nit'),
    blockers: findings.filter((f) => f.blocks),
    engineFailures: [], panelSize, okCount,
    autoBlock: findings.some((f) => f.blocks), needsJudge: false, summary: 'summary',
  };
}

const tableRows = (html: string) =>
  [...(/<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? '').matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => m[1]!);

const rowCells = (rowHtml: string) =>
  [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, '').trim());

describe('mod-review HTML review card', () => {
  it('omitting card.html, cardPath, or the single AGON_CARD line after AGON_RUN across normal, text, verbose, split, multi-tree, and no-runs reviews', async () => {
    const cwd = repo();
    const hJson = host();
    const jsonOut = (await runReview({ engine: 'alpha' }, context(cwd), hJson.services)) as CommandResult;
    const parsedJson = JSON.parse(jsonOut.stdout!);
    expect(isAbsolute(parsedJson.cardPath)).toBe(true);
    expect(parsedJson.cardPath).toBe('/runs/review-1/card.html');
    expect(parsedJson.cardHint, 'agents get JSON by default, so the show-the-card instruction must be in it').toMatch(/html_render.*show the card.*ask the user for the decision/);
    expect(JSON.parse(hJson.artifacts.find((a) => a.name === 'report.json')!.content).cardPath).toBe('/runs/review-1/card.html');
    expect(hJson.artifacts.find((a) => a.name === 'card.html')?.content).toContain('<!DOCTYPE html>');

    for (const verbose of [false, true]) {
      const hText = host();
      const textOut = (await runReview({ engine: 'alpha', format: 'text', verbose }, context(cwd), hText.services)) as CommandResult;
      const lines = textOut.stdout!.trim().split('\n');
      expect(lines.filter((line) => line.startsWith('AGON_CARD:')), `verbose=${verbose}`).toEqual(['AGON_CARD: /runs/review-1/card.html']);
      expect(lines[lines.findIndex((line) => line.startsWith('AGON_RUN:')) + 1], `verbose=${verbose}`).toBe('AGON_CARD: /runs/review-1/card.html');
      expect(lines.at(-2), `verbose=${verbose}`).toBe(`AGON_NEXT: ${parsedJson.cardHint}`);
      expect(lines.at(-1), `verbose=${verbose}`).toMatch(/^AGON_SUMMARY: /);
    }

    const splitCwd = repo({
      'src/a.ts': `export const a = '${'a'.repeat(180)}';\n`,
      'src/b.ts': `export const b = '${'b'.repeat(180)}';\n`,
      'src/c.ts': `export const c = '${'c'.repeat(180)}';\n`,
    });
    const hSplit = host();
    const splitOut = (await runReview(
      { engine: 'alpha', split: true, 'max-diff-chars': '350', format: 'text' },
      context(splitCwd),
      hSplit.services,
    )) as CommandResult;
    const splitResult = splitOut.result as Record<string, any>;
    expect(splitResult.runDir).toBe('/runs/review-1');
    expect(splitResult.cardPath).toBe('/runs/review-1/card.html');
    expect(splitResult.consensus.findings.every((f: any) => typeof f.batch === 'number')).toBe(true);
    expect(splitOut.stdout!.split('\n').filter((line) => line.startsWith('AGON_CARD:'))).toEqual(['AGON_CARD: /runs/review-1/card.html']);

    const treeA = repo({ 'src/a.ts': 'export const a = 2;\n' });
    const treeB = repo({ 'src/b.ts': 'export const b = 2;\n' });
    const hTree = host();
    const treeOut = (await runReview({ engine: 'alpha', worktree: [treeA, treeB], format: 'json' }, context(treeA), hTree.services)) as CommandResult;
    const treeResult = JSON.parse(treeOut.stdout!);
    expect(treeResult.runDir).toBe('/runs/review-1');
    expect(treeResult.cardPath).toBe('/runs/review-1/card.html');
    expect(hTree.artifacts.some((a) => a.runPath === '/runs/review-1' && a.name === 'card.html')).toBe(true);

    const hNoRuns = host({ withRuns: false });
    const noRunsOut = (await runReview({ engine: 'alpha', format: 'text' }, context(cwd), hNoRuns.services)) as CommandResult;
    expect((noRunsOut.result as Record<string, unknown>).cardPath).toBeUndefined();
    expect(noRunsOut.stdout).not.toContain('AGON_CARD:');
    expect(noRunsOut.stdout).not.toContain('AGON_NEXT:');
  });

  it('misreporting a partial, conflicted, or incomplete review as passing in the verdict headline', () => {
    const blocker = finding({ severity: 'blocking', blocks: true, tier: 'verified' });
    const check = finding({ severity: 'important', blocks: false, tier: 'needs-check' });
    const cases: Array<[string, ReviewReport, string, string?]> = [
      ['all timed out, 0 findings', { target: 'u', reviews: [seat('a', 'timeout'), seat('b', 'timeout')], consensus: makeConsensus([], 2, 0) }, 'No verdict: no engine finished the review'],
      ['all timed out, partial ok:true', { target: 'u', reviews: [seat('a', 'timeout', { partial: true, ok: true }), seat('b', 'timeout', { partial: true, ok: true })], consensus: makeConsensus([], 2, 2) }, 'No verdict: no engine finished the review', 'partial findings used'],
      ['2 of 6 finished', { target: 'u', reviews: [seat('e1', 'ok'), seat('e2', 'ok'), seat('e3', 'timeout'), seat('e4', 'timeout'), seat('e5', 'error'), seat('e6', 'rate_limit')], consensus: makeConsensus([], 6, 2) }, 'Nothing blocks so far, but only 2 of 6 engines finished'],
      ['two clean trees that conflict', { target: 'trees', trees: [{ tree: '/t/a', status: 'ok' }, { tree: '/t/b', status: 'ok' }], conflicts: [{ trees: ['/t/a', '/t/b'], files: ['src/shared.ts'] }], reviews: [seat('a', 'ok', { tree: '/t/a' }), seat('a', 'ok', { tree: '/t/b' })], consensus: makeConsensus([], 2, 2) }, 'Nothing blocks, but 1 worktree pair conflicts', 'src/shared.ts'],
      ['batch 1 ok, batch 2 all partial', { target: 'split', split: { batches: 2, files: 2, note: 's', details: [{ batch: 1, status: 'ok' }, { batch: 2, status: 'ok' }] }, reviews: [seat('a', 'ok', { batch: 1 }), seat('a', 'timeout', { partial: true, batch: 2 })], consensus: makeConsensus([], 2, 2) }, 'No verdict: part of the change was not reviewed'],
      ['batch 1 blocker, batch 2 skipped', { target: 'split', split: { batches: 2, files: 2, incomplete: 1, note: 's', details: [{ batch: 1, status: 'ok' }, { batch: 2, status: 'skipped' }] }, reviews: [seat('a', 'ok', { batch: 1 })], consensus: makeConsensus([{ ...blocker, batch: 1 }], 1, 1) }, 'Fix 1 thing before shipping', '1 of 2 batches not reviewed'],
      ['1 of 2 batches failed, 0 blockers', { target: 'split', split: { batches: 2, files: 2, incomplete: 1, note: 's', details: [{ batch: 1, status: 'ok' }, { batch: 2, status: 'failed' }] }, reviews: [seat('a', 'ok', { batch: 1 }), seat('a', 'error', { batch: 2 })], consensus: makeConsensus([], 2, 1) }, 'No verdict: part of the change was not reviewed', '1 of 2 batches not reviewed'],
      ['incomplete run with blocker', { target: 'u', reviews: [seat('a', 'ok'), seat('b', 'timeout'), seat('c', 'timeout')], consensus: makeConsensus([blocker], 3, 1) }, 'Fix 1 thing before shipping', 'Only 1 of 3 engines finished'],
      ['all trees empty (no consensus)', { target: 'trees', trees: [{ tree: '/t/a', status: 'empty' }, { tree: '/t/b', status: 'empty' }], reviews: [] }, 'No verdict: no engine finished the review'],
      ['clean run with 1 finding to check', { target: 'u', reviews: [seat('a', 'ok')], consensus: makeConsensus([check], 1, 1) }, 'Nothing blocks. 1 finding to check'],
      ['one tree failed, 0 blockers', { target: 'trees', trees: [{ tree: '/t/a', status: 'ok' }, { tree: '/t/b', status: 'failed' }], incomplete: 1, reviews: [seat('a', 'ok', { tree: '/t/a' })], consensus: makeConsensus([], 1, 1) }, 'No verdict: part of the change was not reviewed', '1 of 2 trees not reviewed'],
      ['one tree all partial', { target: 'trees', trees: [{ tree: '/t/a', status: 'ok' }, { tree: '/t/b', status: 'ok' }], reviews: [seat('a', 'ok', { tree: '/t/a' }), seat('a', 'timeout', { partial: true, tree: '/t/b' })], consensus: makeConsensus([], 2, 2) }, 'No verdict: part of the change was not reviewed'],
      ['one of two engines failed after the other finished', { target: 'u', reviews: [seat('a', 'ok'), seat('b', 'timeout')], consensus: makeConsensus([], 2, 1) }, 'No blocking findings', 'Only 1 of 2 engines finished'],
      ['lone unconfirmed blocking vote', { target: 'u', reviews: [seat('a', 'ok')], consensus: makeConsensus([finding({ severity: 'blocking', tier: 'speculative', maxConfidence: 0.5 })], 1, 1) }, 'Nothing blocks. 1 unconfirmed finding'],
      ['tree with a skipped batch and a blocker', { target: 'trees', trees: [{ tree: '/t/a', status: 'ok' }, { tree: '/t/b', status: 'failed', split: { batches: 2, incomplete: 1 } }], incomplete: 1, reviews: [seat('a', 'ok', { tree: '/t/a' }), seat('a', 'ok', { tree: '/t/b', batch: 1 })], consensus: makeConsensus([{ ...blocker, tree: '/t/a' }], 2, 2) }, 'Fix 1 thing before shipping', '1 of 2 trees not reviewed'],
      ['clean pass with no findings', { target: 'u', reviews: [seat('a', 'ok')], consensus: makeConsensus([], 1, 1) }, 'No blocking findings'],
    ];

    for (const [name, report, headline, alsoContains] of cases) {
      const html = renderCard(report);
      const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? '';
      expect(h1, name).toBe(headline);
      expect(h1.toLowerCase(), name).not.toMatch(/ship it|\bsafe\b|approved/);
      if (alsoContains) expect(html, name).toContain(alsoContains);
    }
  });

  it('letting model-written title, file, error text, or bidi controls inject HTML markup or spoof paths', () => {
    const html = renderCard({
      target: 'commit <script>x</script>',
      reviews: [seat('alpha', 'ok'), seat('beta', 'error', { error: 'provider <b>failed</b>' })],
      consensus: makeConsensus([
        finding({ key: 'k1', blocks: true, tier: 'verified', severity: 'blocking', title: '</details><script>alert(1)</script>', file: '"><img src=x onerror=alert(1)>' }),
        finding({ key: 'k2', file: 'src/\u202Est.a', title: 'Bidi path test' }),
      ], 2, 1),
    });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toMatch(/<[^>]*\son\w+\s*=/i);
    expect(html).not.toContain('<b>failed</b>');
    expect(html).not.toContain('\u202E');
    expect(html).toContain('&lt;/details&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;b&gt;failed&lt;/b&gt;');
    expect(html).toContain('src/st.a');
    expect(html).not.toContain('Content-Security-Policy');
    expect(html).not.toMatch(/\d+vh\b/i);
  });

  it('leaking a secret from a long title, minimalFix, or bidi-split token into card.html or report.json', async () => {
    const longSecretTitle = `${'x'.repeat(59)} ${TOKEN}`;
    const bidiSplit = `${TOKEN.slice(0, 10)}\u202E${TOKEN.slice(10)}`;
    const payload = block([rawFinding({ title: longSecretTitle, minimalFix: `rotate ${TOKEN} now` })]);
    const h = host({ dispatch: () => ({ stdout: payload, cleanedText: payload }) });
    const out = (await runReview({ engine: 'alpha' }, context(repo()), h.services)) as CommandResult;
    const cardHtml = h.artifacts.find((a) => a.name === 'card.html')!.content;
    const reportJson = h.artifacts.find((a) => a.name === 'report.json')!.content;
    const tokenFrag = TOKEN.slice(0, 12);
    for (const surface of [out.stdout!, reportJson, cardHtml]) {
      expect(surface).not.toContain(TOKEN);
      expect(surface).not.toContain(tokenFrag);
    }

    const directHtml = renderCard({
      target: 'uncommitted',
      reviews: [seat('alpha', 'ok')],
      consensus: makeConsensus([finding({ blocks: true, tier: 'verified', title: longSecretTitle, problem: `Split: ${bidiSplit}`, minimalFix: `Vault ${bidiSplit}` })]),
    });
    expect(directHtml).not.toContain(TOKEN);
    expect(directHtml).not.toContain(tokenFrag);
    expect(directHtml).not.toContain(TOKEN.slice(10));
    expect(directHtml).not.toContain('\u202E');
  });

  it('losing the review, report.json, or exit code 2 when card rendering or writing fails', async () => {
    const hWriteFail = host({
      writeArtifact: async (_run, name) => {
        if (name === 'card.html') throw new Error('disk full for card');
      },
    });
    const out = (await runReview({ engine: 'alpha' }, context(repo()), hWriteFail.services)) as CommandResult;
    expect(out.exitCode).toBe(2);
    const parsed = JSON.parse(out.stdout!);
    expect(parsed.cardPath).toBeUndefined();
    expect(parsed.cardHint).toBeUndefined();
    expect((parsed.warnings ?? []).join('\n')).not.toContain('disk full');
    expect(hWriteFail.warn.mock.calls.filter(([msg]) => String(msg).includes('disk full'))).toHaveLength(1);
    expect(JSON.parse(hWriteFail.artifacts.find((a) => a.name === 'report.json')!.content).cardPath).toBeUndefined();

    const hRenderFail = host();
    hRenderFail.warn.mockRejectedValue(new Error('logger down'));
    const run = { id: 'r1', path: '/runs/r1', mode: 'review', startedAt: '2026-01-01T00:00:00Z' };
    const saved = await saveReport(run, { target: 't', reviews: [], warnings: ['existing warning'] }, context(repo()), hRenderFail.services, () => {
      throw new Error('render crashed');
    });
    expect(saved.cardPath).toBeUndefined();
    expect(saved.warnings).toEqual(['existing warning']);
    expect(hRenderFail.warn).toHaveBeenCalledTimes(1);
    expect(hRenderFail.artifacts.some((a) => a.name === 'report.json')).toBe(true);
  });

  it('hiding pair-important blockers, disputes, unfinished seats, quote mismatches, or colliding engine ids', () => {
    const pairConsensus = buildConsensus([
      {
        engine: 'claude-opus', status: 'ok',
        findings: [{
          engine: 'claude-opus', file: 'src/a.ts', lines: '10', severity: 'important', blocking: false, confidence: 0.95,
          title: 'Pair-important bug blocks shipping', problem: 'Two engines agree on an important issue at line 10.',
          minimalFix: 'Fix line 10.', existingCode: 'nonexistent();', existingCodeMatch: false,
        }],
      },
      {
        engine: 'claude-sonnet', status: 'ok',
        findings: [{
          engine: 'claude-sonnet', file: 'src/a.ts', lines: '10', severity: 'important', blocking: false, confidence: 0.95,
          title: 'Second title ignored', problem: 'Two engines agree on an important issue at line 10.', minimalFix: 'Fix line 10.',
        }],
      },
      { engine: 'codex', status: 'ok', findings: [] },
      { engine: 'minimax-m1', status: 'timeout', findings: [] },
      { engine: 'kimi-k2', status: 'timeout', findings: [] },
      { engine: 'glm-5', status: 'timeout', findings: [] },
    ]);
    const pairHtml = renderCard({
      target: 'commit abc123',
      reviews: [
        seat('claude-opus', 'ok'), seat('claude-sonnet', 'ok'), seat('codex', 'ok'),
        seat('minimax-m1', 'timeout', { error: 'timed out' }), seat('kimi-k2', 'timeout', { error: 'timed out' }), seat('glm-5', 'timeout', { error: 'timed out' }),
      ],
      consensus: pairConsensus,
    });
    expect(pairHtml).toContain('<h1>Fix 1 thing before shipping</h1>');
    expect(pairHtml).toContain('Pair-important bug blocks shipping');
    expect(pairHtml).toContain('claude-opus');
    expect(pairHtml).toContain('claude-sonnet');
    expect(pairHtml).toContain('Only 3 of 6 engines finished');
    expect(pairHtml).toContain('quoted code not found in the file');
    const firstRow = rowCells(tableRows(pairHtml)[0]!);
    expect(firstRow[0]).toContain('Blocks:');
    expect(firstRow.slice(1)).toEqual(['important', 'important', '–', 'no vote', 'no vote', 'no vote']);

    const fiveBlockers = Array.from({ length: 5 }, (_, i) => finding({
      key: `b#${i}`, blocks: true, tier: 'verified', severity: 'blocking', title: `Blocker #${i + 1}`,
      consensusLevel: i === 0 ? 'disputed' : 'agreed',
      perEngineSeverity: i === 0 ? [{ engine: 'alpha', stance: 'blocking' }, { engine: 'beta', stance: 'nit' }] : [{ engine: 'alpha', stance: 'blocking' }],
      existingCodeMatch: i === 0 ? false : i === 1 ? true : undefined,
    }));
    const fiveHtml = renderCard({
      target: 'uncommitted',
      reviews: [seat('alpha', 'ok'), seat('beta', 'ok')],
      consensus: makeConsensus(fiveBlockers, 2, 2),
    });
    expect(fiveHtml).toContain('Blocker #1');
    expect(fiveHtml).toContain('Blocker #3');
    expect(fiveHtml).toContain('2 more blockers in the table below');
    expect(fiveHtml.match(/>disputed</g) ?? []).toHaveLength(2);
    expect(fiveHtml).toContain('<p class="prob">First sentence of problem. Second sentence with more detail.</p>');
    expect(fiveHtml.match(/quoted code not found in the file/g) ?? []).toHaveLength(2);
  });

  it('misattributing votes across trees or batches, merging same-key rows across trees, or capping out blockers', () => {
    const multiHtml = renderCard({
      target: 'trees',
      trees: [{ tree: '/t/A', status: 'ok' }, { tree: '/t/B', status: 'ok' }],
      reviews: [
        seat('alpha', 'ok', { tree: '/t/A', batch: 1 }), seat('beta', 'ok', { tree: '/t/A', batch: 1 }),
        seat('alpha', 'ok', { tree: '/t/A', batch: 2 }), seat('beta', 'ok', { tree: '/t/A', batch: 2 }),
        seat('alpha', 'ok', { tree: '/t/B', batch: 1 }), seat('beta', 'ok', { tree: '/t/B', batch: 1 }),
        seat('alpha', 'ok', { tree: '/t/B', batch: 2 }), seat('beta', 'timeout', { tree: '/t/B', batch: 2 }),
      ],
      consensus: makeConsensus([
        finding({ key: 'same#1', title: 'Shared key A1', tree: '/t/A', batch: 1, perEngineSeverity: [{ engine: 'alpha', stance: 'important' }] }),
        finding({ key: 'same#2', title: 'Shared key A2', tree: '/t/A', batch: 2, perEngineSeverity: [{ engine: 'alpha', stance: 'important' }] }),
        finding({ key: 'same#1', title: 'Shared key B1', tree: '/t/B', batch: 1, perEngineSeverity: [{ engine: 'beta', stance: 'blocking' }, { engine: 'alpha', stance: 'nit' }] }),
        finding({ key: 'same#3', title: 'Shared key B2', tree: '/t/B', batch: 2, perEngineSeverity: [{ engine: 'alpha', stance: 'important' }] }),
      ], 8, 7),
    });
    const rows = tableRows(multiHtml).map(rowCells);
    expect(rows).toHaveLength(4);
    expect(rows.find((r) => r[0]!.includes('Shared key A1'))!.slice(1)).toEqual(['important', '–']);
    expect(rows.find((r) => r[0]!.includes('Shared key A2'))!.slice(1)).toEqual(['important', '–']);
    const b1 = rows.find((r) => r[0]!.includes('Shared key B1'))!;
    expect(b1[0]).toContain('/t/B');
    expect(b1.slice(1)).toEqual(['nit', 'blocking']);
    expect(rows.find((r) => r[0]!.includes('Shared key B2'))!.slice(1)).toEqual(['important', 'no vote']);

    const batchFailHtml = renderCard({
      target: 'split',
      split: { batches: 2, files: 2, note: 'split', details: [{ batch: 1, status: 'ok' }, { batch: 2, status: 'ok' }] },
      reviews: [seat('alpha', 'ok', { batch: 1 }), seat('beta', 'ok', { batch: 1 }), seat('alpha', 'ok', { batch: 2 }), seat('beta', 'error', { batch: 2 })],
      consensus: makeConsensus([finding({ key: 'b2', batch: 2, title: 'Batch 2 issue', perEngineSeverity: [{ engine: 'alpha', stance: 'important' }] })]),
    });
    expect(rowCells(tableRows(batchFailHtml)[0]!).slice(1)).toEqual(['important', 'no vote']);

    const cappedHtml = renderCard({
      target: 'uncommitted',
      reviews: [seat('alpha', 'ok')],
      consensus: makeConsensus([
        ...Array.from({ length: 100 }, (_, i) => finding({ key: `n#${i}`, title: `Nit #${i}`, severity: 'nit', tier: 'nit', blocks: false, maxConfidence: 0.9 })),
        finding({ key: 'late-blocker', title: 'Late blocker must be row 1', severity: 'blocking', tier: 'verified', blocks: true, maxConfidence: 0.9 }),
      ], 1, 1),
    });
    const cappedRows = tableRows(cappedHtml);
    expect(cappedRows).toHaveLength(100);
    expect(rowCells(cappedRows[0]!)[0]).toContain('Late blocker must be row 1');
    expect(cappedHtml).toContain('1 more in report.json');
  });

  it('assigning another engine title, failing on invalid titles, or exceeding the 512000-character inline limit', () => {
    const longTitle = 'A'.repeat(300);
    const parsed = parseFindings(block([
      { file: 'src/a.ts', lines: '1', severity: 'important', blocking: false, confidence: 0.8, problem: 'No title provided. More details here.' },
      { file: 'src/b.ts', lines: '2', severity: 'important', blocking: false, confidence: 0.8, title: 12345, problem: 'Non-string title ignored.' },
      { file: 'src/c.ts', lines: '3', severity: 'important', blocking: false, confidence: 0.8, title: `  ${longTitle}  `, problem: 'Long title problem.' },
    ]));
    expect(parsed.valid).toBe(true);
    expect(parsed.findings.map((f) => f.title)).toEqual([undefined, undefined, longTitle]);

    const merged = buildConsensus([
      { engine: 'alpha', status: 'ok', findings: [{ engine: 'alpha', file: 'src/a.ts', lines: '10', severity: 'important', confidence: 0.8, problem: 'Unsafe null dereference crashes request handler. Alpha detail.' }] },
      { engine: 'beta', status: 'ok', findings: [{ engine: 'beta', file: 'src/a.ts', lines: '10', severity: 'important', confidence: 0.8, title: 'Beta title must not win', problem: 'Unsafe null dereference crashes request handler on empty input.' }] },
    ]);
    expect(merged.findings).toHaveLength(1);
    expect(merged.findings[0]!.title).toBeUndefined();
    const mergedHtml = renderCard({ target: 'uncommitted', reviews: [seat('alpha', 'ok'), seat('beta', 'ok')], consensus: merged });
    expect(mergedHtml).toContain('Unsafe null dereference crashes request handler.');
    expect(mergedHtml).not.toContain('Beta title must not win');

    const clippedHtml = renderCard({
      target: 'uncommitted', reviews: [seat('alpha', 'ok')],
      consensus: makeConsensus([finding({ title: longTitle, blocks: true, tier: 'verified' })]),
    });
    expect(clippedHtml).toContain(`${'A'.repeat(89)}…`);
    expect(clippedHtml).not.toContain('A'.repeat(91));

    for (const [problem, lead] of [
      ['Fails for some inputs, e.g. empty arrays. More detail.', 'Fails for some inputs, e.g. empty arrays.'],
      ['Breaks on short keys [e.g. foo] in the map. More detail.', 'Breaks on short keys [e.g. foo] in the map.'],
      ['Crashes on\nempty   input. More detail.', 'Crashes on empty input.'],
      ['Wait. The lock is never released. More detail.', 'Wait. The lock is never released.'],
    ]) {
      expect(renderCard({ target: 'u', reviews: [seat('alpha', 'ok')], consensus: makeConsensus([finding({ problem, blocks: true, tier: 'verified' })]) })).toContain(`<b>${lead}</b>`);
    }

    const huge = 'X<'.repeat(1000);
    const worstHtml = renderCard({
      target: huge,
      reviews: Array.from({ length: 20 }, (_, i) => seat(`engine-${i}-${'e'.repeat(100)}`, i < 2 ? 'ok' : 'timeout', { error: huge })),
      conflicts: Array.from({ length: 12 }, (_, i) => ({ trees: [`/t/${i}a/${huge}`, `/t/${i}b/${huge}`], files: Array.from({ length: 10 }, (__, j) => `${j}/${huge}`) })),
      overlaps: Array.from({ length: 12 }, (_, i) => ({ trees: [`/t/${i}a/${huge}`, `/t/${i}b/${huge}`], files: Array.from({ length: 10 }, (__, j) => `${j}/${huge}`) })),
      warnings: Array.from({ length: 20 }, () => huge),
      consensus: makeConsensus(
        Array.from({ length: 150 }, (_, i) => finding({ key: `k#${i}`, blocks: i < 10, tier: i < 10 ? 'verified' : 'nit', title: huge, problem: huge, minimalFix: huge, file: huge, lines: huge, tree: huge })),
        20, 2,
      ),
    });
    expect(worstHtml.length).toBeLessThan(512_000);
    expect(worstHtml).not.toMatch(/\d+vh\b/i);
  });

  it('breaking SARIF or --quiet stdout contracts or omitting title from review and repair prompts', async () => {
    const cwd = repo();
    const hQuiet = host();
    const quietOut = (await runReview({ engine: 'alpha', quiet: true }, context(cwd), hQuiet.services)) as CommandResult;
    expect(quietOut.stdout).toMatch(/^\/runs\/review-1\nAGON_SUMMARY: .*\n$/);
    expect(quietOut.stdout).not.toContain('AGON_CARD:');
    expect((quietOut.result as Record<string, unknown>).cardPath).toBe('/runs/review-1/card.html');
    expect(hQuiet.artifacts.some((a) => a.name === 'card.html')).toBe(true);

    const hSarif = host();
    const sarifOut = (await runReview({ engine: 'alpha', format: 'sarif' }, context(cwd), hSarif.services)) as CommandResult;
    expect(JSON.parse(sarifOut.stdout!).version).toBe('2.1.0');
    expect(sarifOut.stdout).not.toContain('cardPath');
    expect(sarifOut.stdout).not.toContain('card.html');
    expect((sarifOut.result as Record<string, unknown>).cardPath).toBe('/runs/review-1/card.html');
    expect(hSarif.artifacts.some((a) => a.name === 'card.html')).toBe(true);

    const reviewPrompt = buildReviewPrompt({ label: 'uncommitted', diff: '+const a = 1;' });
    const repairPrompt = buildRepairPrompt('some review');
    expect(reviewPrompt).toContain('"title"');
    expect(reviewPrompt).toContain('plain-language headline, max 80 characters');
    expect(repairPrompt).toContain('"title"');
    expect(repairPrompt).toContain('plain-language headline, max 80 characters');
  });
});
