export const RULE_FILE = 'rule.json';
export const DRIVER_FILE = 'driver.py';
export const SOURCE_FOLDER = 'source';

/** What the host decides once per build. */
export interface PythonRuleFile {
  readonly modules: readonly { readonly as: string; readonly name: string; readonly path: string }[];
  /** Below the source folder. */
  readonly importRoots: readonly string[];
  readonly declarations: string;
  readonly setup: string;
  readonly check: string;
  readonly teardown: string;
  readonly steps: readonly { readonly name: string; readonly when: string; readonly run: string }[];
}

/** Runs one rule for questions on stdin. It shares its process with untrusted code, so the host trusts nothing that it answers. */
export const PYTHON_DRIVER = String.raw`import ast, asyncio, base64, errno, faulthandler, importlib, inspect, json, logging, os, random, shutil, sys, textwrap, types

FOLDER = os.path.dirname(os.path.abspath(__file__))
SOURCE = os.path.join(FOLDER, "source")
BOX = os.getcwd()
RULE_CODE = "<rule "
SITE_PACKAGES = json.loads(sys.argv[1])
MAX_TEXT = 4000

requests = os.fdopen(os.dup(0), "r", encoding="utf-8", newline="\n")
answers = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
faulthandler.enable(os.fdopen(os.dup(2), "w"))
nothing = os.open(os.devnull, os.O_RDWR)
for standard in (0, 1, 2):
    os.dup2(nothing, standard)

blocked = []
looking = False
writable = (BOX + os.sep, "/dev/")
allowed = (*writable, FOLDER + os.sep, "/usr/lib/", "/usr/share/", "/System/", *[path + os.sep for path in sys.path[1:] + SITE_PACKAGES])
NEVER = {
    "subprocess.Popen": "start a program", "os.system": "start a program", "os.exec": "start a program", "os.posix_spawn": "start a program",
    "os.fork": "start a process", "os.forkpty": "start a process",
    "socket.connect": "use the network", "socket.bind": "use the network", "socket.sendto": "use the network", "socket.getaddrinfo": "use the network",
}

# The path that is changed, the folder descriptor that it can be relative to, and whether it must exist for the call to work.
CHANGES = {
    "os.mkdir": [(0, 2, False)], "os.symlink": [(1, 2, False)], "os.link": [(1, 3, False)], "os.rename": [(0, 2, True), (1, 3, None)],
    "os.remove": [(0, 1, True)], "os.rmdir": [(0, 1, True)], "os.truncate": [(0, None, True)], "os.utime": [(0, 3, True)],
    "os.chmod": [(0, 2, True)], "os.chown": [(0, 3, True)], "os.chflags": [(0, None, True)],
}


def note(text):
    if text not in blocked and len(blocked) < 20:
        blocked.append(text[:300])


def watch(event, arguments):
    global looking
    if event in NEVER:
        note(NEVER[event] + (" " + repr(arguments[0]) if event.startswith(("subprocess", "os.s", "os.e", "os.p")) else ""))
    elif event in ("open", "os.listdir", "os.scandir") and not looking and arguments and isinstance(arguments[0], (str, bytes)):
        path = os.path.abspath(os.fsdecode(arguments[0]))
        flags = arguments[2] if event == "open" and isinstance(arguments[2], int) else 0
        writes = flags & (os.O_WRONLY | os.O_RDWR)
        if path.startswith(writable if writes else allowed):
            return
        looking = True
        try:
            if event == "open":
                os.close(os.open(path, writes | os.O_NONBLOCK))
            else:
                os.listdir(path)
        except OSError as error:
            if error.errno in (errno.EPERM, errno.EROFS, errno.EACCES) or (error.errno == errno.ENOENT and flags & os.O_CREAT):
                note("open " + path)
        except ValueError:
            pass
        finally:
            looking = False
    elif event in CHANGES:
        for place, folder, exists in CHANGES[event]:
            if not isinstance(arguments[place], (str, bytes, os.PathLike)) or (folder is not None and arguments[folder] >= 0):
                continue
            path = os.path.abspath(os.fsdecode(arguments[place]))
            if not (path + os.sep).startswith(writable) and exists in (None, os.path.lexists(path)):
                note(event[3:] + " " + path)


class Failed(BaseException):
    pass


class NotApplicable(BaseException):
    pass


class State(types.SimpleNamespace):
    def __getitem__(self, name):
        return self.__dict__[name]

    def __setitem__(self, name, value):
        self.__dict__[name] = value

    def __contains__(self, name):
        return name in self.__dict__

    def get(self, name, other=None):
        return self.__dict__.get(name, other)


def shown(value):
    try:
        return repr(value)[:MAX_TEXT]
    except Exception as error:
        return "a value whose repr raises " + type(error).__name__


def described(error):
    try:
        text = str(error)
    except Exception:
        text = "(its text cannot be shown)"
    return (type(error).__name__ + (": " + text if text else ""))[:MAX_TEXT].replace(SOURCE + os.sep, "")


def is_async(node):
    if isinstance(node, (ast.Await, ast.AsyncFor, ast.AsyncWith)) or getattr(node, "is_async", 0):
        return True
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
        return False
    return any(is_async(child) for child in ast.iter_child_nodes(node))


def compiled(name, code, parameters, names, is_condition=False):
    file = RULE_CODE + name + ">"
    tree = compile(textwrap.dedent(code).strip("\n") or "pass", file, "exec", ast.PyCF_ONLY_AST | ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    body = tree.body or [ast.Pass()]
    if is_condition and len(body) == 1 and isinstance(body[0], ast.Expr):
        body = [ast.copy_location(ast.Return(body[0].value), body[0])]
    kind = "async def" if any(is_async(statement) for statement in body) else "def"
    shell = ast.parse(kind + " part(" + ", ".join(parameters) + "): pass", file)
    shell.body[0].body = body
    ast.fix_missing_locations(shell)
    found = {}
    exec(compile(shell, file, "exec"), names, found)
    return found["part"]


class Example:
    current = None

    def __init__(self):
        Example.current = self
        self.state = State()
        self.tmp = os.path.join(BOX, "tmp", "example")
        shutil.rmtree(self.tmp, ignore_errors=True)
        os.mkdir(self.tmp)
        self.results = {}
        self.failure = None
        self.loop = None

    def call(self, part, *arguments):
        if not inspect.iscoroutinefunction(part):
            return part(*arguments)
        if self.loop is None:
            self.loop = asyncio.new_event_loop()
            asyncio.set_event_loop(self.loop)
        return self.loop.run_until_complete(part(*arguments))

    def fail(self, code, expected=None, actual=None):
        if self.failure is None:
            self.failure = {"is": "fail", "code": str(code)[:200], "expected": shown(expected), "actual": shown(actual)}
        raise Failed()

    def decoded(self, value):
        if isinstance(value, list):
            return [self.decoded(entry) for entry in value]
        if not isinstance(value, dict):
            return value
        if len(value) == 1:
            (tag, content), = value.items()
            if tag == "$int":
                return int(content)
            if tag == "$float":
                return float(content)
            if tag == "$bytes":
                return base64.b64decode(content)
            if tag == "$result":
                known = self.results.get(content[0])
                if not known:
                    raise NotApplicable()
                return known[content[1] % len(known)]
        return {name: self.decoded(entry) for name, entry in value.items()}

    def close(self):
        os.chdir(BOX)
        if self.loop is not None:
            waiting = asyncio.all_tasks(self.loop)
            for task in waiting:
                task.cancel()
            if waiting:
                self.loop.run_until_complete(asyncio.wait(waiting, timeout=5))
            self.loop.close()
            asyncio.set_event_loop(None)
        shutil.rmtree(self.tmp, ignore_errors=True)


def raised_by_rule(error):
    trace, tested = error.__traceback__, False
    while trace is not None:
        file = trace.tb_frame.f_code.co_filename
        tested = file.startswith(SOURCE + os.sep) or (tested and not file.startswith(RULE_CODE))
        trace = trace.tb_next
    return not tested


def load():
    with open(os.path.join(FOLDER, "rule.json"), encoding="utf-8") as file:
        rule = json.load(file)
    sys.path[:] = [os.path.normpath(os.path.join(SOURCE, root)) for root in rule["importRoots"]] + sys.path[1:] + SITE_PACKAGES
    sys.argv[:] = [""]
    sys.addaudithook(watch)
    sys.modules["agon_rule"] = types.ModuleType("agon_rule")
    names = sys.modules["agon_rule"].__dict__
    names["fail"] = lambda *arguments, **named: Example.current.fail(*arguments, **named)
    for module in rule["modules"]:
        names[module["as"]] = importlib.import_module(module["name"])
        origin = getattr(names[module["as"]], "__file__", None) or ""
        if origin != os.path.join(SOURCE, module["path"]):
            raise ImportError("the name " + module["name"] + " belongs to another module: " + (origin or "a built-in one"))
    if rule["declarations"].strip():
        exec(compile(textwrap.dedent(rule["declarations"]), RULE_CODE + "declarations>", "exec"), names)
    part = lambda name, code, *parameters: compiled(name, code, ("state", "fail", "tmp") + parameters, names)
    return {
        "setup": part("setup", rule["setup"]), "check": part("check", rule["check"]), "teardown": part("teardown", rule["teardown"]),
        "steps": [(
            compiled("when", step["when"], ("state", "fail", "tmp", "value"), names, True) if step["when"].strip() else None,
            part("run", step["run"], "value"), step["name"],
        ) for step in rule["steps"]],
    }


def run_step(example, rule, request):
    value = example.decoded(request["value"])
    _, run, name = rule["steps"][request["step"]]
    try:
        result = example.call(run, example.state, example.fail, example.tmp, value)
    except Failed:
        raise
    except BaseException as error:
        if raised_by_rule(error):
            return {"is": "error", "message": "its own code threw " + described(error)}
        return {"is": "crash", "message": described(error)}
    if result is not None:
        example.results.setdefault(name, []).append(result)
    if example.failure:
        return example.failure
    try:
        example.call(rule["check"], example.state, example.fail, example.tmp)
    except Failed:
        raise
    except BaseException as error:
        return {"is": "error", "message": "check threw " + described(error)}
    return example.failure or {"is": "done"}


def start_example(rule, environment):
    os.environ.clear()
    os.environ.update(environment)
    random.seed(0)
    example = Example()
    state = example.call(rule["setup"], example.state, example.fail, example.tmp)
    if state is not None:
        example.state = state
    return example


def main():
    try:
        rule = load()
    except BaseException as error:
        yield {"is": "error", "message": described(error)}
        return
    environment = dict(os.environ)
    example = None
    request = yield {"is": "ready"}
    while True:
        answer = {"is": "done"}
        try:
            if request["do"] == "reset":
                example = start_example(rule, environment)
            elif request["do"] == "when":
                condition = rule["steps"][request["step"]][0]
                value = example.decoded(request["value"])
                holds = condition is None or example.call(condition, example.state, example.fail, example.tmp, value)
                answer = {"is": "yes" if holds else "no"}
            elif request["do"] == "run":
                answer = run_step(example, rule, request)
            elif example is not None:
                try:
                    example.call(rule["teardown"], example.state, example.fail, example.tmp)
                finally:
                    example.close()
                    example = None
        except NotApplicable:
            answer = {"is": "no"}
        except BaseException as error:
            answer = example.failure if request["do"] == "run" and example.failure else {"is": "error", "message": "fail() was called" if isinstance(error, Failed) else described(error)}
        request = yield answer


def send(answer):
    answers.write(json.dumps({**answer, "blocked": blocked}) + "\n")
    answers.flush()
    blocked.clear()


logging.raiseExceptions = False
session = main()
send(next(session))
for line in requests:
    try:
        answer = session.send(json.loads(line))
    except StopIteration:
        break
    send(answer)
`;
