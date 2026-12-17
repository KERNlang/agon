import { defineCommand } from 'citty';

import { EngineRegistry, ensureAgonHome, loadConfig, createRunDir, writeRunStatus } from '@kernlang/agon-core';

import type { RunStatus, RunStatusEngine } from '@kernlang/agon-core';

import { resolveBuiltinEnginesDir } from '../lib/engines-dir.js';

import { createCliAdapter } from '@kernlang/agon-adapter-cli';

import { runMutate, mutateVerdictLine, discoverMutateGate, NO_GATE_DISCOVERED_MESSAGE } from '@kernlang/agon-forge';

import { header, success, fail, info, warn, bold, dim } from '../blocks/output-format.js';

import { renderMutationLines, formatMutateProgressLine, mutateSpendLine, mutateActualSpendLine, mutationScorePct, mutateLensLine, mutateLensImpliesSemanticLine } from '../blocks/mutate-render.js';

import { allowedEngines } from '../handlers/engine-policy.js';

import { resolveMutateDiff, parsePositiveInt, validateMutateFlags, resolveMutatePanel } from '../handlers/mutate.js';

export const mutateCommand: any = defineCommand({
  meta: {
    name: 'mutate',
    description: 'Mutation testing as a test-strength oracle: mutate your changed lines in a disposable worktree, re-run the suite per mutant, and report every SURVIVOR — wrong code your tests called green. Mechanical operators by default (zero engine spend); --semantic adds AI-proposed realistic bugs from the roster. Advisory, never a gate.',
  },
  args: {
    path: {
      type: 'positional',
      description: 'File or directory to mutate (mutually exclusive with --diff). Omit to mutate the changed lines of the current work.',
      required: false,
    },
    diff: {
      type: 'string',
      description: 'Mutate changed lines only: a base ref (origin/main), or a review target — uncommitted, branch:NAME, commit:SHA, range:BASE...TARGET.',
    },
    base: {
      type: 'string',
      description: 'Explicit diff base ref, composed with --diff uncommitted / --diff branch:NAME (same grammar as `agon review --base`).',
    },
    test: {
      type: 'string',
      description: 'Test command to run per mutant. Discovered from a `fitness:` brief line, a package.json script, or pyproject.toml/pytest.ini/setup.cfg, go.mod, Cargo.toml, pom.xml, build.gradle; required when none is found — mutate never guesses a gate.',
    },
    typecheck: {
      type: 'string',
      description: 'Typecheck/compile command; a mutant that fails it is classified invalid and excluded from the score. Overrides the default per-language compile check (go, cargo, mvn/gradle, dotnet, py_compile) that otherwise re-checks each killed mutant.',
    },
    build: {
      type: 'string',
      description: 'Build command run before the baseline AND before each mutant — needed when the suite runs against a prebuilt dist rather than the mutated source.',
    },
    semantic: {
      type: 'boolean',
      description: 'Add the AI-semantic panel: every engine on the roster proposes a realistic bug it thinks your tests would miss. OFF by default — it sends your changed source to every panel engine and spends 1-2 dispatches each. The default run is mechanical-only and costs nothing.',
      default: false,
    },
    'mechanical-only': {
      type: 'boolean',
      description: 'Mechanical operators only, zero engine spend. This is the DEFAULT — the flag exists to say so explicitly (and to make `--semantic --mechanical-only` fail as the contradiction it is).',
      default: false,
    },
    engines: {
      type: 'string',
      alias: 'e',
      description: 'Restrict the semantic panel (comma-separated). Only meaningful with --semantic; the default mechanical run dispatches no engine at all.',
    },
    lens: {
      type: 'string',
      description: 'Steer the AI-semantic panel toward one bug family — IMPLIES --semantic (a lens cannot focus mechanical operators). Presets: security (auth bypass, missing permission/ownership checks, token/session misuse, removed input validation) · privacy (returning/logging more user data than needed, PII leaks, missing redaction) · perf (N+1, missing cache/index, unbounded loops, missing pagination/limits) · ratelimit (skipped/loosened throttles, quota checks, retry storms) · concurrency (lost locks, races, non-atomic read-modify-write). Anything else is used verbatim as free text.',
    },
    'max-mutants': {
      type: 'string',
      description: 'Cap the mutant pool (high-signal first, round-robin across files).',
      default: '40',
    },
    'semantic-per-engine': {
      type: 'string',
      description: 'Max semantic mutants accepted per engine.',
      default: '8',
    },
    timeout: {
      type: 'string',
      description: 'Per-mutant test timeout in seconds (raised to 3x the measured baseline when that is longer).',
      default: '120',
    },
    budget: {
      type: 'string',
      description: 'Total wall-clock budget in seconds; unrun mutants are reported as not-run, never as killed.',
      default: '900',
    },
    json: {
      type: 'boolean',
      description: 'Emit ONLY the MutationReport as JSON on stdout.',
      default: false,
    },
    label: {
      type: 'string',
      description: 'Human-readable suffix baked into the run dir name.',
    },
    quiet: {
      type: 'boolean',
      description: 'Suppress per-mutant progress; print only the final report.',
      default: false,
    },
  },
  async run({ args }) {
    ensureAgonHome();
    const cwd = process.cwd();
    const config = loadConfig(cwd);
    const json = args.json === true;
    const quiet = args.quiet === true || json;
    // `--json` promises ONLY the report on stdout. `fail()` writes to stdout,
    // so every error path under --json must go to stderr instead or the
    // machine consumer gets a human sentence where JSON was contracted.
    const die = (message: string): never => {
      if (json) process.stderr.write(`${message}\n`);
      else fail(message);
      process.exit(1);
    };
    // citty keeps kebab-case flags as literal keys — read both spellings.
    const mechanicalOnly = (args['mechanical-only'] ?? (args as any).mechanicalOnly) === true;
    const maxMutants = parsePositiveInt(args['max-mutants'] ?? (args as any).maxMutants, 40);
    const semanticPerEngine = parsePositiveInt(args['semantic-per-engine'] ?? (args as any).semanticPerEngine, 8);
    const perMutantTimeoutSec = parsePositiveInt(args.timeout, 120);
    const totalBudgetSec = parsePositiveInt(args.budget, 900);

    const path = typeof args.path === 'string' ? args.path.trim() : '';
    const diffArg = typeof args.diff === 'string' ? args.diff.trim() : '';
    const baseArg = typeof args.base === 'string' ? args.base.trim() : '';
    // Contradictory-flag rejection is shared with /mutate (handlers/mutate.kern)
    // so both surfaces refuse the same combinations with the same sentence —
    // and BEFORE any pool handling, so `--semantic --mechanical-only` no longer
    // reports the misleading "--semantic needs at least one active engine".
    const lensArg = typeof args.lens === 'string' ? args.lens.trim() : '';
    const flagError = validateMutateFlags({ path, diff: diffArg, base: baseArg, lens: lensArg, semantic: args.semantic === true, mechanicalOnly });
    if (flagError) die(flagError);

    // AC9: no discoverable gate => loud failure, BEFORE any worktree exists.
    let testCmd = typeof args.test === 'string' ? args.test.trim() : '';
    if (!testCmd) {
      testCmd = discoverMutateGate(cwd);
    }
    if (!testCmd) {
      die(NO_GATE_DISCOVERED_MESSAGE);
    }

    let diff = '';
    let label = path || 'target';
    if (!path) {
      try {
        const resolved = await resolveMutateDiff(diffArg || undefined, baseArg || undefined, cwd);
        diff = resolved.diff;
        label = resolved.label;
      } catch (err) {
        die(err instanceof Error ? err.message : String(err));
      }
      if (!diff.trim()) {
        die(`No changed lines to mutate for ${label}. Pass a path to mutate whole files, or --diff <base>.`);
      }
    }

    const registry = new EngineRegistry();
    registry.load(resolveBuiltinEnginesDir());
    const adapter = createCliAdapter(registry);
    // ONE panel resolution shared with the REPL (handlers/mutate.kern) — the
    // two surfaces used to keep separate copies, and `--semantic` with an
    // empty roster failed loudly here while silently degrading there.
    const panel = resolveMutatePanel({
      requested: typeof args.engines === 'string' && args.engines.trim()
        ? args.engines.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined,
      active: registry.activeIds(config as any),
      known: registry.listIds(),
      resolveId: (id: string) => registry.resolveId(id),
      semantic: args.semantic === true,
      mechanicalOnly,
      lens: lensArg,
      listHint: 'Run `agon engine list` to see available engines.',
    });
    if (panel.error) die(panel.error);
    if (panel.warning && !quiet) warn(panel.warning);
    const semantic = panel.semantic;
    let pool = panel.engines;
    if (semantic) {
      try {
        const allowed = allowedEngines({ cwd, engineIds: pool, named: typeof args.engines === 'string' && args.engines.trim() !== '' });
        pool = allowed.engines;
        if (allowed.leftOut && !quiet) warn(allowed.leftOut);
      } catch (err) {
        die(err instanceof Error ? err.message : String(err));
      }
    }

    const startedAt = new Date().toISOString();
    const { path: outputDir } = createRunDir({ mode: 'mutate', label: args.label as string | undefined, announce: false });

    if (!quiet && !json) {
      header(`Mutate: ${label} · ${semantic ? `semantic panel (${pool.length})` : 'mechanical only'}`);
      // A lens given without --semantic just turned the panel on. Say that
      // BEFORE the spend line — the user asked for a focus, not for spend.
      if (panel.impliedSemantic) {
        const impliedLine = mutateLensImpliesSemanticLine(panel.lens);
        if (impliedLine) info(impliedLine);
      }
      const lensLine = mutateLensLine(semantic, panel.lens);
      if (lensLine) info(lensLine);
      // Say what --semantic will cost before it costs it.
      const spendLine = mutateSpendLine(semantic, pool.length);
      if (spendLine) info(spendLine);
      info(`test: ${testCmd}`);
    }

    // runMutate owns worktree creation, git plumbing and the sandbox; any of
    // them can throw. Without this the CLI dies on an unhandled rejection —
    // no run-status written, no `Saved:` pointer to the partial artifacts,
    // no exit code anyone can read. The REPL and the review hook both
    // contain their failures; this surface must too.
    let result: Awaited<ReturnType<typeof runMutate>>;
    try {
      result = await runMutate({
      repoRoot: cwd,
      cwd,
      diff: path ? undefined : diff,
      files: path ? [path] : undefined,
      testCmd,
      typecheckCmd: typeof args.typecheck === 'string' && args.typecheck.trim() ? args.typecheck.trim() : undefined,
      buildCmd: typeof args.build === 'string' && args.build.trim() ? args.build.trim() : undefined,
      semantic,
      lens: panel.lens,
      engines: pool,
      registry,
      adapter,
      maxMutants,
      semanticPerEngine,
      perMutantTimeoutSec,
      totalBudgetSec,
      outputDir,
      onEvent: quiet ? undefined : (e) => {
        const line = formatMutateProgressLine(e);
        if (line) info(line);
      },
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      writeRunStatus(outputDir, {
        mode: 'mutate',
        label: (args.label as string | undefined) ?? label,
        startedAt,
        endedAt: new Date().toISOString(),
        engines: [],
        summary: `mutate crashed: ${why}`,
        ok: false,
        requested: pool,
        timeoutSec: perMutantTimeoutSec,
      } as RunStatus);
      if (json) process.stderr.write(`mutate failed: ${why}\nSaved: ${outputDir}\n`);
      else { fail(`Mutate failed: ${why}`); info(dim(`Saved: ${outputDir}`)); }
      process.exit(1);
    }

    const status: RunStatus = {
      mode: 'mutate',
      label: (args.label as string | undefined) ?? label,
      startedAt,
      endedAt: new Date().toISOString(),
      engines: pool.map((id): RunStatusEngine => ({ id, status: result.ok ? 'ok' : 'error', detail: semantic ? (result.lens ? `semantic mutants (lens: ${result.lens})` : 'semantic mutants') : 'not used' })),
      summary: result.ok
        ? `mutation score ${mutationScorePct(result.report)}${result.lens ? ` (lens: ${result.lens})` : ''} — ${result.survivors.length} survivor(s) of ${result.report.killed + result.report.survived} mutant(s)`
        : (result.error ?? 'mutate failed'),
      ok: result.ok,
      requested: pool,
      timeoutSec: perMutantTimeoutSec,
    };
    writeRunStatus(outputDir, status);

    if (json) {
      // NEVER process.exit() straight after a large stdout write: node does
      // not flush a pending pipe write on exit, so `agon mutate --json | jq`
      // intermittently receives truncated JSON. Set the code and let the
      // event loop drain.
      process.exitCode = result.ok ? 0 : 1;
      if (!result.ok) process.stderr.write(`${result.error ?? 'mutate failed'}\n`);
      process.stdout.write(`${JSON.stringify(result.report, null, 2)}\n`);
      return;
    }

    if (!result.ok) {
      fail(result.error ?? 'Mutation run failed.');
      info(dim(`Saved: ${outputDir}`));
      process.exit(1);
    }

    for (const line of renderMutationLines(result.report, result.survivors)) console.log(line);
    const actualSpend = mutateActualSpendLine(semantic, result.engineCalls);
    if (actualSpend && !quiet) info(actualSpend);
    const verdict = mutateVerdictLine(result.report, result.survivors);
    if (verdict.level === 'success') success(`Verdict: ${verdict.text}`);
    else warn(`Verdict: ${verdict.text}`);
    info(dim(`Saved: ${bold(outputDir)}`));
    process.exitCode = 0;
  },
});
