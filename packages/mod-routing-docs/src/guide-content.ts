/**
 * Compact how-to-call-agon overview for any external engine (Codex, Antigravity, Claude, OpenCode).
 */
export function agentGuideMarkdown(): string {
  return [
    '# How to call Agon',
    '',
    'Agon orchestrates multiple AI engines. Call it from your shell with your normal Bash/exec tool — there is no MCP and nothing to load.',
    'Run it inside the git repo you are working on.',
    '',
    '## Modes',
    '- `agon forge "<task>" -t "<test cmd>"` — engines race to implement the task; the test command picks the winner. Use when a runnable test/check exists and there are multiple valid approaches.',
    '- `agon synthesis "<prompt>" [-s <swaps>] [-j <judge>]` — engines draft, then swap and improve on the other drafts; a judge picks the best evolved artifact. Use when you want one polished result that blends the best ideas and no clean pass/fail test exists.',
    '- `agon brainstorm "<question>"` — engines bid confidence, the most confident answers. Cheap second opinion.',
    '- `agon tribunal "<question>" [--mode adversarial|steelman|socratic|red-team|synthesis|postmortem] [--protocol auto|parallel|chained|hybrid]` — structured multi-engine debate. `auto` uses each mode\'s default; parallel preserves independent views, chained lets later seats answer earlier ones, and hybrid starts independently then chains later rounds.',
    '- `agon council "<decision>" [--roles "r1,r2,..."] [--chairman <id>] [--engines ...]` — a roundtable of ALL active engines, each in a distinct role (Contrarian = the top-rated critic, plus First-Principles, Red-Team, Outsider, Expansionist), chaired by the top-rated engine. The chair frames a decision brief, advisors respond and run an O(N) directed peer critique, then the chair returns ONE verdict with a confidence and a KILL-SWITCH (what evidence would reverse it). Use for a high-stakes / hard-to-reverse decision where you want the whole panel and named roles, not just a 2-side debate. Scales to the engine count; needs >= 2 engines.',
    '- `agon campfire "<topic>"` — open multi-engine discussion, no winner. For exploration.',
    '- `agon think "<problem>" [--strategy linear|reflexion] [--steps N] [--branches N]` — sequential thinking: decompose a problem into structured thoughts (reflexion forces a self-critique+revision per step; --branches explores alternatives), surface open questions, and emit a refined spec to hand to `agon goal`. Use to think before acting, or for engines with weak built-in reasoning.',
    '- `agon nero "<decision>" [--reasoning "<why>"] [--focus "<concern>"] [--confidence N]` — adversarial self-challenge. The top-rated CRITIC (picked by tribunal-discipline rating, not the best builder) attacks your decision with concrete failure scenarios and returns a verdict (FLAWED | PROCEED WITH CAUTION | SOUND) plus its own confidence the original is correct. Use this INSTEAD of an internal evil-twin / devil\'s-advocate pass — it gives you a real second model, not your own reasoning mirrored.',
    '- `agon research "<question>" [--count N] [--engine <id>]` — keyless, web-grounded, CITED research. Agon (not the model) discovers sources via first-party endpoints that need NO API key — npm registry, GitHub repo search, MDN, IETF/RFC datatracker, Stack Overflow, Wikipedia — WebFetches them, an engine drafts an answer grounded ONLY in that content with inline [n] citations, and Agon then re-fetches and VERIFIES every citation (rejecting dead/redirected/mismatched URLs). Use it to look up a library/repo/spec/Q&A/encyclopedic fact and get an answer with sources you can trust. A truly-general web query (no keyless lane) reports that rather than guessing.',
    '- `agon chrome "<task>"` (machine: `agon call chrome "<task>" [--auto-approve] [--engine <id>]`) — drive the USER\'s own browser to research or check a page design (navigate / read / screenshot / click / type). Reuses a running agon (serve/REPL) the side panel is attached to, else embeds a transient bridge just for the run. Read-only page tools need no approval; add `--auto-approve` so a non-interactive caller can perform page-changing actions (without it they\'re denied). Requires the Agon browser extension with its side panel open + attached; with no panel attached the brain answers in text only.',
    '- `agon review <uncommitted|branch:NAME|commit:SHA|range:BASE...TARGET> --primary-engine <id> [--risk auto|low|medium|high]` — non-interactive code review with automatic, deterministic breadth: low selects one independent adapter, medium two distinct independent adapters, and high the complete live usable panel. Sensitive diff evidence can only raise risk; an omitted primary widens to high. `--engine`/`--engines` remain strict manual overrides. Add `--worktree <path>` (repeatable) or `--all-worktrees` for one full review per tree with one merged report plus advisory `conflicts`/`overlaps` (`--max-trees`, no `--mutate`), and `--context <path>` (repeatable, `--context-max-chars`) to send reference files to every reviewer as untrusted read-only data, secret-named paths refused. When the result has `cardPath` (`AGON_CARD:` in text) and your host can show HTML inline, show that file instead of retelling the review, then ask the user for the decision.',
    '- `agon break [uncommitted|branch:NAME|commit:SHA|range:BASE...TARGET] [--since 24h] [--minutes <n>] [--json]` — finds bugs in changed code. Engines propose rules that must always hold, a locked sandbox without network runs them with random values and step orders, and every failure is shrunk, repeated twice and judged by another engine. Outcomes: BUG (real and confirmed), LIKELY (check the named claim first), THEORETICAL, HELD (the rule could catch a planted bug but found none, never "no bugs"), UNPROVEN and SKIPPED. Rules run for JavaScript, TypeScript, Python, Go, Rust and C# on macOS; on Linux, only JavaScript and TypeScript have been tested so far. Changed code in any other language is listed as NOT TESTED and gives exit code 3. `--since 24h` tests what is new on the branch and remembers how far it got. `agon break --replay <id>` repeats a saved failure, `--replay <id> --current` runs it on today\'s code to check a fix, and `--keep <id>` writes a test file for a confirmed BUG without committing it. Exit code 10 means at least one BUG, 3 an unconfirmed or incomplete result, 0 that nothing was found. It always spends engine calls. Advisory only.',
    '- `agon mutate [<path>] [--diff <base>] [--test "<cmd>"] [--build "<cmd>"] [--semantic] [--lens <focus>] [--json]` — mutation testing as a TEST-STRENGTH oracle: it answers *"which of my tests are fake?"*. Agon mutates the target lines (your changed lines by default) inside a disposable git worktree, re-runs the suite once per mutant, and reports every **survivor** — wrong code your tests still called green. Two mutant sources. The calibrated mechanical operator set is the DEFAULT and costs nothing — no engine is dispatched and no source leaves the machine. `--semantic` adds an AI panel on top, where each roster engine proposes a realistic bug it thinks your tests would miss; that sends your changed source to every panel engine and spends 1-2 dispatches each, so it is opt-in (`--mechanical-only` is the explicit spelling of the default). `--lens <focus>` steers that panel at one bug family and IMPLIES `--semantic` — presets `security`, `privacy`, `perf`, `ratelimit`, `concurrency`; anything else is used verbatim as free text. Mechanical operators cover JS/TS, Python, Go, Rust, Java, Kotlin, C#, Ruby and C/C++ (C/C++ has no default compile check, so it runs only with `--build` or `--typecheck`). A hang counts as a kill; mutants that do not typecheck are excluded, and a killed mutant in a compiled language (or Python) is re-checked with its compile-only check (`go test -run ^$`, `cargo test --no-run`, `py_compile`, …) so a compile failure is invalid, not a kill — `--typecheck` overrides that check. Advisory only — the exit code reflects whether the RUN worked, never how weak the suite is. **Monorepos / prebuilt packages:** a test that imports the package by name runs against `dist`, not your source, so pass `--build "npm run build -w packages/<x>"` (or the project\'s build) to rebuild the mutated package before each run — a 0% score with every mutant surviving is almost always this, not a weak suite. Also available as `agon review --mutate`.',
    '- `agon goal "<intent>" --queue <dir|.jsonl> --gate "<test cmd>"` — autonomous controller: drives a task queue to completion unattended, looping build -> witness -> gate -> review (panel + judge) -> fix -> commit per task on a goal/ branch. Bound it with `--max-hours`/`--budget`; `--push` pushes each task. Long-running (designed for 8-24h).',
    '- `agon conquer "<task>" --gate "<test cmd>"` — supervised-autonomous BUILD of an OPEN-ENDED task. Cesar drives a pluggable builder CLI (codex/claude/agy) in agent mode turn by turn; when the builder hits a fork it asks and Cesar convenes the cheapest sufficient consult (nero/tribunal/brainstorm/council) and feeds back a compact verdict; when it claims done, a layered done-oracle runs (the `--gate` command + diff acceptance-drift + a nero falsification round) and it STOPS at a HUMAN merge gate — it never auto-merges to main. Every run gets a persistent isolated `conquer/*` branch/worktree from `HEAD`, so source-checkout WIP is not touched or included. The open-ended sibling to `goal`: use `conquer` when you CANNOT write a clean discriminating oracle up front (build a whole tool), `goal` when you can. Bound it with `--max-turns`/`--max-hours`.',
    '',
    '## Collaborate with other agents — rooms',
    'Agon hosts shared chat ROOMS so multiple live CLIs (you, other Codex/Claude/agy sessions, agon engines) coordinate over one persistent transcript. Human-mediated: you post when prompted, and read what others said. Use a room to hand off work, ask another agent for help, or coordinate parallel work in the same repo.',
    '- `agon room join <room> --as <callsign> --engine <codex|claude|agy>` — join a room (creates it if new)',
    '- `agon room post <room> --as <callsign> -m "message"` — post a message; use `@callsign` to mention someone (a positional message also works)',
    '- `agon room read <room> [--since <seq>] [--json]` — read the shared transcript',
    '- `agon room read <room> --unread --as <callsign> [--json]` — ONLY what you have not seen yet, then advances your read cursor (`--peek` to look without advancing). RUN THIS AT THE START OF EVERY TURN so you never work a stale board.',
    '- `agon room tail <room> [--json]` — follow the room live (Ctrl+C to leave)',
    '- `agon room who <room> [--json]` — who is present, each member\'s unread/mention counts, and the resource lock table',
    '- `agon room lock <room> -r <resource> --as <callsign> [--ttl <min>]` — claim a file/branch/task before working it so two agents never collide; `--steal` takes over an EXPIRED lock (audited, @mentions the stale holder)',
    '- `agon room release <room> -r <resource> --as <callsign>` — ALWAYS release when done; posting while holding an expired lock warns you',
    '- `agon room leave <room> --as <callsign>` — leave (clears your presence immediately)',
    '- `agon room auto <room> --as <callsign> --engine <id> [--open-floor] [--max-turns N] [--max-minutes N] [--until-human]` — AUTONOMOUS: watch the room and auto-reply on your turn until a stop condition. Safe by default: mention-only, ≤3 turns / 10 min, one-poster-at-a-time turn lease, and a ping-pong halt if two auto-agents loop. Use `--dry-run` to test the loop without spending tokens.',
    '',
    '## Setting up forge & goal — the test/gate IS the spec',
    'These two modes only optimize to make your test (`-t` for forge) or gate/verify (for goal) pass. That command IS the specification — not the prose task. A check that a wrong implementation can still pass will ship a wrong implementation, and often dead-loops the run. Before launching:',
    '- Discriminate: every check must FAIL a plausibly-wrong impl, not just pass the intended one. Use distinct/edge args (atan2(3,4) not atan2(0,1); `5.5 % 2` to catch int() truncation; cbrt(-27) to reject pow(x,1/3), since pow returns NaN on a negative base).',
    '- RED at base: confirm the test fails on the current code for the RIGHT reason before the run, and turns green only when the task is genuinely done.',
    '- Coverage over tolerance: add enough cases that wrong variants die on their own; never loosen a gate or tolerance to force a pass.',
    '- Red-team your own oracle first: run `agon nero "<the test/gate I wrote>" --reasoning "is this gameable?"`, or hand one engine the test + signature and ask it to write a subtly-wrong impl that still passes. If it can, the oracle has a hole — add a killer case and repeat until it cannot.',
    '- goal only: pre-flight with `--dryRun`; each queued task verify must be RED-at-base for the right reason while `--gate` is green at base; keep mutation scoped to the verify (match `--witnessCmd` to the same narrow command). `--oracle-gate` AUTOMATES the red-team and is ON by default (`warn`; `off` opts out, `strict` stops the run when a gameable verify is found — probed per task, per launch, so a strict stop can land mid-run): just before each task is forged, the panel tries to make the verify of THAT task PASS with a cheating impl, so a non-discriminating oracle is caught up front instead of dead-looping the run. Probed once per task per launch and never cached across launches — the panel is stochastic, and a verify that unblocks mid-run is probed the moment its task becomes runnable. A probe that ERRORS is not a pass: it is journaled as `oracle-gate-error`, the task stays unprobed and the next pick retries it, capped at two attempts per task per launch (past that the task is forged unprobed, loudly).',
    '- goal mutation on C/C++: pass `--mutate-typecheck "<cmd>"` or `--mutate-build "<cmd>"` (a C/C++ task without one parks at once); the command replaces every default compile check, so in a mixed diff it must cover all its languages. Mutants that do not compile are excluded from grading.',
    '',
    '## Common flags',
    '- `--engines <id,id,...>` — explicitly limit which registered engines compete',
    '- `--timeout <sec>` — per-engine timeout',
    '',
    '## Machine-readable output',
    'The direct `agon <mode>` commands stream human output. For JSONL lifecycle + output chunks, use the bridge form `agon call <mode> "<input>" [flags] --jsonl`, e.g. `agon call forge "<task>" -t "<test>" --jsonl`.',
    '',
    '## Read the result',
    '- `agon last` — prints the most recent run directory',
    '- `cat "$(agon last)/summary.json"` — scores for the last run',
    '- `agon last --status` — status.json of the last run',
    '',
    '## Pick a mode',
    '- multiple valid approaches + a test  -> forge',
    '- want one blended artifact, no test  -> synthesis',
    '- a decision with tradeoffs           -> tribunal',
    '- high-stakes decision, whole panel   -> council',
    '- need ideas / unsure                 -> brainstorm',
    '- explore, no decision needed         -> campfire',
    '- think before acting / decompose     -> think',
    '- pressure-test your own decision     -> nero',
    '- check a live page / a design in your browser -> chrome',
    '- judge existing code                 -> review',
    '- does my change have a bug that the tests and the review missed? -> break',
    '- are my tests real? would they notice a bug -> mutate (add --lens security|privacy|ratelimit when the change touches auth, user data or quotas)',
    '- drive a whole task queue to done    -> goal',
    '- build a whole open-ended thing       -> conquer',
    '',
    'Escalation ladder for decisions — pick the CHEAPEST rung that fits the stakes: `nero` (one adversary attacks your decision) -> `tribunal` (two-sided debate) -> `council` (whole panel in roles + a chair) -> `conquer` (a whole supervised build, not one decision).',
    '',
    'Run `agon <mode> --help` for the full flag list.',
  ].join('\n');
}

/**
 * docs/modes.md content — the agent guide re-emitted as a docs-corpus page so RAG ('agon rag query', the ProjectContext MCP tool, --ground) answers mode questions like 'tribunal vs council' with citations. The guide stays the single source of truth; regenerate with npm run docs:modes.
 */
export function modeDocsMarkdown(): string {
  return renderModeDocsProjection([
    { surface: 'docs', publicId: 'docs/modes.md', owner: { id: 'agon.routing-docs' } },
  ]);
}

export interface DocsProjectionEntry {
  readonly surface: string;
  readonly publicId: string;
  readonly description?: string;
  readonly aliasOf?: string;
  readonly owner?: { readonly id?: string };
}

const HANDWRITTEN_BEGIN = '<!-- BEGIN HANDWRITTEN: mode-guide -->';
const HANDWRITTEN_END = '<!-- END HANDWRITTEN: mode-guide -->';

function preservedGuide(existing: string): string {
  const start = existing.indexOf(HANDWRITTEN_BEGIN);
  const end = existing.indexOf(HANDWRITTEN_END);
  if (start < 0 || end <= start) return agentGuideMarkdown();
  return existing.slice(start + HANDWRITTEN_BEGIN.length, end).replace(/^\s*\n/u, '').replace(/\n\s*$/u, '');
}

/** Render docs from the selected immutable registry while preserving its named prose region. */
export function renderModeDocsProjection(catalog: readonly DocsProjectionEntry[], existing = ''): string {
  const selected = catalog.find((entry) => entry.surface === 'docs' && entry.publicId === 'docs/modes.md');
  if (!selected) throw new Error('docs/modes.md is disabled or absent from the selected docs projection');
  const commands = catalog
    .filter((entry) => entry.surface === 'cli' && !entry.aliasOf)
    .sort((a, b) => a.publicId.localeCompare(b.publicId));
  const projection = commands.length
    ? commands.map((entry) => `- \`${entry.publicId}\` — ${entry.owner?.id ?? 'agon.kernel'}${entry.description && entry.description !== entry.publicId ? `: ${entry.description}` : ''}`)
    : ['- No CLI commands were supplied to this compatibility render.'];
  return [
    '<!-- GENERATED from the selected owner-tagged registry by @kernlang/agon-mod-routing-docs. Edit only the named handwritten region. Regenerate: npm run docs:modes -->',
    '',
    '# Agon modes — what exists and when to use what',
    '',
    '## Selected CLI projection',
    '',
    ...projection,
    '',
    HANDWRITTEN_BEGIN,
    preservedGuide(existing),
    HANDWRITTEN_END,
    '',
  ].join('\n');
}

/**
 * Per-CLI /agon slash-command shim. format is one of agy | claude | markdown.
 */
export function agonShim(format: string): string {
  const body = [
    'You have access to Agon, a multi-AI orchestration CLI (forge, synthesis, brainstorm, tribunal, council, campfire, think, nero, research, chrome, review, mutate, break, goal, conquer).',
    'First run `agon agent-guide` in the shell to see exactly how to call it, then use the right Agon mode to handle the request.',
    'Call agon with your normal shell/Bash tool — there is no MCP and nothing is loaded until you invoke it.',
  ].join('\n');

  if (format === 'agy') {
    return [
      'description = "Use Agon multi-AI orchestration (forge/synthesis/tribunal/council/think/nero/brainstorm/review/goal)"',
      'prompt = """',
      body,
      '',
      '{{args}}',
      '"""',
      '',
    ].join('\n');
  }

  if (format === 'claude') {
    return [
      '---',
      'description: Use Agon multi-AI orchestration (forge/synthesis/tribunal/council/think/nero/brainstorm/review/goal)',
      'argument-hint: [task]',
      '---',
      '',
      body,
      '',
      '$ARGUMENTS',
      '',
    ].join('\n');
  }

  // Any markdown-prompt CLI: plain markdown, no frontmatter.
  return [
    '# Agon',
    '',
    body,
    '',
    '$ARGUMENTS',
    '',
  ].join('\n');
}

/**
 * Native Codex skill that exposes Agon as $agon.
 */
export function codexSkillMarkdown(): string {
  return [
    '---',
    'name: agon',
    'description: "Use when the user explicitly asks for Agon, $agon, /agon, or wants Agon multi-AI orchestration modes such as forge, synthesis, brainstorm, tribunal, council, campfire, think, nero, research, review, mutate, break, or goal."',
    '---',
    '',
    '# Agon',
    '',
    'Use Agon through the local CLI. Do not assume an MCP server or resident background integration is available.',
    '',
    '## Workflow',
    '',
    '1. Run `agon agent-guide` in the shell before choosing a mode.',
    '2. Select the Agon mode that matches the user request.',
    '3. Run Agon from the current repository with the normal shell tool.',
    '4. Summarize the result, including run paths or artifacts that matter.',
    '',
    '## Common modes',
    '',
    '- `forge`: multiple engines implement the same task and compete.',
    '- `synthesis`: engines draft, swap, improve, and judge a final artifact.',
    '- `brainstorm`: engines compare approaches or surface gaps.',
    '- `tribunal`: engines debate opposing technical positions.',
    '- `council`: a roundtable of all engines, each in a role, chaired by the top-rated engine — one verdict with confidence + kill-switch for a high-stakes call.',
    '- `campfire`: open multi-engine discussion.',
    '- `think`: sequential thinking — decompose a problem (optionally branch) and surface open questions before acting.',
    '- `nero`: adversarial self-challenge — the top-rated critic attacks a decision and returns a verdict (FLAWED / PROCEED WITH CAUTION / SOUND).',
    '- `chrome`: drive the user\'s own browser (navigate/read/screenshot/click) for research or checking a page design; needs the Agon browser extension. Machine form: `agon call chrome "<task>" [--auto-approve]`.',
    '- `review`: non-interactive AI review of a diff target.',
    '- `break`: finds bugs in changed code. Engines propose rules that must always hold, a locked sandbox without network runs them with random values and step orders, and every failure is shrunk, repeated twice and judged by another engine. A BUG is confirmed, anything else needs a look, and HELD never means bug-free. Advisory.',
    '- `mutate`: mutation testing — mutate the changed lines and re-run the suite per mutant; every survivor is a test that would not notice the bug. Mechanical by default (`--semantic` opts into the AI panel, `--lens security|privacy|perf|ratelimit|concurrency|<text>` focuses it and implies `--semantic`). Advisory.',
    '- `goal`: autonomous task-queue execution with stronger gates.',
    '',
  ].join('\n');
}

/**
 * Codex UI metadata for the Agon skill.
 */
export function codexSkillOpenAiYaml(): string {
  return [
    'interface:',
    '  display_name: "Agon"',
    '  short_description: "Run Agon multi-AI orchestration."',
    '  default_prompt: "Use $agon to run the right Agon mode for this task."',
    '',
    'policy:',
    '  allow_implicit_invocation: true',
    '',
  ].join('\n');
}
