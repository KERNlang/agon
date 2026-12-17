import { defineCommand } from 'citty';

import { agentGuideMarkdown, modeDocsMarkdown } from '@kernlang/agon-mod-routing-docs';

export const agentGuideCommand: any = defineCommand({
  meta: {
    name: 'agent-guide',
    description: 'Print how to call agon — a compact overview for any external engine (Codex, Antigravity, Claude, OpenCode)',
  },
  args: {
    json: {
      type: 'boolean',
      description: 'Emit the mode list as JSON instead of markdown.',
    },
    docs: {
      type: 'boolean',
      description: 'Emit the docs-corpus page (docs/modes.md content) — same guide with a generated-file banner, for RAG indexing.',
    },
  },
  run({ args }) {
    if (args.docs) {
      // modeDocsMarkdown is newline-terminated by construction — write verbatim
      // so `agon agent-guide --docs > docs/modes.md` matches the sync test exactly.
      process.stdout.write(modeDocsMarkdown());
      return;
    }
    if (args.json) {
      process.stdout.write(JSON.stringify({
        modes: [
          { name: 'forge', cmd: 'agon forge "<task>" -t "<test cmd>"', use: 'multiple valid approaches + a runnable test', setup: 'the -t test IS the spec: it must FAIL a plausibly-wrong impl and be RED-at-base. Red-team it with `agon nero` before launching.' },
          { name: 'synthesis', cmd: 'agon synthesis "<prompt>" [-s <swaps>] [-j <judge>]', use: 'one polished result blending the best ideas; no clean pass/fail test' },
          { name: 'brainstorm', cmd: 'agon brainstorm "<question>"', use: 'cheap second opinion / ideas' },
          { name: 'tribunal', cmd: 'agon tribunal "<question>" --mode adversarial', use: 'decisions with real tradeoffs' },
          { name: 'council', cmd: 'agon council "<decision>" [--roles "..."] [--chairman <id>]', use: 'high-stakes decision: ALL engines take distinct roles (Contrarian=top critic, Red-Team, First-Principles, ...), the top-rated engine chairs and returns ONE verdict with confidence + a kill-switch' },
          { name: 'campfire', cmd: 'agon campfire "<topic>"', use: 'open exploration, no winner' },
          { name: 'think', cmd: 'agon think "<problem>" --strategy reflexion [--steps N --branches N]', use: 'sequential thinking — decompose a problem (optionally branch) and surface open questions before acting' },
          { name: 'nero', cmd: 'agon nero "<decision>" --reasoning "<why>"', use: 'adversarial self-challenge — the top-rated critic attacks YOUR decision and returns a verdict. Use this instead of an internal evil-twin/devils-advocate pass' },
          { name: 'research', cmd: 'agon research "<question>" [--count N] [--engine <id>]', use: 'keyless web-grounded, CITED research — Agon discovers sources (npm/GitHub/MDN/IETF/Stack Overflow/Wikipedia, no API key), an engine drafts an answer grounded only in them, and Agon re-fetches and VERIFIES every citation. Use to look up a library/repo/spec/Q&A/fact with sources you can trust' },
          { name: 'chrome', cmd: 'agon call chrome "<task>" [--auto-approve] [--engine <id>]  (direct: agon chrome "<task>")', use: "drive the USER's own browser for research / checking a page design — reuses a running agon (serve/REPL) the side panel is attached to, else embeds a transient bridge for the run. Read-only page tools (navigate/read/screenshot) need no approval; --auto-approve lets a non-interactive caller perform page-changing actions (click/type). Requires the Agon browser extension with its side panel open" },
          { name: 'review', cmd: 'agon review uncommitted --primary-engine <id> [--risk auto|low|medium|high] [--max-diff-chars <n>] [--split [--max-batches <n>]] [--mutate [--mutate-test "<cmd>"] [--mutate-build "<cmd>"] [--mutate-semantic] [--mutate-lens <focus>]]', use: 'risk-routed independent code review: low=1 adapter, medium=2 distinct adapters, high=full live usable panel; omitted primary widens to high. A diff over the limit (default 100000 chars, config reviewMaxDiffChars) is refused, never reviewed in part; raise it per task with --max-diff-chars, or pass --split to review it in per-file batches with one merged report; any failed or skipped batch gives exit 1 and the summary says so, risk is resolved once from the whole diff, and --split cannot be combined with --mutate (cross-file issues between batches may be missed; a single over-limit file still refuses). --mutate adds an ADVISORY mutation section after the consensus (mechanical-only unless --mutate-semantic; artifacts land in <run-dir>/mutation/) and never changes the verdict or exit code — use --mutate-build when the suite runs against a prebuilt dist, or every mutant survives', setup: 'with --mutate: --mutate-test overrides the discovered gate, --mutate-build rebuilds the mutated package per mutant (monorepos)' },
          { name: 'break', cmd: 'agon break [uncommitted|branch:NAME|commit:SHA|range:BASE...TARGET] [--since 24h] [--minutes <n>] [--json] | agon break --replay <id> [--current] | agon break --keep <id>', use: 'finds bugs in changed code. Engines propose rules that must always hold, a locked sandbox without network runs them with random values and step orders, and every failure is shrunk, repeated twice and judged by another engine. Outcomes: BUG (real and confirmed), LIKELY (check the named claim first), THEORETICAL, HELD (the rule could catch a planted bug but found none, never "no bugs"), UNPROVEN and SKIPPED. Rules run for JavaScript, TypeScript, Python, Go, Rust and C# on macOS; on Linux, only JavaScript and TypeScript have been tested so far. Changed code in any other language is listed as NOT TESTED and gives exit code 3. Exit code 10 means at least one BUG, 3 an unconfirmed or incomplete result, 0 that nothing was found. Advisory, never a gate', setup: 'at least two API engines or lockable CLIs, because the engine that proposed a rule may not judge it; macOS, or Linux with bubblewrap. Always spends engine calls' },
          { name: 'mutate', cmd: 'agon mutate [<path>] [--diff <base>] [--test "<cmd>"] [--build "<cmd>"] [--semantic] [--lens security|privacy|perf|ratelimit|concurrency|<free text>] [--json]', use: 'mutation testing as a TEST-STRENGTH oracle — answers "which of my tests are fake?". Agon mutates the target lines in a disposable worktree and re-runs the suite per mutant; every SURVIVOR is wrong code the tests called green. MECHANICAL by default (zero engine spend, nothing leaves the machine); --semantic adds an AI panel where each roster engine proposes a realistic bug, at 1-2 dispatches per engine. `--lens <focus>` steers that panel at ONE bug family and IMPLIES --semantic (presets: security = auth bypass/missing permission or ownership checks/token-session misuse/removed input validation; privacy = returning or logging more user data than needed/PII leaks/missing redaction; perf = N+1/missing cache or index/unbounded loops/missing pagination or limits; ratelimit = skipped or loosened throttles/quota checks/retry storms; concurrency = lost locks/races/non-atomic read-modify-write — anything else is free text). Advisory, never a gate; also available as `agon review --mutate` (with --mutate-test/--mutate-build/--mutate-semantic/--mutate-lens)', setup: 'needs a real suite: --test wins, else the discovered package.json gate. MONOREPOS: if the test imports the package BY NAME it runs against dist, not your source — pass --build "npm run build -w packages/<x>" so the sandbox rebuilds the mutated package before each run. A 0% score with every mutant surviving is almost always this.' },
          { name: 'goal', cmd: 'agon goal "<intent>" --queue <dir|.jsonl> --gate "<test cmd>"', use: 'autonomously drive a task queue to completion (build->review->fix->commit per task); long-running', setup: 'each task verify + --gate IS the spec: --dryRun, gate green at base, each slice RED-at-base for the right reason. --oracle-gate (off|warn|strict, DEFAULT warn) is the built-in oracle red-team: just before each task is forged, the panel tries to GAME the verify of THAT task (strict stops the run at the offending task when a gameable verify is found — probed per task, per launch, so a strict stop can land mid-run, never only at launch). Never cached across launches; a probe that ERRORS is journaled as oracle-gate-error and retried, capped at 2 attempts per task per launch.' },
          { name: 'conquer', cmd: 'agon conquer "<task>" --gate "<test cmd>"', use: 'supervised-autonomous BUILD of an OPEN-ENDED task: Cesar drives a pluggable builder CLI (codex/claude/agy) unattended; on a fork the builder asks and Cesar convenes the cheapest consult (nero/tribunal/brainstorm/council); on done a layered oracle runs and it STOPS at a human merge gate (never auto-merges). The open-ended sibling to goal — use it when you cannot write a clean discriminating oracle up front.', setup: 'the --gate command IS the done-oracle floor (L0). Each run uses a persistent isolated conquer branch/worktree from HEAD; source-checkout WIP is untouched.' },
        ],
        flags: ['--engines <id,id,...>', '--timeout <sec>'],
        machineReadable: 'agon call <mode> "<input>" [flags] --jsonl',
        results: { lastDir: 'agon last', summary: 'cat "$(agon last)/summary.json"', status: 'agon last --status' },
        rooms: {
          about: 'Shared multi-party chat rooms — coordinate with other live CLIs/sessions over one persistent transcript (human-mediated: post when prompted).',
          join: 'agon room join <room> --as <callsign> --engine <codex|claude|agy>',
          post: 'agon room post <room> --as <callsign> -m "<message>"  (use @callsign to mention; positional message also works)',
          read: 'agon room read <room> [--since <seq>] [--json]',
          unread: 'agon room read <room> --unread --as <callsign> [--json] — only what you have not seen, then advances your read cursor (--peek to not advance). Run at the START of every turn so you never work a stale board.',
          tail: 'agon room tail <room> [--json]',
          who: 'agon room who <room> [--json] — presence + per-member unread/mention counts + the resource lock table',
          lock: 'agon room lock <room> -r <resource> --as <callsign> [--ttl <min>] — claim a file/branch/task before working it; --steal takes over an EXPIRED lock (audited, @mentions the stale holder)',
          release: 'agon room release <room> -r <resource> --as <callsign> — always release when done (posting with an expired lock warns you)',
          leave: 'agon room leave <room> --as <callsign>',
          auto: 'agon room auto <room> --as <callsign> --engine <id> [--open-floor] [--max-turns N] [--until-human] [--dry-run] — autonomous reply loop, safe by default (mention-only, ≤3 turns/10min, turn-lease, ping-pong halt)',
        },
      }, null, 2) + '\n');
      return;
    }
    process.stdout.write(agentGuideMarkdown() + '\n');
  },
});
