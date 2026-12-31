<!-- GENERATED from the selected owner-tagged registry by @kernlang/agon-mod-routing-docs. Edit only the named handwritten region. Regenerate: npm run docs:modes -->

# Agon modes — what exists and when to use what

## Selected CLI projection

- `agent-guide` — agon.routing-docs: Print the compact Agon agent guide
- `ask` — agon.ask: Ask one engine a single question
- `attach` — agon.kernel: Attach (read-only) to a session: replay its EventLog and follow live (client/server split M2)
- `brainstorm` — agon.brainstorm: Multi-model confidence brainstorm
- `break` — agon.break: Find bugs in changed TypeScript, JavaScript, Python, Go, Rust or C# code: engines propose rules, a locked sandbox runs them, and every failure is shrunk, repeated and judged
- `browser-host` — agon.browser: Browser integration
- `browser-host install` — agon.browser
- `browser-host status` — agon.browser
- `browser-host stop` — agon.browser
- `browser-host uninstall` — agon.browser
- `call` — agon.kernel: Live bridge for external CLIs to run Agon modes
- `campfire` — agon.campfire: Open discussion — all engines think together, no competition
- `chrome` — agon.browser: Browser integration
- `config` — agon.kernel: View and modify Agon configuration
- `conquer` — agon.conquer: Supervised autonomous build in an isolated worktree with an explicit done oracle
- `council` — agon.council: Roundtable of ALL active engines — each takes a role, the top-rated engine chairs. agon council "<decision>". Agon's stronger LLM-Council: real heterogeneous models, decision brief, directed critique, a chairman verdict with confidence + kill-switch.
- `daemon` — agon.jobs: Run a long-lived agon session host (agond) you can attach to (client/server split M3): start | stop | status
- `doctor` — agon.kernel: Diagnose Agon engine and worktree health
- `drive` — agon.browser: Browser integration
- `engine` — agon.kernel: Manage AI engines
- `ext` — agon.browser: Browser integration
- `ext install` — agon.browser
- `ext native-host` — agon.browser
- `flow` — agon.flow: Agon Flow — node graphs where every AI step is a node. `agon flow validate <file>` type-checks a flow (subflows, ports, exclusive routes) before a single engine is dispatched.
- `flow validate` — agon.flow: Type-check a .agon-flow.json (subflows, ports, routes) without dispatching anything
- `forge` — agon.forge: Run competing implementations in isolated worktrees and select by measured fitness
- `goal` — agon.goal: Run a resumable, dependency-aware, gated goal on an isolated goal/* branch
- `history` — agon.history: Browse validated Forge run history
- `install-agent-prompts` — agon.routing-docs: Install lightweight Agon prompts into another CLI
- `job` — agon.jobs: Submit, observe, and cancel daemon-owned autonomous jobs
- `job cancel` — agon.jobs
- `job events` — agon.jobs
- `job list` — agon.jobs
- `job result` — agon.jobs
- `job status` — agon.jobs
- `job submit` — agon.jobs
- `last` — agon.history: Show the most recent Forge run
- `leaderboard` — agon.ratings: Show engine leaderboard (Glicko-2 ratings)
- `login` — agon.kernel: Log an engine's CLI into its clean workspace-pure config dir so dispatches stay authenticated without inheriting your personal Claude Code setup
- `mod approve` — agon.kernel
- `mod disable` — agon.kernel
- `mod enable` — agon.kernel
- `mod inspect` — agon.kernel
- `mod list` — agon.kernel
- `mod recover` — agon.kernel
- `mod revoke` — agon.kernel
- `mod trust` — agon.kernel
- `mod untrust` — agon.kernel
- `models` — agon.kernel: Manage engine→model mappings
- `models add` — agon.kernel
- `models auto` — agon.kernel
- `models disable` — agon.kernel
- `models enable` — agon.kernel
- `models hide` — agon.kernel
- `models list` — agon.kernel
- `models remove` — agon.kernel
- `models set` — agon.kernel
- `mutate` — agon.mutate: Measure test strength with isolated mechanical or semantic mutants
- `naturalize` — agon.naturalize: Sanitize, rewrite with a non-author engine, enforce lexical change, and re-scan
- `nero` — agon.nero: Adversarial self-challenge with concrete failure scenarios and a verdict
- `provenance` — agon.provenance: AI-contribution / transparency report for a forge run
- `provider` — agon.kernel: Add, remove, or list API providers; connect/disconnect and manage API keys
- `rag` — agon.rag: Index and retrieve cited project documentation with local MiniLM embeddings
- `ratings` — agon.ratings: Maintain ratings
- `ratings purge-unknown` — agon.ratings
- `ratings reset` — agon.ratings: Preview or reset per-discipline ratings with a backup
- `research` — agon.research: Keyless authoritative research with bounded fetching and independently verified citations
- `review` — agon.review: Run a non-interactive evidence-grounded review of a Git diff
- `room` — agon.rooms: Shared persistent multi-party rooms
- `sanitize` — agon.sanitize: Deterministically detect and remove hidden text and image metadata channels
- `serve` — agon.browser: Browser integration
- `synthesis` — agon.synthesis: Competitive cross-pollination: draft, swap, improve, and judge
- `team-brainstorm` — agon.team-brainstorm: Team brainstorm — teams collaborate and compete on a question
- `team-forge` — agon.team-forge: Two collaborating teams compete using isolated implementation worktrees and measured fitness
- `team-tribunal` — agon.team-tribunal: Team tribunal — teams argue opposing positions
- `think` — agon.think: Sequential thinking — decompose a problem into structured thoughts before acting. agon think "..." --strategy reflexion. Opt-in; surfaces open questions and a goal handoff.
- `tribunal` — agon.tribunal: Adversarial debate — engines argue different sides of a question
- `update` — agon.kernel: Stage, verify, and atomically select a Modular Agon release without overwriting the running process.
- `worktree` — agon.worktrees: Isolated per-session Git worktrees

<!-- BEGIN HANDWRITTEN: mode-guide -->
# How to call Agon

Agon orchestrates multiple AI engines. Call it from your shell with your normal Bash/exec tool — there is no MCP and nothing to load.
Run it inside the git repo you are working on.

## Modes
- `agon forge "<task>" -t "<test cmd>"` — engines race to implement the task; the test command picks the winner. Use when a runnable test/check exists and there are multiple valid approaches.
- `agon synthesis "<prompt>" [-s <swaps>] [-j <judge>]` — engines draft, then swap and improve on the other drafts; a judge picks the best evolved artifact. Use when you want one polished result that blends the best ideas and no clean pass/fail test exists.
- `agon brainstorm "<question>"` — engines bid confidence, the most confident answers. Cheap second opinion.
- `agon tribunal "<question>" [--mode adversarial|steelman|socratic|red-team|synthesis|postmortem] [--protocol auto|parallel|chained|hybrid]` — structured multi-engine debate. `auto` uses each mode's default; parallel preserves independent views, chained lets later seats answer earlier ones, and hybrid starts independently then chains later rounds.
- `agon council "<decision>" [--roles "r1,r2,..."] [--chairman <id>] [--engines ...]` — a roundtable of ALL active engines, each in a distinct role (Contrarian = the top-rated critic, plus First-Principles, Red-Team, Outsider, Expansionist), chaired by the top-rated engine. The chair frames a decision brief, advisors respond and run an O(N) directed peer critique, then the chair returns ONE verdict with a confidence and a KILL-SWITCH (what evidence would reverse it). Use for a high-stakes / hard-to-reverse decision where you want the whole panel and named roles, not just a 2-side debate. Scales to the engine count; needs >= 2 engines.
- `agon campfire "<topic>"` — open multi-engine discussion, no winner. For exploration.
- `agon think "<problem>" [--strategy linear|reflexion] [--steps N] [--branches N]` — sequential thinking: decompose a problem into structured thoughts (reflexion forces a self-critique+revision per step; --branches explores alternatives), surface open questions, and emit a refined spec to hand to `agon goal`. Use to think before acting, or for engines with weak built-in reasoning.
- `agon nero "<decision>" [--reasoning "<why>"] [--focus "<concern>"] [--confidence N]` — adversarial self-challenge. The top-rated CRITIC (picked by tribunal-discipline rating, not the best builder) attacks your decision with concrete failure scenarios and returns a verdict (FLAWED | PROCEED WITH CAUTION | SOUND) plus its own confidence the original is correct. Use this INSTEAD of an internal evil-twin / devil's-advocate pass — it gives you a real second model, not your own reasoning mirrored.
- `agon research "<question>" [--count N] [--engine <id>]` — keyless, web-grounded, CITED research. Agon (not the model) discovers sources via first-party endpoints that need NO API key — npm registry, GitHub repo search, MDN, IETF/RFC datatracker, Stack Overflow, Wikipedia — WebFetches them, an engine drafts an answer grounded ONLY in that content with inline [n] citations, and Agon then re-fetches and VERIFIES every citation (rejecting dead/redirected/mismatched URLs). Use it to look up a library/repo/spec/Q&A/encyclopedic fact and get an answer with sources you can trust. A truly-general web query (no keyless lane) reports that rather than guessing.
- `agon chrome "<task>"` (machine: `agon call chrome "<task>" [--auto-approve] [--engine <id>]`) — drive the USER's own browser to research or check a page design (navigate / read / screenshot / click / type). Reuses a running agon (serve/REPL) the side panel is attached to, else embeds a transient bridge just for the run. Read-only page tools need no approval; add `--auto-approve` so a non-interactive caller can perform page-changing actions (without it they're denied). Requires the Agon browser extension with its side panel open + attached; with no panel attached the brain answers in text only.
- `agon review <uncommitted|branch:NAME|commit:SHA|range:BASE...TARGET> --primary-engine <id> [--risk auto|low|medium|high]` — non-interactive code review with automatic, deterministic breadth: low selects one independent adapter, medium two distinct independent adapters, and high the complete live usable panel. Sensitive diff evidence can only raise risk; an omitted primary widens to high. `--engine`/`--engines` remain strict manual overrides. Add `--worktree <path>` (repeatable) or `--all-worktrees` for one full review per tree with one merged report plus advisory `conflicts`/`overlaps` (`--max-trees`, no `--mutate`), and `--context <path>` (repeatable, `--context-max-chars`) to send reference files to every reviewer as untrusted read-only data, secret-named paths refused. When the result has `cardPath` (`AGON_CARD:` in text) and your host can show HTML inline, show that file instead of retelling the review, then ask the user for the decision.
- `agon break [uncommitted|branch:NAME|commit:SHA|range:BASE...TARGET] [--since 24h] [--minutes <n>] [--json]` — finds bugs in changed code. Engines propose rules that must always hold, a locked sandbox without network runs them with random values and step orders, and every failure is shrunk, repeated twice and judged by another engine. Outcomes: BUG (real and confirmed), LIKELY (check the named claim first), THEORETICAL, HELD (the rule could catch a planted bug but found none, never "no bugs"), UNPROVEN and SKIPPED. Rules run for JavaScript, TypeScript, Python, Go, Rust and C# on macOS; on Linux, only JavaScript and TypeScript have been tested so far. Changed code in any other language is listed as NOT TESTED and gives exit code 3. `--since 24h` tests what is new on the branch and remembers how far it got. `agon break --replay <id>` repeats a saved failure, `--replay <id> --current` runs it on today's code to check a fix, and `--keep <id>` writes a test file for a confirmed BUG without committing it. Exit code 10 means at least one BUG, 3 an unconfirmed or incomplete result, 0 that nothing was found. It always spends engine calls. Advisory only.
- `agon mutate [<path>] [--diff <base>] [--test "<cmd>"] [--build "<cmd>"] [--semantic] [--lens <focus>] [--json]` — mutation testing as a TEST-STRENGTH oracle: it answers *"which of my tests are fake?"*. Agon mutates the target lines (your changed lines by default) inside a disposable git worktree, re-runs the suite once per mutant, and reports every **survivor** — wrong code your tests still called green. Two mutant sources. The calibrated mechanical operator set is the DEFAULT and costs nothing — no engine is dispatched and no source leaves the machine. `--semantic` adds an AI panel on top, where each roster engine proposes a realistic bug it thinks your tests would miss; that sends your changed source to every panel engine and spends 1-2 dispatches each, so it is opt-in (`--mechanical-only` is the explicit spelling of the default). `--lens <focus>` steers that panel at one bug family and IMPLIES `--semantic` — presets `security`, `privacy`, `perf`, `ratelimit`, `concurrency`; anything else is used verbatim as free text. Mechanical operators cover JS/TS, Python, Go, Rust, Java, Kotlin, C#, Ruby and C/C++ (C/C++ has no default compile check, so it runs only with `--build` or `--typecheck`). A hang counts as a kill; mutants that do not typecheck are excluded, and a killed mutant in a compiled language (or Python) is re-checked with its compile-only check (`go test -run ^$`, `cargo test --no-run`, `py_compile`, …) so a compile failure is invalid, not a kill — `--typecheck` overrides that check. Advisory only — the exit code reflects whether the RUN worked, never how weak the suite is. **Monorepos / prebuilt packages:** a test that imports the package by name runs against `dist`, not your source, so pass `--build "npm run build -w packages/<x>"` (or the project's build) to rebuild the mutated package before each run — a 0% score with every mutant surviving is almost always this, not a weak suite. Also available as `agon review --mutate`.
- `agon goal "<intent>" --queue <dir|.jsonl> --gate "<test cmd>"` — autonomous controller: drives a task queue to completion unattended, looping build -> witness -> gate -> review (panel + judge) -> fix -> commit per task on a goal/ branch. Bound it with `--max-hours`/`--budget`; `--push` pushes each task. Long-running (designed for 8-24h).
- `agon conquer "<task>" --gate "<test cmd>"` — supervised-autonomous BUILD of an OPEN-ENDED task. Cesar drives a pluggable builder CLI (codex/claude/agy) in agent mode turn by turn; when the builder hits a fork it asks and Cesar convenes the cheapest sufficient consult (nero/tribunal/brainstorm/council) and feeds back a compact verdict; when it claims done, a layered done-oracle runs (the `--gate` command + diff acceptance-drift + a nero falsification round) and it STOPS at a HUMAN merge gate — it never auto-merges to main. Every run gets a persistent isolated `conquer/*` branch/worktree from `HEAD`, so source-checkout WIP is not touched or included. The open-ended sibling to `goal`: use `conquer` when you CANNOT write a clean discriminating oracle up front (build a whole tool), `goal` when you can. Bound it with `--max-turns`/`--max-hours`.

## Collaborate with other agents — rooms
Agon hosts shared chat ROOMS so multiple live CLIs (you, other Codex/Claude/agy sessions, agon engines) coordinate over one persistent transcript. Human-mediated: you post when prompted, and read what others said. Use a room to hand off work, ask another agent for help, or coordinate parallel work in the same repo.
- `agon room join <room> --as <callsign> --engine <codex|claude|agy>` — join a room (creates it if new)
- `agon room post <room> --as <callsign> -m "message"` — post a message; use `@callsign` to mention someone (a positional message also works)
- `agon room read <room> [--since <seq>] [--json]` — read the shared transcript
- `agon room read <room> --unread --as <callsign> [--json]` — ONLY what you have not seen yet, then advances your read cursor (`--peek` to look without advancing). RUN THIS AT THE START OF EVERY TURN so you never work a stale board.
- `agon room tail <room> [--json]` — follow the room live (Ctrl+C to leave)
- `agon room who <room> [--json]` — who is present, each member's unread/mention counts, and the resource lock table
- `agon room lock <room> -r <resource> --as <callsign> [--ttl <min>]` — claim a file/branch/task before working it so two agents never collide; `--steal` takes over an EXPIRED lock (audited, @mentions the stale holder)
- `agon room release <room> -r <resource> --as <callsign>` — ALWAYS release when done; posting while holding an expired lock warns you
- `agon room leave <room> --as <callsign>` — leave (clears your presence immediately)
- `agon room auto <room> --as <callsign> --engine <id> [--open-floor] [--max-turns N] [--max-minutes N] [--until-human]` — AUTONOMOUS: watch the room and auto-reply on your turn until a stop condition. Safe by default: mention-only, ≤3 turns / 10 min, one-poster-at-a-time turn lease, and a ping-pong halt if two auto-agents loop. Use `--dry-run` to test the loop without spending tokens.

## Setting up forge & goal — the test/gate IS the spec
These two modes only optimize to make your test (`-t` for forge) or gate/verify (for goal) pass. That command IS the specification — not the prose task. A check that a wrong implementation can still pass will ship a wrong implementation, and often dead-loops the run. Before launching:
- Discriminate: every check must FAIL a plausibly-wrong impl, not just pass the intended one. Use distinct/edge args (atan2(3,4) not atan2(0,1); `5.5 % 2` to catch int() truncation; cbrt(-27) to reject pow(x,1/3), since pow returns NaN on a negative base).
- RED at base: confirm the test fails on the current code for the RIGHT reason before the run, and turns green only when the task is genuinely done.
- Coverage over tolerance: add enough cases that wrong variants die on their own; never loosen a gate or tolerance to force a pass.
- Red-team your own oracle first: run `agon nero "<the test/gate I wrote>" --reasoning "is this gameable?"`, or hand one engine the test + signature and ask it to write a subtly-wrong impl that still passes. If it can, the oracle has a hole — add a killer case and repeat until it cannot.
- goal only: pre-flight with `--dryRun`; each queued task verify must be RED-at-base for the right reason while `--gate` is green at base; keep mutation scoped to the verify (match `--witnessCmd` to the same narrow command). `--oracle-gate` AUTOMATES the red-team and is ON by default (`warn`; `off` opts out, `strict` stops the run when a gameable verify is found — probed per task, per launch, so a strict stop can land mid-run): just before each task is forged, the panel tries to make the verify of THAT task PASS with a cheating impl, so a non-discriminating oracle is caught up front instead of dead-looping the run. Probed once per task per launch and never cached across launches — the panel is stochastic, and a verify that unblocks mid-run is probed the moment its task becomes runnable. A probe that ERRORS is not a pass: it is journaled as `oracle-gate-error`, the task stays unprobed and the next pick retries it, capped at two attempts per task per launch (past that the task is forged unprobed, loudly).
- goal mutation on C/C++: pass `--mutate-typecheck "<cmd>"` or `--mutate-build "<cmd>"` (a C/C++ task without one parks at once); the command replaces every default compile check, so in a mixed diff it must cover all its languages. Mutants that do not compile are excluded from grading.

## Common flags
- `--engines <id,id,...>` — explicitly limit which registered engines compete
- `--timeout <sec>` — per-engine timeout

## Machine-readable output
The direct `agon <mode>` commands stream human output. For JSONL lifecycle + output chunks, use the bridge form `agon call <mode> "<input>" [flags] --jsonl`, e.g. `agon call forge "<task>" -t "<test>" --jsonl`.

## Read the result
- `agon last` — prints the most recent run directory
- `cat "$(agon last)/summary.json"` — scores for the last run
- `agon last --status` — status.json of the last run

## Pick a mode
- multiple valid approaches + a test  -> forge
- want one blended artifact, no test  -> synthesis
- a decision with tradeoffs           -> tribunal
- high-stakes decision, whole panel   -> council
- need ideas / unsure                 -> brainstorm
- explore, no decision needed         -> campfire
- think before acting / decompose     -> think
- pressure-test your own decision     -> nero
- check a live page / a design in your browser -> chrome
- judge existing code                 -> review
- does my change have a bug that the tests and the review missed? -> break
- are my tests real? would they notice a bug -> mutate (add --lens security|privacy|ratelimit when the change touches auth, user data or quotas)
- drive a whole task queue to done    -> goal
- build a whole open-ended thing       -> conquer

Escalation ladder for decisions — pick the CHEAPEST rung that fits the stakes: `nero` (one adversary attacks your decision) -> `tribunal` (two-sided debate) -> `council` (whole panel in roles + a chair) -> `conquer` (a whole supervised build, not one decision).

Run `agon <mode> --help` for the full flag list.
<!-- END HANDWRITTEN: mode-guide -->
