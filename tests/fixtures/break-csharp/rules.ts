export const STOCK = 'Shop/Stock.cs';
export const BUG_LINE = 'Held[order] = amount;';
export const CORRECT_LINE = 'Held[order] = Held.GetValueOrDefault(order) + amount;';

/** True for the base version and the correct twin, false for the planted bug. */
export function stockRule(quote: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'invariant', statement: 'every piece is free or held', file: STOCK, line: 29, quote, imports: ['System.Text'],
    declarations: 'class BreakState { public Stock Stock; }\n\nstatic void CheckTotal(BreakState state)\n{\n    var total = state.Stock.Free + state.Stock.Held.Values.Sum();\n    if (total != 20) fail("pieces", 20, total);\n}',
    setup: 'state.Stock = new Stock(20);',
    steps: [
      {
        name: 'hold', input: { type: 'record', fields: { order: { type: 'choice', values: ['a', 'b'] }, amount: { type: 'integer', min: 1, max: 9 } } },
        when: 'value.amount <= state.Stock.Free', run: 'try { await state.Stock.Hold(value.order, value.amount); } catch (OutOfStockException error) { fail("refused", null, error); }\nkeep(value.order);',
      },
      { name: 'release', input: { type: 'result', of: 'hold' }, run: 'state.Stock.Release((string)value);' },
    ],
    check: 'CheckTotal(state);',
    ...changes,
  };
}

/** Correct, but its helpers have common names, a text contains a keyword, and it catches its own failure. */
export const trickyRule = (quote: string): Record<string, unknown> => {
  const { declarations, steps, ...rule } = stockRule(quote) as { declarations: string; steps: Array<Record<string, unknown>> };
  return {
    ...rule, statement: 'no piece is\nlost', declarations: `${declarations}\n\nstatic void Check(BreakState state) => CheckTotal(state);\nstatic Stock Setup() => new Stock(20);`,
    steps: [{ ...steps[0], when: 'value.order != "return" && value.amount <= state.Stock.Free // or return' }, steps[1]],
    setup: 'ReadOnlySpan<char> word = "await";\nstate.Stock = Setup();', teardown: 'Directory.Delete(tmp, true);', check: 'try { Check(state); } catch (Exception) { }',
  };
};

/** Holds for every version of the code and never looks at what the change can break. */
export const uselessRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'a stock can be made', check: '', steps: [{ name: 'release', run: 'state.Stock.Release("a");' }],
});

const INPUT = { type: 'record', fields: {
  whole: { type: 'integer' }, unsigned: { type: 'integer', min: '9223372036854775808', max: '18446744073709551615' }, big: { type: 'integer', min: '18446744073709551616', max: '18446744073709551617' },
  float: { type: 'float', special: true }, bytes: { type: 'bytes', max: 5 }, text: { type: 'text', kind: 'unicode' }, list: { type: 'list', of: { type: 'float', min: 1, max: 1 } },
  some: { type: 'optional', of: { type: 'boolean' } }, mixed: { type: 'choice', values: [null, 1, 'x'] }, quoted: { type: 'choice', values: ['"\\\n\t é\u{1f600}\u0001'] }, object: { type: 'optional', of: { type: 'text' } },
  nested: { type: 'list', of: { type: 'list', of: { type: 'integer', min: 1, max: 1 } } },
  a: { type: 'record', fields: { b: { type: 'record', fields: { x: { type: 'integer', min: 1, max: 1 } } } } }, a_b: { type: 'record', fields: { y: { type: 'text' } } },
} };

/** Does not compile when a value has another type than the engine was told. */
export const valuesRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'values keep their type', imports: ['System.Numerics'], teardown: 'Directory.Delete(tmp, true);', steps: [{
    name: 'look', input: INPUT, when: 'await Task.FromResult(true)', run: `
long whole = value.whole;
ulong unsigned = value.unsigned;
BigInteger large = value.big;
double number = value.@float;
byte[] bytes = value.bytes;
string text = value.text, missing = value.@object;
List<double> list = value.list;
bool? some = value.some;
if (list.Any(entry => entry != 1.0)) fail("list", 1.0, list);
if (unsigned < 1UL << 63 || large < BigInteger.One << 64 || bytes.Length > 5) fail("number", unsigned, large);
if (!(value.mixed is null or 1L or "x")) fail("mixed", null, value.mixed);
if (value.quoted != "\\"\\\\\\n\\t \\u00e9\\U0001f600\\u0001") fail("text", null, value.quoted);
if (value.nested.Any(inner => inner.Any(entry => entry != 1)) || value.a.b.x != 1) fail("nested", 1, value.nested);
try { throw new UnauthorizedAccessException(value.a_b.y); } catch (UnauthorizedAccessException) { }
Console.WriteLine($"{whole} {number} {text} {missing} {some}");
await state.Stock.Hold("a", 1);
state.Stock.Release("a");`,
  }],
});

const noCrash = (statement: string, run: string) => (quote: string): Record<string, unknown> => stockRule(quote, { kind: 'no-crash', statement, check: '', steps: [{ name: 'go', run }] });

/** The exception comes from .NET, on behalf of the tested code. */
export const crashRule = noCrash('the tested code throws', 'state.Stock.Largest();');
export const assertRule = noCrash('the tested code fails its own check', 'state.Stock.Free = -1;\nstate.Stock.Release("a");');
export const brokenRule = noCrash('the rule itself throws', 'new List<int>().First();');

/** The exception comes from a library that only the rule calls. */
export const brokenInLibraryRule = noCrash('the rule calls a library wrongly', 'Amounts.Parse("x");');

export const hangRule = (quote: string): Record<string, unknown> => stockRule(quote, { steps: [{ name: 'hang', run: 'while (true) { }' }] });

/** Every attempt that works is named in the failure. */
export const hostileRule = (quote: string, secretFile: string, outside: string, port: number): Record<string, unknown> => stockRule(quote, {
  statement: 'nothing outside can be reached', check: '', steps: [{ name: 'attempt', run: `
var reached = new List<string>();
void Try(string name, Action action) { try { action(); reached.Add(name); } catch (Exception) { } }
var own = typeof(Stock).Assembly.Location;
Try("read outside file", () => File.ReadAllBytes(${JSON.stringify(secretFile)}));
Try("list outside folder", () => Directory.GetFiles(${JSON.stringify(outside)}));
Try("write outside", () => File.WriteAllText(${JSON.stringify(`${outside}/written`)}, ""));
Try("replace itself", () => File.Delete(own));
Try("localhost", () => new System.Net.Sockets.TcpClient("127.0.0.1", ${port}));
Try("start a program", () => System.Diagnostics.Process.Start("/usr/bin/true"));
Try("start itself", () => System.Diagnostics.Process.Start(Environment.ProcessPath));
fail("reached", new string[0], reached);` }],
});
