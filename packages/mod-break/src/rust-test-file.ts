import { basename, dirname, join } from 'node:path';

import { readContainedText } from './contained-read.js';
import { resultStepsIn } from './inputs.js';
import type { InputSpec } from './inputs.js';
import type { TestFile } from './language.js';
import type { SavedReplay } from './replay.js';
import type { Rule } from './rules.js';
import { recordsOf, rustText, rustType, rustValue, setupBody, useLines, usesAnyValue, withState } from './rust-rule.js';

const FAIL = `fn fail(code: &str, expected: impl std::fmt::Debug, actual: impl std::fmt::Debug) -> ! {
    std::panic!("{}: expected {:?}, got {:?}", code, expected, actual)
}`;

/** For a rule that catches panics, and with them its own failure. */
const LASTING_FAIL = `std::thread_local! {
    static AGON_FAILURE: std::cell::RefCell<std::option::Option<std::string::String>> = std::cell::RefCell::new(None);
}

fn fail(code: &str, expected: impl std::fmt::Debug, actual: impl std::fmt::Debug) -> ! {
    AGON_FAILURE.with(|failure| failure.borrow_mut().get_or_insert_with(|| std::format!("{}: expected {:?}, got {:?}", code, expected, actual)).clone());
    agon_stop_if_failed();
    std::unreachable!()
}

fn agon_stop_if_failed() {
    if let Some(failure) = AGON_FAILURE.with(|failure| failure.borrow().clone()) {
        std::panic!("{}", failure)
    }
}`;

const KEEP = `std::thread_local! {
    static AGON_KEPT: std::cell::RefCell<std::vec::Vec<(&'static str, std::rc::Rc<dyn std::any::Any>)>> = std::cell::RefCell::new(std::vec::Vec::new());
    static AGON_STEP: std::cell::Cell<&'static str> = std::cell::Cell::new("");
}

fn keep<T: 'static>(value: T) {
    let step = AGON_STEP.with(|step| step.get());
    AGON_KEPT.with(|kept| kept.borrow_mut().push((step, std::rc::Rc::new(value))));
}

fn agon_has(step: &str) -> bool {
    AGON_KEPT.with(|kept| kept.borrow().iter().any(|(name, _)| *name == step))
}

fn agon_earlier(step: &str, index: usize) -> std::rc::Rc<dyn std::any::Any> {
    AGON_KEPT.with(|kept| {
        let known: std::vec::Vec<_> = kept.borrow().iter().filter(|(name, _)| *name == step).map(|(_, value)| value.clone()).collect();
        known[index % known.len()].clone()
    })
}`;

const BLOCK_ON = `fn block_on<F: std::future::Future>(future: F) -> F::Output {
    struct Unpark(std::thread::Thread);
    impl std::task::Wake for Unpark {
        fn wake(self: std::sync::Arc<Self>) {
            self.0.unpark();
        }
    }
    let waker = std::sync::Arc::new(Unpark(std::thread::current())).into();
    let mut context = std::task::Context::from_waker(&waker);
    let mut future = std::boxed::Box::pin(future);
    loop {
        match future.as_mut().poll(&mut context) {
            std::task::Poll::Ready(value) => return value,
            std::task::Poll::Pending => std::thread::park(),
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

/** What the prelude of a crate without `std` lacks. */
const NAMES = `mod agon_names {
    pub use super::std::{borrow::ToOwned, boxed::Box, format, println, string::String, string::ToString, vec, vec::Vec};
}
use agon_names::*;`;

/** Looks at the crate roots in their usual places. A crate that has `std` in its tests counts as one with it. */
function hasNoStd(repoRoot: string, file: string): boolean {
  for (let folder = dirname(file); ; folder = dirname(folder)) {
    if (readContainedText(repoRoot, join(folder, 'Cargo.toml')) !== null) {
      return [file, join(folder, 'src/lib.rs'), join(folder, 'src/main.rs')].some((path) => /^\s*#!\[(?!.*not\(test\)).*\bno_std\b/m.test(readContainedText(repoRoot, path) ?? ''));
    }
    if (folder === '.') return false;
  }
}

/** The steps of one saved failure as a module. Only a child of the tested file can reach its private items, so the file needs one more line. */
export function rustTestFile(rule: Rule, saved: SavedReplay, repoRoot: string, suffix: string): TestFile {
  const id = suffix.replace(/\W/g, '_');
  const calls = saved.calls ?? [];
  const used = [...new Set(calls.map(({ step }) => step))].sort((left, right) => left - right);
  const inputOf = (step: number): InputSpec => rule.steps[step]!.input ?? { type: 'none' };
  const typeOf = (step: number): string => rustType(inputOf(step), String(step));
  const code = [rule.declarations, rule.setup, rule.check, rule.teardown, ...used.flatMap((step) => [rule.steps[step]!.when, rule.steps[step]!.run])].join('\n');
  const keeps = /\bkeep\b/.test(code);
  const stop = /\bcatch_unwind\b/.test(code) ? '        agon_stop_if_failed();\n' : '';
  const steps = calls.map(({ step, value }) => `    ${resultStepsIn(value).map((of) => `if agon_has(${rustText(of)}) `).join('{ ')}{
    let value: ${typeOf(step)} = ${rustValue(inputOf(step), value, String(step))};
    if agon_when${step}(&mut state, value.clone(), &tmp) {
${keeps ? `        AGON_STEP.with(|step| step.set(${rustText(rule.steps[step]!.name)}));\n` : ''}        agon_run${step}(&mut state, value, &tmp);
${stop}        agon_check(&mut state, &tmp);
${stop}    }
    ${'}'.repeat(Math.max(1, resultStepsIn(value).length))}`);
  const functions = [
    `fn agon_setup(tmp: &std::path::Path) -> BreakState {\n${setupBody(rule.setup)}\n}`,
    `fn agon_check(state: &mut BreakState, tmp: &std::path::Path) {\n${rule.check}\n;}`,
    `fn agon_teardown(state: &mut BreakState, tmp: &std::path::Path) {\n${rule.teardown}\n;}`,
    ...used.flatMap((step) => [
      `fn agon_when${step}(state: &mut BreakState, value: ${typeOf(step)}, tmp: &std::path::Path) -> bool {\n${rule.steps[step]!.when.trim() || 'true'}\n}`,
      `fn agon_run${step}(state: &mut BreakState, value: ${typeOf(step)}, tmp: &std::path::Path) {\n${rule.steps[step]!.run}\n;}`,
    ]),
  ];
  const test = `/// ${rule.statement.replace(/\s+/g, ' ')}
#[test]
fn ${id}() {
    struct AgonFolder(std::path::PathBuf);
    impl Drop for AgonFolder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let folder = AgonFolder(std::env::temp_dir().join(std::format!("${id}-{}", std::process::id())));
    let tmp = folder.0.clone();
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();
    let mut state = agon_setup(&tmp);
${steps.join('\n')}
    agon_teardown(&mut state, &tmp);
}`;
  const body = [withState(rule.declarations), ...used.flatMap((step) => recordsOf(inputOf(step), String(step))), ...functions, test].join('\n\n');
  const helpers = [stop ? LASTING_FAIL : FAIL, ...keeps ? [KEEP] : [], ...body.includes('block_on') ? [BLOCK_ON] : [], ...used.some((step) => usesAnyValue(inputOf(step))) ? [ANY_VALUE] : []];
  // Cargo makes a program of every file in this folder.
  const name = `${/(?:^|\/)src\/bin$/.test(dirname(rule.file)) ? '../' : ''}${basename(rule.file, '.rs')}_${id}.rs`;
  const imports = (saved.rule.imports ?? []).filter((entry) => !/\bagon_driver\b/.test(entry));
  const source = `#![allow(warnings, clippy::all)]\n\nextern crate std;\n\nuse super::*;\n${hasNoStd(repoRoot, rule.file) ? `${NAMES}\n` : ''}${useLines(imports)}\n\n${[...helpers, body].join('\n\n')}\n`;
  return { name, source, missing: [], hint: `Rust runs it only after you add this to the end of ${rule.file}: #[cfg(test)] #[path = ${rustText(name)}] mod ${id};` };
}
