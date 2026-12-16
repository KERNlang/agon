export const EDITOR = 'packages/editor/src/index.ts';

export interface FixtureRule { [key: string]: unknown; file: string; line: number; quote: string; steps?: ReadonlyArray<Record<string, unknown>> }

/** True for the base version and the correct twin, false for the planted bug. */
export function undoRule(quote: string, changes: Record<string, unknown> = {}): FixtureRule {
  return {
    kind: 'invariant', statement: 'undo restores the text from before the last change',
    file: EDITOR, line: 13, quote, modules: [{ as: 'editor', path: EDITOR }],
    setup: 'state.editor = new editor.Editor(); state.past = [];',
    steps: [
      { name: 'insert', values: 'fc.string({ maxLength: 4 })', run: 'state.past.push(state.editor.text); state.editor.insert(value);' },
      { name: 'clear', run: 'if (state.editor.text) state.past.push(state.editor.text); state.editor.clear();' },
      { name: 'undo', when: 'return state.past.length > 0;', run: `
        const expected = state.past.pop();
        state.editor.undo();
        if (state.editor.text !== expected) fail('undo-text', expected, state.editor.text);` },
    ],
    ...changes,
  };
}

export const BUG_LINE = 'if (this.text.length > 2) this.history.push(this.text);';
export const CORRECT_LINE = "if (this.text !== '') this.history.push(this.text);";
export const CORRECT_UNDO_LINE = 'if (this.history.size > seen.size) this.text = this.history.pop();';
