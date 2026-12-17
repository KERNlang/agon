import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolveWithinRoot } from './paths.js';

import { spawnWithTimeout } from '@kernlang/agon-support-engine-runtime';

import { applyMutantToSource } from './mutant-generator.js';
import { baselineCompileChecks, compileCheckTemplate, expandCompileCheck } from './mutant-compile-check.js';

import type { Mutant } from './mutant-generator.js';

/**
 * One mutant's fate. 'survived' = the tests PASSED on wrong code (a weak test). 'killed' = tests failed. 'timeout' = the mutated code hung — counted as a kill. 'invalid' = the mutant does not typecheck/build, or could not be placed at all, so it proves nothing about the tests.
 */
export interface MutantOutcome {
  mutant: Mutant;
  status: 'killed'|'survived'|'invalid'|'timeout';
  durationMs: number;
  exitCode?: number;
  reason?: string;
  invalidCause?: 'non-compiling'|'unplaceable';
}

/**
 * The machine surface of a mutation run. `killed` INCLUDES timeouts; `killedByTimeout` (== `timeouts`) breaks them out. `score` = killed / (killed + survived), null when nothing ran; invalid mutants are excluded from the denominator. When baselineOk is false nothing was mutated and outcomes is empty.
 */
export interface MutationReport {
  testCmd: string;
  worktree: string;
  generated: number;
  killed: number;
  survived: number;
  invalid: number;
  timeouts: number;
  killedByTimeout: number;
  notRun: number;
  score: number|null;
  outcomes: MutantOutcome[];
  budgetExhausted: boolean;
  aborted: boolean;
  allSurvived: boolean;
  baselineMs: number;
  baselineOk: boolean;
  baselineError?: string;
  baselinePhase?: 'build' | 'typecheck' | 'compile-check' | 'test';
  compileCheck?: string;
}

export interface MutantProgress {
  phase: 'build'|'typecheck'|'baseline'|'mutant';
  index: number;
  total: number;
  durationMs: number;
  mutantId?: string;
  status?: string;
}

export interface RunMutantsOptions {
  worktree: string;
  /** Generate after a green baseline. The callback must honor the deadline and signal. */
  mutants: Mutant[] | ((context: { deadline: number; signal?: AbortSignal }) => Promise<Mutant[]>);
  testCmd: string;
  perMutantTimeoutSec: number;
  totalBudgetSec: number;
  /** Milliseconds of the total budget that the caller already used. */
  spentMs?: number;
  typecheckCmd?: string;
  buildCmd?: string;
  /** Profile id → compile-only command (`{file}` = the mutated file), run only after a failed test and only when no typecheckCmd is given; a failing check grades the mutant invalid instead of killed. */
  compileChecks?: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (p:MutantProgress)=>void;
}

/**
 * Run every mutant in an already-isolated sandbox under a total wall-clock budget that is actually enforced (every subprocess is capped by the time left). Never throws: a red baseline returns baselineOk:false + baselineError with zero outcomes, and an unplaceable mutant is graded 'invalid'. Restores every touched file in finally.
 */
export async function runMutants(opts: RunMutantsOptions): Promise<MutationReport> {
  const { worktree, testCmd } = opts;
  let mutants = Array.isArray(opts.mutants) ? opts.mutants : [];
  const perMutantMs = Math.max(1, Math.round(opts.perMutantTimeoutSec * 1000));
  const budgetMs = Math.max(1, Math.round(opts.totalBudgetSec * 1000));
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs - (opts.spentMs ?? 0);
  const originals = new Map<string, string>();
  const outcomes: MutantOutcome[] = [];
  let killed = 0;
  let survived = 0;
  let invalid = 0;
  let timeouts = 0;
  let notRun = 0;
  let budgetExhausted = false;
  let aborted = false;
  let baselineMs = 0;
  let baselineOk = false;
  let baselineError: string | undefined;
  let baselinePhase: MutationReport['baselinePhase'];
  const compileChecks = opts.typecheckCmd ? undefined : opts.compileChecks;
  let compileCheckNames: string[] = [];
  // Set when a subprocess could not be SPAWNED at all (never a test verdict).
  let spawnFailure: string | undefined;

  // CPython trusts cached bytecode whose recorded source mtime (whole seconds) and size match, so a same-length mutant written within a second of an earlier run would execute the unmutated .pyc. Runs neither read nor write a bytecode cache; compile checks write theirs to a sink no run reads.
  const runEnv = { PYTHONDONTWRITEBYTECODE: '1', PYTHONPYCACHEPREFIX: join(worktree, '.agon-no-pycache') };
  const checkEnv = { PYTHONPYCACHEPREFIX: join(worktree, '.agon-check-pycache') };
  // Every subprocess is capped at what is LEFT of the total budget, so the
  // wall clock the caller asked for is a real bound instead of a poll between
  // mutants. `budgetCut` says the BUDGET stopped this command (=> notRun),
  // not that the mutated code hung (=> timeout, which is a kill).
  const sh = async (cmd: string, timeoutMs: number, env: Record<string, string> = runEnv): Promise<{ res: { exitCode: number; stdout: string; stderr: string; timedOut: boolean } | null; budgetCut: boolean }> => {
    const left = deadline - Date.now();
    if (left <= 0) return { res: null, budgetCut: true };
    const capped = Math.max(1, Math.min(timeoutMs, left));
    let res: { exitCode: number; stdout: string; stderr: string; timedOut: boolean };
    try {
      const result = await spawnWithTimeout({
        command: '/bin/sh',
        args: ['-c', cmd],
        cwd: worktree,
        env,
        timeout: capped,
        signal: opts.signal,
        maxCapturedBytesPerStream: 1024 * 1024,
      });
      if (result.spawnError) throw result.spawnError;
      res = result;
    } catch (err) {
      // spawnWithTimeout is expected to RESOLVE, but a spawn-level failure
      // (EMFILE, no /bin/sh, a signal error) must never throw out of
      // runMutants and discard every outcome already earned — this function
      // promises it never throws. No verdict is still no verdict.
      spawnFailure = err instanceof Error ? err.message : String(err);
      return { res: null, budgetCut: true };
    }
    // The BUDGET cut this command when the cap it was given was the time left
    // rather than the timeout asked for — including the exact-tie case, where
    // the deadline has been reached by the time the process is killed. A tie
    // scored as a mutant `timeout` would be counted as a KILL: a number that
    // was never a measurement, the one thing this runner must not produce.
    const budgetCut = res.timedOut === true && (capped < timeoutMs || Date.now() >= deadline);
    return { res, budgetCut };
  };
  const tail = (text: string): string => String(text ?? '').trim().split('\n').slice(-6).join('\n').slice(-600);

  const build = (): MutationReport => {
    const ran = killed + survived;
    let score: number | null = null;
    if (ran > 0) score = killed / ran;
    return {
      testCmd,
      worktree,
      generated: mutants.length,
      killed,
      survived,
      invalid,
      timeouts,
      killedByTimeout: timeouts,
      notRun,
      score,
      outcomes,
      budgetExhausted,
      aborted,
      allSurvived: survived > 0 && killed === 0,
      baselineMs,
      baselineOk,
      ...(!baselineOk && baselinePhase ? { baselinePhase } : {}),
      ...(compileCheckNames.length ? { compileCheck: compileCheckNames.join('; ') } : {}),
      baselineError: baselineError ?? (spawnFailure
        ? `a sandbox command could not be spawned (${spawnFailure}) — the mutants after it reached no verdict`
        : undefined),
    };
  };
  const budgetStop = (phase: string): MutationReport => {
    budgetExhausted = !spawnFailure;
    notRun = mutants.length;
    baselineError = spawnFailure ? `sandbox ${phase} could not be spawned: ${spawnFailure}`
      : `the total budget (${opts.totalBudgetSec}s) ran out during the sandbox ${phase}, before any mutant could run — raise the budget or narrow the target`;
    return build();
  };
  const abortStop = (phase: string): MutationReport => {
    aborted = true;
    notRun = mutants.length;
    baselineError = `aborted during the sandbox ${phase}, before any mutant ran`;
    return build();
  };

  // A NaN/Infinity budget or timeout silently produces NaN caps
  // (Math.min(NaN, left) is NaN) that reach spawnWithTimeout with undefined
  // behaviour. Reject the OPTIONS honestly instead — as an operational
  // failure, which keeps the never-throws contract.
  if (!Number.isFinite(opts.perMutantTimeoutSec) || opts.perMutantTimeoutSec <= 0
    || !Number.isFinite(opts.totalBudgetSec) || opts.totalBudgetSec <= 0) {
    notRun = mutants.length;
    baselineError = `perMutantTimeoutSec and totalBudgetSec must be finite positive numbers (got ${opts.perMutantTimeoutSec} / ${opts.totalBudgetSec})`;
    return build();
  }

  try {
    // ── Optional build + typecheck, then the MANDATORY unmutated baseline ──
    // Each setup command is timed on its OWN clock: a 45s build and a 2s test
    // suite must not share one budget-shaped timeout, or every per-mutant
    // build times out and the whole run reports "invalid" at a clean-looking
    // 100%. Setup always gets at least 60s regardless of perMutantTimeoutSec:
    // a cold cache makes the first run of anything the slowest one.
    const setupTimeoutMs = Math.max(perMutantMs, 60_000);
    let baselineBuildMs = 0;
    let baselineTypecheckMs = 0;
    if (opts.buildCmd) {
      const t0 = Date.now();
      const r = await sh(opts.buildCmd, setupTimeoutMs);
      baselineBuildMs = Date.now() - t0;
      opts.onProgress?.({ phase: 'build', index: 0, total: mutants.length, durationMs: baselineBuildMs });
      if (!r.res || r.budgetCut) return budgetStop('build');
      if (opts.signal?.aborted) return abortStop('build');
      if (r.res.exitCode !== 0 || r.res.timedOut) {
        baselinePhase = 'build';
        const why = r.res.timedOut ? 'timed out' : `exit ${r.res.exitCode}`;
        baselineError = `build command fails before any mutation in the sandbox (${why}) — check deps/build; stderr tail:\n${tail(r.res.stderr || r.res.stdout)}`;
        notRun = mutants.length;
        return build();
      }
    }
    if (opts.typecheckCmd) {
      const t0 = Date.now();
      const r = await sh(opts.typecheckCmd, setupTimeoutMs);
      baselineTypecheckMs = Date.now() - t0;
      opts.onProgress?.({ phase: 'typecheck', index: 0, total: mutants.length, durationMs: baselineTypecheckMs });
      if (!r.res || r.budgetCut) return budgetStop('typecheck');
      if (opts.signal?.aborted) return abortStop('typecheck');
      if (r.res.exitCode !== 0 || r.res.timedOut) {
        baselinePhase = 'typecheck';
        const why = r.res.timedOut ? 'timed out' : `exit ${r.res.exitCode}`;
        baselineError = `typecheck command fails before any mutation in the sandbox (${why}) — a pre-existing type error would mark EVERY mutant invalid and report a run that measured nothing; stderr tail:\n${tail(r.res.stderr || r.res.stdout)}`;
        notRun = mutants.length;
        return build();
      }
    }

    const tBase = Date.now();
    const baseRun = await sh(testCmd, setupTimeoutMs);
    baselineMs = Date.now() - tBase;
    if (!baseRun.res || baseRun.budgetCut) return budgetStop('baseline test run');
    if (opts.signal?.aborted) return abortStop('baseline test run');
    const baseRes = baseRun.res;
    opts.onProgress?.({ phase: 'baseline', index: 0, total: mutants.length, durationMs: baselineMs, status: baseRes.exitCode === 0 ? 'ok' : 'failed' });
    if (baseRes.timedOut || baseRes.exitCode !== 0) {
      baselinePhase = 'test';
      const why = baseRes.timedOut ? 'timed out' : `exit ${baseRes.exitCode}`;
      baselineError = `test command fails before any mutation in the sandbox (${why}) — check deps/build; stderr tail:\n${tail(baseRes.stderr || baseRes.stdout)}`;
      notRun = mutants.length;
      return build();
    }
    baselineOk = true;

    if (typeof opts.mutants === 'function') {
      if (opts.signal?.aborted) return abortStop('mutant generation');
      if (Date.now() >= deadline) return budgetStop('mutant generation');
      mutants = await opts.mutants({ deadline, signal: opts.signal });
      if (opts.signal?.aborted) return abortStop('mutant generation');
      if (Date.now() >= deadline) return budgetStop('mutant generation');
    }

    // A suite that takes 40s unmutated needs more than a 120s cap when the
    // mutation makes it slower; a suite that takes 20ms should not wait 120s
    // for a hang either — but the user's floor always wins. Build and
    // typecheck get the SAME rule against their OWN measured baselines.
    let baselineCheckMs = 0;
    const plannedChecks = baselineCompileChecks(worktree, mutants, compileChecks);
    compileCheckNames = plannedChecks.templates;
    for (const cmd of plannedChecks.commands) {
      const t0 = Date.now();
      const r = await sh(cmd, setupTimeoutMs, checkEnv);
      baselineCheckMs = Math.max(baselineCheckMs, Date.now() - t0);
      if (!r.res || r.budgetCut) { baselineOk = false; return budgetStop('compile check'); }
      if (opts.signal?.aborted) { baselineOk = false; return abortStop('compile check'); }
      if (r.res.exitCode !== 0 || r.res.timedOut) {
        baselineOk = false;
        baselinePhase = 'compile-check';
        const why = r.res.timedOut ? 'timed out' : `exit ${r.res.exitCode}`;
        const tool = cmd.trim().split(/\s+/)[0];
        const missing = r.res.exitCode === 127 ? ` — \`${tool}\` is not installed or not on PATH; pass --typecheck to override the check` : '';
        baselineError = `compile check \`${cmd}\` fails before any mutation in the sandbox (${why})${missing}; stderr tail:\n${tail(r.res.stderr || r.res.stdout)}`;
        notRun = mutants.length;
        return build();
      }
    }

    const effTimeoutMs = Math.max(perMutantMs, 3 * baselineMs);
    const checkTimeoutMs = Math.max(perMutantMs, 3 * baselineCheckMs);
    const buildTimeoutMs = Math.max(perMutantMs, 3 * baselineBuildMs);
    const typecheckTimeoutMs = Math.max(perMutantMs, 3 * baselineTypecheckMs);

    // ── Mutants ──
    for (let i = 0; i < mutants.length; i += 1) {
      if (opts.signal?.aborted) { aborted = true; notRun = mutants.length - i; break; }
      if (Date.now() >= deadline) { notRun = mutants.length - i; budgetExhausted = true; break; }

      const mutant = mutants[i];
      const t0 = Date.now();

      // ── Placement: never a throw, always a grade ──
      const rel = mutant.file;
      let abs = '';
      let original = '';
      let unplaceable = '';
      if (!rel) {
        unplaceable = "no 'file' — every mutant in a multi-file run must carry its repo-relative path";
      } else {
        try {
          abs = resolveWithinRoot(worktree, rel);
          if (!originals.has(abs)) originals.set(abs, readFileSync(abs, 'utf-8'));
          original = originals.get(abs) as string;
        } catch (err) {
          abs = '';
          unplaceable = err instanceof Error ? err.message : String(err);
        }
      }
      if (!unplaceable) {
        // A no-op write is worse than no write: the (green) baseline command
        // would pass and the mutant would be counted as a SURVIVOR — a
        // fabricated weak-test signal. Verify the line still says what the
        // mutant was generated against.
        const currentLines = original.split('\n');
        const idx = mutant.line - 1;
        if (idx < 0 || idx >= currentLines.length) {
          unplaceable = `line ${mutant.line} is out of range for ${rel} (1..${currentLines.length}) — the source drifted since the mutant was generated`;
        } else if (currentLines[idx].trim() !== String(mutant.before ?? '').trim()) {
          unplaceable = `source drifted at ${rel}:${mutant.line} — the mutant expected ${JSON.stringify(String(mutant.before ?? '').trim().slice(0, 80))}, the file has ${JSON.stringify(currentLines[idx].trim().slice(0, 80))}`;
        }
      }
      if (unplaceable) {
        invalid += 1;
        const durationMs = Date.now() - t0;
        outcomes.push({ mutant, status: 'invalid', durationMs, reason: unplaceable, invalidCause: 'unplaceable' });
        opts.onProgress?.({ phase: 'mutant', index: i + 1, total: mutants.length, durationMs, mutantId: mutant.id, status: 'invalid' });
        continue;
      }

      let status: 'killed' | 'survived' | 'invalid' | 'timeout' = 'killed';
      let exitCode: number | undefined;
      let reason: string | undefined;
      let invalidCause: MutantOutcome['invalidCause'];
      let cutByBudget = false;
      writeFileSync(abs, applyMutantToSource(original, mutant));
      try {
        let decided = false;
        // ORDER: build → typecheck → test, the SAME order the baseline ran in.
        // Typechecking first was a real contamination bug: for a compiled
        // target the typecheck reads the artifacts the PREVIOUS mutant's build
        // left behind, so this mutant can be graded against its predecessor's
        // output (and a mutant that only breaks at build time slips past the
        // "does not typecheck" gate into a fabricated survived/killed verdict).
        if (opts.buildCmd) {
          const b = await sh(opts.buildCmd, buildTimeoutMs);
          // A mutant that breaks the build proves nothing about the tests.
          if (!b.res || b.budgetCut) cutByBudget = true;
          else if (b.res.exitCode !== 0 || b.res.timedOut) { status = 'invalid'; exitCode = b.res.exitCode; reason = b.res.timedOut ? 'the build timed out' : 'the mutated source does not build'; invalidCause = b.res.timedOut ? undefined : 'non-compiling'; decided = true; }
        }
        if (!cutByBudget && !decided && opts.typecheckCmd) {
          const tc = await sh(opts.typecheckCmd, typecheckTimeoutMs);
          if (!tc.res || tc.budgetCut) cutByBudget = true;
          else if (tc.res.exitCode !== 0 || tc.res.timedOut) { status = 'invalid'; exitCode = tc.res.exitCode; reason = tc.res.timedOut ? 'the typecheck timed out' : 'the mutated source does not typecheck'; invalidCause = tc.res.timedOut ? undefined : 'non-compiling'; decided = true; }
        }
        if (!cutByBudget && !decided) {
          const res = await sh(testCmd, effTimeoutMs);
          if (!res.res || res.budgetCut) cutByBudget = true;
          else {
            exitCode = res.res.exitCode;
            if (res.res.timedOut) status = 'timeout';
            else if (res.res.exitCode === 0) status = 'survived';
            else status = 'killed';
          }
        }
        const checkTemplate = status === 'killed' && !cutByBudget ? compileCheckTemplate(compileChecks, rel) : undefined;
        if (checkTemplate) {
          const check = await sh(expandCompileCheck(checkTemplate, abs), checkTimeoutMs, checkEnv);
          if (!check.res || check.budgetCut) cutByBudget = true;
          else if (check.res.exitCode !== 0 || check.res.timedOut) { status = 'invalid'; exitCode = check.res.exitCode; reason = check.res.timedOut ? 'the compile check timed out' : 'the mutated source does not compile'; invalidCause = check.res.timedOut ? undefined : 'non-compiling'; }
        }
      } finally {
        // Restore immediately so mutants in different files never stack.
        writeFileSync(abs, original);
      }

      // Neither an abort nor a budget cut is evidence about the tests: this
      // mutant reached no verdict, so it and every mutant after it are notRun.
      if (opts.signal?.aborted) { aborted = true; notRun = mutants.length - i; break; }
      if (cutByBudget) { budgetExhausted = !spawnFailure; notRun = mutants.length - i; break; }

      const durationMs = Date.now() - t0;
      outcomes.push({ mutant, status, durationMs, exitCode, reason, ...(invalidCause ? { invalidCause } : {}) });
      if (status === 'survived') survived += 1;
      else if (status === 'invalid') invalid += 1;
      else if (status === 'timeout') { timeouts += 1; killed += 1; }
      else killed += 1;
      opts.onProgress?.({ phase: 'mutant', index: i + 1, total: mutants.length, durationMs, mutantId: mutant.id, status });
    }

    return build();
  } catch (error) {
    // An operational failure does not erase earlier verdicts or prove a kill.
    aborted = opts.signal?.aborted === true;
    notRun = mutants.length - outcomes.length;
    baselineError = `mutation execution failed: ${error instanceof Error ? error.message : String(error)}`;
    return build();
  } finally {
    for (const [absPath, content] of originals) {
      try { writeFileSync(absPath, content); } catch { /* best effort — the sandbox is disposable */ }
    }
  }
}
