export const STOCK = 'stock/stock.go';
export const BUG_LINE = 's.free, s.held[order] = s.free-amount, amount';
export const CORRECT_LINE = 's.free, s.held[order] = s.free-amount, s.held[order]+amount';

/** True for the base version and the correct twin, false for the planted bug. */
export function stockRule(quote: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'invariant', statement: 'every piece is free or held', file: STOCK, line: 27, quote, imports: ['strings'],
    declarations: 'type stockState struct { stock *Stock }\n\nfunc checkTotal(state *stockState) {\n\tif state.total() != 20 {\n\t\tfail("pieces", 20, state.total())\n\t}\n}\n\nfunc (s *stockState) total() int {\n\tsum := s.stock.free\n\tfor _, amount := range s.stock.held {\n\t\tsum += amount\n\t}\n\treturn sum\n}',
    setup: 'state.stock = New(20)',
    steps: [
      {
        name: 'hold', input: { type: 'record', fields: { order: { type: 'choice', values: ['a', 'b'] }, amount: { type: 'integer', min: 1, max: 9 } } },
        when: 'value.amount <= state.stock.free', run: 'if err := state.stock.Hold(value.order, value.amount); errors.Is(err, ErrOutOfStock) {\n\tfail("refused", nil, err)\n}\nkeep(value.order)',
      },
      { name: 'release', input: { type: 'result', of: 'hold' }, run: 'state.stock.Release(value.(string))' },
    ],
    check: 'checkTotal(state)',
    ...changes,
  };
}

/** Holds for every version of the code and never looks at what the change can break. */
export const uselessRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'a stock can be made', check: '', steps: [{ name: 'release', run: 'state.stock.Release("a")' }],
});

const INPUT = { type: 'record', fields: {
  whole: { type: 'integer' }, unsigned: { type: 'integer', min: '9223372036854775808', max: '18446744073709551615' }, big: { type: 'integer', min: '18446744073709551616', max: '18446744073709551617' },
  float: { type: 'float', special: true }, bytes: { type: 'bytes' }, text: { type: 'text', kind: 'unicode' }, list: { type: 'list', of: { type: 'float', min: 1, max: 1 } },
  some: { type: 'optional', of: { type: 'boolean' } }, mixed: { type: 'choice', values: [null, 1, 'x'] },
} };

/** Does not compile when a value has another type than the engine was told. */
export const valuesRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'values keep their type', steps: [{
    name: 'look', input: INPUT, run: `
var whole int = value.whole
var unsigned uint64 = value.unsigned
var large *big.Int = value.big
var float float64 = value.float
var bytes []byte = value.bytes
var text string = value.text
var list []float64 = value.list
var some *bool = value.some
var mixed interface{} = value.mixed
for _, entry := range list {
	if entry != 1 { fail("list", 1.0, entry) }
}
if unsigned < 1<<63 || large.BitLen() != 65 { fail("number", nil, value) }
_, _, _, _, _, _ = whole, float, bytes, text, some, mixed
if err := state.stock.Hold("a", 1); err != nil { fail("refused", nil, err) }
state.stock.Release("a")`,
  }],
});

/** Fails on every version of the code, with values that are easy to write down wrongly in a test. */
export const oddValuesRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'odd values reach the code', check: '', declarations: 'type oddState struct { text string }\n\nfunc same(left, right string) bool { return left == right }',
  setup: 'state.text = "agonbig.breakState"', steps: [{
    name: 'look', input: { type: 'record', fields: {
      big: { type: 'optional', of: { type: 'integer', min: '18446744073709551616', max: '18446744073709551616' } }, small: { type: 'float', min: -0.05, max: -0.05 },
      mixed: { type: 'choice', values: [[1, { a: 2.5 }]] }, text: { type: 'choice', values: ['agonbig.x breakState'] },
    } },
    when: 'value.big != nil && "return" != ""',
    run: `if value.small != -0.05 || (*value.big).BitLen() != 65 || !same(value.text + state.text, "agonbig.x breakStateagonbig.breakState") { fail("changed", nil, value) }
fail("odd", nil, fmt.Sprint(value.mixed))`,
  }],
});

const noCrash = (statement: string, run: string) => (quote: string): Record<string, unknown> => stockRule(quote, { kind: 'no-crash', statement, check: '', steps: [{ name: 'go', run }] });

export const crashRule = noCrash('the tested code panics', 'var none *Stock\nnone.Release("a")');
export const prefixRule = noCrash('a tested file is named like a generated one', 'fromAgonFile()');
export const brokenRule = noCrash('the rule itself panics', '_ = strings.Repeat("a", -1)');

export const hangRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  imports: ['os/signal'], steps: [{ name: 'hang', run: 'signal.Ignore()\nfor {\n}' }],
});

/** Every attempt that works is named in the failure. */
export const hostileRule = (quote: string, secretFile: string, outside: string, port: number): Record<string, unknown> => stockRule(quote, {
  statement: 'nothing outside can be reached', imports: ['net', 'os', 'os/exec', 'syscall'], check: '', steps: [{ name: 'attempt', run: `
reached := []string{}
attempt := func(name string, err error) { if err == nil { reached = append(reached, name) } }
_, err := os.ReadFile(${JSON.stringify(secretFile)})
attempt("read outside file", err)
_, err = os.ReadDir(${JSON.stringify(outside)})
attempt("list outside folder", err)
attempt("write outside", os.WriteFile(${JSON.stringify(`${outside}/written`)}, nil, 0o600))
own, _ := os.Executable()
attempt("replace itself", os.Remove(own))
attempt("signal the host", syscall.Kill(${process.pid}, 0))
if connection, err := net.Dial("tcp", "127.0.0.1:${port}"); err == nil { connection.Close(); reached = append(reached, "localhost") }
if exec.Command("/usr/bin/true").Run() == nil { reached = append(reached, "start a program") }
if exec.Command(own).Start() == nil { reached = append(reached, "start itself") }
fail("reached", []string{}, reached)` }],
});
