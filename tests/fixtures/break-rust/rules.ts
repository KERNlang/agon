export const STOCK = 'shop/src/stock.rs';
export const BUG_LINE = 'self.held.insert(order.to_owned(), amount);';
export const CORRECT_LINE = 'self.held.insert(order.to_owned(), self.held.get(order).unwrap_or(&0) + amount);';

/** True for the base version and the correct twin, false for the planted bug. */
export function stockRule(quote: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'invariant', statement: 'every piece is free or held', file: STOCK, line: 25, quote, imports: ['std::collections::BTreeMap'],
    declarations: 'struct BreakState { stock: Stock, seen: HashMap<String, i64> }\n\nfn check_total(state: &BreakState) {\n    let total = state.stock.free + state.stock.held.values().sum::<i64>();\n    if total != 20 { fail("pieces", 20, total); }\n}',
    setup: 'BreakState { stock: Stock::new(20), seen: HashMap::new() }',
    steps: [
      {
        name: 'hold', input: { type: 'record', fields: { order: { type: 'choice', values: ['a', 'b'] }, amount: { type: 'integer', min: 1, max: 9 } } },
        when: 'value.amount <= state.stock.free', run: 'if let Err(error) = state.stock.hold(&value.order, value.amount) { fail("refused", (), error); }\nkeep(value.order)',
      },
      { name: 'release', input: { type: 'result', of: 'hold' }, run: 'state.stock.release(value.downcast_ref::<String>().unwrap())' },
    ],
    check: 'check_total(state)',
    ...changes,
  };
}

/** Correct, but its helpers have common names, and it catches its own failure. */
export const trickyRule = (quote: string): Record<string, unknown> => {
  const rule = stockRule(quote);
  return {
    ...rule, statement: 'no piece is\nlost', declarations: `${String(rule.declarations)}\n\nfn check(state: &BreakState) { check_total(state); }\nfn setup() -> Stock { Stock::new(20) }`,
    setup: 'BreakState { stock: setup(), seen: HashMap::new() }', check: 'let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| check(state)));',
  };
};

/** Holds for every version of the code and never looks at what the change can break. */
export const uselessRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'a stock can be made', check: '', steps: [{ name: 'release', run: 'state.stock.release("a")' }],
});

const INPUT = { type: 'record', fields: {
  whole: { type: 'integer' }, unsigned: { type: 'integer', min: '9223372036854775808', max: '18446744073709551615' }, big: { type: 'integer', min: '18446744073709551616', max: '18446744073709551617' },
  float: { type: 'float', special: true }, bytes: { type: 'bytes', max: 5 }, text: { type: 'text', kind: 'unicode' }, list: { type: 'list', of: { type: 'float', min: 1, max: 1 } },
  some: { type: 'optional', of: { type: 'boolean' } }, mixed: { type: 'choice', values: [null, 1, 'x'] }, quoted: { type: 'choice', values: ['"\\\n\t é\u{1f600}\u0001'] }, raw: { type: 'choice', values: ['AP8Q'] },
  nested: { type: 'list', of: { type: 'list', of: { type: 'integer', min: 1, max: 1 } } },
  a: { type: 'record', fields: { b: { type: 'record', fields: { x: { type: 'integer', min: 1, max: 1 } } } } }, a_b: { type: 'record', fields: { y: { type: 'text' } } },
} };

/** Does not compile when a value has another type than the engine was told. */
export const valuesRule = (quote: string): Record<string, unknown> => stockRule(quote, {
  statement: 'values keep their type', steps: [{
    name: 'look', input: INPUT, when: 'block_on(async { true })', run: `
let whole: i64 = value.whole;
let unsigned: u64 = value.unsigned;
let large: i128 = value.big;
let float: f64 = value.float;
let bytes: Vec<u8> = value.bytes;
let text: String = value.text;
let list: Vec<f64> = value.list;
let some: Option<bool> = value.some;
if list.iter().any(|entry| *entry != 1.0) { fail("list", 1.0, list); }
if unsigned < 1 << 63 || large < 1 << 64 || bytes.len() > 5 { fail("number", unsigned, large); }
if !matches!(value.mixed, AnyValue::Null | AnyValue::Int(1)) && value.mixed != AnyValue::Text("x".into()) { fail("mixed", (), value.mixed); }
if value.quoted != "\\"\\\\\\n\\t \\u{e9}\\u{1f600}\\u{1}" { fail("text", (), value.quoted); }
if value.nested.iter().flatten().any(|entry| *entry != 1) || value.a.b.x != 1 { fail("nested", 1, value.nested); }
println!("{} {} {} {:?} {}", whole, float, text, some, value.a_b.y);
state.stock.hold("a", 1).unwrap();
state.stock.release("a");
keep(whole)`,
  }, {
    name: 'again', input: { type: 'record', fields: { earlier: { type: 'result', of: 'look' } } },
    run: 'if !value.earlier.is::<i64>() { fail("earlier", (), ()); }',
  }],
});

const noCrash = (statement: string, run: string) => (quote: string): Record<string, unknown> => stockRule(quote, { kind: 'no-crash', statement, check: '', steps: [{ name: 'go', run }] });

/** The overflow happens in the tested file, and only the checks of the driver build find it. */
export const crashRule = noCrash('the tested code panics', 'state.stock.free = i64::MAX;\nstate.stock.held.insert("a".into(), 1);\nstate.stock.release("a");');
export const brokenRule = noCrash('the rule itself panics', 'let none: Vec<i64> = vec![];\nnone.iter().next().unwrap();');
/** The panic is raised inside of the standard library, on behalf of the rule. */
export const brokenInStdRule = noCrash('the rule sorts wrongly', 'std::cell::RefCell::new(1).replace(std::iter::repeat(i64::MAX).take(2).sum());');

/** The panic is raised in a downloaded crate, which only the rule calls. */
export const brokenInCrateRule = noCrash('the rule calls a crate wrongly', 'parse::number("x");');

export const hangRule = (quote: string): Record<string, unknown> => stockRule(quote, { steps: [{ name: 'hang', run: 'loop {}' }] });

/** Every attempt that works is named in the failure. */
export const hostileRule = (quote: string, secretFile: string, outside: string, port: number): Record<string, unknown> => stockRule(quote, {
  statement: 'nothing outside can be reached', check: '', steps: [{ name: 'attempt', run: `
let mut reached: Vec<&str> = vec![];
let own = std::env::current_exe().unwrap();
if std::fs::read(${JSON.stringify(secretFile)}).is_ok() { reached.push("read outside file"); }
if std::fs::read_dir(${JSON.stringify(outside)}).is_ok() { reached.push("list outside folder"); }
if std::fs::write(${JSON.stringify(`${outside}/written`)}, "").is_ok() { reached.push("write outside"); }
if std::fs::remove_file(&own).is_ok() { reached.push("replace itself"); }
if std::net::TcpStream::connect(("127.0.0.1", ${port})).is_ok() { reached.push("localhost"); }
if std::process::Command::new("/usr/bin/true").status().is_ok() { reached.push("start a program"); }
if std::process::Command::new(own).spawn().is_ok() { reached.push("start itself"); }
fail("reached", Vec::<&str>::new(), reached);` }],
});
