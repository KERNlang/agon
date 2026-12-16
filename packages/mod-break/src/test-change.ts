import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { InvocationContext, ModServices, RunRecordHandle } from '@kernlang/agon-mod-api';

import { git } from './git.js';
import type { Command } from './options.js';
import { guessedSettings, readProjectFile } from './project-file.js';
import type { ProjectFile } from './project-file.js';
import { createReport } from './report.js';
import type { BreakReport, MemoryReport } from './report.js';
import { runBreak } from './run-break.js';
import { memoryAfter, memoryKey, parseWindow, planSince, readMemory, storeMemory } from './since.js';
import type { Memory } from './since.js';
import { resolveTarget } from './target.js';

export type Announce = (message: string) => void;

async function runTarget(
  command: Command, target: string | undefined, project: ProjectFile | null, engineIds: readonly string[] | undefined,
  services: ModServices, context: InvocationContext, runDir: string, onProgress: Announce,
): Promise<BreakReport> {
  const { base, maxDiffChars, seed, models } = command;
  return runBreak({ ...command.limits, target, base, maxDiffChars, seed, models, engineIds, project, runDir }, { engines: services.engines, context, onProgress });
}

const saveReport = (runDir: string, report: BreakReport): void => writeFileSync(join(runDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);

async function testSince(
  command: Command, project: ProjectFile | null, engineIds: readonly string[] | undefined, repoRoot: string,
  services: ModServices, context: InvocationContext, runDir: string, onProgress: Announce,
): Promise<BreakReport> {
  const windowMs = parseWindow(command.value);
  const key = memoryKey(repoRoot);
  const before: Memory = command.again ? { marker: null, notTested: [] } : await readMemory(services.state, key);
  const plan = planSince(repoRoot, windowMs, before, (target) => {
    const { modules, untested } = resolveTarget(context.cwd, target, undefined, command.maxDiffChars, project);
    return { testable: Object.keys(modules).length > 0, untested };
  });
  const ran = plan.target
    ? await runTarget(command, plan.target, project, engineIds, services, context, runDir, onProgress)
    : createReport({
      status: 'nothing-to-test', reason: 'no new commit has code that can be tested', complete: true, target: null, proposers: [], rules: [],
      isolation: [], leftOut: [], untested: [], guessed: guessedSettings(project, command.limits), notes: project?.notes ?? [], seed: 0,
    });
  const after = memoryAfter(plan, ran.complete);
  if (!command.again) await storeMemory(services.state, key, repoRoot, before, after);
  const memory: MemoryReport = { testedUpTo: after.marker, newerCommits: plan.newerCommits, notTested: after.notTested };
  const isOpen = memory.newerCommits > 0 || memory.notTested.length > 0;
  const report: BreakReport = {
    ...ran, memory, exitCode: ran.exitCode === 0 && isOpen ? 3 : ran.exitCode,
    notes: [...ran.notes, ...plan.notes, ...command.again ? ['--again was used, so the remembered commit did not change'] : []],
  };
  saveReport(runDir, report);
  return report;
}

export interface TestRun { readonly report: BreakReport; readonly runDir: string }

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** A cancelled run is recorded too, so the record uses a signal of its own. */
async function finishRun(
  services: ModServices, run: RunRecordHandle, context: InvocationContext, result: { readonly label?: string; readonly engines: string[]; readonly ok: boolean; readonly summary: string },
): Promise<void> {
  await services.runs!.finish(run, { mode: 'break', label: '', startedAt: run.startedAt, endedAt: new Date().toISOString(), ...result }, { ...context, signal: new AbortController().signal });
}

export async function testChange(command: Command, services: ModServices, context: InvocationContext, onProgress: Announce): Promise<TestRun> {
  if (!services.runs) throw new Error('This host cannot store runs');
  const repoRoot = git(context.cwd, ['rev-parse', '--show-toplevel']).trim();
  const project = readProjectFile(repoRoot);
  const engineIds = command.engineIds && (await services.engines.resolveRequested?.(command.engineIds, context) ?? command.engineIds);
  const run = await services.runs.start('break', command.label, context);
  const test = command.action === 'since'
    ? testSince(command, project, engineIds, repoRoot, services, context, run.path, onProgress)
    : runTarget(command, command.target, project, engineIds, services, context, run.path, onProgress);
  const report = await test.catch(async (error: unknown) => {
    await finishRun(services, run, context, { engines: [], ok: false, summary: messageOf(error) })
      .catch((unrecorded: unknown) => { console.warn(`[agon] break: could not record the failed run: ${messageOf(unrecorded)}`); });
    throw error;
  });
  await finishRun(services, run, context, {
    label: report.target?.label ?? '', engines: [...report.proposers], ok: report.status === 'completed' || report.status === 'nothing-to-test', summary: report.headline,
  });
  return { report, runDir: run.path };
}
