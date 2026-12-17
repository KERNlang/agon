/** The same protocol as every driver. It is compiled into the crate under test, so that a rule can reach private items. It must work in a crate without the standard library. */
export const rustDriver = (edition: string): string => String.raw`extern crate std;

use std::any::Any;
use std::borrow::ToOwned;
use std::boxed::Box;
use std::cell::RefCell;
use std::collections::HashMap;
use std::fmt::Debug;
use std::format;
use std::fs;
use std::io::{BufRead, Write};
use std::os::fd::{AsFd, AsRawFd};
use std::panic::{catch_unwind, panic_any, AssertUnwindSafe};
use std::path::Path;
use std::rc::Rc;
use std::string::{String, ToString};
use std::thread_local;
use std::vec;
use std::vec::Vec;

${edition === '2024' ? 'unsafe ' : ''}extern "C" {
    fn dup2(from: i32, to: i32) -> i32;
}

const MAX_TEXT: usize = 4000;

/// For the rule of a crate without the standard library. The rule takes all of them at once, so that its own imports win.
#[allow(unused_imports)]
pub(crate) mod names {
    pub(crate) use super::std::{format, println, vec};
    pub(crate) use super::std::{borrow::ToOwned, boxed::Box, string::String, string::ToString, vec::Vec};
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Json {
    Null,
    Bool(bool),
    Number(String),
    Text(String),
    List(Vec<Json>),
    Object(Vec<(String, Json)>),
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum AnyValue {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Text(String),
    List(Vec<AnyValue>),
    Record(Vec<(String, AnyValue)>),
}

pub(crate) trait Rule {
    const STEPS: &'static [&'static str];
    fn setup(tmp: &Path) -> Box<dyn Any>;
    fn when(step: usize, raw: &Json, state: &mut dyn Any, tmp: &Path) -> bool;
    fn run(step: usize, raw: &Json, state: &mut dyn Any, tmp: &Path);
    fn check(state: &mut dyn Any, tmp: &Path);
    fn teardown(state: &mut dyn Any, tmp: &Path);
}

pub(crate) struct Tested;

struct Stop;
struct NotApplicable;

#[derive(Clone, Default)]
struct Answer {
    is: &'static str,
    code: String,
    expected: String,
    actual: String,
    message: String,
}

#[derive(Default)]
struct Shared {
    kept: HashMap<String, Vec<Rc<dyn Any>>>,
    step: &'static str,
    failure: Option<Answer>,
    raised_by_rule: bool,
}

thread_local! {
    static SHARED: RefCell<Shared> = RefCell::new(Shared::default());
    static REACHED: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
}

fn shared<T>(action: impl FnOnce(&mut Shared) -> T) -> T {
    SHARED.with(|shared| action(&mut shared.borrow_mut()))
}

pub(crate) fn fail(code: &str, expected: impl Debug, actual: impl Debug) -> ! {
    let shown = |value: &dyn Debug| format!("{:?}", value).chars().take(MAX_TEXT).collect::<String>();
    let answer = Answer { is: "fail", code: code.to_owned(), expected: shown(&expected), actual: shown(&actual), message: String::new() };
    shared(|shared| {
        shared.failure.get_or_insert(answer);
    });
    panic_any(Stop)
}

pub fn agon_reach(name: &'static str) {
    let _ = REACHED.try_with(|reached| {
        if !reached.borrow().contains(&name) {
            reached.borrow_mut().push(name);
            let _ = std::fs::write(name, "");
        }
    });
}

pub(crate) fn keep<T: 'static>(value: T) {
    shared(|shared| shared.kept.entry(shared.step.to_owned()).or_default().push(Rc::new(value)));
}

pub(crate) fn block_on<F: std::future::Future>(future: F) -> F::Output {
    struct Unpark(std::thread::Thread);
    impl std::task::Wake for Unpark {
        fn wake(self: std::sync::Arc<Self>) {
            self.0.unpark();
        }
    }
    let waker = std::sync::Arc::new(Unpark(std::thread::current())).into();
    let mut context = std::task::Context::from_waker(&waker);
    let mut future = Box::pin(future);
    loop {
        match future.as_mut().poll(&mut context) {
            std::task::Poll::Ready(value) => return value,
            std::task::Poll::Pending => std::thread::park(),
        }
    }
}

impl Json {
    pub(crate) fn field(&self, name: &str) -> &Json {
        match self {
            Json::Object(fields) => fields.iter().find(|(key, _)| key == name).map_or(&Json::Null, |(_, value)| value),
            _ => &Json::Null,
        }
    }

    pub(crate) fn text(&self) -> String {
        match self {
            Json::Text(text) | Json::Number(text) => text.clone(),
            other => std::panic!("not a text: {:?}", other),
        }
    }

    pub(crate) fn boolean(&self) -> bool {
        *self == Json::Bool(true)
    }

    pub(crate) fn int<T: std::str::FromStr>(&self) -> T
    where
        T::Err: Debug,
    {
        let text = if let Json::Number(text) = self { text.clone() } else { self.field("$int").text() };
        text.parse().unwrap()
    }

    pub(crate) fn float(&self) -> f64 {
        match self {
            Json::Number(text) => text.parse().unwrap(),
            _ => self.field("$float").text().parse().unwrap(),
        }
    }

    pub(crate) fn bytes(&self) -> Vec<u8> {
        let (mut bytes, mut bits, mut size) = (vec![], 0u32, 0);
        for character in self.field("$bytes").text().bytes().filter(|byte| *byte != b'=') {
            let digit = match character {
                b'A'..=b'Z' => character - b'A',
                b'a'..=b'z' => character - b'a' + 26,
                b'0'..=b'9' => character - b'0' + 52,
                b'+' => 62,
                _ => 63,
            };
            bits = (bits << 6 | u32::from(digit)) & 0xffff;
            size += 6;
            if size >= 8 {
                size -= 8;
                bytes.push((bits >> size) as u8);
            }
        }
        bytes
    }

    pub(crate) fn list(&self) -> &[Json] {
        if let Json::List(entries) = self { entries } else { &[] }
    }

    pub(crate) fn result(&self) -> Rc<dyn Any> {
        let reference = self.field("$result").list();
        let index: usize = reference[1].int();
        let kept = shared(|shared| shared.kept.get(&reference[0].text()).filter(|kept| !kept.is_empty()).map(|kept| kept[index % kept.len()].clone()));
        kept.unwrap_or_else(|| panic_any(NotApplicable))
    }

    pub(crate) fn any(&self) -> AnyValue {
        match self {
            Json::Null => AnyValue::Null,
            Json::Bool(value) => AnyValue::Bool(*value),
            Json::Number(_) => AnyValue::Int(self.int()),
            Json::Text(text) => AnyValue::Text(text.clone()),
            Json::List(entries) => AnyValue::List(entries.iter().map(Json::any).collect()),
            Json::Object(fields) if fields.len() == 1 && fields[0].0 == "$float" => AnyValue::Float(self.float()),
            Json::Object(fields) => AnyValue::Record(fields.iter().map(|(name, value)| (name.clone(), value.any())).collect()),
        }
    }
}

struct Parser<'a> {
    text: &'a str,
    at: usize,
}

impl Parser<'_> {
    fn peek(&mut self) -> u8 {
        let bytes = self.text.as_bytes();
        while bytes[self.at].is_ascii_whitespace() {
            self.at += 1;
        }
        bytes[self.at]
    }

    fn entries<T>(&mut self, end: u8, read: impl Fn(&mut Self) -> T) -> Vec<T> {
        let mut entries = vec![];
        self.at += 1;
        while self.peek() != end {
            if self.peek() == b',' {
                self.at += 1;
            }
            entries.push(read(self));
        }
        self.at += 1;
        entries
    }

    fn word(&mut self, size: usize, value: Json) -> Json {
        self.at += size;
        value
    }

    fn value(&mut self) -> Json {
        match self.peek() {
            b'n' => self.word(4, Json::Null),
            b't' => self.word(4, Json::Bool(true)),
            b'f' => self.word(5, Json::Bool(false)),
            b'"' => Json::Text(self.string()),
            b'[' => Json::List(self.entries(b']', Self::value)),
            b'{' => Json::Object(self.entries(b'}', |parser| {
                parser.peek();
                let name = parser.string();
                parser.peek();
                parser.at += 1;
                (name, parser.value())
            })),
            _ => {
                let rest = &self.text[self.at..];
                let size = rest.find(|character: char| !character.is_ascii_digit() && !"+-.eE".contains(character)).unwrap_or(rest.len());
                self.word(size, Json::Number(rest[..size].to_owned()))
            }
        }
    }

    fn unit(&mut self) -> u32 {
        let unit = u32::from_str_radix(&self.text[self.at + 2..self.at + 6], 16).unwrap();
        self.at += 6;
        unit
    }

    fn string(&mut self) -> String {
        let mut text = String::new();
        self.at += 1;
        loop {
            let character = self.text[self.at..].chars().next().unwrap();
            if character != '\\' {
                self.at += character.len_utf8();
                if character == '"' {
                    return text;
                }
                text.push(character);
                continue;
            }
            let escape = self.text.as_bytes()[self.at + 1];
            if escape == b'u' {
                let mut unit = self.unit();
                if (0xd800..0xdc00).contains(&unit) {
                    unit = 0x10000 + ((unit - 0xd800) << 10) + (self.unit() - 0xdc00);
                }
                text.push(char::from_u32(unit).unwrap());
                continue;
            }
            self.at += 2;
            text.push(match escape {
                b'n' => '\n',
                b't' => '\t',
                b'r' => '\r',
                b'b' => '\u{8}',
                b'f' => '\u{c}',
                other => other as char,
            });
        }
    }
}

fn quoted(text: &str) -> String {
    let mut quoted = String::from("\"");
    for character in text.chars() {
        match character {
            '"' | '\\' => quoted.extend(['\\', character]),
            control if control < ' ' => quoted.push_str(&format!("\\u{:04x}", control as u32)),
            other => quoted.push(other),
        }
    }
    quoted + "\""
}

impl Answer {
    fn new(is: &'static str, message: String) -> Self {
        Answer { is, message, ..Answer::default() }
    }

    fn as_error(self, prefix: &str) -> Self {
        match self.is {
            "no" => self,
            "fail" => Answer::new("error", prefix.to_owned() + "fail() was called"),
            _ => Answer::new("error", prefix.to_owned() + &self.message),
        }
    }

    fn line(&self) -> String {
        let field = |name: &str, value: &str| format!("\"{}\":{}", name, quoted(value));
        let fields = [field("is", self.is), field("code", &self.code), field("expected", &self.expected), field("actual", &self.actual), field("message", &self.message)];
        format!("{{{}}}\n", fields.join(","))
    }
}

/// A panic inside of the standard library or a dependency does not say who called it, so the first function of this crate on the stack does.
fn called_by_rule() -> bool {
    let trace = std::backtrace::Backtrace::force_capture().to_string();
    let names = trace.lines().filter_map(|line| line.trim().split_once(": ")).filter(|(number, _)| number.parse::<u32>().is_ok()).map(|(_, name)| name);
    let tested = format!("{}::", module_path!().split("::").next().unwrap());
    let mut own = names.skip_while(|name| !name.contains("rust_begin_unwind")).filter(|name| name.trim_start_matches(['<', '&', '_']).starts_with(&tested));
    own.next().map_or(true, |name| name.contains("agon_rule::") || name.contains("agon_driver::"))
}

fn attempt<T>(action: impl FnOnce() -> T) -> Result<T, Answer> {
    let ended = catch_unwind(AssertUnwindSafe(action));
    if let Some(failure) = shared(|shared| shared.failure.clone()) {
        return Err(failure);
    }
    ended.map_err(|reason| {
        if reason.is::<NotApplicable>() {
            return Answer::new("no", String::new());
        }
        let text = reason.downcast_ref::<String>().cloned().or_else(|| reason.downcast_ref::<&str>().map(|text| (*text).to_owned()));
        let message = format!("panic: {}", text.unwrap_or_else(|| "a value that is not a text".to_owned()));
        if shared(|shared| shared.raised_by_rule) {
            return Answer::new("error", "its own code threw ".to_owned() + &message);
        }
        Answer::new("crash", message)
    })
}

struct Driver<R> {
    state: Option<Box<dyn Any>>,
    tmp: std::path::PathBuf,
    home: std::path::PathBuf,
    rule: std::marker::PhantomData<R>,
}

impl<R: Rule> Driver<R> {
    fn handle(&mut self, request: &Json) -> Result<&'static str, Answer> {
        let (raw, tmp) = (request.field("value"), self.tmp.clone());
        let step = || request.field("step").int::<usize>();
        match request.field("do").text().as_str() {
            "reset" => {
                shared(|shared| *shared = Shared::default());
                let _ = fs::remove_dir_all(&tmp);
                fs::create_dir_all(&tmp).map_err(|error| Answer::new("error", error.to_string()))?;
                attempt(|| self.state = None).and_then(|()| attempt(|| self.state = Some(R::setup(&tmp)))).map_err(|answer| answer.as_error(""))?;
                Ok("done")
            }
            "when" => {
                let state = self.state.as_mut().unwrap();
                attempt(|| R::when(step(), raw, &mut **state, &tmp)).map(|holds| if holds { "yes" } else { "no" }).map_err(|answer| answer.as_error(""))
            }
            "run" => {
                let state = self.state.as_mut().unwrap();
                shared(|shared| shared.step = R::STEPS[step()]);
                attempt(|| R::run(step(), raw, &mut **state, &tmp))?;
                attempt(|| R::check(&mut **state, &tmp)).map_err(|answer| if answer.is == "fail" { answer } else { answer.as_error("check: ") })?;
                Ok("done")
            }
            _ => {
                shared(|shared| shared.failure = None);
                let mut state = self.state.take();
                let ended = state.as_mut().map_or(Ok(()), |state| attempt(|| R::teardown(&mut **state, &tmp)));
                let kept = shared(|shared| std::mem::take(&mut shared.kept));
                let dropped = attempt(|| drop((kept, state)));
                let _ = std::env::set_current_dir(&self.home);
                let _ = fs::remove_dir_all(&tmp);
                ended.and(dropped).map(|()| "done").map_err(|answer| answer.as_error(""))
            }
        }
    }
}

pub fn main() {
    let home = std::env::current_dir().unwrap();
    let requests = fs::File::from(std::io::stdin().as_fd().try_clone_to_owned().unwrap());
    let mut answers = fs::File::from(std::io::stdout().as_fd().try_clone_to_owned().unwrap());
    let nothing = fs::OpenOptions::new().read(true).write(true).open("/dev/null").unwrap();
    for stream in 0..2 {
        unsafe { dup2(nothing.as_raw_fd(), stream) };
    }
    std::panic::set_hook(Box::new(|info| {
        let file = info.location().map_or("", |location| location.file());
        let by_rule = file.ends_with("agon_rule.rs") || (Path::new(file).is_absolute() && called_by_rule());
        let _ = SHARED.try_with(|shared| shared.try_borrow_mut().map(|mut shared| shared.raised_by_rule = by_rule));
    }));
    let mut driver = Driver::<Tested> { state: None, tmp: home.join("tmp").join("example"), home, rule: std::marker::PhantomData };
    answers.write_all(Answer::new("ready", String::new()).line().as_bytes()).unwrap();
    for line in std::io::BufReader::new(requests).lines() {
        let Ok(line) = line else { break };
        let request = Parser { text: &line, at: 0 }.value();
        let answer = driver.handle(&request).map_or_else(|answer| answer, |is| Answer::new(is, String::new()));
        answers.write_all(answer.line().as_bytes()).unwrap();
    }
    std::process::exit(0);
}
`;
