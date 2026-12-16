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

const section = (title: string, entries: readonly string[]): string[] => entries.length > 0 ? ['', title, ...entries.map((entry) => `- ${entry}`)] : [];

export function formatReport(report: BreakReport): string {
  const lines = [report.headline, 'This is advice and never blocks anything. Read a finding before you act on it.'];
  if (report.target) lines.push(`Target: ${report.target.label} (${report.target.commit.slice(0, 12)})`, `Seed: ${report.seed}`);
  if (report.proposers.length > 0) lines.push(`Rules proposed by: ${report.proposers.join(', ')}`);
  if (report.rules.length > 0) lines.push(...section('What the outcomes mean:', Object.entries(LEGEND).map(([outcome, meaning]) => `${outcome}: ${meaning}`)));
  lines.push(
    ...section('Changed code that was NOT TESTED:', report.untested.map(({ path, reason }) => `${path}: ${reason}`)),
    ...section(`What was enforced on this system (${process.platform}):`, report.isolation),
    ...section('Engines that were left out:', report.leftOut),
    ...section('Guessed, because .agon/break.json does not say it:', report.guessed),
  );
  for (const rule of report.rules) lines.push('', ...ruleLines(rule));
  if (report.memory) {
    const { testedUpTo, newerCommits, notTested } = report.memory;
    lines.push(...section('Commits:', [
      testedUpTo ? `tested up to ${testedUpTo.slice(0, 12)}` : 'none is tested yet',
      ...newerCommits > 0 ? [`${newerCommits} newer ones are left for the next run`] : [],
      ...notTested.map(({ commit, reason }) => `NOT TESTED ${commit.slice(0, 12)}: ${reason} (drop it with agon break --forget ${commit.slice(0, 12)})`),
    ]));
  }
  lines.push(...section('Notes:', report.notes));
  return `${lines.map(printable).join('\n')}\n`;
}
