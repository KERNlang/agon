import { resolve } from 'node:path';
import type { InvocationContext, ModServices, RunRecordHandle } from '@kernlang/agon-mod-api';
import { redactSecrets } from '@kernlang/agon-support-verification';
import { shortEngineId } from './consensus.js';
import type { ReportSeat, ReviewReport, TreeFinding, TreePair } from './report.js';

const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;
const MAX_FULL_BLOCKERS = 3;
const MAX_TABLE_ROWS = 100;
const MAX_PAIRS = 5;
const MAX_PAIR_FILES = 5;
const MAX_UNFINISHED_SEATS = 12;
const MAX_VISIBLE_WARNINGS = 3;
const MAX_DETAILS_WARNINGS = 50;
const MIN_SENTENCE_CHARS = 15;
const ABBREVIATION_END = /(?<![\p{L}\p{N}])(?:e\.g|i\.e|etc|vs|cf)\.$/iu;

const TIER_RANK: Readonly<Record<string, number>> = {
  verified: 0,
  'needs-check': 1,
  speculative: 2,
  nit: 3,
};

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clip(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

// Bidi controls are stripped before redaction so a split token reassembles and gets caught before clipping.
function cleanText(raw: unknown, max?: number): string {
  const base = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  const redacted = redactSecrets(base.replace(BIDI_CONTROLS, ''));
  return max !== undefined ? clip(redacted, max) : redacted;
}

function safe(raw: unknown, max?: number): string {
  return esc(cleanText(raw, max));
}

function firstSentence(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  for (const end of collapsed.matchAll(/[.!?](?=\s|$)/g)) {
    const sentence = collapsed.slice(0, end.index + 1);
    if (sentence.length >= MIN_SENTENCE_CHARS && !ABBREVIATION_END.test(sentence)) return sentence;
  }
  return collapsed;
}

function findingTitleRaw(finding: TreeFinding): string {
  const explicit = typeof finding.title === 'string' ? cleanText(finding.title).replace(/\s+/g, ' ').trim() : '';
  const source = explicit || firstSentence(cleanText(finding.problem));
  return clip(source || '(untitled finding)', 90);
}

// Partial seats have ok:true with usable findings after a timeout/truncation, so status === 'ok' is the only finished signal.
function isFinishedSeat(seat: ReportSeat): boolean {
  return seat.status === 'ok' && !seat.partial;
}

interface SplitDetail {
  readonly batch?: number;
  readonly status?: string;
}

function incompleteSplitCount(report: ReviewReport): number {
  if (!report.split) return 0;
  if (typeof report.split.incomplete === 'number') return report.split.incomplete;
  return (report.split.details as readonly SplitDetail[]).filter(
    (d) => d && (d.status === 'failed' || d.status === 'skipped'),
  ).length;
}

function incompleteTreeCount(report: ReviewReport): number {
  if (!report.trees) return 0;
  if (typeof report.incomplete === 'number') return report.incomplete;
  return report.trees.filter((t) => t.status === 'failed' || t.status === 'skipped').length;
}

function hasIncompleteUnit(report: ReviewReport): boolean {
  if (incompleteSplitCount(report) > 0 || incompleteTreeCount(report) > 0) return true;
  if (report.trees?.some((t) => (t.split?.incomplete ?? 0) > 0)) return true;

  const grouped = new Map<string, ReportSeat[]>();
  const hasUnits = report.reviews.some((s) => s.tree !== undefined || s.batch !== undefined);
  if (hasUnits) {
    for (const seat of report.reviews) {
      const key = `${seat.tree ?? ''}\0${seat.batch ?? ''}`;
      const list = grouped.get(key);
      if (list) list.push(seat);
      else grouped.set(key, [seat]);
    }
    for (const seats of grouped.values()) {
      if (!seats.some(isFinishedSeat)) return true;
    }
  }
  if (report.split) {
    for (const detail of report.split.details as readonly SplitDetail[]) {
      if (detail?.status === 'ok' && typeof detail.batch === 'number') {
        const seats = report.reviews.filter((s) => s.batch === detail.batch);
        if (!seats.some(isFinishedSeat)) return true;
      }
    }
  }
  if (report.trees) {
    for (const tree of report.trees) {
      if (tree.status === 'ok') {
        const seats = report.reviews.filter((s) => s.tree === tree.tree);
        if (!seats.some(isFinishedSeat)) return true;
      }
    }
  }
  return false;
}

function buildEngineLabels(engineIds: readonly string[]): Map<string, string> {
  const unique = [...new Set(engineIds)];
  const counts = new Map<string, number>();
  for (const id of unique) {
    const short = shortEngineId(id);
    counts.set(short, (counts.get(short) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const id of unique) {
    const short = shortEngineId(id);
    labels.set(id, (counts.get(short) ?? 0) > 1 ? id : short);
  }
  return labels;
}

function verdictHeadline(report: ReviewReport, finishedSeats: number, totalSeats: number, unit: string): string {
  const blockers = report.consensus?.blockers.length ?? 0;
  if (blockers >= 1) return blockers === 1 ? 'Fix 1 thing before shipping' : `Fix ${blockers} things before shipping`;
  if (!report.consensus || finishedSeats === 0) return 'No verdict: no engine finished the review';
  if (hasIncompleteUnit(report)) return 'No verdict: part of the change was not reviewed';
  if (finishedSeats * 2 < totalSeats) return `Nothing blocks so far, but only ${finishedSeats} of ${totalSeats} ${unit} finished`;
  const conflicts = report.conflicts?.length ?? 0;
  if (conflicts > 0) return conflicts === 1 ? 'Nothing blocks, but 1 worktree pair conflicts' : `Nothing blocks, but ${conflicts} worktree pairs conflict`;
  const checks = report.consensus.needsCheck.length;
  if (checks >= 1) return checks === 1 ? 'Nothing blocks. 1 finding to check' : `Nothing blocks. ${checks} findings to check`;
  const unconfirmed = report.consensus.speculative.length;
  if (unconfirmed >= 1) return `Nothing blocks. ${unconfirmed} unconfirmed ${unconfirmed === 1 ? 'finding' : 'findings'}`;
  return 'No blocking findings';
}

function findingBadges(finding: TreeFinding): string {
  return [
    finding.consensusLevel === 'disputed' ? '<span class="badge warn">disputed</span>' : '',
    finding.existingCodeMatch === false ? '<span class="badge warn">quoted code not found in the file</span>' : '',
  ].join('');
}

function renderBlocker(finding: TreeFinding, labels: Map<string, string>): string {
  const explicit = typeof finding.title === 'string' ? cleanText(finding.title).replace(/\s+/g, ' ').trim() : '';
  const problem = cleanText(finding.problem, 600).replace(/\s+/g, ' ').trim();
  const where = finding.file
    ? `${safe(finding.file, 200)}${finding.lines ? `:${safe(finding.lines, 40)}` : ''}`
    : '(no file)';
  const treeTag = finding.tree ? ` <span class="mut">[${safe(finding.tree, 200)}]</span>` : '';
  const badges = findingBadges(finding);
  const fix = finding.minimalFix ? cleanText(finding.minimalFix, 400).trim() : '';
  const votes = finding.perEngineSeverity?.length
    ? finding.perEngineSeverity.map((s) => `${safe(labels.get(s.engine) ?? shortEngineId(s.engine), 60)}: ${safe(s.stance, 40)}`)
    : finding.engines.map((e) => `${safe(labels.get(e) ?? shortEngineId(e), 60)}: ${safe(finding.severity, 40)}`);
  let leadHtml: string;
  if (explicit) {
    const title = clip(explicit, 90);
    leadHtml = [
      `<p><b>${esc(title)}</b>${badges}</p>`,
      problem && problem !== title ? `<p class="prob">${esc(problem)}</p>` : '',
    ].filter(Boolean).join('\n');
  } else {
    const sentence = firstSentence(problem);
    if (sentence && sentence.length <= 200 && problem.startsWith(sentence)) {
      const rest = problem.slice(sentence.length).trim();
      leadHtml = `<p><b>${esc(sentence)}</b>${badges}${rest ? ` ${esc(rest)}` : ''}</p>`;
    } else {
      const title = clip(sentence || '(untitled finding)', 90);
      leadHtml = [
        `<p><b>${esc(title)}</b>${badges}</p>`,
        problem && problem !== title ? `<p class="prob">${esc(problem)}</p>` : '',
      ].filter(Boolean).join('\n');
    }
  }
  return [
    '<div class="block">',
    leadHtml,
    `<p class="file">${where}${treeTag}</p>`,
    fix ? `<p class="fix"><b>Fix:</b> ${esc(fix)}</p>` : '',
    votes.length ? `<p class="mut meta">${votes.join(' · ')}</p>` : '',
    '</div>',
  ].filter(Boolean).join('\n');
}

function renderPanelLine(report: ReviewReport, finishedSeats: number, totalSeats: number, unit: string, labels: Map<string, string>): string {
  const incompleteBatches = incompleteSplitCount(report);
  const totalBatches = report.split?.batches ?? 0;
  const incompleteTrees = incompleteTreeCount(report);
  const totalTrees = report.trees?.length ?? 0;
  const unfinished = report.reviews.filter((s) => !isFinishedSeat(s));
  const warn = totalSeats === 0 || finishedSeats < totalSeats || incompleteBatches > 0 || incompleteTrees > 0;
  if (!warn) return `<div class="block"><p class="mut">${finishedSeats} of ${totalSeats} ${unit} finished</p></div>`;

  const leadParts: string[] = [
    finishedSeats < totalSeats || totalSeats === 0
      ? `Only ${finishedSeats} of ${totalSeats} ${unit} finished.`
      : `${finishedSeats} of ${totalSeats} ${unit} finished.`,
  ];
  if (incompleteBatches > 0) leadParts.push(`${incompleteBatches} of ${totalBatches} ${totalBatches === 1 ? 'batch' : 'batches'} not reviewed.`);
  if (incompleteTrees > 0) leadParts.push(`${incompleteTrees} of ${totalTrees} ${totalTrees === 1 ? 'tree' : 'trees'} not reviewed.`);

  const shown = unfinished.slice(0, MAX_UNFINISHED_SEATS).map((seat) => {
    const name = safe(labels.get(seat.engineId) ?? shortEngineId(seat.engineId), 60);
    const scope = [
      seat.tree ? safe(seat.tree, 200) : '',
      seat.batch !== undefined ? `batch ${seat.batch}` : '',
    ].filter(Boolean).join(', ');
    const scopeText = scope ? ` (${scope})` : '';
    const partialText = seat.partial ? ', partial findings used' : '';
    const errorText = seat.error ? ` — ${safe(seat.error, 200)}` : '';
    return `<li>${name}${scopeText}: ${safe(seat.status, 40)}${partialText}${errorText}</li>`;
  });
  const extra = unfinished.length > MAX_UNFINISHED_SEATS
    ? `<p class="mut more">${unfinished.length - MAX_UNFINISHED_SEATS} more</p>`
    : '';
  return [
    '<div class="block">',
    `<p class="warn">${leadParts.join(' ')}</p>`,
    shown.length ? `<ul class="list">${shown.join('')}</ul>` : '',
    extra,
    '</div>',
  ].filter(Boolean).join('\n');
}

function renderPairGroup(title: string, cls: string, pairs: readonly TreePair[] | undefined): string {
  if (!pairs?.length) return '';
  const items = pairs.slice(0, MAX_PAIRS).map((pair) => {
    const trees = pair.trees.map((t) => safe(t, 200)).join(' + ');
    const files = pair.files.slice(0, MAX_PAIR_FILES).map((f) => safe(f, 200)).join(', ');
    const moreFiles = pair.files.length > MAX_PAIR_FILES ? `, ${pair.files.length - MAX_PAIR_FILES} more` : '';
    return `<li><b>${trees}:</b> <span class="file">${files}${moreFiles}</span></li>`;
  });
  const extra = pairs.length > MAX_PAIRS ? `<p class="mut more">${pairs.length - MAX_PAIRS} more</p>` : '';
  return `<p class="${cls}"><b>${title}</b> (advisory)</p><ul class="list">${items.join('')}</ul>${extra}`;
}

function renderWarnings(warnings: readonly string[] | undefined): string {
  const list = (warnings ?? []).filter((w) => typeof w === 'string' && w.trim());
  if (!list.length) return '';
  const visible = list.slice(0, MAX_VISIBLE_WARNINGS).map((w) => `<p class="mut warn-line">Warning: ${safe(w, 200)}</p>`);
  let hidden = '';
  if (list.length > MAX_VISIBLE_WARNINGS) {
    const rest = list.slice(MAX_VISIBLE_WARNINGS);
    const items = rest.slice(0, MAX_DETAILS_WARNINGS).map((w) => `<p class="mut warn-line">${safe(w, 200)}</p>`).join('');
    const overflow = rest.length > MAX_DETAILS_WARNINGS ? `<p class="mut more">${rest.length - MAX_DETAILS_WARNINGS} more in report.json</p>` : '';
    const count = rest.length;
    hidden = `<details><summary>${count} more ${count === 1 ? 'warning' : 'warnings'}</summary>${items}${overflow}</details>`;
  }
  return `<div class="block">${visible.join('\n')}${hidden}</div>`;
}

function seatStateCell(seats: readonly ReportSeat[], engineId: string, finding: TreeFinding): string {
  const exact = seats.find(
    (s) =>
      s.engineId === engineId &&
      (finding.tree === undefined ? s.tree === undefined : s.tree === finding.tree) &&
      (finding.batch === undefined ? s.batch === undefined : s.batch === finding.batch),
  );
  if (exact) {
    if (isFinishedSeat(exact)) return '<td class="mut">–</td>';
    if (exact.partial) return '<td class="warn">partial</td>';
    return '<td class="off">no vote</td>';
  }
  // Pre-batch-tag split reports have batched seats but unbatched findings; fall back across that tree's seats.
  if (finding.batch === undefined) {
    const scoped = seats.filter(
      (s) => s.engineId === engineId && (finding.tree === undefined ? s.tree === undefined : s.tree === finding.tree) && s.batch !== undefined,
    );
    if (scoped.length) {
      if (scoped.every(isFinishedSeat)) return '<td class="mut">–</td>';
      if (scoped.some((s) => s.partial)) return '<td class="warn">partial</td>';
      return '<td class="off">no vote</td>';
    }
  }
  return '<td></td>';
}

function renderVoteTable(report: ReviewReport, sortedFindings: readonly TreeFinding[], engines: readonly string[], labels: Map<string, string>): string {
  if (!sortedFindings.length) return '';
  const shown = sortedFindings.slice(0, MAX_TABLE_ROWS);
  const headCells = engines.map((id) => {
    const engineSeats = report.reviews.filter((s) => s.engineId === id);
    const allFailed = engineSeats.length > 0 && engineSeats.every((s) => !isFinishedSeat(s) && !s.partial);
    return `<th${allFailed ? ' class="off"' : ''}>${safe(labels.get(id) ?? shortEngineId(id), 60)}</th>`;
  });
  const rows = shown.map((finding) => {
    const prefix = finding.blocks
      ? '<b class="bad">Blocks:</b>'
      : finding.tier === 'needs-check'
        ? '<b>Check:</b>'
        : finding.tier === 'speculative'
          ? '<span class="mut">Speculative:</span>'
          : '<span class="mut">Nit:</span>';
    const badges = findingBadges(finding);
    const locParts = [
      finding.file ? `${safe(finding.file, 200)}${finding.lines ? `:${safe(finding.lines, 40)}` : ''}` : '',
      finding.tree ? safe(finding.tree, 200) : '',
      finding.batch !== undefined ? `batch ${finding.batch}` : '',
    ].filter(Boolean);
    const locLine = locParts.length ? `<div class="file">${locParts.join(' · ')}</div>` : '';
    const cells = engines.map((engineId) => {
      const stance = finding.perEngineSeverity?.find((s) => s.engine === engineId);
      if (stance) {
        const cls = stance.stance === 'blocking' ? ' class="bad"' : '';
        return `<td${cls}>${safe(stance.stance, 40)}</td>`;
      }
      return seatStateCell(report.reviews, engineId, finding);
    });
    return `<tr><td>${prefix} ${esc(findingTitleRaw(finding))}${badges}${locLine}</td>${cells.join('')}</tr>`;
  });
  const extra = sortedFindings.length > MAX_TABLE_ROWS
    ? `<p class="mut more">${sortedFindings.length - MAX_TABLE_ROWS} more in report.json</p>`
    : '';
  return [
    `<details><summary>All ${sortedFindings.length} findings and votes</summary>`,
    '<div class="scroll"><table>',
    `<thead><tr><th>Finding</th>${headCells.join('')}</tr></thead>`,
    `<tbody>${rows.join('')}</tbody>`,
    '</table></div>',
    '<p class="mut cap">– means the engine finished and did not report it, not disagreement.</p>',
    extra,
    '</details>',
  ].filter(Boolean).join('\n');
}

const STYLES = `*{box-sizing:border-box}
body{margin:0;font:14px/1.5 var(--font-sans,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);color:var(--foreground,#1a1a1a)}
.card{background:var(--card,#ffffff);border:1px solid var(--border,#e2e5ea);border-radius:var(--radius,8px);padding:16px}
h1{font-size:20px;line-height:1.3;font-weight:600;margin:0 0 4px;text-wrap:balance}
p{margin:0;overflow-wrap:anywhere}
.mut{color:var(--muted-foreground,#5f6672)}
.file{font:12px/1.5 var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);color:var(--muted-foreground,#5f6672);overflow-wrap:anywhere}
.warn{color:var(--warning,#b45309)}
.bad{color:var(--destructive,#b91c1c)}
.block{margin-top:12px;padding-top:12px;border-top:1px solid var(--border,#e2e5ea)}
.block b{font-weight:600}
.prob,.fix,.meta,.more,.warn-line{margin-top:6px;overflow-wrap:anywhere}
.badge{display:inline-block;font-size:11px;font-weight:600;padding:1px 6px;border:1px solid currentColor;border-radius:999px;margin-left:6px;vertical-align:middle}
.list{margin:6px 0 0;padding-left:18px}
.list li{margin-top:3px;overflow-wrap:anywhere}
details{margin-top:12px}
summary{cursor:pointer;color:var(--muted-foreground,#5f6672)}
summary:focus-visible{outline:2px solid var(--ring,#2563eb);outline-offset:2px}
.scroll{overflow-x:auto;margin-top:8px}
table{border-collapse:collapse;width:100%;min-width:520px;font-size:13px}
.cap{font-size:12px;margin-top:8px}
th,td{padding:8px 6px;border-bottom:1px solid var(--border,#e2e5ea);text-align:center;font-weight:400;vertical-align:top}
th{font-size:12px;color:var(--muted-foreground,#5f6672);vertical-align:bottom}
th:first-child,td:first-child{text-align:left;padding-left:0;width:42%;min-width:180px;overflow-wrap:anywhere}
tr:last-child td{border-bottom:0}
.off{color:var(--muted-foreground,#5f6672);opacity:.6}`;

export function renderCard(report: ReviewReport): string {
  const reviews = report.reviews;
  const totalSeats = reviews.length;
  const finishedSeats = reviews.filter(isFinishedSeat).length;
  const isMultiUnit = Boolean(report.split || report.trees || reviews.some((s) => s.batch !== undefined || s.tree !== undefined));
  const unit = isMultiUnit ? 'seats' : 'engines';

  const allFindings = (report.consensus?.findings ?? []) as readonly TreeFinding[];
  const sortedFindings = [...allFindings].sort(
    (a, b) =>
      Number(Boolean(b.blocks)) - Number(Boolean(a.blocks)) ||
      (TIER_RANK[a.tier] ?? 9) - (TIER_RANK[b.tier] ?? 9) ||
      (b.maxConfidence ?? 0) - (a.maxConfidence ?? 0),
  );
  const blockers = (report.consensus?.blockers ?? []) as readonly TreeFinding[];

  const engineIds: string[] = [];
  const seenEngines = new Set<string>();
  const addEngine = (id: string) => {
    if (id && !seenEngines.has(id)) {
      seenEngines.add(id);
      engineIds.push(id);
    }
  };
  for (const seat of reviews) addEngine(seat.engineId);
  for (const finding of sortedFindings) {
    for (const s of finding.perEngineSeverity ?? []) addEngine(s.engine);
    for (const e of finding.engines ?? []) addEngine(e);
  }
  const labels = buildEngineLabels(engineIds);

  const headline = verdictHeadline(report, finishedSeats, totalSeats, unit);
  const fullBlockers = blockers.slice(0, MAX_FULL_BLOCKERS).map((b) => renderBlocker(b, labels));
  let extraBlockersHtml = '';
  if (blockers.length > MAX_FULL_BLOCKERS) {
    const inTable = Math.min(blockers.length, MAX_TABLE_ROWS) - MAX_FULL_BLOCKERS;
    const onlyInJson = Math.max(0, blockers.length - MAX_TABLE_ROWS);
    const notes: string[] = [];
    if (inTable > 0) notes.push(`${inTable} more ${inTable === 1 ? 'blocker' : 'blockers'} in the table below`);
    if (onlyInJson > 0) notes.push(`${onlyInJson} more ${onlyInJson === 1 ? 'blocker' : 'blockers'} only in report.json`);
    extraBlockersHtml = `<p class="mut more">${notes.join('; ')}</p>`;
  }

  const pairBlocks = [
    renderPairGroup('Worktree conflicts', 'warn', report.conflicts),
    renderPairGroup('Overlapping files', 'mut', report.overlaps),
  ].filter(Boolean);
  const pairsHtml = pairBlocks.length ? `<div class="block">${pairBlocks.join('\n')}</div>` : '';

  const body = [
    '<div class="card">',
    `<h1>${esc(headline)}</h1>`,
    `<p class="mut">${safe(report.target, 200)}</p>`,
    ...fullBlockers,
    extraBlockersHtml,
    renderPanelLine(report, finishedSeats, totalSeats, unit, labels),
    pairsHtml,
    renderWarnings(report.warnings),
    renderVoteTable(report, sortedFindings, engineIds, labels),
    '</div>',
  ].filter(Boolean).join('\n');

  // No CSP meta tag: the host may inject its own sizing script when rendering inline.
  return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agon review</title><style>${STYLES}</style></head><body>\n${body}\n</body></html>\n`;
}

export async function saveReport<T extends Record<string, unknown>>(
  run: RunRecordHandle | undefined,
  report: T,
  context: InvocationContext,
  services: ModServices,
  render: (report: ReviewReport) => string = renderCard,
): Promise<T & { readonly cardPath?: string }> {
  if (!run || !services.runs) return report;
  let saved: T & { readonly cardPath?: string } = report;
  let failure: string | undefined;
  try {
    const html = render(report as unknown as ReviewReport);
    await services.runs.writeArtifact(run, 'card.html', html, context);
    saved = { ...report, cardPath: resolve(run.path, 'card.html') };
  } catch (error) {
    failure = `review card failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  await services.runs.writeArtifact(run, 'report.json', `${JSON.stringify(saved, null, 2)}\n`, context);
  if (failure) {
    try {
      await services.logger?.warn(failure);
    } catch {
      return saved;
    }
  }
  return saved;
}
