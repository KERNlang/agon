import { lt, major, valid } from 'semver';

/** A newer host must be able to read generations of earlier releases, or `agon update` cannot start and migrate them. */
export function isEarlierCompatibleKernel(generationVersion: string, hostVersion: string): boolean {
  return valid(generationVersion) !== null && valid(hostVersion) !== null
    && major(generationVersion) === major(hostVersion) && lt(generationVersion, hostVersion);
}

export function canReadKernelGeneration(generationVersion: string, hostVersion: string): boolean {
  return generationVersion === hostVersion || isEarlierCompatibleKernel(generationVersion, hostVersion);
}
