import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { overLimitReason, reviewMaxDiffChars } from '@kernlang/agon-support-verification';
import { ensureAgonHome, RUNS_DIR, appendMessage, tracker, scanProjectContext, readOnlyDiff, diffLineCount, diffFileCount, buildCritiquePrompt, spawnWithTimeout, resolveWorkingDir, formatChatContextForPrompt, getCoreWorkflowRegistry, compileWorkflowSpec, verifyWorkflowExecutionPlanFlow, verifyWorkflowRunFlow, throwWorkflowConformance, createWorkflowRun, appendWorkflowPhaseEvent } from '@kernlang/agon-core';
import type { WorkflowConformanceIssue, WorkflowPhaseEventType, WorkflowRun } from '@kernlang/agon-core';
import { ENGINE_COLORS } from '../blocks/output-format.js';
import type { Dispatch, HandlerContext } from './types.js';
import { buildAgentApprovalCallback } from './agent.js';
import { allowedEngines, assertEngineMaySee, engineRefusal, soloReviewWarning } from './engine-policy.js';
import { asLiveTodos } from '../signals/todos.js';

export async function handlePipeline(input: string, dispatch: Dispatch, ctx: HandlerContext, fitnessCmd?: string, opts?: {quiet?:boolean,reviewEngines?:string[]}): Promise<void> {
  const abort = new AbortController();
  try {
    ensureAgonHome();
    const cwd = resolveWorkingDir();
    const requestedReviewEngines = Array.from(new Set((opts?.reviewEngines ?? []).map((id: string) => ctx.registry.resolveId(String(id ?? '').trim())).filter(Boolean)));
    let agentIds: string[];
    try {
      allowedEngines({ cwd, engineIds: requestedReviewEngines, named: true });
      const allowed = allowedEngines({ cwd, engineIds: ctx.registry.agentCapableIds(ctx.config as any), named: false });
      agentIds = allowed.engines;
      if (allowed.leftOut) dispatch({ type: 'warning', message: allowed.leftOut });
    } catch (err) {
      dispatch({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      return;
    }

    // Resolve, compile, and verify the certified workflow spec.
    const registry = getCoreWorkflowRegistry();
    const spec = registry.require('agon.build-review-fix@v1');
    const plan = compileWorkflowSpec(spec);
    const flowIssues: WorkflowConformanceIssue[] = verifyWorkflowExecutionPlanFlow(plan);
    if (flowIssues.length > 0) throwWorkflowConformance(flowIssues, 'agon.build-review-fix@v1 flow verification failed');
    
    const runId = `pipeline-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let workflowRunClosed = false;
    let terminalStatus: 'completed' | 'failed' | 'cancelled' = 'completed';
    let terminalReason = '';
    let workflowTrackingFailed = false;
    const maxIterations = 3;
    let workflowRun: WorkflowRun = createWorkflowRun(plan, runId);
    const workflowIssuesFromError = (err: unknown): WorkflowConformanceIssue[] => {
      const issues = (err as { issues?: WorkflowConformanceIssue[] } | null)?.issues;
      if (Array.isArray(issues)) return issues;
      return [{ code: 'invalid-phase', message: err instanceof Error ? err.message : String(err), path: 'workflowRun' }];
    };
    const workflowUiType = (type: WorkflowPhaseEventType) => `workflow-phase-${type === 'started' ? 'started' : type === 'completed' ? 'completed' : type}`; 
    const emitWorkflowPhase = (phaseId: string, type: WorkflowPhaseEventType, iteration?: number, reason = '', extraData?: Record<string, unknown>) => {
      if (workflowTrackingFailed) return false;
      const data: Record<string, unknown> = {};
      if (typeof iteration === 'number' && iteration > 0) {
        data.iteration = iteration;
        data.iterationLimit = maxIterations;
      }
      if (reason) data.reason = reason;
      if (extraData) Object.assign(data, extraData);
      try {
        workflowRun = appendWorkflowPhaseEvent(workflowRun, phaseId, type, reason || undefined, Object.keys(data).length > 0 ? data : undefined);
      } catch (err) {
        workflowTrackingFailed = true;
        terminalStatus = 'failed';
        terminalReason = 'workflow-conformance-failed';
        dispatch({ type: 'workflow-run-conformance-failed', workflowId: spec.id, runId, issues: workflowIssuesFromError(err) } as any);
        dispatch({ type: 'error', message: `Workflow tracking failed: ${err instanceof Error ? err.message : String(err)}` });
        closeWorkflowRun(terminalStatus, terminalReason);
        return false;
      }
      dispatch({ type: workflowUiType(type), workflowId: spec.id, runId, phaseId, iteration, reason, status: workflowRun.status } as any);
      return true;
    };
    const phaseHasSuccessfulClosure = (phaseId: string) => workflowRun.events.some((event) => event.phaseId === phaseId && (event.type === 'completed' || event.type === 'skipped'));
    const skipWorkflowPhase = (phaseId: string, iteration: number, reason: string) => {
      if (!emitWorkflowPhase(phaseId, 'started', iteration, reason)) return false;
      return emitWorkflowPhase(phaseId, 'skipped', iteration, reason);
    };
    const closeWorkflowRun = (status: 'completed' | 'failed' | 'cancelled', reason = '') => {
      if (workflowRunClosed) return;
      const issues = verifyWorkflowRunFlow(workflowRun);
      if (issues.length > 0) {
        dispatch({ type: 'workflow-run-conformance-failed', workflowId: spec.id, runId, issues } as any);
      }
      workflowRunClosed = true;
      dispatch({ type: 'workflow-run-completed', workflowId: spec.id, runId, planId: plan.logicalPlanId, status, reason, workflowStatus: workflowTrackingFailed ? status : workflowRun.status } as any);
    };
    
    dispatch({ type: 'workflow-run-start', workflowId: spec.id, runId, planId: plan.logicalPlanId } as any);
    
    if (agentIds.length === 0) {
      dispatch({ type: 'error', message: 'No agent-capable engines available.' });
      terminalStatus = 'failed';
      terminalReason = 'no-agent-capable-engines';
      emitWorkflowPhase('build', 'started', undefined, terminalReason);
      emitWorkflowPhase('build', 'failed', undefined, terminalReason);
      closeWorkflowRun(terminalStatus, terminalReason);
      return;
    }
    
    const config = ctx.config;
    const preferred = config.forgeFixedStarter ?? 'claude';
    const buildEngine = agentIds.includes(preferred) ? preferred : agentIds[0];
    const availableRequestedReviewEngines = requestedReviewEngines.filter((id: string) => agentIds.includes(id));
    const reviewEngines = availableRequestedReviewEngines.length > 0
      ? availableRequestedReviewEngines
      : [agentIds.find((id: string) => id !== buildEngine) ?? buildEngine];
    const soloWarning = soloReviewWarning(cwd, buildEngine, reviewEngines);
    if (soloWarning) dispatch({ type: 'warning', message: soloWarning });
    const projectCtx = scanProjectContext(cwd, config.projectContext || undefined, config.contextFormat as 'plain' | 'kern');
    const outputDir = join(RUNS_DIR, `pipeline-${Date.now()}`);
    mkdirSync(outputDir, { recursive: true });
    
    const sessionHistory = formatChatContextForPrompt(ctx.chatSession, {
      maxMessages: 10,
      maxChars: 6_000,
      maxMessageChars: 700,
      maxSummaryChars: 3_000,
    });
    
    const quiet = opts?.quiet ?? false;
    
    ctx.setActiveAbort(abort);
    
    if (!quiet) {
      dispatch({ type: 'header', title: `Pipeline: ${buildEngine} builds → ${reviewEngines.join(', ')} review` });
      dispatch({ type: 'info', message: `Task: ${input}` });
      if (fitnessCmd) dispatch({ type: 'info', message: `Fitness: ${fitnessCmd}` });
    }
    
    let iteration = 0;
    let lastReviewFeedback = '';
    let pendingFitnessFailure = false;
    let pendingFixPhase = false;
    let lastFitnessPassed = false;
    
    while (iteration < maxIterations) {
      iteration++;
      lastFitnessPassed = false;
      if (abort.signal.aborted) {
        terminalStatus = 'cancelled';
        terminalReason = 'aborted-before-iteration';
        emitWorkflowPhase(pendingFixPhase ? 'fix' : 'build', 'cancelled', iteration, terminalReason);
        break;
      }
    
      // ── Step 1: Build ──
      const buildPhaseId = pendingFixPhase ? 'fix' : 'build';
      if (!emitWorkflowPhase(buildPhaseId, 'started', iteration)) break;
      const buildColor = (ENGINE_COLORS as Record<string, number>)[buildEngine] ?? 124;
      dispatch({ type: 'spinner-start', message: `[${iteration}/${maxIterations}] ${buildEngine} building…`, color: buildColor });
    
      const buildPrompt = [
        projectCtx ? `## PROJECT CONTEXT\n${projectCtx}` : '',
        sessionHistory ? `## SESSION HISTORY (recent messages)\n${sessionHistory}` : '',
        `## TASK\n${input}`,
        lastReviewFeedback ? `## REVIEW FEEDBACK FROM PREVIOUS ITERATION\nAddress these issues:\n${lastReviewFeedback}` : '',
        fitnessCmd ? `## FITNESS TEST\nRun this to verify: \`${fitnessCmd}\`` : '',
        `## CONSTRAINTS\n- You have full tool access. Read files, edit code, run commands.\n- Modify only what's necessary.\n- ${fitnessCmd ? 'Run the fitness test and iterate until it passes.' : 'Exit when the task is complete.'}`,
      ].filter(Boolean).join('\n\n');
    
      try {
        assertEngineMaySee(cwd, buildEngine);
        const engine = ctx.registry.get(buildEngine);
        if (ctx.adapter.dispatchAgent) {
          await ctx.adapter.dispatchAgent({
            engine,
            prompt: buildPrompt,
            cwd,
            mode: 'agent',
            timeout: config.agentTimeout ?? 600,
            outputDir,
            signal: abort.signal,
            onApproval: buildAgentApprovalCallback(dispatch, ctx, buildEngine),
            onTodos: (todos: { id: string; text: string; state: string }[]) => dispatch({ type: 'todos-set', todos: asLiveTodos(todos) }),
            permissionMode: (config as any).permissionMode ?? 'ask',
            allowedCommands: (config as any).allowedCommands ?? [],
            toolPermissions: (config as any).toolPermissions ?? {},
          });
        } else {
          await ctx.adapter.dispatch({
            engine,
            prompt: buildPrompt,
            cwd,
            mode: 'review',
            timeout: engine.timeout,
            outputDir,
            signal: abort.signal,
          });
        }
      } catch (err) {
        dispatch({ type: 'spinner-stop' });
        dispatch({ type: 'error', message: `Build failed: ${err instanceof Error ? err.message : String(err)}` });
        emitWorkflowPhase(buildPhaseId, 'failed', iteration, `${buildPhaseId}-failed`);
        terminalStatus = 'failed';
        terminalReason = `${buildPhaseId}-failed`;
        break;
      }
    
      if (buildPhaseId !== 'fix') {
        if (!emitWorkflowPhase(buildPhaseId, 'completed', iteration)) {
          dispatch({ type: 'spinner-stop' });
          break;
        }
      }
      pendingFixPhase = false;
      dispatch({ type: 'spinner-stop' });
      if (abort.signal.aborted) {
        terminalStatus = 'cancelled';
        terminalReason = 'aborted-after-build';
        emitWorkflowPhase(buildPhaseId === 'fix' ? 'fix' : 'review', 'cancelled', iteration, terminalReason);
        break;
      }
    
      // ── Check diff (read-only — don't stage unrelated files) ──
      const diff = readOnlyDiff(cwd);
      const lines = diffLineCount(diff);
      const files = diff ? diff.split('\n').filter((l: string) => l.startsWith('diff --git')).length : 0;
    
      if (!diff || lines === 0) {
        dispatch({ type: 'warning', message: `[${iteration}] ${buildEngine} made no changes.` });
        if (buildPhaseId === 'fix') {
          if (!emitWorkflowPhase('fix', 'completed', iteration)) break;
        } else {
          if (!skipWorkflowPhase('review', iteration, 'no-changes')) break;
          if (!skipWorkflowPhase('fix', iteration, 'no-changes')) break;
        }
        terminalStatus = 'completed';
        terminalReason = 'no-changes';
        break;
      }
    
      dispatch({ type: 'info', message: `[${iteration}] ${buildEngine}: ${files} file(s), ${lines} line(s) changed` });
    
      // ── Step 2: Fitness test (if provided) ──
      let fitnessFailedThisIteration = false;
      if (fitnessCmd) {
        dispatch({ type: 'spinner-start', message: `[${iteration}] Running fitness: ${fitnessCmd.slice(0, 50)}` });
        try {
          const fitnessResult = await spawnWithTimeout({
            command: '/bin/sh',
            args: ['-c', fitnessCmd],
            cwd,
            timeout: 120000,
          });
          dispatch({ type: 'spinner-stop' });
          if (fitnessResult.exitCode === 0) {
            dispatch({ type: 'success', message: `[${iteration}] Fitness passed!` });
            pendingFitnessFailure = false;
            lastFitnessPassed = true;
            if (buildPhaseId === 'fix') {
              if (!emitWorkflowPhase('fix', 'completed', iteration, '', { deferCompletion: true })) break;
              lastReviewFeedback = '';
            } else {
              if (!skipWorkflowPhase('review', iteration, 'fitness-passed')) break;
              if (!skipWorkflowPhase('fix', iteration, 'fitness-passed')) break;
              terminalStatus = 'completed';
              terminalReason = 'fitness-passed';
              break;
            }
          } else {
            dispatch({ type: 'warning', message: `[${iteration}] Fitness failed (exit ${fitnessResult.exitCode})` });
            fitnessFailedThisIteration = true;
            pendingFitnessFailure = true;
            if (fitnessResult.stderr.trim()) {
              lastReviewFeedback = `Fitness test failed:\n${fitnessResult.stderr.trim().slice(0, 2000)}`;
            } else {
              lastReviewFeedback = `Fitness test failed with exit ${fitnessResult.exitCode}.`;
            }
          }
        } catch (err) {
          dispatch({ type: 'spinner-stop' });
          dispatch({ type: 'warning', message: `[${iteration}] Fitness command failed: ${err instanceof Error ? err.message : String(err)}` });
          fitnessFailedThisIteration = true;
          pendingFitnessFailure = true;
          lastReviewFeedback = `Fitness command failed: ${err instanceof Error ? err.message : String(err)}`;
        }
        if (fitnessFailedThisIteration && iteration >= maxIterations) {
          if (buildPhaseId === 'fix') {
            if (!emitWorkflowPhase('fix', 'failed', iteration, 'fitness-exhausted')) break;
          } else {
            if (!skipWorkflowPhase('review', iteration, 'fitness-failed-at-iteration-limit')) break;
            if (!emitWorkflowPhase('fix', 'failed', iteration, 'fitness-exhausted')) break;
          }
          terminalStatus = 'failed';
          terminalReason = 'fitness-exhausted';
          break;
        }
      }
    
      if (buildPhaseId === 'fix') {
        if (fitnessFailedThisIteration) {
          if (!emitWorkflowPhase('fix', 'completed', iteration, 'fitness-failed-before-review', { deferCompletion: true })) break;
        } else if (!fitnessCmd) {
          if (!emitWorkflowPhase('fix', 'completed', iteration, '', { deferCompletion: true })) break;
        }
      }
    
      // ── Step 3: Review (one or more engines, in parallel) ──
      const activeReviewEngines = reviewEngines.filter((id: string) => id !== buildEngine || reviewEngines.length === 1);
      if (activeReviewEngines.length === 0) {
        if (!skipWorkflowPhase('review', iteration, 'no-review-engine')) break;
        if (!emitWorkflowPhase('fix', 'started', iteration, 'no-review-engine')) break;
        if (!emitWorkflowPhase('fix', 'failed', iteration, 'no-review-engine')) break;
        terminalStatus = 'failed';
        terminalReason = 'no-review-engine';
        break;
      }
    
      if (!emitWorkflowPhase('review', 'started', iteration)) break;
      const policyRefusal = engineRefusal(cwd, activeReviewEngines);
      const reviewRefusal = policyRefusal ?? overLimitReason(`The iteration ${iteration} diff`, diff, reviewMaxDiffChars(ctx.config));
      if (reviewRefusal) {
        const reason = policyRefusal ? 'repository-policy' : 'diff-over-review-limit';
        dispatch({ type: policyRefusal ? 'error' : 'warning', message: reviewRefusal });
        if (!emitWorkflowPhase('review', 'failed', iteration, reason)) break;
        terminalStatus = 'failed';
        terminalReason = reason;
        break;
      }
      dispatch({ type: 'spinner-start', message: `[${iteration}] ${activeReviewEngines.join(', ')} reviewing in parallel…`, color: 214 });
    
      const critiquePrompt = buildCritiquePrompt({
        winnerEngine: buildEngine,
        diff,
        maxCritiques: 3,
      });
    
      try {
        const reviewResults = await Promise.allSettled(activeReviewEngines.map(async (reviewEngine: string) => {
          const reviewResult = await ctx.adapter.dispatch({
            engine: ctx.registry.get(reviewEngine),
            prompt: critiquePrompt,
            cwd,
            mode: 'exec',
            timeout: 60,
            outputDir,
            signal: abort.signal,
          });
          return { reviewEngine, reviewOutput: reviewResult.stdout.trim() };
        }));
        dispatch({ type: 'spinner-stop' });
    
        // Parse structured critiques — only iterate on blocking issues
        let hasBlockingIssues = false;
        const blockingFeedback: string[] = [];
        let completedReviews = 0;
        for (const reviewResult of reviewResults) {
          if (reviewResult.status === 'rejected') {
            dispatch({ type: 'warning', message: `[${iteration}] Review failed: ${reviewResult.reason instanceof Error ? reviewResult.reason.message : String(reviewResult.reason)}` });
            continue;
          }
          const { reviewEngine, reviewOutput } = reviewResult.value;
          if (!reviewOutput) { dispatch({ type: 'warning', message: `[${iteration}] ${reviewEngine} returned no review output.` }); continue; }
          completedReviews++;
          const reviewColor = (ENGINE_COLORS as Record<string, number>)[reviewEngine] ?? 124;
          let engineBlocking = false;
          try {
            const allMatches = [...reviewOutput.matchAll(/\[[\s\S]*?\]/g)];
            const jsonStr = allMatches.length > 0 ? allMatches[allMatches.length - 1][0] : null;
            if (jsonStr) {
              const parsed = JSON.parse(jsonStr) as Array<{blocking?: boolean; problem?: string}>;
              engineBlocking = parsed.some((c) => c.blocking === true);
              if (!engineBlocking && parsed.length > 0) {
                dispatch({ type: 'info', message: `[${iteration}] ${reviewEngine}: ${parsed.length} nit(s), no blocking issues.` });
              }
            }
          } catch (_parseErr) {
            // Fallback to string heuristic if JSON parse fails
            engineBlocking = reviewOutput.length > 10 && !reviewOutput.includes('[]');
          }
    
          if (engineBlocking) {
            hasBlockingIssues = true;
            blockingFeedback.push(`## ${reviewEngine}\n\n${reviewOutput}`);
            if (!quiet) {
              dispatch({ type: 'engine-block', engineId: reviewEngine, color: reviewColor, content: reviewOutput });
            }
          } else if (!reviewOutput.includes('[]') && !quiet) {
            dispatch({ type: 'engine-block', engineId: reviewEngine, color: reviewColor, content: reviewOutput });
          }
        }
    
        if (completedReviews === 0) {
          dispatch({ type: 'warning', message: `[${iteration}] No review output returned — accepting build as-is.` });
          if (pendingFitnessFailure) {
            if (!emitWorkflowPhase('review', 'failed', iteration, 'no-review-output-after-fitness-failure')) break;
            terminalStatus = 'failed';
            terminalReason = 'no-review-output-after-fitness-failure';
            break;
          }
          if (!emitWorkflowPhase('review', 'completed', iteration)) break;
          if (!skipWorkflowPhase('fix', iteration, 'no-review-output')) break;
          terminalStatus = 'completed';
          terminalReason = 'no-review-output';
          break;
        }
    
        if (!hasBlockingIssues) {
          dispatch({ type: 'success', message: `[${iteration}] ${activeReviewEngines.join(', ')} approved — no blocking issues.` });
          if (pendingFitnessFailure) {
            dispatch({ type: 'info', message: `[${iteration}] Fitness still requires a fix iteration.` });
            if (iteration >= maxIterations) {
              if (!emitWorkflowPhase('review', 'failed', iteration, 'fitness-exhausted')) break;
              terminalStatus = 'failed';
              terminalReason = 'fitness-exhausted';
              break;
            }
            if (!emitWorkflowPhase('review', 'completed', iteration, '', { deferCompletion: true })) break;
            pendingFixPhase = true;
            continue;
          }
          if (!emitWorkflowPhase('review', 'completed', iteration)) break;
          if (!phaseHasSuccessfulClosure('fix')) {
            if (!skipWorkflowPhase('fix', iteration, 'no-blocking-review-issues')) break;
          }
          terminalStatus = 'completed';
          terminalReason = 'review-approved';
          break;
        }
    
        dispatch({ type: 'info', message: `[${iteration}] Review found blocking issues — fixing…` });
        lastReviewFeedback = [lastReviewFeedback, blockingFeedback.join('\n\n---\n\n')].filter(Boolean).join('\n\n---\n\n');
        if (iteration >= maxIterations) {
          if (!emitWorkflowPhase('review', 'failed', iteration, 'review-blocked-at-iteration-limit')) break;
          terminalStatus = 'failed';
          terminalReason = 'review-blocked-at-iteration-limit';
          break;
        }
        if (!emitWorkflowPhase('review', 'completed', iteration, '', { deferCompletion: true })) break;
        pendingFixPhase = true;
        // Continue to next iteration with review feedback
      } catch (err) {
        dispatch({ type: 'spinner-stop' });
        dispatch({ type: 'warning', message: `[${iteration}] Review failed: ${err instanceof Error ? err.message : String(err)} — accepting build as-is.` });
        if (!emitWorkflowPhase('review', 'failed', iteration, 'review-failed')) break;
        terminalStatus = 'failed';
        terminalReason = 'review-failed';
        break;
      }
    }
    
    // ── Summary + auto-escalation ──
    const finalDiff = readOnlyDiff(cwd);
    const finalLines = diffLineCount(finalDiff);
    const finalFiles = diffFileCount(cwd);
    
    // Check if fitness passed on last iteration
    let fitnessPassed = !fitnessCmd || lastFitnessPassed;
    if (terminalStatus === 'completed' && fitnessCmd && finalLines > 0 && !lastFitnessPassed) {
      try {
        const finalFitness = await spawnWithTimeout({
          command: '/bin/sh',
          args: ['-c', fitnessCmd],
          cwd,
          timeout: 120000,
        });
        fitnessPassed = finalFitness.exitCode === 0;
      } catch (err) {
        console.warn(`[agon] final fitness check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    
    if (terminalStatus === 'completed' && fitnessCmd && finalLines > 0 && !fitnessPassed) {
      terminalStatus = 'failed';
      terminalReason = iteration >= maxIterations ? 'fitness-exhausted' : 'fitness-failed';
      if (workflowRun.status !== 'completed' && workflowRun.status !== 'failed' && workflowRun.status !== 'cancelled') {
        const hasReviewClosure = workflowRun.events.some((event) => event.phaseId === 'review' && (event.type === 'completed' || event.type === 'skipped'));
        emitWorkflowPhase(hasReviewClosure ? 'fix' : 'review', 'failed', iteration || undefined, terminalReason);
      }
    }
    closeWorkflowRun(terminalStatus, terminalReason);
    
    if (terminalStatus === 'failed') {
      dispatch({ type: 'warning', message: `Pipeline ended with status failed${terminalReason ? ` (${terminalReason})` : ''}.` });
      if (fitnessCmd && iteration >= maxIterations) {
        dispatch({ type: 'warning', message: `Pipeline exhausted ${maxIterations} iterations without passing fitness.` });
        dispatch({ type: 'info', message: `Escalating → forge competition. Run: /forge ${input} test with ${fitnessCmd}` });
        appendMessage(ctx.chatSession, { role: 'engine', engineId: 'pipeline', content: `Pipeline failed after ${maxIterations} iterations. Suggested escalation to forge.`, timestamp: new Date().toISOString() });
      }
    } else if (terminalStatus === 'cancelled') {
      dispatch({ type: 'warning', message: 'Pipeline cancelled.' });
    } else if (finalLines > 0 && (!fitnessCmd || fitnessPassed)) {
      dispatch({ type: 'success', message: `Pipeline complete: ${finalFiles} file(s), ${finalLines} line(s) changed in ${iteration} iteration(s)` });
      appendMessage(ctx.chatSession, { role: 'user', content: input, timestamp: new Date().toISOString() });
      appendMessage(ctx.chatSession, { role: 'engine', engineId: buildEngine, content: `Pipeline: ${finalFiles} files, ${finalLines} lines in ${iteration} iteration(s)`, timestamp: new Date().toISOString() });
      tracker.record(buildEngine, { prompt: input, response: `pipeline:${finalLines}lines` });
    } else if (finalLines === 0) {
      dispatch({ type: 'info', message: 'Pipeline complete — no changes made.' });
    } else {
      dispatch({ type: 'success', message: `Pipeline complete: ${finalFiles} file(s), ${finalLines} line(s) changed in ${iteration} iteration(s)` });
      appendMessage(ctx.chatSession, { role: 'user', content: input, timestamp: new Date().toISOString() });
      appendMessage(ctx.chatSession, { role: 'engine', engineId: buildEngine, content: `Pipeline: ${finalFiles} files, ${finalLines} lines`, timestamp: new Date().toISOString() });
      tracker.record(buildEngine, { prompt: input, response: `pipeline:${finalLines}lines` });
    }
  } finally {
    dispatch({ type: 'spinner-stop' });
    ctx.setActiveAbort(null);
  }
}
