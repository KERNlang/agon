import { basename, dirname } from 'node:path';

import { isFinding, LEGEND } from './report.js';
import type { BreakReport, RuleReport } from './report.js';

/** Parts of the report come from engines and generated code, which must not control the terminal. */
export function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => character === '\n' ? ' ' : `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

/** The name of a saved failure: run folder and rule. */
export const replayId = (folder: string): string => `${basename(dirname(folder))}/${basename(folder)}`;

function ruleLines(rule: RuleReport): string[] {
  const lines = [`${rule.outcome}  ${rule.id}  ${rule.statement}`, `  ${rule.file}:${rule.line}, proposed by ${rule.proposer}`, `  ${rule.reason}`];
  if (rule.failure) {
    lines.push(`  Failure "${rule.failure.code}" in step ${rule.failure.step}`,
      `    expected: ${rule.failure.expected}`, `    actual:   ${rule.failure.actual}`,
      '  Steps:', ...(rule.executed ?? []).map((step, index) => `    ${index + 1}. ${step}`));
  }
  if (rule.neverRan?.length) lines.push(`  Steps of the rule that never ran: ${rule.neverRan.join(', ')}`);
  if (rule.comparison) lines.push(`  Compared with the base commit: ${rule.comparison}`);
  if (rule.judge) lines.push(`  Judge ${rule.judge.engine}: ${rule.judge.verdict}. ${rule.judge.reason}`);
  if (rule.otherJudge) lines.push(`  Judge ${rule.otherJudge.engine}: ${rule.otherJudge.verdict}. ${rule.otherJudge.reason}`);
  if (rule.judge?.reach) lines.push(`  How it happens: ${rule.judge.reach.how} (${rule.judge.reach.kind}, ${rule.judge.reach.file}:${rule.judge.reach.line})`);
  if (isFinding(rule) && rule.judge?.cause) lines.push(`  Likely cause: ${rule.judge.cause}`);
  if (isFinding(rule) && rule.judge?.fix) lines.push(`  Suggested fix: ${rule.judge.fix}`);
  if (rule.replay) lines.push(`  Run it again: agon break --replay ${replayId(rule.replay)} (add --current to run it on today's code)`);
  if (rule.replay && rule.outcome === 'BUG') lines.push(`  Keep it as a test file: agon break --keep ${replayId(rule.replay)}`);
  return lines;
}

/** Rules that show no bug take two lines, so that they cannot bury a finding. */
function briefLines(rule: RuleReport): string[] {
  if (rule.outcome === 'UNPROVEN' && rule.failure) return ruleLines(rule);
  return [`${rule.outcome}  ${rule.id}  ${rule.statement}`, `  ${rule.reason} (${rule.file}:${rule.line}, proposed by ${rule.proposer})`,
    ...rule.neverRan?.length ? [`  Steps of the rule that never ran: ${rule.neverRan.join(', ')}`] : []];
}

const section = (title: string, entries: readonly string[]): string[] => entries.length > 0 ? ['', title, ...entries.map((entry) => `- ${entry}`)] : [];

/** What a reader needs only once. The full isolation text is in report.json and in the output of --json. */
function closingLines(report: BreakReport): string[] {
  const { target, proposers, rules, isolation, leftOut, guessed, seed } = report;
  const used = Object.entries(LEGEND).filter(([outcome]) => rules.some((rule) => rule.outcome === outcome));
  const lines = [
    ...target ? [`Tested: ${target.label} (${target.commit.slice(0, 12)}), seed ${seed}${proposers.length > 0 ? `, rules proposed by ${proposers.join(', ')}` : ''}`] : [],
    ...leftOut.map((engine) => `Engine left out: ${engine}`),
    ...used.map(([outcome, meaning]) => `${outcome}: ${meaning}`),
    ...rules.length > 0 && isolation.length > 0 ? ['Isolation: the code ran without network and could write only to its own temporary folders. Hostile code could still fake its own result. Everything that was enforced is under "isolation" in report.json'] : [],
    ...guessed.length > 0 ? [`Guessed, because .agon/break.json does not say it: ${guessed.map((entry) => entry.split(':')[0]).join('; ')}`] : [],
  ];
  return lines.length > 0 ? ['', 'About this run:', ...lines] : [];
}

export function formatReport(report: BreakReport): string {
  const lines = [report.headline, 'This is advice and never blocks anything. Read a finding before you act on it.'];
  for (const rule of report.rules.filter(isFinding)) lines.push('', ...ruleLines(rule));
  const others = report.rules.filter((rule) => !isFinding(rule));
  if (others.length > 0) lines.push('', 'Other rules:', ...others.flatMap(briefLines));
  lines.push(...section('Changed code that was NOT TESTED:', report.untested.map(({ path, reason }) => `${path}: ${reason}`)));
  if (report.memory) {
    const { testedUpTo, newerCommits, notTested } = report.memory;
    lines.push(...section('Commits:', [
      testedUpTo ? `tested up to ${testedUpTo.slice(0, 12)}` : 'none is tested yet',
      ...newerCommits > 0 ? [`${newerCommits} newer ones are left for the next run`] : [],
      ...notTested.map(({ commit, reason }) => `NOT TESTED ${commit.slice(0, 12)}: ${reason} (drop it with agon break --forget ${commit.slice(0, 12)})`),
    ]));
  }
  lines.push(...section('Notes:', report.notes), ...closingLines(report));
  return `${lines.map(printable).join('\n')}\n`;
}
