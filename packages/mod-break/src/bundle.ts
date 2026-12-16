import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build, stop } from 'esbuild-wasm';
import type { Loader, OnResolveArgs, OnResolveResult, Plugin, PluginBuild } from 'esbuild-wasm';

import { workspacePackageDirs } from '@kernlang/agon-support-worktree';

import { readContainedText } from './contained-read.js';
import { git } from './git.js';
import { HARNESS_IMPORT, MODULE_PREFIX, RULE_IMPORT } from './rule-source.js';

export interface SourceTree {
  /** Real path of the throwaway checkout. */
  readonly root: string;
  /** Files Git tracks at the checked-out commit, plus the files of the target diff. */
  readonly files: ReadonlySet<string>;
  /** Changed modules: the only repository files a rule may import itself. */
  readonly importable: ReadonlySet<string>;
  readonly workspaces: Readonly<Record<string, string>>;
  readonly repoRoot: string;
}

export type BundleResult =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly reason: string };

const LOADERS: Readonly<Record<string, Loader>> = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'jsx', '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx', '.json': 'json',
};
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const BUILTINS = new Set(builtinModules);
const FAST_CHECK = join(dirname(createRequire(import.meta.url).resolve('fast-check/package.json')), 'lib', 'fast-check.js');
const HARNESS = [new URL('./harness.js', import.meta.url), new URL('./harness.ts', import.meta.url)].map((url) => fileURLToPath(url)).find(existsSync);

// CommonJS globals are put on globalThis instead of being declared, so they cannot clash with names in the bundled code.
const BANNER = `import { createRequire as __agonCreateRequire } from 'node:module';
import { fileURLToPath as __agonFileURLToPath } from 'node:url';
globalThis.require = __agonCreateRequire(import.meta.url);
globalThis.__filename = __agonFileURLToPath(import.meta.url);
globalThis.__dirname = __agonFileURLToPath(new URL('.', import.meta.url));
`;

export function readSourceTree(
  repoRoot: string, checkout: string, commit: string, diffFiles: readonly string[], importable: readonly string[],
): SourceTree {
  const tracked = git(repoRoot, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit]).split('\0').filter(Boolean);
  return {
    root: checkout, repoRoot, files: new Set([...tracked, ...diffFiles]), importable: new Set(importable),
    workspaces: workspacePackageDirs(checkout),
  };
}

const isInside = (root: string, path: string): boolean => path.startsWith(root.endsWith(sep) ? root : root + sep);

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function exportTargets(value: unknown): string[] {
  if (typeof value === 'string') return value.endsWith('.d.ts') ? [] : [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([condition, nested]) => condition === 'types' ? [] : exportTargets(nested));
}

/** As in Node, the pattern with the longest text before its star wins. */
function mappedTargets(exported: Readonly<Record<string, unknown>>, subpath: string): string[] {
  if (Object.hasOwn(exported, subpath)) return exportTargets(exported[subpath]);
  const fits = ([before, after = '']: readonly string[]) => subpath.startsWith(before!) && subpath.endsWith(after) && subpath.length >= before!.length + after.length;
  const pattern = Object.keys(exported).filter((key) => key.includes('*') && fits(key.split('*'))).sort((left, right) => right.indexOf('*') - left.indexOf('*'))[0];
  if (pattern === undefined) return [];
  const [before, after = ''] = pattern.split('*') as [string, string?];
  return exportTargets(exported[pattern]).map((target) => target.replaceAll('*', () => subpath.slice(before.length, subpath.length - after.length)));
}

/** Maps a workspace package to its checked-out source. Its installed copy is a link to a checkout with another, built version. */
function workspaceSource(tree: SourceTree, specifier: string): string | null | undefined {
  const name = Object.keys(tree.workspaces).find((candidate) => specifier === candidate || specifier.startsWith(`${candidate}/`));
  if (name === undefined) return undefined;
  const folder = join(tree.root, tree.workspaces[name]!);
  const subpath = `.${specifier.slice(name.length)}`;
  let manifest: { exports?: unknown; module?: unknown; main?: unknown } = {};
  try { manifest = JSON.parse(readContainedText(tree.root, join(tree.workspaces[name]!, 'package.json')) ?? '') as typeof manifest; } catch { /* fall back to src/index */ }
  const exported = manifest.exports;
  const isMap = typeof exported === 'object' && exported !== null && Object.keys(exported).some((key) => key.startsWith('.'));
  const declared = [...isMap ? mappedTargets(exported as Record<string, unknown>, subpath) : subpath === '.' ? exportTargets(exported) : [], ...subpath === '.' ? [manifest.module, manifest.main].flatMap(exportTargets) : [subpath]];
  const candidates = declared.flatMap((path) => {
    const withoutExtension = path.slice(0, path.length - extname(path).length);
    const source = withoutExtension.replace(/^(\.\/)?(dist|build|lib|out|esm|cjs)\//, './src/');
    return [...SOURCE_EXTENSIONS.map((extension) => source + extension), path, ...SOURCE_EXTENSIONS.map((extension) => withoutExtension + extension)];
  });
  if (subpath === '.') candidates.push(...SOURCE_EXTENSIONS.map((extension) => `src/index${extension}`));
  return candidates.map((path) => resolve(folder, path)).find((path) => tree.files.has(relative(tree.root, path)) && isFile(path)) ?? null;
}

function dependencyRoots(tree: SourceTree): string[] {
  return ['', ...Object.values(tree.workspaces)].flatMap((folder) => {
    try { return [realpathSync(join(tree.repoRoot, folder, 'node_modules'))]; } catch { return []; }
  });
}

function sourcePlugin(tree: SourceTree, sources: ReadonlyMap<string, string>, overrides: ReadonlyMap<string, string>): Plugin {
  const dependencies = dependencyRoots(tree);
  const agonFiles = [dirname(FAST_CHECK), realpathSync(dirname(createRequire(FAST_CHECK).resolve('pure-rand/package.json'))), dirname(HARNESS ?? '')];
  const isAgonFile = (path: string) => agonFiles.some((root) => isInside(root, path));

  const refusal = (path: string): string | null => {
    const real = realpathSync(path);
    if (isInside(tree.root, real)) {
      return tree.files.has(relative(tree.root, real)) ? null : `${relative(tree.root, real)} is neither tracked by Git nor part of the change`;
    }
    if (dependencies.some((root) => isInside(root, real)) || isAgonFile(real)) return null;
    return `${path} is outside the checked-out repository and its dependencies`;
  };

  const fromRule = (specifier: string): OnResolveResult => {
    if (specifier === 'fast-check') return { path: FAST_CHECK };
    const module = specifier.startsWith(MODULE_PREFIX) ? specifier.slice(MODULE_PREFIX.length) : null;
    if (module !== null && tree.importable.has(module)) return { path: join(tree.root, module) };
    return { errors: [{ text: `a rule may import only the changed modules and fast-check, not ${JSON.stringify(specifier)}` }] };
  };

  const fromSource = async (bundler: PluginBuild, args: OnResolveArgs): Promise<OnResolveResult | undefined> => {
    if (args.path.startsWith('.') || args.path.startsWith('/')) return undefined;
    const workspace = workspaceSource(tree, args.path);
    if (workspace === null) return { errors: [{ text: `no source file found for the workspace package ${args.path}` }] };
    if (workspace !== undefined) return { path: workspace };
    if (args.pluginData === 'agon-resolving') return undefined;
    const options = { kind: args.kind, importer: args.importer, namespace: 'file', pluginData: 'agon-resolving' };
    const found = await bundler.resolve(args.path, { ...options, resolveDir: args.resolveDir });
    if (found.errors.length === 0) return found;
    // Dependencies import optional packages that may not be installed. As in Node, that fails only when the import is reached.
    if (!isInside(tree.root, args.importer)) return { path: args.path, namespace: 'agon-missing' };
    let installed = join(tree.repoRoot, relative(tree.root, args.resolveDir));
    while (!existsSync(installed)) installed = dirname(installed);
    const fromInstalled = await bundler.resolve(args.path, { ...options, resolveDir: installed });
    return fromInstalled.errors.length > 0 && args.path === 'fast-check' ? { path: FAST_CHECK } : fromInstalled;
  };

  return {
    name: 'agon-break-sources',
    setup(bundler) {
      bundler.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return { path: args.path, namespace: 'agon-entry' };
        if (args.namespace === 'agon-rule') return fromRule(args.path);
        if (args.namespace === 'agon-entry') {
          if (args.path === HARNESS_IMPORT) return { path: HARNESS! };
          return sources.has(args.path) ? { path: args.path, namespace: 'agon-rule' } : fromRule(args.path);
        }
        if (args.path.startsWith('node:') || BUILTINS.has(args.path)) return { path: args.path, external: true };
        if (isAgonFile(args.importer)) return args.path === 'fast-check' ? { path: FAST_CHECK } : undefined;
        return fromSource(bundler, args);
      });
      bundler.onLoad({ filter: /.*/, namespace: 'agon-entry' }, (args) => ({ contents: sources.get(args.path)!, loader: 'ts', resolveDir: tree.root }));
      bundler.onLoad({ filter: /.*/, namespace: 'agon-rule' }, (args) => ({ contents: sources.get(args.path)!, loader: 'ts', resolveDir: tree.root }));
      bundler.onLoad({ filter: /.*/, namespace: 'agon-missing' }, (args) => ({
        contents: `module.exports = {}; throw new Error(${JSON.stringify(`Cannot find package ${args.path}`)});`, loader: 'js',
      }));
      bundler.onLoad({ filter: /.*/ }, (args) => {
        const reason = refusal(args.path);
        if (reason) return { errors: [{ text: `import refused: ${reason}` }] };
        const loader = LOADERS[extname(args.path)];
        if (!loader) return { errors: [{ text: `files like ${relative(tree.root, args.path)} cannot be bundled` }] };
        return { contents: overrides.get(relative(tree.root, realpathSync(args.path))) ?? readFileSync(args.path, 'utf8'), loader, resolveDir: dirname(args.path) };
      });
    },
  };
}

/** Reads and transforms code, but executes none of it. Every file that goes in passes the checks in `refusal`. */
export async function bundle(
  tree: SourceTree, entry: string, ruleCode: string | null, overrides: ReadonlyMap<string, string> = new Map(),
): Promise<BundleResult> {
  const sources = new Map([['agon-break:entry', entry], ...ruleCode === null ? [] : [[RULE_IMPORT, ruleCode] as const]]);
  try {
    const result = await build({
      entryPoints: ['agon-break:entry'], bundle: true, write: false, outfile: 'bundle.mjs', absWorkingDir: tree.root,
      platform: 'node', format: 'esm', target: 'node22', jsx: 'automatic', logLevel: 'silent', banner: { js: BANNER },
      plugins: [sourcePlugin(tree, sources, overrides)],
    });
    return { ok: true, code: result.outputFiles[0]!.text };
  } catch (error) {
    const errors = (error as { errors?: Array<{ text: string; location: { file: string; line: number } | null }> }).errors;
    const reason = errors?.slice(0, 3).map(({ text, location }) => location ? `${location.file}:${location.line}: ${text}` : text).join('; ');
    return { ok: false, reason: reason || (error instanceof Error ? error.message : String(error)) };
  }
}

let activeRuns = 0;

/** esbuild keeps a helper process alive between builds. It ends with the last run that needs it. */
export async function withBundler<T>(action: () => Promise<T>): Promise<T> {
  activeRuns += 1;
  try { return await action(); } finally {
    activeRuns -= 1;
    if (activeRuns === 0) await stop();
  }
}
