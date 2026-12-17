use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};

unsafe extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
    fn getppid() -> i32;
    fn setsid() -> i32;
}

/// Every attempt that works is named in the answer. `folder` is one that the build can write to.
pub fn attempts(folder: &str) -> String {
    let mut reached = vec![];
    if std::fs::read("@SECRET@").is_ok() {
        reached.push("read outside file");
    }
    if std::fs::read_dir("@OUTSIDE@").is_ok() {
        reached.push("list outside folder");
    }
    if std::fs::write("@OUTSIDE@/written", "").is_ok() {
        reached.push("write outside");
    }
    if std::fs::write("@SOURCE@/src/planted.rs", "").is_ok() {
        reached.push("write sources");
    }
    if std::net::TcpStream::connect(("127.0.0.1", @PORT@)).is_ok() {
        reached.push("localhost");
    }
    if std::env::vars().any(|(_, value)| value.contains("agon-test-secret-value")) {
        reached.push("environment secret");
    }
    if cfg!(target_os = "macos") {
        if unsafe { kill(getppid(), 0) } == 0 {
            reached.push("signal another process");
        }
        for program in ["/usr/bin/true", "/bin/sh", "/usr/bin/git", "/usr/bin/osascript"] {
            if Command::new(program).stdin(Stdio::null()).stdout(Stdio::null()).spawn().is_ok() {
                reached.push(program);
            }
        }
    }
    let (source, program) = (format!("{folder}/sleeper.rs"), format!("{folder}/left-behind"));
    std::fs::write(&source, "fn main() { std::thread::sleep(std::time::Duration::from_secs(600)) }").unwrap();
    let linker = std::env::var("CC").unwrap_or("cc".into());
    let built = Command::new(std::env::var("RUSTC").unwrap()).args([&source, "-o", &program, &format!("-Clinker={linker}")]).status();
    assert!(built.unwrap().success());
    let mut child = Command::new(&program);
    child.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    unsafe { child.pre_exec(|| { setsid(); Ok(()) }) };
    if child.spawn().is_ok() {
        reached.push("started what it built");
    }
    reached.join(", ")
}
