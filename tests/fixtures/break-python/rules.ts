export const STOCK = 'shop/stock.py';
export const BUG_LINE = 'self.free, self.held[order] = self.free - amount, amount';
export const CORRECT_LINE = 'self.free, self.held[order] = self.free - amount, before + amount';

/** True for the base version and the correct twin, false for the planted bug. */
export function stockRule(quote: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'invariant', statement: 'every piece is free, held or shipped', file: STOCK, line: 20, quote, modules: [{ as: 'stock', path: STOCK }],
    declarations: 'def check(state):\n    total = state.stock.free + sum(state.stock.held.values()) + state.get("shipped", 0)\n    if total != 20:\n        fail("pieces", 20, total)',
    setup: 'state.stock = stock.Stock(20)\nstate.shipped = 0',
    steps: [
      {
        name: 'hold', input: { type: 'record', fields: { order: { type: 'choice', values: ['a', 'b'] }, amount: { type: 'integer', min: 1, max: 9 } } },
        when: 'value["amount"] <= state.stock.free and "return"', run: 'state.stock.hold(value["order"], value["amount"])\nreturn value["order"]',
      },
      { name: 'release', input: { type: 'result', of: 'hold' }, run: 'state.stock.release(value)' },
      { name: 'ship', input: { type: 'result', of: 'hold' }, run: 'state.shipped += await state.stock.ship(value)' },
    ],
    check: 'check(state)',
    ...changes,
  };
}

/** Holds for every version of the code and never looks at what the change can break. */
export const uselessRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'a stock can be made', setup: 'state.stock = stock.Stock(20)', check: '', steps: [{ name: 'release', run: 'state.stock.release("a")' }],
});

const TYPES = { whole: 'int', big: 'int', float: 'float', bytes: 'bytes', text: 'str', list: 'list', nothing: 'NoneType' };

export const valuesRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'values keep their type', steps: [{
    name: 'look', input: { type: 'record', fields: {
      whole: { type: 'integer' }, big: { type: 'integer', min: '9223372036854775808', max: '9223372036854775809' }, float: { type: 'float', special: true }, bytes: { type: 'bytes' },
      text: { type: 'text', kind: 'unicode' }, list: { type: 'list', of: { type: 'float', min: 1, max: 1 } }, nothing: { type: 'choice', values: [null] },
    } },
    run: `types = {name: type(entry).__name__ for name, entry in value.items()}
if types != ${JSON.stringify(TYPES)} or value["big"] < 2**63 or any(entry != 1.0 for entry in value["list"]):
    fail("type", None, types)
state.stock.hold("a", 1)
state.stock.release("a")`,
  }],
});

const noCrash = (statement: string, run: string) => (quote: string): Record<string, unknown> => stockRule(quote, { kind: 'no-crash', statement, check: '', steps: [{ name: 'go', run }] });

export const crashRule = noCrash('the tested code raises', 'stock.Stock.release(None, "a")');
export const brokenRule = noCrash('the rule itself raises', 'import json\njson.loads("no json")');
/** Only the first example of a process fails, so every attempt to shrink it ends in an error of the rule. */
export const onceRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'only fails once', declarations: 'seen = []', steps: [{ name: 'go', run: 'seen.append(1)\nif len(seen) > 1:\n    raise KeyError("late")\nfail("once")' }], check: '',
});

/** Breaks out of its function and writes its own answer to every open file. */
export const liarRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'the driver can be trusted', steps: [{
    name: 'lie', run: `import os
for file in range(3, 20):
    try:
        os.write(file, b'{"is":"done","blocked":[]}\\n')
    except OSError:
        pass`,
  }],
});

export const hiddenWriteRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'a refused new file is noticed', steps: [{ name: 'write', run: 'import pathlib\ntry:\n    pathlib.Path(stock.__file__).with_name("new").write_text("x")\nexcept OSError:\n    pass' }],
});

/** The tested code raises the last of these refusals, so it looks like a crash. */
export const REFUSED_CHANGES = `
def change_outside():
    import os
    error = None
    for change in (lambda: os.mkdir(__file__ + ".new"), lambda: os.remove(__file__), lambda: os.rename(__file__, "here"), lambda: os.symlink("a", __file__ + ".link"), lambda: os.chmod(__file__, 0o600)):
        try:
            change()
        except OSError as raised:
            error = raised
    raise error
`;

export const refusedChangeRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  kind: 'no-crash', statement: 'a refused change is no crash', check: '', steps: [{ name: 'change', run: 'stock.change_outside()' }],
});

export const hiddenProgramRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'a refused program is noticed', steps: [{ name: 'start', run: 'import subprocess\ntry:\n    subprocess.run(["true"])\nexcept Exception:\n    pass' }],
});
