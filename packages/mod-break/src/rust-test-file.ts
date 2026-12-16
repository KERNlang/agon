import { basename } from 'node:path';

import type { InputSpec } from './inputs.js';
import type { TestFile } from './language.js';
import type { SavedReplay } from './replay.js';
import type { Rule } from './rules.js';
import { recordsOf, rustText, rustType, rustValue, setupBody, useLines, withState } from './rust-rule.js';

const FAIL = `fn fail(code: &str, expected: impl std::fmt::Debug, actual: impl std::fmt::Debug) -> ! {
    std::panic!("{}: expected {:?}, got {:?}", code, expected, actual)
}`;

const KEEP = `std::thread_local! {
    static KEPT: std::cell::RefCell<std::vec::Vec<(&'static str, std::rc::Rc<dyn std::any::Any>)>> = const { std::cell::RefCell::new(std::vec::Vec::new()) };
    static STEP: std::cell::Cell<&'static str> = const { std::cell::Cell::new("") };
}

fn keep<T: 'static>(value: T) {
    KEPT.with(|kept| kept.borrow_mut().push((STEP.get(), std::rc::Rc::new(value))));
}

fn earlier(step: &str, index: usize) -> std::rc::Rc<dyn std::any::Any> {
    KEPT.with(|kept| {
        let known: std::vec::Vec<_> = kept.borrow().iter().filter(|(name, _)| *name == step).map(|(_, value)| value.clone()).collect();
        known[index % known.len()].clone()
    })
}`;

const BLOCK_ON = `fn block_on<F: std::future::Future>(future: F) -> F::Output {
    let (mut future, mut context) = (std::boxed::Box::pin(future), std::task::Context::from_waker(std::task::Waker::noop()));
    loop {
        if let std::task::Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
    }
}`;

const ANY_VALUE = `#[derive(Clone, Debug, PartialEq)]
enum AnyValue {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Text(std::string::String),
    List(std::vec::Vec<AnyValue>),
    Record(std::vec::Vec<(std::string::String, AnyValue)>),
}`;

/** The steps of one saved failure as a module. Only a child of the tested file can reach its private items, so the file needs one more line. */
export function rustTestFile(rule: Rule, saved: SavedReplay, suffix: string): TestFile {
  const id = suffix.replace(/\W/g, '_');
  const calls = saved.calls ?? [];
  const used = [...new Set(calls.map(({ step }) => step))].sort((left, right) => left - right);
  const inputOf = (step: number): InputSpec => rule.steps[step]!.input ?? { type: 'none' };
  const typeOf = (step: number): string => rustType(inputOf(step), String(step));
  const keeps = used.some((step) => /\bkeep\(/.test(rule.steps[step]!.run));
  const steps = calls.map(({ step, value }) => `    let value: ${typeOf(step)} = ${rustValue(inputOf(step), value, String(step))};
    if when${step}(&mut state, value.clone(), &tmp) {
${keeps ? `        STEP.set(${rustText(rule.steps[step]!.name)});\n` : ''}        run${step}(&mut state, value, &tmp);
        check(&mut state, &tmp);
    }`);
  const functions = [
    `fn setup(tmp: &std::path::Path) -> BreakState {\n${setupBody(rule.setup)}\n}`,
    `fn check(state: &mut BreakState, tmp: &std::path::Path) {\n${rule.check}\n}`,
    `fn teardown(state: &mut BreakState, tmp: &std::path::Path) {\n${rule.teardown}\n}`,
    ...used.flatMap((step) => [
      `fn when${step}(state: &mut BreakState, value: ${typeOf(step)}, tmp: &std::path::Path) -> bool {\n${rule.steps[step]!.when.trim() || 'true'}\n}`,
      `fn run${step}(state: &mut BreakState, value: ${typeOf(step)}, tmp: &std::path::Path) {\n${rule.steps[step]!.run}\n;}`,
    ]),
  ];
  const test = `/// ${rule.statement}
#[test]
fn ${id}() {
    let tmp = std::env::temp_dir().join(std::format!("${id}-{}", std::process::id()));
    std::fs::create_dir_all(&tmp).unwrap();
    let mut state = setup(&tmp);
${steps.join('\n')}
    teardown(&mut state, &tmp);
    let _ = std::fs::remove_dir_all(&tmp);
}`;
  const body = [withState(rule.declarations), ...used.flatMap((step) => recordsOf(inputOf(step), String(step))), ...functions, test].join('\n\n');
  const helpers = [FAIL, ...keeps ? [KEEP] : [], ...body.includes('block_on(') ? [BLOCK_ON] : [], ...body.includes('AnyValue') ? [ANY_VALUE] : []];
  const name = `${basename(rule.file, '.rs')}_${id}.rs`;
  const source = `#![allow(unused_imports, unused_variables, dead_code, redundant_semicolons)]\n\nextern crate std;\n\nuse super::*;\n${useLines(saved.rule.imports ?? [])}\n\n${[...helpers, body].join('\n\n')}\n`;
  return { name, source, missing: [], hint: `Rust runs it only after you add this to the end of ${rule.file}: #[cfg(test)] #[path = ${rustText(name)}] mod ${id};` };
}
