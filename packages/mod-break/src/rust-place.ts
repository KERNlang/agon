import { dirname, relative } from 'node:path';

import { copyFor } from './build-copy.js';
import type { BuildCopy } from './build-copy.js';
import type { SourceTree } from './bundle.js';
import type { Runner } from './execute.js';
import { packageFolder, PROGRAM_NAME, readPackage } from './rust-build.js';
import type { CargoTarget, RustPackage } from './rust-build.js';
import { findRust } from './rust-toolchain.js';
import type { RustToolchain } from './rust-toolchain.js';

/** One way to build a file: its library or one of its programs, with or without all features. */
export interface Variant { readonly target: CargoTarget; readonly allFeatures: boolean }

export interface Place { readonly toolchain: RustToolchain; readonly copy: BuildCopy; readonly pack: RustPackage; readonly variants: readonly Variant[] }

const places = new WeakMap<SourceTree, Map<string, Place>>();

export const programOf = (target: CargoTarget): string => isLibrary(target) ? PROGRAM_NAME : target.name;
export const isLibrary = ({ kind }: CargoTarget): boolean => kind.some((entry) => ['lib', 'rlib', 'dylib'].includes(entry));

/** The library and programs that could contain the file, the likeliest first. A text says why there are none. */
function targetsOf(copy: BuildCopy, { manifest }: RustPackage, path: string): CargoTarget[] | string {
  const sourceOf = (target: CargoTarget): string => relative(copy.folder, target.src_path);
  const rooted = manifest.targets.filter((target) => isLibrary(target) || target.kind.includes('bin'));
  const own = rooted.filter((target) => sourceOf(target) === path);
  if (own.length > 0) return own;
  const inside = rooted.filter((target) => path.startsWith(`${dirname(sourceOf(target))}/`) || dirname(sourceOf(target)) === '.');
  if (inside.length > 0) return inside.sort((left, right) => Number(isLibrary(right)) - Number(isLibrary(left)));
  const other = manifest.targets.find((target) => target.kind.some((kind) => ['proc-macro', 'cdylib', 'staticlib'].includes(kind)));
  if (other) return `its package is built only as ${other.kind.join(' and ')}, which no other Rust code can use`;
  return 'it belongs to no library or program of its package';
}

export async function placeOf(tree: SourceTree, path: string, runner: Runner): Promise<Place | string> {
  const known = places.get(tree) ?? new Map<string, Place>();
  places.set(tree, known);
  const found = known.get(path);
  if (found) return found;
  const folder = packageFolder(tree, path);
  if (folder === null) return 'no Cargo.toml was found above it';
  const toolchain = findRust(tree, folder);
  if (typeof toolchain === 'string') return toolchain;
  const copy = copyFor(runner, 'rust');
  const pack = await readPackage(toolchain, tree, copy, runner, folder);
  if (typeof pack === 'string') return pack;
  const targets = targetsOf(copy, pack, path);
  if (typeof targets === 'string') return targets;
  const place = { toolchain, copy, pack, variants: [false, true].flatMap((allFeatures) => targets.map((target) => ({ target, allFeatures }))) };
  known.set(path, place);
  return place;
}

/** The next build of the file starts with the variant that worked. */
export function rememberVariant(tree: SourceTree, path: string, place: Place, variant: Variant): void {
  places.get(tree)!.set(path, { ...place, variants: [variant] });
}
