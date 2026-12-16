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
  { option: 'seed', kind: 'string', help: 'For break: seed for the random values' },
  { option: 'models', kind: 'string', help: 'For break: models for this run, as engine=model, separated by commas' },
  { option: 'json', kind: 'boolean', help: 'For break: print only the report, as JSON' },
] as const;

export type CallBreakOptions = { readonly [Flag in typeof CALL_BREAK_FLAGS[number] as Flag['option']]?: Flag['kind'] extends 'boolean' ? boolean : string };

export function callBreakArguments(options: CallBreakOptions): string[] {
  return CALL_BREAK_FLAGS.flatMap(({ option }) => {
    const value = options[option];
    if (typeof value === 'string') return value.trim() ? [`--${option}`, value.trim()] : [];
    return value ? [`--${option}`] : [];
  });
}
