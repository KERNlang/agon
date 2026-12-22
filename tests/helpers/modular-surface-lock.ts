import {
  AGON_RUNTIME_VERSION,
  createFirstPartyModCatalog,
  resolveDesiredState,
  sha256Canonical,
  type CanonicalModLock,
  type DesiredModState,
} from '../../packages/mod-kernel/src/index.js';

export async function surfaceLockFor(
  state: DesiredModState,
  release: { readonly kernelVersion?: string; readonly packageVersion?: string } = {},
): Promise<CanonicalModLock> {
  const catalog = createFirstPartyModCatalog();
  const activeIds = [...resolveDesiredState(catalog, state).effectivePackages].sort();
  const packages = await Promise.all(activeIds.map(async (id, resolutionOrder) => {
    const definition = catalog.packagesById.get(id)!;
    const loaded = definition.class === "user-toggleable-mod-package" ? await import(id) : undefined;
    const bundled = loaded?.MANIFEST ?? {
      id,
      version: "0.0.0-slice.6",
      dependencies: { required: definition.dependencies.map((dependency) => ({ id: dependency })) },
    };
    const manifest = release.packageVersion ? { ...bundled, version: release.packageVersion } : bundled;
    const manifestHash = sha256Canonical(manifest);
    return Object.freeze({
      id: manifest.id,
      version: manifest.version,
      source: "bundled" as const,
      sourceLocator: id,
      contentHash: manifestHash,
      manifestHash,
      platform: (process.platform + "-" + process.arch) as "darwin-arm64",
      enabled: true,
      resolutionOrder,
      dependencies: Object.freeze(manifest.dependencies.required.map(({ id: dependency }: { id: string }) => dependency).sort()),
      trustRecordId: "bundled:" + id,
      grantRecordIds: Object.freeze([]),
    });
  }));
  const kernelVersion = release.kernelVersion ?? AGON_RUNTIME_VERSION;
  const desiredStateHash = sha256Canonical(state);
  const graphHash = sha256Canonical({ kernelVersion, apiVersion: kernelVersion, desiredStateHash, packages });
  return Object.freeze({
    schemaVersion: 1,
    kernelVersion,
    apiVersion: kernelVersion,
    desiredStateHash,
    graphHash,
    packages: Object.freeze(packages),
  });
}
