import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SourceTree } from '../../packages/mod-break/src/bundle.js';
import { csharpTestFile } from '../../packages/mod-break/src/csharp-test-file.js';
import { readSourceFiles } from '../../packages/mod-break/src/program-files.js';
import type { SavedReplay } from '../../packages/mod-break/src/replay.js';
import type { Rule } from '../../packages/mod-break/src/rules.js';
import { findRust } from '../../packages/mod-break/src/rust-toolchain.js';

const SECRET = 'host-secret-value';

describe('files of a repository under test', () => {
  let root: string;
  let repo: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'break-contained-'));
    repo = join(root, 'repo');
    mkdirSync(repo);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('content of a host file gets into a message or a kept test through a link', () => {
    const outside = join(root, 'outside');
    writeFileSync(outside, SECRET);
    symlinkSync(outside, join(repo, 'rust-toolchain'));
    const found = findRust({ root: repo, repoRoot: repo, files: new Set(['rust-toolchain']) } as unknown as SourceTree, '.');
    expect(JSON.stringify(found)).not.toContain(SECRET);

    writeFileSync(outside, `using Host.${SECRET.replaceAll('-', '_')};\n`);
    symlinkSync(outside, join(repo, 'Stock.cs'));
    writeFileSync(join(repo, 'Tests.csproj'), '<PackageReference Include="xunit" />');
    const rule = { file: 'Stock.cs', statement: '', setup: '', check: '', teardown: '', declarations: '', steps: [] } as unknown as Rule;
    expect(csharpTestFile(rule, { rule } as unknown as SavedReplay, repo, repo, 'r1').source).not.toContain(SECRET.replaceAll('-', '_'));
  });

  it('login of a package registry gets into the sandbox', () => {
    const files = ['.cargo/credentials', '.cargo/credentials.toml', 'NuGet.config', 'src/nuget.CONFIG', 'NuGet.Config', 'src/App.config'];
    for (const path of files) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), SECRET);
    }
    expect(Object.keys(readSourceFiles(repo, files))).toEqual(['src/App.config']);

    const settings = '.cargo/config.toml';
    writeFileSync(join(repo, settings), `[registries]\nown = { index = "https://x", token = "${SECRET}" }\n[registries.two]\ntoken = '${SECRET}'\n[source.crates-io]\nreplace-with = "vendored"\n`);
    const copied = Buffer.from(readSourceFiles(repo, [settings])[settings]!, 'base64').toString('utf8');
    expect(copied).not.toContain(SECRET);
    expect(copied).toContain('replace-with = "vendored"');
  });
});
