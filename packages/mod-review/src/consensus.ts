import { createClusterer } from './cluster.js';

export interface RawFinding {
  engine: string;
  severity?: string;
  blocking?: boolean;
  confidence?: number;
  file?: string;
  lines?: string;
  title?: string;
  problem?: string;
  minimalFix?: string;
  existingCode?: string;
  existingCodeMatch?: boolean;
}

export interface EngineOutcome {
  engine: string;
  status: string;
  findings: RawFinding[];
  note?: string;
}

/**
 * One engine's reported stance on a clustered finding — its name, the severity it assigned, and a short detail (its own problem wording). Feeds the per-engine reconciliation and the conflictDetails on disputed rows; the detail, when present, is shown after the stance on a disputed row's per-engine line.
 */
export interface EngineStance {
  engine: string;
  stance: string;
  detail?: string;
}

export interface ConsensusFinding {
  key: string;
  engines: string[];
  perEngineSeverity: EngineStance[];
  maxConfidence: number;
  pairVotes: number;
  severity: string;
  reconciledSeverity: string;
  consensusLevel: string;
  conflictDetails: EngineStance[];
  tier: string;
  blocks: boolean;
  title?: string;
  problem: string;
  minimalFix?: string;
  file?: string;
  lines?: string;
  existingCode?: string;
  existingCodeMatch?: boolean;
}

/**
 * Honesty marker for a below-quorum consensus run (see ConsensusReport.degraded).
 */
export interface DegradedConsensus {
  belowQuorum: boolean;
  warning: string;
}

export interface ConsensusReport {
  findings: ConsensusFinding[];
  verified: ConsensusFinding[];
  needsCheck: ConsensusFinding[];
  speculative: ConsensusFinding[];
  nits: ConsensusFinding[];
  blockers: ConsensusFinding[];
  engineFailures: EngineOutcome[];
  panelSize: number;
  okCount: number;
  autoBlock: boolean;
  needsJudge: boolean;
  summary: string;
  degraded?: DegradedConsensus;
}

export const PAIR_THRESHOLD: number = 0.70;

export const VERIFIED_THRESHOLD: number = 0.85;

export const MEDIUM_THRESHOLD: number = 0.60;

/**
 * How many severity ranks apart two engines must be (using blocking=2 > important=1 > nit=0) for the same clustered finding to count as MATERIALLY disputed. A gap of 2 = blocking-vs-nit; the cross-tier important/blocking-vs-nit splits the design names all clear it. A gap of 1 (blocking-vs-important, important-vs-nit) is normal severity wobble, not a dispute.
 */
export const DISPUTE_SEV_GAP: number = 2;

/**
 * Clamp an arbitrary number into [0,1].
 */
export function clampConfidence(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  if (raw < 0) return 0;
  if (raw > 1) return 1;
  return raw;
}

/**
 * A finding's effective confidence: its self-rated value when present and finite, else inferred from severity (blocking 0.8, important 0.6, nit/unknown 0.3). Accepts a numeric STRING too (engines routinely emit confidence:"0.72"); a non-finite or absent value falls back to the severity default.
 */
export function inferConfidence(f: RawFinding): number {
  const c: any = (f as any).confidence;
  const n = typeof c === 'number'
    ? c
    : (typeof c === 'string' && c.trim() !== '' ? Number(c) : NaN);
  if (Number.isFinite(n)) return clampConfidence(n);
  const sev = (f.severity || '').toLowerCase();
  if (f.blocking === true || sev === 'blocking') return 0.8;
  if (sev === 'important' || sev === 'major') return 0.6;
  return 0.3;
}

/**
 * Normalize a finding's severity to 'blocking' | 'important' | 'nit'. blocking===true wins; 'major'→'important'; anything unrecognized → 'nit'.
 */
export function normSeverity(f: RawFinding): string {
  const sev = (f.severity || '').toLowerCase();
  if (f.blocking === true || sev === 'blocking') return 'blocking';
  if (sev === 'important' || sev === 'major') return 'important';
  return 'nit';
}

/**
 * Exact cluster key: lowercased file + a 10-line bucket of the first line number + the first 8 normalized words of the problem. buildConsensus additionally merges differently worded findings on the same file whose line spans touch (see cluster.ts); findings without a file and line only ever merge on this exact key.
 */
export function clusterKey(f: RawFinding): string {
  const file = (f.file || '').trim().toLowerCase();
  const lineStr = (f.lines == null ? '' : String(f.lines));
  const m = lineStr.match(/\d+/);
  const bucket = m ? Math.floor(parseInt(m[0], 10) / 10) : -1;
  const prob = (f.problem || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8)
    .join(' ');
  return `${file}#${bucket}#${prob}`;
}

/**
 * Fold a panel of per-engine outcomes into one tiered, deduplicated report applying the two-signal block rule. minVerified defaults to 0.85 (solo-block), minPair to 0.70 (pair-block). Fail-closed: a panel where no engine returned a usable verdict autoBlocks.
 */
export function buildConsensus(outcomes: EngineOutcome[], minVerified?: number, minPair?: number): ConsensusReport {
  const mv = typeof minVerified === 'number' && Number.isFinite(minVerified) ? minVerified : VERIFIED_THRESHOLD;
  const mp = typeof minPair === 'number' && Number.isFinite(minPair) ? minPair : PAIR_THRESHOLD;
  
  const list = Array.isArray(outcomes) ? outcomes : [];
  const panelSize = list.length;
  const ok = list.filter((o) => o && o.status === 'ok');
  const engineFailures = list.filter((o) => o && o.status !== 'ok');
  const okCount = ok.length;
  
  // Working cluster carries internal accumulators we strip before returning.
  type Work = {
    key: string;
    engines: Set<string>;
    maxConfidence: number;     // any severity, for display
    blockingMaxConf: number;   // confidence among severity==='blocking' only → drives solo-block
    sigConf: Map<string, number>; // per engine: max conf among its blocking|important findings → drives pair-block
    severity: string;          // worst across the cluster
    // Per-engine reconciliation: each contributing engine's WORST severity for
    // this cluster (first-seen order preserved), plus that engine's first
    // informative problem wording. Drives reconciledSeverity (= max over these)
    // and dispute detection (a material spread across these stances).
    engineSeverity: Map<string, string>;
    engineDetail: Map<string, string>;
    title?: string;
    problem: string;
    minimalFix?: string;
    file?: string;
    lines?: string;
    existingCode?: string;
    existingCodeMatch?: boolean;
  };
  const sevRank = (s: string): number => (s === 'blocking' ? 2 : s === 'important' ? 1 : 0);
  const trimTitle = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const clusters = new Map<string, Work>();
  const clusterer = createClusterer();

  for (const o of ok) {
    for (const f of (o.findings || [])) {
      const key = clusterer.keyFor(f, clusterKey(f));
      const conf = inferConfidence(f);
      const sev = normSeverity(f);
      let c = clusters.get(key);
      if (!c) {
        const problem = f.problem || '';
        c = {
          key,
          engines: new Set<string>(),
          maxConfidence: 0,
          blockingMaxConf: 0,
          sigConf: new Map<string, number>(),
          severity: 'nit',
          engineSeverity: new Map<string, string>(),
          engineDetail: new Map<string, string>(),
          title: problem ? trimTitle(f.title) : undefined,
          problem,
          minimalFix: f.minimalFix,
          file: f.file,
          lines: f.lines,
        };
        clusters.set(key, c);
      }
      c.engines.add(o.engine);
      if (conf > c.maxConfidence) c.maxConfidence = conf;
      if (sevRank(sev) > sevRank(c.severity)) c.severity = sev;
      if (sev === 'blocking' && conf > c.blockingMaxConf) c.blockingMaxConf = conf;
      // Per-engine reconciliation: keep each engine's WORST severity for this
      // cluster (a Map preserves first-seen order for stable rendering) plus
      // its first non-empty problem wording as the stance detail.
      const priorSev = c.engineSeverity.get(o.engine);
      if (priorSev === undefined || sevRank(sev) > sevRank(priorSev)) c.engineSeverity.set(o.engine, sev);
      if (!c.engineDetail.has(o.engine) && f.problem) c.engineDetail.set(o.engine, f.problem);
      if (sev === 'blocking' || sev === 'important') {
        c.sigConf.set(o.engine, Math.max(c.sigConf.get(o.engine) ?? 0, conf));
      }
      // Keep the first informative copy of each human-facing field.
      if (!c.problem && f.problem) {
        c.problem = f.problem;
        c.title = trimTitle(f.title);
      }
      if (!c.minimalFix && f.minimalFix) c.minimalFix = f.minimalFix;
      if (!c.file && f.file) c.file = f.file;
      if (!c.lines && f.lines) c.lines = f.lines;
      if (f.existingCode && (!c.existingCode || (f.existingCodeMatch === true && c.existingCodeMatch !== true))) {
        c.existingCode = f.existingCode;
        c.existingCodeMatch = f.existingCodeMatch;
      }
    }
  }
  
  const findings: ConsensusFinding[] = [];
  for (const c of clusters.values()) {
    const pairVotes = Array.from(c.sigConf.values()).filter((v) => v >= mp).length;
    const isNit = c.severity === 'nit';
    // Anchor quality guards pair-block: two engines only count as agreeing on
    // the SAME issue when the cluster is concrete enough to trust the match —
    // a real file+line, or a problem specific enough to be more than a few
    // generic words. Without it, sparse low-information findings (empty
    // file/lines/problem → key '#-1#') from different engines would collapse
    // into one cluster and fake a pair-block. A weak cluster can still solo-
    // block (one engine's deliberate >=0.85 blocking call) and still surfaces
    // for the judge — it just can't auto-block on phantom cross-engine agreement.
    const probWords = (c.problem || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean).length;
    const hasAnchor = (!!(c.file && String(c.file).trim()) && /\d/.test(String(c.lines || ''))) || probWords >= 3;
    const soloBlock = c.severity === 'blocking' && c.blockingMaxConf >= mv;
    const pairBlock = (c.severity === 'blocking' || c.severity === 'important') && pairVotes >= 2 && hasAnchor;
    const blocks = !isNit && (soloBlock || pairBlock);
    const engines = Array.from(c.engines);
    let tier: string;
    if (isNit) tier = 'nit';
    else if (blocks) tier = 'verified';
    else if (c.maxConfidence >= MEDIUM_THRESHOLD) tier = 'needs-check';
    else if (engines.length >= 2) tier = 'needs-check'; // independent agreement beats a lone sub-0.60 hunch
    else tier = 'speculative';
  
    // Per-engine reconciliation (in first-seen engine order). The cluster's
    // reconciledSeverity is the MAX of every engine's stance (identical to the
    // existing `severity`, surfaced under the contract name). A cluster is
    // DISPUTED only when the engines that ACTUALLY reported it materially
    // disagree — the spread between the worst and best stance is >= the gap
    // (blocking-vs-nit). Silence is not a stance: an engine that never reported
    // this cluster is absent from perEngineSeverity and cannot create a dispute.
    const perEngineSeverity = engines.map((e) => ({
      engine: e,
      stance: c.engineSeverity.get(e) ?? 'nit',
      detail: c.engineDetail.get(e),
    }));
    const reconciledSeverity = c.severity;
    let consensusLevel = 'agreed';
    let conflictDetails: { engine: string; stance: string; detail?: string }[] = [];
    if (perEngineSeverity.length >= 2) {
      const ranks = perEngineSeverity.map((s) => sevRank(s.stance));
      const spread = Math.max(...ranks) - Math.min(...ranks);
      if (spread >= DISPUTE_SEV_GAP) {
        consensusLevel = 'disputed';
        conflictDetails = perEngineSeverity.map((s) => ({ engine: s.engine, stance: s.stance, detail: s.detail }));
      }
    }
  
    findings.push({
      key: c.key,
      engines,
      perEngineSeverity,
      maxConfidence: c.maxConfidence,
      pairVotes,
      severity: c.severity,
      reconciledSeverity,
      consensusLevel,
      conflictDetails,
      tier,
      blocks,
      ...(c.title ? { title: c.title } : {}),
      problem: c.problem,
      minimalFix: c.minimalFix,
      file: c.file,
      lines: c.lines,
      ...(c.existingCode ? { existingCode: c.existingCode } : {}),
      ...(c.existingCodeMatch !== undefined ? { existingCodeMatch: c.existingCodeMatch } : {}),
    });
  }
  
  findings.sort((a, b) => (a.blocks === b.blocks ? b.maxConfidence - a.maxConfidence : a.blocks ? -1 : 1));
  
  const verified = findings.filter((f) => f.tier === 'verified');
  const needsCheck = findings.filter((f) => f.tier === 'needs-check');
  const speculative = findings.filter((f) => f.tier === 'speculative');
  const nits = findings.filter((f) => f.tier === 'nit');
  const blockers = findings.filter((f) => f.blocks);
  
  const noVerdict = panelSize > 0 && okCount === 0;
  const autoBlock = blockers.length > 0 || noVerdict;
  const needsJudge = !autoBlock && needsCheck.length > 0;
  
  const failNote = engineFailures.length
    ? `, ${engineFailures.length} failed (${engineFailures.map((f) => `${f.engine}:${f.status}`).join(', ')})`
    : '';
  const summary = noVerdict
    ? `no engine produced a verdict (${panelSize} on panel${failNote}) — fail-closed block`
    : `${okCount}/${panelSize} engines reviewed${failNote} · ${verified.length} verified, ${needsCheck.length} needs-check, ${speculative.length} speculative, ${nits.length} nit`;
  
  // Degraded-run honesty: SOME but FEWER-THAN-QUORUM engines reviewed. Not a
  // block — just a banner so a 1/6 run isn't read as a real consensus.
  const quorum = Math.ceil(panelSize / 2);
  const degraded = (okCount > 0 && okCount < quorum)
    ? { belowQuorum: true, warning: `⚠ degraded consensus — only ${okCount}/${panelSize} engines reviewed; treat findings as a single-engine opinion, not a consensus` }
    : undefined;
  
  return {
    findings,
    verified,
    needsCheck,
    speculative,
    nits,
    blockers,
    engineFailures,
    panelSize,
    okCount,
    autoBlock,
    needsJudge,
    summary,
    degraded,
  };
}

/**
 * Short display form of an engine id: its leading '-'-delimited token, so `kimi-for-coding-k2p6`→`kimi` and `minimax-coding-plan-minimax-m3`→`minimax`. The single owner of the shortening so engineBadges and the stance lines stay identical. KNOWN AMBIGUITY: two distinct engines that share a leading token (e.g. `claude-opus` vs `claude-sonnet`) both short to the same token and render indistinguishably — acceptable for the current roster; revisit (two-token short or a short-name map) if such a pair is ever active.
 */
export function shortEngineId(id: string): string {
  const s = String(id || '').trim();
  if (!s) return '?';
  const head = s.split('-')[0];
  return head || s;
}

/**
 * Compact engine attribution: `[codex][kimi]` from the contributing-engine list, replacing the old `×N` count. Each engine id is short-formed via shortEngineId to keep the row narrow. Empty list → '' (the caller can fall back to `×N`). Order is the cluster's first-seen engine order.
 */
export function engineBadges(engines: string[]): string {
  if (!Array.isArray(engines) || engines.length === 0) return '';
  return engines.map((e) => `[${shortEngineId(e)}]`).join('');
}

/**
 * Render ONE consensus finding into display lines, shared by the REPL handler and the CLI command so attribution + dispute rendering live in one place. Line 1 is the row: an optional `⚠ DISPUTED ` prefix (disputed clusters), the reconciled `[severity confidence]`, compact engine badges `[codex][kimi]` (falling back to `×N` if a badge can't be built), an optional ` pair` flag, the problem text, and the `(file:lines)` locator. Disputed rows add one indented stance line per engine underneath (`↳ codex: blocking — <that engine's wording>`, `↳ kimi: nit`) so the disagreement, and each engine's reasoning when it differs, is visible. `indent` is the leading whitespace for ALL lines (default two spaces, matching the existing summary); stance lines get four extra spaces.
 */
export function formatConsensusRow(f: ConsensusFinding, indent?: string): string[] {
  const pad = indent ?? '  ';
  const badges = engineBadges(f.engines);
  const attribution = badges || `×${f.engines.length}`;
  const disputed = f.consensusLevel === 'disputed';
  const prefix = disputed ? '⚠ DISPUTED ' : '';
  const pairFlag = f.pairVotes >= 2 ? ' pair' : '';
  const locator = f.file ? ` (${f.file}${f.lines ? ':' + f.lines : ''})` : '';
  const sev = f.reconciledSeverity || f.severity;
  const row = `${pad}• ${prefix}[${sev} ${f.maxConfidence.toFixed(2)} ${attribution}${pairFlag}] ${f.problem}${locator}`;
  const out: string[] = [row];
  if (disputed) {
    const stances = (f.conflictDetails && f.conflictDetails.length ? f.conflictDetails : f.perEngineSeverity) || [];
    for (const s of stances) {
      // Show each engine's own wording when it differs from the row's headline
      // problem — that's the point of a disputed row. Trim long wording so a
      // single stance line never blows the terminal width.
      const detail = (s.detail || '').trim();
      const sameAsRow = detail && detail.toLowerCase() === (f.problem || '').trim().toLowerCase();
      const shownDetail = detail && !sameAsRow
        ? ` — ${detail.length > 80 ? detail.slice(0, 77) + '…' : detail}`
        : '';
      out.push(`${pad}    ↳ ${shortEngineId(s.engine)}: ${s.stance}${shownDetail}`);
    }
  }
  return out;
}
