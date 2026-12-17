import type { OsSandbox } from '@kernlang/agon-support-worktree';

import type { SourceTree } from './bundle.js';
import type { DriverRule } from './driver-run.js';
import type { RunOutcome, Runner, TestRun } from './execute.js';
import type { HarnessParameters } from './protocol.js';
import type { Planting } from './prove.js';
import type { SavedReplay } from './replay.js';
import type { Rule } from './rules.js';
import type { Untested } from './target.js';

/** Everything needed to run a rule later without the repository: file names without folders, and their content. */
export type Program = Readonly<Record<string, string | Uint8Array>>;

export type BuildResult =
  /** `imports` is what the rule needed in the end, when that is not what the engine wrote. */
  | { readonly ok: true; readonly program: Program; readonly imports?: readonly string[] }
  | { readonly ok: false; readonly reason: string };

export type Execute = (parameters: Omit<HarnessParameters, 'timeLimitMs'>) => Promise<RunOutcome>;

/** `hint` says what else the user has to do before the test can run. */
export interface TestFile { readonly name: string; readonly source: string; readonly missing: readonly string[]; readonly hint?: string }

export interface Examined {
  /** Files that no rule can be about, with the reason. */
  readonly unusable: readonly Untested[];
  readonly notes: readonly string[];
}

/** All that depends on the language of the tested code. Nothing outside an implementation may assume one. */
export interface LanguageSupport {
  /** The id of its profile in `LANGUAGE_PROFILES`. */
  readonly id: string;
  /** The rule is run step by step by a program in its own language, and its random values are data. Otherwise the whole rule is code. */
  readonly usesDriver: boolean;
  /** Rules import the changed files under names of their own choice. */
  readonly namesModules: boolean;
  readonly reservedNames: ReadonlySet<string>;
  /** One rule of an answer as an example in JSON. */
  readonly ruleFormat: string;
  /** Tells an engine how the code parts of a rule run. */
  instructions(git: boolean): string;
  /** How unchanged code uses the changed files. */
  callersOf(tree: SourceTree, changed: readonly string[], sources: Iterable<string>, maxChars?: number): string;
  /** True for a test that could be about these files. */
  isTestOf(path: string, source: string, changed: readonly string[]): boolean;
  /** What the sandbox enforces while rules of this language run. */
  guarantees(sandbox: OsSandbox): readonly string[];
  /** Looks for the tools and loads every changed file before any engine is asked. */
  examine?(tree: SourceTree, paths: readonly string[], runner: Runner): Promise<Examined>;
  /** Build tools that keep running between builds end with the action. */
  session<T>(action: () => Promise<T>): Promise<T>;
  build(tree: SourceTree, rule: Rule, runner: Runner, replaced?: ReadonlyMap<string, string>): Promise<BuildResult>;
  /** Only the code under test, to tell a target that does not load from a rule that does not load. */
  buildTarget(tree: SourceTree, rule: Rule, runner: Runner): Promise<BuildResult>;
  /** Every call of the result uses a fresh process in the sandbox. */
  prepare(runner: Runner, program: Program, rule: DriverRule): Execute;
  readonly planting: Planting;
  /** A test for the project's own test runner that repeats exactly the saved steps. */
  testFile(rule: Rule, saved: SavedReplay, repoRoot: string, folder: string, suffix: string): TestFile;
  /** Runs such a test once in the sandbox and reports its failure. `path` is the place of the file in the tree, where it does not exist yet. */
  tryTestFile?(tree: SourceTree, rule: Rule, path: string, source: string, runner: Runner): Promise<TestRun>;
}
