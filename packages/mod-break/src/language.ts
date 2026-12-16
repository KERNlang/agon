import type { SourceTree } from './bundle.js';
import type { RunOutcome, Runner } from './execute.js';
import type { HarnessParameters } from './protocol.js';
import type { PlantedBug } from './prove.js';
import type { SavedReplay } from './replay.js';
import type { Rule } from './rules.js';

/** Everything needed to run a rule later without the repository: file names without folders, and their content. */
export type Program = Readonly<Record<string, string | Uint8Array>>;

export type BuildResult =
  | { readonly ok: true; readonly program: Program }
  | { readonly ok: false; readonly reason: string };

export type Execute = (parameters: Omit<HarnessParameters, 'timeLimitMs'>) => Promise<RunOutcome>;

export interface TestFile { readonly name: string; readonly source: string; readonly missing: readonly string[] }

/** All that depends on the language of the tested code. Nothing outside an implementation may assume one. */
export interface LanguageSupport {
  /** The id of its profile in `LANGUAGE_PROFILES`. */
  readonly id: string;
  /** Tells an engine how the code parts of a rule run. */
  instructions(git: boolean): string;
  /** How unchanged code uses the changed files. */
  callersOf(tree: SourceTree, changed: readonly string[], sources: Iterable<string>): string;
  /** Build tools that keep running between builds end with the action. */
  session<T>(action: () => Promise<T>): Promise<T>;
  build(tree: SourceTree, rule: Rule, replaced?: ReadonlyMap<string, string>): Promise<BuildResult>;
  /** Only the code under test, to tell a target that does not load from a rule that does not load. */
  buildTarget(tree: SourceTree, rule: Rule): Promise<BuildResult>;
  /** Every call of the result uses a fresh process in the sandbox. */
  prepare(runner: Runner, program: Program): Execute;
  plantBugs(rule: Rule, source: string, changedLines: readonly number[], limit: number): PlantedBug[];
  /** A test for the project's own test runner that repeats exactly the saved steps. */
  testFile(rule: Rule, saved: SavedReplay, repoRoot: string, folder: string, suffix: string): TestFile;
}
