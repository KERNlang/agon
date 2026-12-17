import { randomInt } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { InvocationContext } from '@kernlang/agon-mod-api';
import { guardEngines } from '@kernlang/agon-support-verification';
import { detectSandbox } from '@kernlang/agon-support-worktree';
import type { OsSandbox, SandboxHost } from '@kernlang/agon-support-worktree';

import { readSourceTree } from './bundle.js';
import type { SourceTree } from './bundle.js';
import { createWorkspace } from './checkout.js';
import type { Workspace } from './checkout.js';
import { decideOutcome } from './decide.js';
import { engineLimits as readEngineLimits } from './engine-policy.js';
import { listSafeEngines, trackDispatches } from './engines.js';
import type { EngineLimits, EnginePort } from './engines.js';
import { OutOfTime } from './execute.js';
import type { Runner } from './execute.js';
import { git } from './git.js';
import { independentJudges, judgeFailure } from './judge.js';
import { profileExtensions, supportOf, supportsOf, withBuildTools } from './languages.js';
import { guessedSettings, readProjectFile, resolveLimits } from './project-file.js';
import type { Limits, ProjectFile } from './project-file.js';
import { proposeRules, readModules } from './propose.js';
import { createReport, mostSevereFirst } from './report.js';
import type { BreakReport, ReportFacts, RuleReport } from './report.js';
import { resolveTarget } from './target.js';
import type { BreakTarget, Untested } from './target.js';
import { reportRule, testRule } from './test-rule.js';
import type { ConfirmedFailure, TestBench } from './test-rule.js';
import type { Rule } from './rules.js';

export interface BreakOptions {
  readonly target?: string;
  readonly base?: string;
  /** Receives report.json, the engine answers, the code of every rule, and one folder per failure for replays. */
  readonly runDir: string;
  readonly rules?: number;
  readonly runs?: number;
  readonly minutes?: number;
  readonly memoryMb?: number;
  /** Default: `.agon/break.json` of the repository. */
  readonly project?: ProjectFile | null;
  /** Asks only these engines instead of every active one. */
  readonly engineIds?: readonly string[];
  readonly processSeconds?: number;
  /** Output token limit per engine answer, including its thinking. */
  readonly engineTokens?: number;
  /** Models of CLI engines for this run, by engine id, instead of the configured ones. */
  readonly models?: Readonly<Record<string, string>>;
  readonly seed?: number;
  readonly maxDiffChars?: number;
}

export interface BreakDependencies {
  readonly engines: EnginePort;
  readonly context: InvocationContext;
  readonly sandboxHost?: SandboxHost;
  readonly onProgress?: (message: string) => void;
}

const DEFAULTS = { processSeconds: 60, engineTokens: 64_000 } as const;
const MAX_INTENT_CHARS = 4000;
const MAX_ENGINE_SECONDS = 450;
const MIN_ENGINE_SECONDS = 20;
/** Share of the run kept free while rules are proposed, so that they can still be run and judged. */
const TESTING_SHARE = 1 / 4;
/** Stopping engines and removing checkouts also counts towards the limit of the run. */
const CLEANUP_MS = 10_000;
/** Share of the time after the proposals that running the rules leaves for the judges. */
const JUDGING_SHARE = 1 / 3;
/** Share of the run that a second judge may take longer than the first. */
const SECOND_VERDICT_SHARE = 1 / 4;

type Progress = { -readonly [Key in keyof ReportFacts]: ReportFacts[Key] };

function commitMessages(target: BreakTarget): string {
  if (target.uncommitted) return '(not committed yet)';
  const range = target.base ? [`${target.base}..${target.commit}`] : ['-n', '1', target.commit];
  return git(target.repoRoot, ['log', '--format=%B', ...range]).slice(0, MAX_INTENT_CHARS);
}

function isComplete(finished: readonly RuleReport[]): boolean {
  return finished.some((rule) => rule.outcome !== 'SKIPPED')
    && finished.every((rule) => !rule.outOfTime && (rule.outcome !== 'UNPROVEN' || !rule.failure || rule.judge !== undefined));
}

function baseLoader(workspace: Workspace, target: BreakTarget, importable: readonly string[]): () => Promise<SourceTree | null> {
  let tree: Promise<SourceTree | null> | undefined;
  return () => tree ??= (async () => {
    if (!target.base) return null;
    const checkout = await workspace.checkout('base', target.base, false);
    return readSourceTree(target.repoRoot, checkout, target.base, [], importable);
  })();
}

/** Files whose tools or dependencies are missing are found before any engine is paid for an idea about them. */
async function examine(tree: SourceTree, paths: readonly string[], runner: Runner, progress: Progress): Promise<ReadonlySet<string>> {
  const languages = supportsOf(paths);
  progress.isolation = [...languages.flatMap((language) => language.guarantees(runner.sandbox)
    .map((guarantee) => languages.length > 1 ? `${profileExtensions(language.id).join(', ')}: ${guarantee}` : guarantee)), ...progress.isolation];
  const unusable: Untested[] = [];
  for (const language of languages) {
    const examined = await language.examine?.(tree, paths.filter((path) => supportOf(path) === language), runner);
    if (!examined) continue;
    unusable.push(...examined.unusable);
    progress.notes = [...progress.notes, ...examined.notes];
  }
  progress.untested = [...progress.untested, ...unusable];
  if (unusable.length === paths.length) throw new Error(unusable.map(({ path, reason }) => `${path}: ${reason}`).join('; '));
  return new Set(unusable.map(({ path }) => path));
}

async function runInWorkspace(
  options: BreakOptions, limits: Limits, { engines, context, onProgress }: BreakDependencies, target: BreakTarget, safe: readonly string[],
  sandbox: OsSandbox, progress: Progress, workspace: Workspace, deadline: number,
): Promise<void> {
  const { signal } = context;
  const totalMs = limits.minutes * 60_000;
  const checkout = await workspace.checkout('target', target.commit, target.uncommitted);
  signal.throwIfAborted();
  const tree = readSourceTree(target.repoRoot, checkout, target.commit, target.files.map((file) => file.path), Object.keys(target.modules));
  const runner: Runner = {
    sandbox, root: workspace.root, memoryMb: limits.memoryMb, processMs: (options.processSeconds ?? DEFAULTS.processSeconds) * 1000, signal, deadline,
  };
  const sources = readModules(checkout, Object.keys(target.modules));
  const unreadable = Object.keys(target.modules).filter((path) => !sources.has(path));
  progress.untested = [...progress.untested, ...unreadable.map((path) => ({ path, reason: 'it is a link or too large to be read' }))];
  if (sources.size === 0) throw new Error(`${unreadable.join(', ')}: a link or too large to be read`);
  const unusable = await examine(tree, [...sources.keys()], runner, progress);
  for (const path of unusable) sources.delete(path);
  const modulePaths = [...sources.keys()];
  const modules = Object.fromEntries(modulePaths.map((path) => [path, target.modules[path]!]));
  const intent = commitMessages(target);

  const engineLimits = (reserveSeconds: number) => (): EngineLimits | null => {
    const timeoutSeconds = Math.min(MAX_ENGINE_SECONDS, Math.floor((deadline - Date.now()) / 1000) - reserveSeconds);
    return timeoutSeconds < MIN_ENGINE_SECONDS ? null : { timeoutSeconds, maxTokens: options.engineTokens ?? DEFAULTS.engineTokens, ...options.models ? { models: options.models } : {} };
  };
  const maxRules = limits.rules;
  const languages = supportsOf(modulePaths);
  onProgress?.(`Asking ${safe.length} engines for rules about ${target.label}`);
  const proposal = await proposeRules(
    engines, safe, { ...target, modules }, sources, intent, maxRules, languages, sandbox.gitProblem === null,
    languages.map((language) => {
      const own = modulePaths.filter((path) => supportOf(path) === language);
      return language.callersOf(tree, own, own.map((path) => sources.get(path)!));
    }).join('\n'), progress.seed, options.project ?? null, context, engineLimits(Math.ceil(totalMs * TESTING_SHARE / 1000))(),
  );
  const save = (name: string, value: unknown): void => writeFileSync(join(options.runDir, name), `${JSON.stringify(value, null, 2)}\n`);
  save('answers.json', Object.fromEntries(proposal.answers));
  const notes = [...progress.notes, ...proposal.notes];
  progress.notes = notes;
  progress.proposers = proposal.proposers;
  if (proposal.proposers.length === 0) { progress.reason = 'no engine gave a usable answer'; return; }
  const allReadable = unusable.size + unreadable.length === 0;
  if (proposal.nothingSuitable !== null) {
    progress.status = 'nothing-to-test';
    progress.complete = allReadable;
    progress.reason = `nothing suitable was found. ${proposal.nothingSuitable}`;
    return;
  }

  const renamedFrom = new Map(target.files.flatMap((file) => file.renamedFrom ? [[file.path, file.renamedFrom] as const] : []));
  const bench: TestBench = {
    runner: { ...runner, deadline: deadline - (deadline - Date.now()) * JUDGING_SHARE },
    tree, sources, renamedFrom, changedLines: modules, seed: progress.seed, runs: limits.runs,
    runDir: options.runDir, loadedTargets: new Map(),
    baseTree: baseLoader(workspace, target, modulePaths.map((path) => renamedFrom.get(path) ?? path)),
  };

  const decide = async (rule: Rule, { failed, facts }: ConfirmedFailure): Promise<RuleReport> => {
    const judges = independentJudges(rule, proposal, safe);
    return decideOutcome(rule, facts, judges.length, await judgeFailure(engines, judges, tree, rule, failed, intent, context, engineLimits(0)(), totalMs * SECOND_VERDICT_SHARE, notes));
  };

  const finished: RuleReport[] = [];
  const failures: Array<{ readonly index: number; readonly rule: Rule; readonly failure: ConfirmedFailure }> = [];
  progress.rules = finished;
  // Written after every rule, so that a run that is cancelled later still has its failures.
  const saveRules = (): void => save('rules.json', finished.map((report, index) => ({ ...report, ...proposal.rules[index]!, executedSteps: report.steps })));
  for (const [index, rule] of proposal.rules.entries()) {
    onProgress?.(`Testing ${rule.id}: ${rule.statement}`);
    try {
      const tested = await testRule(bench, rule);
      if ('outcome' in tested) { finished.push(tested); continue; }
      failures.push({ index, rule, failure: tested });
      finished.push(reportRule(rule, 'UNPROVEN', 'the failure repeats, but no engine has judged it', tested.facts));
    } catch (error) {
      if (!(error instanceof OutOfTime)) throw error;
      finished.push(reportRule(rule, 'SKIPPED', `out of time: ${error.message}`, { outOfTime: true }));
    } finally { saveRules(); }
  }
  if (failures.length > 0) onProgress?.(`Judging ${failures.length} repeated failures`);
  await Promise.all(failures.map(async ({ index, rule, failure }) => { finished[index] = await decide(rule, failure); }));
  saveRules();
  progress.rules = mostSevereFirst(finished);
  progress.status = 'completed';
  progress.complete = isComplete(finished) && allReadable;
}

/** Never throws for a run that could not be done: the report says why and carries the exit code. */
export async function runBreak(chosen: BreakOptions, dependencies: BreakDependencies): Promise<BreakReport> {
  const { context } = dependencies;
  let options = chosen;
  let unreadable: unknown;
  if (chosen.project === undefined) {
    try { options = { ...chosen, project: readProjectFile(git(context.cwd, ['rev-parse', '--show-toplevel']).trim()) }; } catch (error) { unreadable = error; }
  }
  const limits = resolveLimits(options, options.project ?? null);
  const progress: Progress = {
    status: 'could-not-run', complete: false, target: null, proposers: [], rules: [], isolation: [], leftOut: [], untested: [],
    guessed: guessedSettings(options.project ?? null, options), notes: options.project?.notes ?? [], seed: options.seed ?? randomInt(2 ** 31 - 1),
  };
  mkdirSync(options.runDir, { recursive: true });
  const deadline = Date.now() + limits.minutes * 60_000 - CLEANUP_MS;
  const { port: engines, settle } = trackDispatches(dependencies.engines);
  let workspace: Workspace | undefined;
  let sandbox: OsSandbox | undefined;
  try {
    context.signal.throwIfAborted();
    if (unreadable !== undefined) throw unreadable;
    const target = resolveTarget(context.cwd, options.target ?? 'uncommitted', options.base, options.maxDiffChars, options.project ?? null);
    const allowed = readEngineLimits(target.repoRoot, options.project ?? null, [target.commit, ...target.base ? [target.base] : []]);
    const available = await detectSandbox(dependencies.sandboxHost);
    if (!available.ok) throw new Error(available.reason);
    const started = sandbox = available.sandbox;
    if (started.gitProblem !== null) progress.notes = [...progress.notes, `Rules for code that calls git are skipped, because git cannot run in the sandbox: ${started.gitProblem}`];
    const safe = await listSafeEngines(engines, context, options.engineIds, allowed);
    progress.leftOut = safe.excluded;
    progress.isolation = [...progress.isolation, ...safe.guarantees];
    if (safe.ids.length === 0 && allowed.length > 0) throw new Error(`No engine is left that may see this code and can read it safely: ${safe.excluded.join('; ') || 'none is active'}`);
    if (safe.ids.length === 0) throw new Error('No active engine can read untrusted code safely. That takes an API engine without a program of its own, or a CLI that can run locked. Add one with agon engine add.');
    progress.target = { label: target.label, commit: target.commit, base: target.base };
    progress.untested = target.untested;
    if (target.forbidden.length > 0) progress.notes = [...progress.notes, `not tested, because .agon/break.json forbids it: ${target.forbidden.join(', ')}`];
    if (Object.keys(target.modules).length === 0) {
      progress.status = 'nothing-to-test';
      progress.complete = true;
      progress.reason = target.files.length === 0 ? `${target.label} has no changes`
        : `${target.label} changes no code that can be tested${target.forbidden.length > 0 ? ', except files that .agon/break.json forbids' : ''}`;
    } else {
      const opened = workspace = createWorkspace(target.repoRoot);
      await withBuildTools(() => runInWorkspace(options, limits, { ...dependencies, engines: guardEngines(engines, allowed) }, target, safe.ids, started, progress, opened, deadline));
    }
  } catch (error) {
    progress.status = context.signal.aborted ? 'cancelled' : 'could-not-run';
    progress.complete = false;
    progress.reason = error instanceof Error ? error.message : String(error);
  } finally {
    await settle();
    sandbox?.close();
    workspace?.cleanup();
  }
  const report = createReport(progress);
  writeFileSync(join(options.runDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
