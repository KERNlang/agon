import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { lazySubCommands } from './lazy-commands.js';
import { modelsCommand } from './commands/models.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Every command key `packages/cli/src/index.ts` registers (worktree/wt and
// update/upgrade are aliases of the same command). If a command is ever added/removed/renamed, this
// snapshot must be updated deliberately — it exists so a lazy-loading bug
// can never silently drop a command from `agon --help`.
const EXPECTED_COMMAND_NAMES = [
  'forge',
  'brainstorm',
  'tribunal',
  'campfire',
  'team-forge',
  'team-brainstorm',
  'team-tribunal',
  'leaderboard',
  'history',
  'ratings',
  'room',
  'provenance',
  'engine',
  'doctor',
  'last',
  'models',
  'provider',
  'config',
  'review',
  'call',
  'sanitize',
  'naturalize',
  'mutate',
  'break',
  'job',
  'agent-guide',
  'install-agent-prompts',
  'goal',
  'synthesis',
  'ask',
  'think',
  'rag',
  'nero',
  'council',
  'research',
  'conquer',
  'flow',
  'worktree',
  'wt',
  'attach',
  'daemon',
  'serve',
  'drive',
  'chrome',
  'ext',
  'browser-host',
  'login',
  'mod',
  'setup',
  'update',
  'upgrade',
].sort();

describe('lazySubCommands', () => {
  it('exposes exactly the same command names the static subCommands map used to', () => {
    expect(Object.keys(lazySubCommands).sort()).toEqual(EXPECTED_COMMAND_NAMES);
  });

  it('aliases share the same lazy entry (one memoized import per real command)', () => {
    expect(lazySubCommands.wt).toBe(lazySubCommands.worktree);
    expect(lazySubCommands.upgrade).toBe(lazySubCommands.update);
  });

  it('every entry has a static, synchronously-readable meta.name and meta.description (no import required for `agon --help`)', () => {
    for (const [key, entry] of Object.entries(lazySubCommands)) {
      // `entry` itself must not be a function (citty's renderUsage() calls
      // resolveValue() on it unconditionally while building the top-level
      // --help table; if it were a function, that call would trigger the
      // real dynamic import for every command on every `agon --help`).
      expect(typeof entry, `${key} must not be a lazy-resolvable function itself`).not.toBe('function');
      const meta = (entry as { meta?: unknown }).meta;
      expect(meta, `${key}.meta must be present`).toBeTruthy();
      expect(typeof meta).toBe('object');
      expect(typeof (meta as { name?: unknown }).name, `${key}.meta.name`).toBe('string');
      expect(typeof (meta as { description?: unknown }).description, `${key}.meta.description`).toBe('string');
    }
  });

  it('only commands with real nested subCommands expose a subCommands field', () => {
    const withSubCommands = new Set(['models', 'ext', 'browser-host', 'ratings', 'job', 'flow', 'mod']);
    for (const [key, entry] of Object.entries(lazySubCommands)) {
      const canonical = key === 'wt' ? 'worktree' : key === 'upgrade' ? 'update' : key;
      const hasField = 'subCommands' in (entry as object) && (entry as { subCommands?: unknown }).subCommands !== undefined;
      expect(hasField, `${key}.subCommands presence`).toBe(withSubCommands.has(canonical));
    }
  });

  it('lazily resolves subCommands for a nested command (models) to match the real module', async () => {
    const lazySub = await (lazySubCommands.models as { subCommands: () => Promise<unknown> }).subCommands();
    expect(lazySub).toEqual(modelsCommand.subCommands);
  });

  it('ext/browser-host lazy metas carry the TOP-LEVEL parent command name, not their install subcommand\'s', async () => {
    // Regression (external review, fix 1): ext.ts and
    // browser-host.ts each define several defineCommand blocks — the nested
    // `install` subcommand's meta appears FIRST in the file, and the lazy
    // metas were originally copied from that block instead of the exported
    // top-level command's meta ('ext' / 'browser-host').
    const extEntry = lazySubCommands.ext as { meta: { name: string } };
    expect(extEntry.meta.name).toBe('ext');
    const browserHostEntry = lazySubCommands['browser-host'] as { meta: { name: string } };
    expect(browserHostEntry.meta.name).toBe('browser-host');
  });
});

describe('lazySubCommands — full parity with the real command modules', () => {
  // External review, fix 3: the lazy entries duplicate each command's meta
  // inline (that duplication is the POINT — `agon --help` must render the
  // full command table without importing a single command module), and the
  // hasSubCommands set is hardcoded. Both can
  // silently drift as commands evolve. This suite imports EVERY real command
  // module (test-time cost only) and asserts the lazy map matches reality,
  // turning both drift hazards into test failures instead of stale --help
  // output / a crashed nested-subcommand dispatch.
  //
  // Static import table (vite can't glob-resolve a fully-variable dynamic
  // import against .ts sources): key → [loader, exportName], mirroring the
  // exact specifiers lazy-commands.ts itself uses. The key-snapshot test
  // above guarantees this table can't silently miss a command: the
  // completeness check below fails if a lazy key has no table row.
  const REAL_COMMAND_LOADERS: Record<string, [() => Promise<Record<string, unknown>>, string]> = {
    engine: [() => import('./commands/engine.js'), 'engineCommand'],
    doctor: [() => import('./commands/doctor.js'), 'doctorCommand'],
    models: [() => import('./commands/models.js'), 'modelsCommand'],
    provider: [() => import('./commands/provider.js'), 'providerCommand'],
    config: [() => import('./commands/config.js'), 'configCommand'],
    call: [() => import('./commands/call.js'), 'callCommand'],
    attach: [() => import('./commands/attach.js'), 'attachCommand'],
    login: [() => import('./commands/login.js'), 'loginCommand'],
    mod: [() => import('./commands/mod.js'), 'modCommand'],
    setup: [() => import('./commands/setup.js'), 'setupCommand'],
    update: [() => import('./commands/update.js'), 'updateCommand'],
  };
  const canonicalKeys = Object.keys(lazySubCommands).filter((k) => k !== 'wt' && k !== 'upgrade');
  const physicalKeys = new Set(['daemon', 'job', 'ask', 'think', 'brainstorm', 'team-brainstorm', 'campfire', 'tribunal', 'team-tribunal', 'review', 'nero', 'council', 'synthesis', 'forge', 'team-forge', 'conquer', 'goal', 'sanitize', 'naturalize', 'mutate', 'break', 'rag', 'research', 'history', 'last', 'leaderboard', 'ratings', 'flow', 'provenance', 'room', 'agent-guide', 'install-agent-prompts', 'worktree', 'serve', 'drive', 'chrome', 'ext', 'browser-host']);
  const legacyKeys = canonicalKeys.filter((key) => !physicalKeys.has(key));

  it('the loader table covers every canonical lazy key (completeness guard for the parity tests)', () => {
    expect(Object.keys(REAL_COMMAND_LOADERS).sort()).toEqual([...legacyKeys].sort());
    expect([...physicalKeys].every((key) => canonicalKeys.includes(key))).toBe(true);
  });

  it('meta.name and meta.description are identical to each real command module\'s meta', async () => {
    for (const key of legacyKeys) {
      const [load, exportName] = REAL_COMMAND_LOADERS[key];
      const real = (await load())[exportName] as { meta?: { name?: string; description?: string } };
      expect(real, `real command export ${exportName} for ${key}`).toBeTruthy();
      const lazyMeta = (lazySubCommands[key] as { meta: { name?: string; description?: string } }).meta;
      expect(lazyMeta.name, `${key}: lazy meta.name vs real`).toBe(real.meta?.name);
      expect(lazyMeta.description, `${key}: lazy meta.description vs real`).toBe(real.meta?.description);
    }
  });

  it('physical commands do not retain a legacy dynamic import', () => {
    expect(() => readFileSync(join(__dirname, 'commands/campfire.ts'), 'utf-8')).toThrow(/ENOENT/);
    expect(() => readFileSync(join(__dirname, 'commands/tribunal.ts'), 'utf-8')).toThrow(/ENOENT/);
    expect(() => readFileSync(join(__dirname, 'commands/conquer.ts'), 'utf-8')).toThrow(/ENOENT/);
    expect(() => readFileSync(join(__dirname, 'commands/think.ts'), 'utf-8')).toThrow(/ENOENT/);
    const sourceText = readFileSync(join(__dirname, 'lazy-commands.ts'), 'utf-8');
    expect(sourceText).not.toContain("'daemonCommand'");
    expect(sourceText).not.toContain("import('./commands/ask.js')");
    expect(sourceText).not.toContain("import('./commands/job.js')");
    expect(sourceText).not.toContain("import('./commands/think.js')");
    expect(sourceText).not.toContain("import('./commands/brainstorm.js')");
    expect(sourceText).not.toContain("import('./commands/campfire.js')");
    expect(sourceText).not.toContain("import('./commands/tribunal.js')");
    expect(sourceText).not.toContain("import('./commands/nero.js')");
    expect(sourceText).not.toContain("import('./commands/council.js')");
    expect(sourceText).not.toContain("import('./commands/synthesis.js')");
    expect(sourceText).not.toContain("import('./commands/team-brainstorm.js')");
    expect(sourceText).not.toContain("import('./commands/team-tribunal.js')");
    expect(sourceText).not.toContain("import('./commands/review.js')");
    expect(sourceText).not.toContain("import('./commands/forge.js')");
    expect(sourceText).not.toContain("import('./commands/team-forge.js')");
    expect(sourceText).not.toContain("import('./commands/conquer.js')");
    expect(sourceText).not.toContain("import('./commands/goal.js')");
    expect(sourceText).not.toContain("import('./commands/sanitize.js')");
    expect(sourceText).not.toContain("import('./commands/naturalize.js')");
    expect(sourceText).not.toContain("import('./commands/mutate.js')");
    expect(sourceText).not.toContain("import('./commands/rag.js')");
    expect(sourceText).not.toContain("import('./commands/research.js')");
    expect(sourceText).not.toContain("import('./commands/history.js')");
    expect(sourceText).not.toContain("import('./commands/last.js')");
    expect(sourceText).not.toContain("import('./commands/leaderboard.js')");
    expect(sourceText).not.toContain("import('./commands/ratings.js')");
    expect(sourceText).not.toContain("import('./commands/provenance.js')");
    expect(sourceText).not.toContain("import('./commands/room.js')");
    expect(sourceText).not.toContain("import('./commands/agent-guide.js')");
    expect(sourceText).not.toContain("import('./commands/install-agent-prompts.js')");
    expect(sourceText).not.toContain("import('./commands/worktree.js')");
    expect(sourceText).not.toContain("import('./commands/serve.js')");
    expect(sourceText).not.toContain("import('./commands/drive.js')");
    expect(sourceText).not.toContain("import('./commands/chrome.js')");
    expect(sourceText).not.toContain("import('./commands/ext.js')");
    expect(sourceText).not.toContain("import('./commands/browser-host.js')");
    expect((lazySubCommands.ask as { meta: { name?: string } }).meta.name).toBe('ask');
  });

  it('a lazy entry exposes subCommands exactly when the real command defines subCommands', async () => {
    for (const key of legacyKeys) {
      const [load, exportName] = REAL_COMMAND_LOADERS[key];
      const real = (await load())[exportName] as { subCommands?: unknown };
      const realHas = real.subCommands !== undefined;
      const entry = lazySubCommands[key] as { subCommands?: unknown };
      const lazyHas = 'subCommands' in entry && entry.subCommands !== undefined;
      expect(lazyHas, `${key}: hasSubCommands parity (real=${realHas})`).toBe(realHas);
    }
  });
});

describe('index.ts — the REPL surface and onboarding stay dynamically imported', () => {
  // surfaces/app.tsx (the whole Ink/React/Cesar surface, ~2k lines) and
  // onboarding.js turned out to dominate `agon --help`
  // startup even MORE than the ~40 command modules: they were static
  // top-level imports, so their module-eval cost landed on every
  // invocation even though neither is ever called outside the bare-REPL /
  // `setup` paths. index.ts can't easily be unit-tested directly (it's a
  // script with top-level process.argv/TTY-driven side effects, including
  // process.exit), so this is a source-level regression guard: a static
  // `import ... from './surfaces/app.js'` (or './onboarding.js') at the top
  // of the file would silently reintroduce the eager cost this fix removed.
  const indexSource = readFileSync(join(__dirname, 'index.ts'), 'utf-8');

  it('does not statically import the REPL surface', () => {
    expect(indexSource).not.toMatch(/^import .*from ['"]\.\/surfaces\/app\.js['"];?$/m);
  });

  it('does not statically import onboarding.js', () => {
    expect(indexSource).not.toMatch(/^import .*from ['"]\.\/onboarding\.js['"];?$/m);
  });

  it('loads config lazily and uses the public auth owner without eager Core import', () => {
    expect(indexSource).not.toMatch(/^import .*from ['"]@kernlang\/agon-core['"];?$/m);
    expect(indexSource).toMatch(/import\(['"]@kernlang\/agon-core['"]\)/);
    expect(indexSource).toMatch(/import \{ loadAllAuthKeys \} from ['"]@kernlang\/agon-support-engine-runtime['"]/);
  });

  it('still references both modules via dynamic import()', () => {
    expect(indexSource).toMatch(/import\(['"]\.\/surfaces\/app\.js['"]\)/);
    expect(indexSource).toMatch(/import\(['"]\.\/onboarding\.js['"]\)/);
  });
});
