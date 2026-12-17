import { repositoryEngineLimits } from '@kernlang/agon-support-verification';
import type { EngineLimit } from '@kernlang/agon-support-verification';

import { PROJECT_FILE } from './project-file.js';
import type { ProjectFile } from './project-file.js';

/** The settings of the repository can only take engines away. Throws when no engine may see the code. */
export function engineLimits(repoRoot: string, project: ProjectFile | null, commits: readonly string[] = []): EngineLimit[] {
  return [...repositoryEngineLimits(repoRoot, commits), ...project?.engines ? [{ source: PROJECT_FILE, allowed: project.engines }] : []];
}
