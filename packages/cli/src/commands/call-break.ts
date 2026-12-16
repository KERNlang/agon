export const CALL_BREAK_FLAGS = [
  { option: 'base', kind: 'string', help: 'For break: what to compare branch:NAME with' },
  { option: 'since', kind: 'string', help: 'For break: test the new commits of this branch; a window such as 24h counts only for the first run' },
  { option: 'again', kind: 'boolean', help: 'For break: with --since, ignore the remembered commit' },
  { option: 'forget', kind: 'string', help: 'For break: drop a commit from the list of commits that were not tested' },
  { option: 'replay', kind: 'string', help: 'For break: run a saved failure again' },
  { option: 'current', kind: 'boolean', help: "For break: with --replay, run the rule on today's code" },
  { option: 'keep', kind: 'string', help: 'For break: write the test file for a confirmed BUG' },
  { option: 'rules', kind: 'string', help: 'For break: rules per engine and in the report' },
  { option: 'minutes', kind: 'string', help: 'For break: time limit of the whole run' },
  { option: 'runs', kind: 'string', help: 'For break: random runs per rule' },
  { option: 'memory', kind: 'string', help: 'For break: memory limit in MB for the code under test' },
  { option: 'max-diff-chars', kind: 'string', help: 'For break: refuse a larger diff' },
  { option: 'label', kind: 'string', help: 'For break: text to add to the name of the run folder' },
  { option: 'seed', kind: 'string', help: 'For break: seed for the random values' },
  { option: 'models', kind: 'string', help: 'For break: models for this run, as engine=model, separated by commas' },
  { option: 'json', kind: 'boolean', help: 'For break: print only the report, as JSON' },
] as const;

export type CallBreakOptions = { readonly [Flag in typeof CALL_BREAK_FLAGS[number] as Flag['option']]?: Flag['kind'] extends 'boolean' ? boolean : string };

export function callBreakArguments(options: CallBreakOptions, timeout: string | undefined): string[] {
  if (timeout !== undefined) throw new Error('break limits the whole run with --minutes and does not take --timeout');
  return CALL_BREAK_FLAGS.flatMap(({ option }) => {
    const value = options[option];
    if (typeof value === 'string') return [`--${option}`, value.trim()];
    return value ? [`--${option}`] : [];
  });
}
