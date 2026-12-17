import type { EngineDescription, InvocationContext, Json, ModServices, RunRecordHandle } from '@kernlang/agon-mod-api';
import { join } from 'node:path';
import {
  describeLimits,
  refusedBy,
  routeReviewers,
  serializeReviewRoutingManifest,
  unknownEngineNames,
  type EngineLimit,
  type ReviewRiskRequest,
  type ReviewRoutingEngine,
  type ReviewRoutingManifest,
} from '@kernlang/agon-support-verification';

type Input = Record<string, Json>;
type Rejected = { readonly error: string };

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const RISKS: readonly ReviewRiskRequest[] = ['auto', 'low', 'medium', 'high'];
export const ROUTING_MANIFEST_FILE = 'review-routing.json';

export interface RoutedPanel {
  readonly engines: string[];
  readonly manifest: ReviewRoutingManifest;
  readonly identitiesVerifiable: boolean;
  readonly warnings: string[];
  /** The panel is small because of the repository's own settings, so the shortfall is reported and does not stop the review. */
  readonly shortfallAllowed: boolean;
}

export function isExplicitPanel(input: Input): boolean {
  return input.engine !== undefined || input.engines !== undefined;
}

export async function resolveExplicitPanel(
  input: Input,
  context: InvocationContext,
  services: ModServices,
  limits: readonly EngineLimit[],
): Promise<string[] | Rejected> {
  const resolved = await resolvePanelNames(input, context, services);
  if (!Array.isArray(resolved)) return resolved;
  const refused = resolved.filter(id => refusedBy(limits, id));
  if (!refused.length) return resolved;
  return { error: `Refusing to send this code to ${refused.join(', ')}: ${await limitsText(limits, [], context, services)}. Nothing was sent.` };
}

async function limitsText(limits: readonly EngineLimit[], active: readonly string[], context: InvocationContext, services: ModServices): Promise<string> {
  const unknown = await unknownEngineNames(limits, active, services.engines, context);
  return `${describeLimits(limits)}${unknown ? ` (${unknown})` : ''}`;
}

async function resolvePanelNames(
  input: Input,
  context: InvocationContext,
  services: ModServices,
): Promise<string[] | Rejected> {
  if (input.engine !== undefined && input.engines !== undefined) {
    return { error: 'Use either --engine or --engines, not both.' };
  }
  const requested = input.engine !== undefined
    ? [text(input.engine)]
    : typeof input.engines === 'string' ? input.engines.split(',').map(text) : [];
  if (!requested.length || requested.some(id => !id)) {
    return { error: 'An explicit Review engine list cannot be empty.' };
  }
  try {
    if (services.engines.resolveRequested) {
      return [...await services.engines.resolveRequested(requested, context)];
    }
    let active: string[] = [];
  try {
    active = services.engines.listActive ? [...await services.engines.listActive(context)] : [];
  } catch (error) {
    return { error: `Could not list active engines: ${error instanceof Error ? error.message : String(error)}` };
  }
    const unknown = requested.filter(id => !active.includes(id));
    if (unknown.length) return { error: `Unknown or inactive review engines: ${unknown.join(', ')}` };
    return [...new Set(requested)];
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function toRoutingEngine(id: string, description: EngineDescription | undefined): ReviewRoutingEngine {
  if (!description) return { engine: { id }, backend: 'api' };
  return {
    engine: {
      id: description.id,
      ...(description.binary ? { binary: description.binary } : {}),
      ...(description.apiBaseUrl ? { api: { baseUrl: description.apiBaseUrl } } : {}),
    },
    backend: description.backend,
  };
}

async function describeEngines(
  ids: readonly string[],
  context: InvocationContext,
  services: ModServices,
): Promise<Map<string, EngineDescription> | string> {
  if (!services.engines.describe) return 'host cannot describe engines';
  try {
    const described = await services.engines.describe(ids, context);
    return new Map(described.map(entry => [entry.id, entry]));
  } catch (error) {
    return `engine describe failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function routeReviewPanel(
  input: Input,
  diff: string,
  context: InvocationContext,
  services: ModServices,
  limits: readonly EngineLimit[],
): Promise<RoutedPanel | Rejected> {
  const risk = (text(input.risk) || 'auto').toLowerCase() as ReviewRiskRequest;
  if (!RISKS.includes(risk)) return { error: `Unknown review risk "${risk}". Use auto, low, medium, or high.` };
  const primaryId = text(input['primary-engine']);
  if (input['primary-engine'] !== undefined && !primaryId) {
    return { error: '--primary-engine cannot be empty. Omit it to widen automatic routing to high risk.' };
  }
  const active = services.engines.listActive ? [...await services.engines.listActive(context)] : [];
  const description = await describeEngines(primaryId ? [...new Set([...active, primaryId])] : active, context, services);
  const described = typeof description === 'string' ? undefined : description;
  if (described && primaryId && !described.has(primaryId)) {
    return { error: `Unknown --primary-engine "${primaryId}". Use a registered engine id, or omit the flag to widen to high risk.` };
  }
  const warnings = typeof description === 'string'
    ? [`${description}; adapter identities are unverifiable, so routing seats the full active roster`]
    : [];
  for (const warning of warnings) await services.logger?.warn(`review: ${warning}`);
  const primary = primaryId ? toRoutingEngine(primaryId, described?.get(primaryId)) : undefined;
  const route = (ids: readonly string[]) => routeReviewers(diff, risk, primary, ids.map(id => toRoutingEngine(id, described?.get(id))));
  const removed = active.filter(id => refusedBy(limits, id));
  if (!removed.length) {
    const manifest = route(active);
    return { engines: manifest.selected.map(candidate => candidate.engineId), manifest, identitiesVerifiable: Boolean(described), warnings, shortfallAllowed: false };
  }
  return routeRestricted(active, removed, route, await limitsText(limits, active, context, services), Boolean(described), warnings);
}

/** Routes the engines that the repository allows, and says which breadth its settings cost. */
function routeRestricted(
  active: readonly string[],
  removed: string[],
  route: (ids: readonly string[]) => ReviewRoutingManifest,
  limits: string,
  identitiesVerifiable: boolean,
  warnings: string[],
): RoutedPanel | Rejected {
  const allowed = active.filter(id => !removed.includes(id));
  if (!allowed.length) return { error: `No active engine may review this code: ${limits}. Nothing was sent.` };
  const manifest = route(allowed);
  const { primary, shortfall } = manifest;
  const others = manifest.candidates.filter(candidate => candidate.engineId !== primary?.engineId && candidate.identityKey !== primary?.identityKey);
  const independent = others.filter((candidate, index) => candidate.identityConfidence === 'high' && others.findIndex(other => other.identityKey === candidate.identityKey) === index);
  if (!others.length || (identitiesVerifiable && !independent.length)) {
    const reason = others.length ? 'No reviewer with a program or address that can be verified is left' : 'No reviewer other than the author is left';
    return { error: `${reason}: ${limits}. Nothing was sent. To ask the engines that are left anyway, use --engines ${allowed.join(',')}` };
  }
  const shortfallAllowed = shortfall !== null && route(active).shortfall === null;
  const selected = shortfallAllowed && identitiesVerifiable ? independent : manifest.selected;
  const wanted = manifest.risk.final === 'high' ? 'high risk asks for every active engine' : `${manifest.risk.final} risk asks for ${manifest.risk.final === 'low' ? 'one independent reviewer' : 'two independent reviewers'}`;
  const breadth = shortfall || manifest.risk.final === 'high' ? 'policy shortfall' : 'repository policy';
  const warning = `${breadth}: ${wanted}; ${limits}, so ${selected.length} of ${active.length} active engines review this and these were left out: ${removed.join(', ')}`;
  const selectedIds = new Set(selected.map(candidate => candidate.engineId));
  return {
    engines: [...selectedIds],
    manifest: {
      ...manifest, selected,
      excluded: [...manifest.excluded.filter(({ engineId }) => !selectedIds.has(engineId)), ...removed.map(engineId => ({ engineId, reason: 'repository-policy' }))],
      policy: { warning, removed },
    },
    identitiesVerifiable, warnings: [...warnings, warning], shortfallAllowed,
  };
}

export function routingShortfallMessage(panel: RoutedPanel): string | undefined {
  const shortfall = panel.manifest.shortfall;
  if (!shortfall) return undefined;
  return `routing shortfall: ${shortfall.available}/${shortfall.required} independent adapter identities (${shortfall.reason})`;
}

/** The shortfall that stops the review, when there is one. */
export function refusedShortfall(panel: RoutedPanel): string | undefined {
  return panel.identitiesVerifiable && !panel.shortfallAllowed ? routingShortfallMessage(panel) : undefined;
}

/** Says why automatic routing would find nobody to review the work of `author` at high risk, or nothing when it finds somebody. */
export async function independentReviewRefusal(author: string, context: InvocationContext, services: ModServices, limits: readonly EngineLimit[]): Promise<string | undefined> {
  const panel = await routeReviewPanel({ risk: 'high', 'primary-engine': author }, '', context, services, limits);
  return 'error' in panel ? panel.error : refusedShortfall(panel);
}

export async function persistRoutingManifest(
  run: RunRecordHandle | undefined,
  panel: RoutedPanel,
  context: InvocationContext,
  services: ModServices,
): Promise<string | undefined> {
  if (!run || !services.runs) return undefined;
  await services.runs.writeArtifact(run, ROUTING_MANIFEST_FILE, serializeReviewRoutingManifest(panel.manifest), context);
  return join(run.path, ROUTING_MANIFEST_FILE);
}

export function routingSummary(panel: RoutedPanel, manifestPath: string | undefined): Json {
  const { manifest } = panel;
  return {
    risk: manifest.risk as unknown as Json,
    primary: manifest.primary?.engineId ?? null,
    selected: manifest.selected.map(candidate => candidate.engineId),
    excluded: manifest.excluded as unknown as Json,
    shortfall: manifest.shortfall as unknown as Json,
    ...(manifest.policy ? { policy: manifest.policy as unknown as Json } : {}),
    identitiesVerifiable: panel.identitiesVerifiable,
    manifest: manifestPath ?? null,
  };
}
