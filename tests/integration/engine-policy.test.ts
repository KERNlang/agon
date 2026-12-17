import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvocationContext, Json, ModServices } from '@kernlang/agon-mod-api';
import { guardEngines } from '@kernlang/agon-support-verification';
import { runMutate as runReplMutate } from '../../packages/forge/src/mutate.js';
import { generateSemanticMutants, runMutate } from '../../packages/mod-mutate/src/implementation.js';
import { runReview } from '../../packages/mod-review/src/implementation.js';
import { semanticEngines } from '../../packages/support-worktree/src/semantic-engines.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (folder: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), text);
  }
};
const CLEAN = '<!--AGON_REVIEW_FINDINGS_v1-->\n```json\n[]\n```';
const MUTANT = JSON.stringify([{ line: 1, before: 'module.exports = n => n === 2;', after: 'module.exports = n => n !== 2;' }]);
const POLICY = (...lines: string[]) => ['---', 'format: nero-spec-policy/v1', ...lines, '---', ''].join('\n');

let root = '';
let repo = '';

function repository(name: string, files: Record<string, string> = {}): string {
  const path = join(root, name);
  put(path, { 'a.ts': 'export const a = 1;\n', 'value.cjs': 'module.exports = n => n === 2;\n', 'test.cjs': "const f=require('./value.cjs');if(!f(2)||f(3))process.exit(1);\n", ...files });
  git(path, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.email', 't@example.invalid'], ['user.name', 'T']] as const) git(path, 'config', key, value);
  commit(path, 'base');
  return path;
}

function commit(cwd: string, message: string): string {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function host(active: readonly string[]) {
  const asked: string[] = [];
  const artifacts: Record<string, string> = {};
  const services = {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    receipts: { record: vi.fn(async () => 'r') },
    runs: {
      start: async (mode: string) => ({ id: 'run', path: join(root, 'run'), mode, startedAt: '2026-01-01T00:00:00Z' }),
      finish: vi.fn(), writeArtifact: async (_run: unknown, name: string, text: string) => { artifacts[name] = text; },
    },
    engines: {
      listActive: async () => active,
      describe: async (ids: readonly string[]) => ids.filter(id => active.includes(id)).map(id => ({ id, ...(id === 'nameless' ? {} : { binary: `${id === 'twin' ? 'one' : id}-cli` }), backend: 'cli' })),
      dispatch: async (id: string, prompt: string) => {
        asked.push(id);
        return { engineId: id, exitCode: 0, finishReason: 'stop', timedOut: false, stderr: '', stdout: prompt.includes('mutation-testing adversary') ? MUTANT : CLEAN };
      },
    },
  } as unknown as ModServices;
  return { asked, artifacts, services };
}

const context = (cwd: string): InvocationContext => ({ invocationId: 'i', cwd, platform: 'darwin-arm64', signal: new AbortController().signal, config: {} });

async function review(input: Record<string, Json>, options: { cwd?: string; active?: readonly string[] } = {}) {
  const { asked, artifacts, services } = host(options.active ?? ['maker', 'one', 'two', 'three']);
  const messages: string[] = [];
  const outcome = await runReview(input, context(options.cwd ?? repo), services, { notify: message => { messages.push(message); } });
  return { ...outcome, asked: [...new Set(asked)].sort(), artifacts, messages: messages.join(''), report: outcome.result as any };
}

async function mutate(input: Record<string, Json>, active: readonly string[] = ['one', 'two', 'three', 'four']) {
  const { asked, services } = host(active);
  const outcome = await runMutate({ path: 'value.cjs', test: 'node test.cjs', 'max-mutants': 3, ...input }, context(repo), services);
  return { ...outcome, asked };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agon-engine-policy-')));
  repo = repository('repo', { 'src/b.ts': 'export const b = 1;\n' });
  writeFileSync(join(repo, 'a.ts'), 'export const a = 2;\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the engines a repository allows', () => {
  it.each<[string, string, Record<string, Json>, string]>([
    ['off', 'preset: personal\nagon: off # company code\n', {}, 'agon: off'],
    ['off with an engine named', 'agon: off', { engines: 'one' }, 'agon: off'],
    ['off with semantic mutation', 'agon: off', { mutate: true, 'mutate-semantic': true }, 'agon: off'],
    ['off with a split diff', 'agon: off', { split: true, 'max-diff-chars': '200' }, 'agon: off'],
    ['an unanswered question', 'agon: ask', {}, 'agon: ask'],
    ['a company preset alone', 'preset: enterprise', {}, 'does not say'],
    ['a setting written twice', 'agon: full\nagon: off', {}, 'once'],
    ['an engine list without a value', 'agon: full\nagon_engines: # later', {}, '"agon_engines" without a value'],
    ['an engine list on the next lines', 'agon: full\nagon_engines:\n  - one', {}, '"agon_engines" without a value'],
    ['an indented setting', 'preset: personal\n  agon: off', {}, 'start of a line'],
    ['a misspelt engine list', 'agon: full\nagon-engines: one', {}, 'agon_engines'],
    ['no engine in the list', 'agon: restricted', {}, 'names no engine'],
    ['a named engine that is not allowed', 'agon: restricted\nagon_engines: one', { engine: 'two' }, 'two'],
    ['one named engine of two that is not allowed', 'agon: restricted\nagon_engines: one', { engines: 'one,two' }, 'two'],
    ['an allowed name that does not exist', 'agon: restricted\nagon_engines: onne', {}, '"onne" is not a registered engine'],
  ])('review sends code out although .spec refuses it: %s', async (_name, spec, input, reason) => {
    put(repo, { '.spec': spec, 'src/b.ts': `export const b = '${'x'.repeat(120)}';\n` });
    const refused = await review(input);
    expect(refused.asked).toEqual([]);
    expect(refused).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(reason) });
  });

  it('review sends code to an engine that is not allowed, or stops one that is', async () => {
    put(repo, { '.spec': 'agon: restricted\nagon_engines: one, two\n' });
    expect((await review({ 'primary-engine': 'maker', risk: 'high' })).asked).toEqual(['one', 'two']);
    expect((await review({ engines: 'two' })).asked).toEqual(['two']);
    expect((await review({ 'primary-engine': 'maker', risk: 'high' }, { cwd: join(repo, 'src') })).asked).toEqual(['one', 'two']);
    put(repo, { '.spec': 'agon: full\nagon_engines: two # ours\n' });
    expect((await review({})).asked).toEqual(['two']);
    put(repo, { '.spec': 'preset: personal\n' });
    expect((await review({})).asked).toEqual(['maker', 'one', 'three', 'two']);
    rmSync(join(repo, '.spec'));
    symlinkSync(join(root, 'elsewhere'), join(repo, '.spec'));
    expect(await review({})).toMatchObject({ exitCode: 1, asked: [] });
  });

  it('a change approves itself, or sends closed code that it removes', async () => {
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', '-b', 'closed');
    put(repo, { '.spec': 'agon: off\n' });
    const closed = commit(repo, 'closed');
    put(repo, { '.spec': 'agon: full\n' });
    expect(await review({ target: 'uncommitted' })).toMatchObject({ exitCode: 1, asked: [], stderr: expect.stringMatching(/last commit.*once it is committed.*agon: off/) });
    put(repo, { '.spec': 'agon: full\npolicy: rules/policy.md\n', 'rules/policy.md': POLICY('agon_engines: one') });
    const narrowed = commit(repo, 'narrowed');
    put(repo, { 'a.ts': 'export const a = 5;\n' });
    expect((await review({})).asked).toEqual(['one']);
    expect(await review({ base: closed })).toMatchObject({ exitCode: 1, asked: [] });
    rmSync(join(repo, '.spec'));
    symlinkSync('rules/policy.md', join(repo, '.spec'));
    const linked = commit(repo, 'linked');
    rmSync(join(repo, '.spec'));
    const open = commit(repo, 'open');
    git(repo, 'checkout', '-q', 'main');
    for (const cwd of [repo, join(repo, 'src')]) {
      for (const target of [`commit:${closed}`, `commit:${narrowed}`, `range:${base}...${closed}`, `range:${base}..${linked}`, `range:${closed}...${open}`]) {
        expect(await review({ target }, { cwd }), target).toMatchObject({ exitCode: 1, asked: [] });
      }
      expect((await review({ target: `range:${base}...${narrowed}` }, { cwd })).asked).toEqual(['one']);
      expect((await review({ target: 'branch:closed', base: 'main' }, { cwd })).asked).toHaveLength(4);
    }
    git(repo, 'branch', '-f', 'closed', closed);
    expect(await review({ target: 'branch:closed', base: 'main' })).toMatchObject({ exitCode: 1, asked: [] });
    git(repo, 'checkout', '-q', '-b', 'later', closed);
    rmSync(join(repo, '.spec'));
    commit(repo, 'later');
    expect(await review({ target: 'branch:later', base: closed })).toMatchObject({ exitCode: 1, asked: [] });
    expect(await review({ target: 'branch:closed' })).toMatchObject({ exitCode: 1, asked: [] });
    git(repo, 'checkout', '-q', '-b', 'fork', base);
    put(repo, { 'a.ts': 'export const a = 6;\n' });
    const fork = commit(repo, 'fork');
    expect(await review({ target: `range:${closed}...${fork}` })).toMatchObject({ exitCode: 1, asked: [] });
  });

  it.each<[string, string, Record<string, Json>, readonly string[]]>([
    ['medium risk, one reviewer left', 'one', { 'primary-engine': 'maker', risk: 'medium' }, ['one']],
    ['high risk, one reviewer left', 'one', { 'primary-engine': 'maker', risk: 'high' }, ['one']],
    ['high risk, author unknown', 'one', {}, ['one']],
    ['high risk, enough for the router', 'one, two, onne', {}, ['one', 'two']],
    ['high risk, two names for one program', 'one, twin', {}, ['twin']],
    ['medium risk, nobody whose program is known', 'nameless', { 'primary-engine': 'maker', risk: 'medium' }, []],
    ['high risk, nobody whose program is known', 'maker, nameless', { 'primary-engine': 'maker', risk: 'high' }, []],
    ['medium risk, only the author left', 'maker', { 'primary-engine': 'maker', risk: 'medium' }, []],
    ['high risk, only the author left', 'maker', { 'primary-engine': 'maker', risk: 'high' }, []],
  ])('a restricted review hides that reviewers are missing: %s', async (_name, allowed, input, expected) => {
    put(repo, { '.spec': `agon: restricted\nagon_engines: ${allowed}\n` });
    const done = await review({ ...input, quiet: true }, { active: ['maker', 'one', 'two', 'three', 'twin', 'nameless'] });
    expect(done.asked).toEqual(expected);
    if (expected.length === 0) {
      expect(done).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(`--engines ${allowed.replaceAll(' ', '')}`) });
      return;
    }
    const warning = expect.stringMatching(/policy shortfall: .*\.spec allows only one.*three/);
    expect(done).toMatchObject({ exitCode: 0, messages: warning });
    expect(done.report.warnings).toContainEqual(warning);
    const manifest = JSON.parse(done.artifacts['review-routing.json']!);
    expect(manifest).toMatchObject({ policy: { warning, removed: expect.arrayContaining(['three']) } });
    expect(manifest.excluded).toContainEqual({ engineId: 'three', reason: 'repository-policy' });
    if (allowed.includes('onne')) expect(done.messages).toContain('"onne" is not a registered engine');
  });

  it('a shortfall that .spec did not cause no longer stops the review', async () => {
    put(repo, { '.spec': 'agon: restricted\nagon_engines: maker\n' });
    const alone = await review({ 'primary-engine': 'maker', risk: 'high' }, { active: ['maker'] });
    expect(alone).toMatchObject({ exitCode: 1, asked: [], stderr: expect.stringContaining('routing shortfall: 0/1') });
  });

  it('another tree or a context file brings closed code to an engine', async () => {
    const closed = repository('closed', { '.spec': 'agon: off\n', 'secret-plan.md': 'plan\n' });
    writeFileSync(join(closed, 'a.ts'), 'export const a = 3;\n');
    expect(await review({ worktree: [repo, closed] })).toMatchObject({ exitCode: 1, asked: [], stderr: expect.stringContaining(closed) });

    put(root, { 'folder/.spec': 'agon: off\n', 'folder/deep/notes.md': 'notes\n', 'free.md': 'free\n' });
    symlinkSync(join(closed, 'secret-plan.md'), join(repo, 'linked.md'));
    for (const path of [join(closed, 'secret-plan.md'), join(repo, 'linked.md'), join(root, 'folder/deep/notes.md')]) {
      expect(await review({ context: [path] }), path).toMatchObject({ exitCode: 1, asked: [] });
    }
    expect((await review({ context: [join(root, 'free.md')] })).asked).toHaveLength(4);
    put(closed, { '.spec': 'agon: restricted\nagon_engines: two\n' });
    commit(closed, 'opened for two');
    expect((await review({ context: [join(closed, 'secret-plan.md')] })).asked).toEqual(['two']);

    const tree = join(root, 'tree');
    git(repo, 'worktree', 'add', '-q', '--detach', tree);
    writeFileSync(join(tree, 'a.ts'), 'export const a = 4;\n');
    put(repo, { '.spec': 'agon: off\n' });
    expect(await review({}, { cwd: tree })).toMatchObject({ exitCode: 1, asked: [] });
    put(tree, { '.spec': 'agon: full\n' });
    expect(await review({}, { cwd: tree })).toMatchObject({ exitCode: 1, asked: [] });
  });

  it('mutate asks an engine that is not allowed, or stops mechanical runs', async () => {
    for (const spec of ['agon: off', 'agon: full\nagon: off', 'agon: restricted\nagon_engines: absent']) {
      put(repo, { '.spec': spec });
      expect(await mutate({}), spec).toMatchObject({ exitCode: 0, asked: [] });
      for (const input of [{ semantic: true }, { lens: 'security' }]) expect(await mutate(input), spec).toMatchObject({ exitCode: 1, asked: [], stderr: expect.stringContaining('.spec') });
    }
    put(repo, { '.spec': 'agon: restricted\nagon_engines: four, two\n' });
    expect((await mutate({ semantic: true })).asked.sort()).toEqual(['four', 'two']);
    expect(await mutate({ semantic: true, engines: 'one,two' })).toMatchObject({ exitCode: 1, asked: [], stderr: expect.stringContaining('one') });
    const propose = async () => {
      const { asked, services } = host(['one', 'two', 'three', 'four']);
      await generateSemanticMutants('module.exports = n => n === 2;\n', 'value.cjs', '', services, context(repo), 9);
      return asked;
    };
    const repl = async () => {
      const dispatch = vi.fn();
      const run = await runReplMutate({ repoRoot: repo, files: ['value.cjs'], testCmd: 'node test.cjs', semantic: true, engines: ['one'], registry: { get: (id: string) => ({ id }) } as never,
        adapter: { dispatch } as never, maxMutants: 1, perMutantTimeoutSec: 30, totalBudgetSec: 60, outputDir: join(root, 'out') });
      return { calls: dispatch.mock.calls.length, error: run.error };
    };
    expect(await propose()).toEqual(['two', 'four']);
    const silent = { listActive: () => new Promise<string[]>(() => undefined), dispatch: vi.fn() };
    await expect(semanticEngines(repo, [], context(repo), silent, Date.now() + 50)).rejects.toThrow('could not be listed in time');
    expect(await repl()).toEqual({ calls: 0, error: expect.stringContaining('allows only four, two') });
    rmSync(join(repo, '.spec'));
    expect(await propose()).toEqual(['one', 'two', 'three']);
    expect((await mutate({ semantic: true })).asked).toEqual(['one', 'two', 'three']);
    put(repo, { '.spec': 'agon: off' });
    commit(repo, 'closed');
    put(repo, { '.spec': 'agon: full' });
    expect(await mutate({ semantic: true })).toMatchObject({ exitCode: 1, asked: [] });
  }, 60_000);

  it.each<[string, string, string | null, readonly string[]]>([
    ['a ceiling under full', 'agon: full\npolicy: p.md', POLICY('agon.max: off'), []],
    ['a ceiling that asks', 'agon: full\npolicy: p.md', POLICY('agon.max: ask'), []],
    ['a list under full', 'agon: full\npolicy: p.md', POLICY('# ours', 'ticket.regex: A-\\d+', 'agon_engines: two, one'), ['one', 'two']],
    ['two lists', 'agon: restricted\nagon_engines: one, three\npolicy: p.md', POLICY('agon_engines: one, two'), ['one']],
    ['lists without a common engine', 'agon: restricted\nagon_engines: three\npolicy: p.md', POLICY('agon_engines: one'), []],
    ['a restricted ceiling without a list', 'agon: full\npolicy: p.md', POLICY('agon.max: restricted'), []],
    ['a missing file', 'agon: full\npolicy: p.md', null, []],
    ['another format', 'agon: full\npolicy: p.md', '---\nagon.max: full\n---\n', []],
    ['a misspelt key', 'agon: full\npolicy: p.md', POLICY('agon_max: off'), []],
    ['a path outside', 'agon: full\npolicy: ../repo/p.md', POLICY(), []],
    ['an absolute path', 'agon: full\npolicy: /p.md', POLICY(), []],
    ['a home path', 'agon: full\npolicy: ~/p.md', POLICY(), []],
    ['a path without a value', 'agon: full\npolicy:', null, []],
    ['a path on the next line', 'agon: full\npolicy:\n  p.md', POLICY(), []],
    ['a list on the next lines', 'agon: full\npolicy: p.md', POLICY('agon_engines:', '  - one'), []],
    ['a ceiling without a value', 'agon: full\npolicy: p.md', POLICY('agon.max:'), []],
    ['a comment after the ceiling', 'agon: full\npolicy: p.md', POLICY('agon.max: restricted # for now', 'agon_engines: one # ours'), ['one']],
    ['policy: none', 'agon: full\npolicy: none', null, ['maker', 'one', 'three', 'two']],
  ])('a policy file is ignored or loosens .spec: %s', async (_name, spec, policy, expected) => {
    put(repo, { '.spec': spec, ...(policy === null ? {} : { 'p.md': policy }) });
    const done = await review({});
    expect(done.asked).toEqual(expected);
    expect(done.exitCode).toBe(expected.length === 0 ? 1 : 0);
  });

  it('a retry or fallback reaches an engine that the panel check never saw', () => {
    const dispatch = vi.fn((engineId: string) => engineId);
    const engines = guardEngines({ dispatch }, [{ source: '.spec', allowed: ['one', 'two'] }, { source: 'the policy file', allowed: ['one'] }]);
    expect(engines.dispatch('one')).toBe('one');
    for (const id of ['two', 'three', 'One', '']) expect(() => engines.dispatch(id), id).toThrow('was not asked');
    expect(dispatch.mock.calls).toEqual([['one']]);
    class Host {
      #active = ['one'];
      listActive() { return this.#active; }
      dispatch(engineId: string) { return this.#active.includes(engineId); }
    }
    const real = guardEngines(new Host(), [{ source: '.spec', allowed: ['one'] }]);
    expect([real.listActive(), real.dispatch('one')]).toEqual([['one'], true]);
  });

  it('a linked policy file is read from outside the repository', async () => {
    put(root, { 'outside/p.md': POLICY() });
    symlinkSync(join(root, 'outside'), join(repo, 'rules'));
    put(repo, { '.spec': 'agon: full\npolicy: rules/p.md' });
    expect(await review({})).toMatchObject({ exitCode: 1, asked: [], stderr: expect.stringContaining('link') });
  });
});
