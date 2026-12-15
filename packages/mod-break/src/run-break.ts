import { randomInt } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { InvocationContext } from '@kernlang/agon-mod-api';
import { detectSandbox } from '@kernlang/agon-support-worktree';
import type { SandboxHost } from '@kernlang/agon-support-worktree';

import { readSourceTree, withBundler } from './bundle.js';
import type { SourceTree } from './bundle.js';
import { createWorkspace } from './checkout.js';
import type { Workspace } from './checkout.js';
import { listToolFreeEngines } from './engines.js';
import type { EngineLimits, EnginePort } from './engines.js';
import { OutOfTime } from './execute.js';
import { git } from './git.js';
import { independentJudges, judgeFailure } from './judge.js';
import { proposeRules, readModules } from './propose.js';
import { createReport } from './report.js';
import type { BreakReport, ReportFacts, RuleReport } from './report.js';
import { resolveTarget } from './target.js';
import type { BreakTarget } from './target.js';
import { reportRule, testRule } from './test-rule.js';
import type { ConfirmedFailure, TestBench } from './test-rule.js';
import type { Rule } from './rules.js';

export interface BreakOptions {
  readonly target?: string;
  readonly base?: string;
  /** Receives report.json and one folder per failure for replays. */
  readonly runDir: string;
  readonly rules?: number;
  readonly runs?: number;
  readonly minutes?: number;
  readonly memoryMb?: number;
  readonly processSeconds?: number;
  /** Output token limit per engine answer, including its thinking. */
  readonly engineTokens?: number;
  readonly seed?: number;
  readonly maxDiffChars?: number;
}

export interface BreakDependencies {
  readonly engines: EnginePort;
  readonly context: InvocationContext;
  readonly sandboxHost?: SandboxHost;
}

const DEFAULTS = { rules: 3, runs: 200, minutes: 10, memoryMb: 2048, processSeconds: 60, engineTokens: 48_000 } as const;
const MAX_INTENT_CHARS = 4000;
const MAX_ENGINE_SECONDS = 360;
const MIN_ENGINE_SECONDS = 20;
/** Kept free while rules are proposed, so that they can still be run and judged. */
const TESTING_RESERVE_SECONDS = 120;

type Progress = { -readonly [Key in keyof ReportFacts]: ReportFacts[Key] };

function commitMessages(target: BreakTarget): string {
  if (target.uncommitted) return '(not committed yet)';
  const range = target.base ? [`${target.base}..${target.commit}`] : ['-n', '1', target.commit];
  return git(target.repoRoot, ['log', '--format=%B', ...range]).slice(0, MAX_INTENT_CHARS);
}

function baseLoader(workspace: Workspace, target: BreakTarget, importable: readonly string[]): () => Promise<SourceTree | null> {
  let tree: Promise<SourceTree | null> | undefined;
  return () => tree ??= (async () => {
    if (!target.base) return null;
    const checkout = await workspace.checkout('base', target.base, false);
    return readSourceTree(target.repoRoot, checkout, target.base, [], importable);
  })();
}

async function runInWorkspace(
  options: BreakOptions, { engines, context }: BreakDependencies, target: BreakTarget, toolFree: readonly string[],
  sandbox: Extract<Awaited<ReturnType<typeof detectSandbox>>, { ok: true }>['sandbox'], progress: Progress, workspace: Workspace, deadline: number,
): Promise<void> {
  const { signal } = context;
  const modulePaths = Object.keys(target.modules);
  const checkout = await workspace.checkout('target', target.commit, target.uncommitted);
  signal.throwIfAborted();
  const tree = readSourceTree(target.repoRoot, checkout, target.commit, target.files.map((file) => file.path), modulePaths);
  const sources = readModules(checkout, target);
  const intent = commitMessages(target);

  const engineLimits = (reserveSeconds: number) => (): EngineLimits | null => {
    const timeoutSeconds = Math.min(MAX_ENGINE_SECONDS, Math.floor((deadline - Date.now()) / 1000) - reserveSeconds);
    return timeoutSeconds < MIN_ENGINE_SECONDS ? null : { timeoutSeconds, maxTokens: options.engineTokens ?? DEFAULTS.engineTokens };
  };
  const proposal = await proposeRules(engines, toolFree, target, sources, intent, options.rules ?? DEFAULTS.rules, context, engineLimits(TESTING_RESERVE_SECONDS));
  const notes = [...proposal.notes];
  progress.notes = notes;
  progress.proposer = proposal.proposer;
  if (proposal.proposer === null) { progress.reason = 'no engine gave a usable answer'; return; }
  if (proposal.nothingSuitable !== null) {
    progress.status = 'nothing-to-test';
    progress.reason = `${proposal.proposer} found nothing suitable: ${proposal.nothingSuitable}`;
    return;
  }

  const renamedFrom = new Map(target.files.flatMap((file) => file.renamedFrom ? [[file.path, file.renamedFrom] as const] : []));
  const bench: TestBench = {
    runner: {
      sandbox, root: workspace.root, memoryMb: options.memoryMb ?? DEFAULTS.memoryMb,
      processMs: (options.processSeconds ?? DEFAULTS.processSeconds) * 1000, deadline, signal,
    },
    tree, sources, renamedFrom, changedLines: target.modules, seed: progress.seed, runs: options.runs ?? DEFAULTS.runs,
    runDir: options.runDir, loadedTargets: new Map(),
    baseTree: baseLoader(workspace, target, modulePaths.map((path) => renamedFrom.get(path) ?? path)),
  };

  const decide = async (rule: Rule, { failed, facts }: ConfirmedFailure): Promise<RuleReport> => {
    const judges = independentJudges(rule, proposal, toolFree);
    const judge = await judgeFailure(engines, judges, tree, rule, failed, intent, context, engineLimits(0), notes);
    if (!judge) {
      return reportRule(rule, 'UNPROVEN', judges.length === 0
        ? 'the failure repeats, but there is no independent engine to judge it' : 'the failure repeats, but no judge gave a usable answer', facts);
    }
    const decided = { ...facts, judge };
    if (judge.verdict === 'real-bug') return reportRule(rule, 'BUG', 'the failure repeated twice and an independent engine judged it real', decided);
    if (judge.verdict === 'wrong-rule') return reportRule(rule, 'SKIPPED', 'the judge says the rule is wrong', decided);
    return reportRule(rule, 'UNPROVEN', 'the judge could not decide', decided);
  };

  const finished: RuleReport[] = [];
  progress.rules = finished;
  for (const rule of proposal.rules) {
    try {
      const tested = await testRule(bench, rule);
      finished.push('outcome' in tested ? tested : await decide(rule, tested));
    } catch (error) {
      if (!(error instanceof OutOfTime)) throw error;
      finished.push(reportRule(rule, 'SKIPPED', `out of time: ${error.message}`));
    }
  }
  progress.status = 'completed';
}

/** Never throws for a run that could not be done: the report says why and carries the exit code. */
export async function runBreak(options: BreakOptions, dependencies: BreakDependencies): Promise<BreakReport> {
  const { context, engines } = dependencies;
  const progress: Progress = {
    status: 'could-not-run', target: null, proposer: null, rules: [], isolation: [], notes: [], seed: options.seed ?? randomInt(2 ** 31 - 1),
  };
  const deadline = Date.now() + (options.minutes ?? DEFAULTS.minutes) * 60_000;
  let workspace: Workspace | undefined;
  try {
    context.signal.throwIfAborted();
    const available = await detectSandbox(dependencies.sandboxHost);
    if (!available.ok) throw new Error(available.reason);
    progress.isolation = available.sandbox.guarantees;
    const toolFree = await listToolFreeEngines(engines, context);
    if (toolFree.length === 0) throw new Error('No active engine runs without tools. Only an API engine without a program of its own may read untrusted code. Add one with agon engine add.');
    const target = resolveTarget(context.cwd, options.target ?? 'uncommitted', options.base, options.maxDiffChars);
    progress.target = { label: target.label, commit: target.commit, base: target.base };
    if (Object.keys(target.modules).length === 0) {
      progress.status = 'nothing-to-test';
      progress.reason = target.files.length === 0 ? `${target.label} has no changes` : `${target.label} changes no JavaScript or TypeScript source`;
    } else {
      const opened = workspace = createWorkspace(target.repoRoot);
      await withBundler(() => runInWorkspace(options, dependencies, target, toolFree, available.sandbox, progress, opened, deadline));
    }
  } catch (error) {
    progress.status = context.signal.aborted ? 'cancelled' : 'could-not-run';
    progress.reason = error instanceof Error ? error.message : String(error);
  } finally { workspace?.cleanup(); }
  const report = createReport(progress);
  mkdirSync(options.runDir, { recursive: true });
  writeFileSync(join(options.runDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
