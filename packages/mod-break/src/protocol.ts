import type { Encoded } from './inputs.js';

export const RESULT_FILE = 'result.json';

export interface HarnessParameters {
  readonly seed: number;
  readonly runs: number;
  readonly timeLimitMs: number;
  readonly path?: string;
  readonly replayPath?: string;
}

export interface RuleFailure {
  readonly code: string;
  readonly step: string;
  readonly expected: string;
  readonly actual: string;
}

/** `started` is written first and replaced at the end, so finding it means the process died while the rule was running. */
export type HarnessStatus = 'loaded' | 'started' | 'passed' | 'failed' | 'error' | 'interrupted';

export interface HarnessResult {
  readonly version: 1;
  readonly status: HarnessStatus;
  readonly runs: number;
  readonly steps: number;
  readonly path: string;
  readonly replayPath: string;
  readonly failure: RuleFailure | null;
  /** Steps of the failure, or of the only run when saved steps are repeated. */
  readonly executed: readonly string[];
  readonly blocked: readonly string[];
  readonly message: string;
  /** Only from drivers: how often a step was chosen but its condition did not hold. */
  readonly notApplicable?: number;
  /** Only from drivers: the steps of the failure with their encoded values. */
  readonly calls?: readonly DriverCall[];
}

export interface DriverCall { readonly step: number; readonly value: Encoded }

/** A failing run stops at the failing step, so a run that passes the same steps may go on with more. */
export function passesSteps(result: HarnessResult, steps: readonly string[]): boolean {
  return result.status === 'passed' && steps.every((step, index) => result.executed[index] === step);
}

/** Shrinking must stay on the failure that was found first. A smaller case that fails differently is another problem. */
export function sameProblem(left: RuleFailure, right: RuleFailure): boolean {
  const errorName = (failure: RuleFailure) => failure.code === 'crash' ? `${failure.step} ${failure.actual.split(':', 1)[0]}` : '';
  return left.code === right.code && errorName(left) === errorName(right);
}

export function replayPathOf(counterexample: unknown): string {
  const match = /\/\*replayPath=("[^"]*")\*\/$/.exec(String(counterexample));
  return match ? JSON.parse(match[1]!) as string : '';
}

const STATUSES: readonly string[] = ['loaded', 'started', 'passed', 'failed', 'error', 'interrupted'] satisfies HarnessStatus[];

const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isFailure(value: unknown): value is RuleFailure {
  return isRecord(value) && Object.keys(value).length === 4
    && [value.code, value.step, value.expected, value.actual].every(isText);
}

export function parseHarnessResult(text: string): HarnessResult {
  const value: unknown = JSON.parse(text);
  const valid = isRecord(value) && Object.keys(value).length === 10 && value.version === 1
    && isText(value.status) && STATUSES.includes(value.status)
    && isCount(value.runs) && isCount(value.steps)
    && isText(value.path) && isText(value.replayPath) && isText(value.message)
    && isTextList(value.executed) && isTextList(value.blocked)
    && (value.failure === null || isFailure(value.failure))
    && (value.status === 'failed') === (value.failure !== null);
  if (!valid) throw new Error('the result file does not have the expected shape');
  return value as unknown as HarnessResult;
}
