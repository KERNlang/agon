import { extname } from 'node:path';

import { isBuildScript, isMutationTestFile, LANGUAGE_PROFILES, profileFor } from '@kernlang/agon-support-worktree';

import { CSHARP_SUPPORT } from './csharp-language.js';
import { GO_SUPPORT } from './go-language.js';
import { JS_SUPPORT } from './js-language.js';
import { PYTHON_SUPPORT } from './python-language.js';
import { RUST_SUPPORT } from './rust-language.js';
import type { LanguageSupport } from './language.js';

const SUPPORTED: readonly LanguageSupport[] = [JS_SUPPORT, PYTHON_SUPPORT, GO_SUPPORT, RUST_SUPPORT, CSHARP_SUPPORT];

/** A file type that is missing here is reported as not tested, which is the safe mistake. */
const NOT_CODE = new Set([
  '.md', '.mdx', '.txt', '.rst', '.adoc', '.json', '.jsonc', '.json5', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env',
  '.properties', '.plist', '.csproj', '.config', '.sln', '.slnx', '.props', '.targets', '.resx', '.editorconfig', '.xml', '.csv', '.tsv', '.log', '.lock', '.sum', '.mod', '.map', '.snap', '.patch', '.diff',
  '.css', '.scss', '.less', '.html', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.woff', '.woff2', '.ttf',
]);
const DECLARATIONS = /\.d\.[cm]?ts$|(^|\/)node_modules\//;

export const supportFor = (path: string): LanguageSupport | undefined => {
  const id = profileFor(path)?.id;
  return SUPPORTED.find((language) => language.id === id);
};

export function supportOf(path: string): LanguageSupport {
  const language = supportFor(path);
  if (!language) throw new Error(`Agon cannot run rules for ${extname(path)} files yet`);
  return language;
}

export function supportById(id: string): LanguageSupport {
  const language = SUPPORTED.find((entry) => entry.id === id);
  if (!language) throw new Error(`Agon cannot run rules for the language ${JSON.stringify(id)}`);
  return language;
}

export function supportsOf(paths: readonly string[]): LanguageSupport[] {
  return [...new Set(paths.map(supportOf))];
}

export const profileExtensions = (id: string): readonly string[] => LANGUAGE_PROFILES.find((profile) => profile.id === id)!.extensions;

export type FileKind = 'testable' | 'no-runner' | 'not-code';

export function kindOf(path: string): FileKind {
  if (DECLARATIONS.test(path) || isMutationTestFile(path) || isBuildScript(path)) return 'not-code';
  if (supportFor(path)) return 'testable';
  const extension = extname(path).toLowerCase();
  return extension === '' || NOT_CODE.has(extension) ? 'not-code' : 'no-runner';
}

export function withBuildTools<T>(action: () => Promise<T>): Promise<T> {
  return SUPPORTED.reduce((inner, language) => () => language.session(inner), action)();
}
