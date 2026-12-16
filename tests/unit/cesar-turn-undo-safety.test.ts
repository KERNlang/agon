import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTestAgonHome, setupTestAgonHome } from '../helpers/agon-home.js';
import { configSet, executeToolCall, getProjectFileStateCache, invalidateConfigCache, listSnapshots, takeSnapshot } from '@kernlang/agon-core';
import type { ToolHandler } from '@kernlang/agon-core';
import type { DispatchCallbacks } from '../../packages/cli/src/signals/dispatch.js';

const host = vi.hoisted(() => ({ cwd: '' }));
vi.mock('@kernlang/agon-core', async original => ({
  ...await original<Record<string, unknown>>(),
  resolveWorkingDir: () => host.cwd,
}));

import { bashMayMutate } from '../../packages/cli/src/cesar/bash-read-only.js';
import { createCesarToolRegistry } from '../../packages/cli/src/cesar/tools.js';
import { closeUndoSession, latestUndoTurnChangeAt, markUserTurnBoundary, noteTurnToolEvent, undoLastTurn, withTurnUndo } from '../../packages/cli/src/cesar/turn-undo.js';
import { dispatchIntent } from '../../packages/cli/src/signals/dispatch/intent-router.js';
import { detectIntent } from '../../packages/cli/src/signals/intent.js';
import { disposeProcessSurfaceAuthority, initializeProcessSurfaceAuthority } from '../../packages/cli/src/surface-authority-runtime.js';

let home = '';
let cwd = '';

const toolContext = () => ({ cwd, readFileState: (getProjectFileStateCache(cwd) as any).cache, permissionMode: 'auto', source: 'orchestrator' }) as any;
const run = async (name: string, input: Record<string, unknown>, registry = createCesarToolRegistry('undo-safety')) =>
  (await executeToolCall({ id: name, name, input }, toolContext(), registry, async () => true)).result;
const write = async (file: string, content: string) => {
  const registry = createCesarToolRegistry('undo-safety');
  if (existsSync(join(cwd, file))) await run('Read', { file_path: file }, registry);
  const result = await run('Write', { file_path: file, content }, registry);
  expect(result.ok, result.error).toBe(true);
};
const callbacks = (overrides: Record<string, unknown> = {}) => {
  const dispatch = vi.fn();
  const runAsJob = vi.fn();
  const cb = { ctx: {}, dispatch, runAsJob, lastUndoToken: null, setLastUndoToken: vi.fn(), askQuestion: async () => 'n', ...overrides } as unknown as DispatchCallbacks;
  return { cb, dispatch, runAsJob, messages: () => dispatch.mock.calls.map(([event]) => String(event.message)).join('\n') };
};
const read = (file: string) => readFileSync(join(cwd, file), 'utf8');
const failingHandler = (effect: () => void): ToolHandler => ({
  definition: { name: 'Write' },
  execute: async () => { effect(); return { ok: false, error: 'boom', content: '' }; },
}) as unknown as ToolHandler;

beforeAll(() => initializeProcessSurfaceAuthority('/tmp/agon-cesar-turn-undo-safety-authority'));
afterAll(() => disposeProcessSurfaceAuthority());
beforeEach(() => {
  home = setupTestAgonHome('turn-undo-safety');
  invalidateConfigCache();
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'turn-undo-safety-')));
  host.cwd = cwd;
});
afterEach(() => {
  closeUndoSession();
  cleanupTestAgonHome(home);
  rmSync(cwd, { recursive: true, force: true });
});

describe('snapshot storage', () => {
  it('existing world-readable snapshot storage holding file contents is locked down', () => {
    const dir = join(home, 'snapshots');
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, 'old.json'), '{}');
    chmodSync(join(dir, 'old.json'), 0o644);
    writeFileSync(join(cwd, 'a'), 'secret');
    takeSnapshot('label', cwd, ['a']);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'old.json')).mode & 0o777).toBe(0o600);
  });

  it('snapshot storage swapped for a symlink never receives file contents', () => {
    const elsewhere = join(cwd, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(home, 'snapshots'));
    writeFileSync(join(cwd, 'a'), 'secret');
    expect(() => takeSnapshot('label', cwd, ['a'])).toThrow(/not a directory owned/);
    expect(listSnapshots()).toEqual([]);
  });
});

describe('metadata drift', () => {
  it('a later chmod on an edited file refuses undo instead of reapplying old permissions', async () => {
    writeFileSync(join(cwd, 'a'), 'v0');
    chmodSync(join(cwd, 'a'), 0o644);
    markUserTurnBoundary();
    await write('a', 'v1');
    chmodSync(join(cwd, 'a'), 0o600);
    const report = undoLastTurn(cwd);
    expect(report.refused[0]?.reason).toMatch(/permissions or owner changed/);
    expect(read('a')).toBe('v1');
    expect(statSync(join(cwd, 'a')).mode & 0o777).toBe(0o600);
  });

  it('a later chmod on a created file refuses deletion', async () => {
    markUserTurnBoundary();
    await write('c', 'v1');
    chmodSync(join(cwd, 'c'), 0o600);
    expect(undoLastTurn(cwd).refused[0]?.reason).toMatch(/permissions or owner changed/);
    expect(existsSync(join(cwd, 'c'))).toBe(true);
  });

  const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());
  it.skipIf(otherGroup === undefined)('a later chgrp on an edited file refuses undo', async () => {
    writeFileSync(join(cwd, 'a'), 'v0');
    markUserTurnBoundary();
    await write('a', 'v1');
    chownSync(join(cwd, 'a'), process.getuid!(), otherGroup!);
    expect(undoLastTurn(cwd).refused[0]?.reason).toMatch(/permissions or owner changed/);
    expect(read('a')).toBe('v1');
  });

  it('undo restores the file permissions it recorded before the turn', async () => {
    writeFileSync(join(cwd, 'a'), 'v0');
    chmodSync(join(cwd, 'a'), 0o640);
    markUserTurnBoundary();
    await write('a', 'v1');
    undoLastTurn(cwd);
    expect(read('a')).toBe('v0');
    expect(statSync(join(cwd, 'a')).mode & 0o777).toBe(0o640);
  });
});

describe('shell command classification', () => {
  it.each([
    'rm x', 'cp a b', 'mv a b', 'mkdir d', 'truncate -s0 a', "sed -i '' s/a/b/ f", 'perl -i -pe s/a/b/ f', 'npm test', 'FOO=1 cat a', '/bin/rm x', 'tee x', 'awk 1 f',
    'git show --textconv HEAD:a', 'git log --show-signature', 'git branch 123&>/dev/null', 'git branch \"123\">/dev/null', 'git diff --output=x', 'git branch -D main', 'git branch new', 'git -c core.pager=evil status', 'git stash', 'git commit -m x',
    'rg --pre ./evil x', 'fd -x rm', 'find . -delete', 'find . -exec rm {} ;', 'sort -o a b',
    'cat a; rm b', 'cat a && rm b', 'cat a || rm b', 'cat a | tee b', 'cat a & rm b', 'echo hi\nrm x', 'echo hi > x', 'echo hi >> x', 'cat < a',
    'echo $(rm x)', 'echo `rm x`', 'echo "$(rm x)"', 'cat <(rm x)', 'echo $X', 'echo "unterminated', 'ls 2>/dev/nullx',
  ])('unproven command %j counts as a possible file change', (command) => {
    expect(bashMayMutate(command)).toBe(true);
  });

  it.each([
    'sort {-o,out} in', 'sort {"-o",out} in', 'sort -{n..o} out in', 'find . {-delete,-name} x',
    'sort *', 'sort ?oout in', 'sort -?out in', 'sort ""*', 'find . *', 'git diff *', 'sed -n 1p *',
    "echo hi # '\nrm x #'", '"c\\at" a', 'cat\u00a0a', 'cat\va', '\u00a0cat a',
  ])('shell expansion in %j hides a file change behind a read-only command', (command) => {
    expect(bashMayMutate(command)).toBe(true);
  });

  it.each([
    'tree -o out', 'tree -oout', 'tree -ao out', 'tree -H . -L 1 -R', 'sort --o out in', 'sort --ou=out in', 'file -0C -m a', 'file --comp -m a', 'fd -0x rm',
  ])('bundled or shortened option in %j writes or runs something while looking read-only', (command) => {
    expect(bashMayMutate(command)).toBe(true);
  });

  it.each([
    'ls {a,b}', 'cat *.md', 'rg foo src/{a,b} src/*.ts', "find . -name '*.{ts,js}'", 'find . -name {}', 'sort \\{-o,out\\} in', 'git show HEAD@{1}', 'git log @{u}..HEAD', "jq '{a, b}' f", 'grep "a\\.b" f', "ls # isn't run", 'tree -a -L 2 --noreport',
    'fd -ejsx', 'fd -Htx', 'fd -e tsx',
    'ls -la', 'cat a b', 'git status', 'git log --oneline -5', 'git diff HEAD', 'git branch', 'git branch --show-current', 'rg "a|b" src', "grep 'x > y' f",
    'ls 2>/dev/null', 'cat a 2>&1 | head -5', 'find . -name "*.ts"', 'sed -n 1,20p f', 'cd src && ls', 'echo "a;b"', '',
  ])('proven read-only command %j raises no warning', (command) => {
    expect(bashMayMutate(command)).toBe(false);
  });

  it.each([['braces', `sort -${'{'.repeat(60_000)}`], ['spaces', `ls a${' '.repeat(60_000)}b`]])('a command with many %s does not freeze the session while it is classified', (_name, command) => {
    const started = performance.now();
    bashMayMutate(command);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('a long shell command is not retained in full in the undo report', async () => {
    markUserTurnBoundary();
    noteTurnToolEvent('Bash', 'running', undefined, { command: `npm run x -- ${'y'.repeat(5000)}` }, cwd, 'long');
    expect(undoLastTurn(cwd).bashCommands[0].length).toBeLessThanOrEqual(200);
  });
});

describe('tool event lifecycle', () => {
  it('an engine write that fails after a partial change retains its warning', () => {
    writeFileSync(join(cwd, 'x'), 'original');
    markUserTurnBoundary();
    noteTurnToolEvent('Edit', 'running', undefined, { file_path: 'x' }, cwd, 'id1');
    writeFileSync(join(cwd, 'x'), 'partial');
    noteTurnToolEvent('Edit', 'error', undefined, undefined, cwd, 'id1');
    expect(undoLastTurn(cwd).untrackedWrites).toEqual(['x']);
    expect(read('x')).toBe('partial');
  });

  it('a second successful write to the same path keeps its warning when the first errors', () => {
    markUserTurnBoundary();
    noteTurnToolEvent('Edit', 'running', undefined, { file_path: 'x' }, cwd, 'id1');
    noteTurnToolEvent('Edit', 'done', undefined, { file_path: 'x' }, cwd, 'id2');
    noteTurnToolEvent('Edit', 'error', undefined, undefined, cwd, 'id1');
    expect(undoLastTurn(cwd).untrackedWrites).toEqual(['x']);
  });

  it('an adapter reusing a tool-call id in the next turn still records that turn\'s write', () => {
    markUserTurnBoundary();
    noteTurnToolEvent('Edit', 'running', undefined, { file_path: 'a' }, cwd, 'reused');
    markUserTurnBoundary();
    noteTurnToolEvent('Edit', 'running', undefined, { file_path: 'b' }, cwd, 'reused');
    expect(undoLastTurn(cwd).untrackedWrites).toEqual(['b']);
    expect(undoLastTurn(cwd).untrackedWrites).toEqual(['a']);
  });

  it('a shell command that fails stays reported because it may have changed files first', () => {
    markUserTurnBoundary();
    noteTurnToolEvent('Bash', 'running', undefined, { command: 'rm x && false' }, cwd, 'id1');
    noteTurnToolEvent('Bash', 'error', undefined, undefined, cwd, 'id1');
    expect(undoLastTurn(cwd).bashCommands).toEqual(['rm x && false']);
  });

  it('a shell command the user rejected never ran, so it is not reported', () => {
    markUserTurnBoundary();
    noteTurnToolEvent('Bash', 'running', undefined, { command: 'rm x' }, cwd, 'id1');
    noteTurnToolEvent('Bash', 'rejected', undefined, undefined, cwd, 'id1');
    expect(undoLastTurn(cwd).status).toBe('empty');
  });
});

describe('turn history', () => {
  const fillHistory = async () => {
    configSet('undoMaxTurns', 2);
    invalidateConfigCache();
    for (const file of ['a', 'b']) {
      markUserTurnBoundary();
      await write(file, 'v1');
    }
  };
  const failEdit = (file: string) => withTurnUndo(failingHandler(() => {})).execute({ file_path: file }, toolContext());

  it.each<[string, () => unknown]>([
    ['rejected', () => noteTurnToolEvent('Edit', 'rejected', undefined, { file_path: 'x' }, cwd, 'id')],
    ['failed', () => noteTurnToolEvent('Edit', 'error', undefined, { file_path: 'x' }, cwd, 'id')],
    ['started, then rejected', () => ['running', 'rejected'].forEach((status) => noteTurnToolEvent('Edit', status, undefined, { file_path: 'x' }, cwd, 'id'))],
    ['attempted and failed without a change', () => failEdit('x')],
  ])('an edit that was %s evicts no undoable turn and does not merge the next write into the previous turn', async (_name, event) => {
    await fillHistory();
    markUserTurnBoundary();
    await event();
    latestUndoTurnChangeAt();
    expect(undoLastTurn(cwd)).toMatchObject({ removed: ['b'], remainingTurns: 1, droppedTurns: 0 });
    await write('b', 'v1');
    markUserTurnBoundary();
    await event();
    latestUndoTurnChangeAt();
    await write('c', 'v1');
    expect(undoLastTurn(cwd).removed).toEqual(['c']);
    expect(undoLastTurn(cwd).removed).toEqual(['b']);
  });

  it('/undo refused in another workspace drops no turns', async () => {
    await fillHistory();
    markUserTurnBoundary();
    await write('c', 'v1');
    const elsewhere = join(cwd, 'elsewhere');
    mkdirSync(elsewhere);
    expect(undoLastTurn(elsewhere)).toMatchObject({ status: 'other-workspace', droppedTurns: 0 });
    configSet('undoMaxTurns', 3);
    invalidateConfigCache();
    expect(['c', 'b', 'a'].map(() => undoLastTurn(cwd).removed)).toEqual([['c'], ['b'], ['a']]);
  });

  it('a rejection in a new turn does not erase the warning an earlier turn holds under the same tool-call id', () => {
    markUserTurnBoundary();
    noteTurnToolEvent('Edit', 'running', undefined, { file_path: 'a' }, cwd, 'reused');
    markUserTurnBoundary();
    noteTurnToolEvent('Edit', 'rejected', undefined, undefined, cwd, 'reused');
    expect(undoLastTurn(cwd).untrackedWrites).toEqual(['a']);
  });
});

describe('overlapping edits of one file', () => {
  const startEdit = () => {
    let settle!: (ok: boolean) => void;
    const result = new Promise<boolean>((resolve) => { settle = resolve; });
    const handler = { definition: { name: 'Write' }, execute: async () => ({ ok: await result, content: '' }) } as unknown as ToolHandler;
    const done = withTurnUndo(handler).execute({ file_path: 'blob' }, toolContext());
    return async (ok: boolean) => { settle(ok); await done; };
  };

  it.each([
    ['both fail without a change', false, false, 'empty'],
    ['the first succeeds', true, false, 'undone'],
    ['the second succeeds', false, true, 'undone'],
    ['the first fails after a change', 'partial', false, 'undone'],
  ])('a binary file is listed as not undoable only if an edit took effect: %s', async (_name, first, second, status) => {
    writeFileSync(join(cwd, 'blob'), Buffer.from([0, 1]));
    markUserTurnBoundary();
    const finishFirst = startEdit();
    const finishSecond = startEdit();
    if (first === 'partial') writeFileSync(join(cwd, 'blob'), 'partial');
    await finishFirst(first === true);
    await finishSecond(second);
    const report = undoLastTurn(cwd);
    expect(report.status).toBe(status);
    expect(report.notUndoable).toHaveLength(status === 'empty' ? 0 : 1);
  });

  it('a failed no-op after a successful binary write is not reported as a failed edit that changed the file', async () => {
    writeFileSync(join(cwd, 'blob'), Buffer.from([0, 1]));
    markUserTurnBoundary();
    const finishFirst = startEdit();
    const finishSecond = startEdit();
    writeFileSync(join(cwd, 'blob'), 'written');
    await finishFirst(true);
    await finishSecond(false);
    const report = undoLastTurn(cwd);
    expect(report.notUndoable).toHaveLength(1);
    expect(report.failedButChanged).toEqual([]);
  });

  it.each([false, true])('a user change between two overlapping edits survives undo, whether the second edit succeeds or not: %s', async (secondSucceeds) => {
    writeFileSync(join(cwd, 'blob'), 'original');
    markUserTurnBoundary();
    const finishFirst = startEdit();
    const finishSecond = startEdit();
    writeFileSync(join(cwd, 'blob'), 'cesar');
    await finishFirst(true);
    writeFileSync(join(cwd, 'blob'), 'my own work');
    await finishSecond(secondSucceeds);
    const report = undoLastTurn(cwd);
    expect(report.refused).toEqual([{ path: 'blob', reason: expect.stringContaining('at the same time') }]);
    expect(report.failedButChanged).toEqual([]);
    expect(read('blob')).toBe('my own work');
  });

  it.each([true, false])('the write of an edit that is still running is not blamed on the user when a third edit starts and returns %s', async (thirdSucceeds) => {
    writeFileSync(join(cwd, 'blob'), 'original');
    markUserTurnBoundary();
    const finishFirst = startEdit();
    writeFileSync(join(cwd, 'blob'), 'first');
    await finishFirst(true);
    const finishSecond = startEdit();
    writeFileSync(join(cwd, 'blob'), 'second');
    const finishThird = startEdit();
    await finishThird(thirdSucceeds);
    await finishSecond(true);
    expect(undoLastTurn(cwd).refused).toEqual([{ path: 'blob', reason: expect.not.stringContaining('another program') }]);
  });

  it('a partial write of a failed overlapping edit is not hidden when the file has no snapshot', async () => {
    configSet('undoMaxTotalBytes', 1500);
    invalidateConfigCache();
    writeFileSync(join(cwd, 'old'), 'o'.repeat(1000));
    writeFileSync(join(cwd, 'blob'), 'b'.repeat(1000));
    markUserTurnBoundary();
    await write('old', 'old-edited');
    const finishFirst = startEdit();
    const finishSecond = startEdit();
    writeFileSync(join(cwd, 'blob'), 'written');
    await finishFirst(true);
    writeFileSync(join(cwd, 'blob'), 'partial write');
    await finishSecond(false);
    expect(undoLastTurn(cwd).failedButChanged).toEqual(['blob']);
  });

  it('two failed no-op edits do not evict an older snapshot at the storage cap', async () => {
    configSet('undoMaxTotalBytes', 1500);
    invalidateConfigCache();
    writeFileSync(join(cwd, 'old'), 'o'.repeat(1000));
    writeFileSync(join(cwd, 'blob'), 'b'.repeat(1000));
    markUserTurnBoundary();
    await write('old', 'old-edited');
    markUserTurnBoundary();
    const finishFirst = startEdit();
    const finishSecond = startEdit();
    await finishFirst(false);
    await finishSecond(false);
    expect(undoLastTurn(cwd).restored).toEqual(['old']);
  });
});

describe('failed edits', () => {
  it('a failed edit that left the file alone does not create an undoable turn', async () => {
    writeFileSync(join(cwd, 'a'), 'v0');
    markUserTurnBoundary();
    noteTurnToolEvent('Write', 'running', undefined, { file_path: 'a' }, cwd);
    await withTurnUndo(failingHandler(() => {})).execute({ file_path: 'a' }, toolContext());
    expect(undoLastTurn(cwd).status).toBe('empty');
  });

  it('a failed edit that did change the file is reported and restored', async () => {
    writeFileSync(join(cwd, 'a'), 'v0');
    markUserTurnBoundary();
    await withTurnUndo(failingHandler(() => writeFileSync(join(cwd, 'a'), 'partial'))).execute({ file_path: 'a' }, toolContext());
    const report = undoLastTurn(cwd);
    expect(report.failedButChanged).toEqual(['a']);
    expect(read('a')).toBe('v0');
  });

  it('a failed no-op does not evict history when its snapshot would exceed the cap', async () => {
    configSet('undoMaxTotalBytes', 1500);
    invalidateConfigCache();
    writeFileSync(join(cwd, 'old'), 'o'.repeat(1000));
    writeFileSync(join(cwd, 'doomed'), 'd'.repeat(1000));
    markUserTurnBoundary();
    await write('old', 'old-edited');
    markUserTurnBoundary();
    await withTurnUndo(failingHandler(() => {})).execute({ file_path: 'doomed' }, toolContext());
    expect(undoLastTurn(cwd).restored).toEqual(['old']);
    expect(read('old')).toBe('o'.repeat(1000));
  });

  it.each([false, true])('evicts the oldest snapshot only after a real change, even when the edit fails: %s', async (fails) => {
    configSet('undoMaxTotalBytes', 1500);
    invalidateConfigCache();
    writeFileSync(join(cwd, 'old'), 'o'.repeat(1000));
    writeFileSync(join(cwd, 'new'), 'n'.repeat(1000));
    markUserTurnBoundary();
    await write('old', 'old-edited');
    markUserTurnBoundary();
    if (fails) await withTurnUndo(failingHandler(() => writeFileSync(join(cwd, 'new'), 'partial'))).execute({ file_path: 'new' }, toolContext());
    else await write('new', 'new-edited');
    const report = undoLastTurn(cwd);
    expect(report.restored).toEqual(['new']);
    expect(report.droppedTurns).toBe(1);
    expect(report.failedButChanged).toEqual(fails ? ['new'] : []);
    expect(read('new')).toBe('n'.repeat(1000));
    expect(read('old')).toBe('old-edited');
    expect(undoLastTurn(cwd).status).toBe('empty');
  });

  it('a blob from a failed first edit does not evict a valid older turn', async () => {
    configSet('undoMaxTotalBytes', 2500);
    invalidateConfigCache();
    writeFileSync(join(cwd, 'old'), 'o'.repeat(1000));
    markUserTurnBoundary();
    await write('old', 'old-edited');
    writeFileSync(join(cwd, 'doomed'), 'd'.repeat(1000));
    markUserTurnBoundary();
    await withTurnUndo(failingHandler(() => {})).execute({ file_path: 'doomed' }, toolContext());
    writeFileSync(join(cwd, 'next'), 'n'.repeat(1000));
    markUserTurnBoundary();
    await write('next', 'next-edited');
    undoLastTurn(cwd);
    undoLastTurn(cwd);
    expect(read('old')).toBe('o'.repeat(1000));
  });
});

describe('/undo branches', () => {
  const undoDir = () => join(home, 'undo');
  const plantPatch = (token: string, mtime: Date) => {
    mkdirSync(undoDir(), { recursive: true });
    const path = join(undoDir(), `${token}.patch`);
    writeFileSync(path, 'not a patch\n');
    utimesSync(path, mtime, mtime);
  };

  it('a patch older than the last turn does not take precedence and overwrite the turn', async () => {
    writeFileSync(join(cwd, 'a'), 'v0');
    plantPatch('older', new Date(Date.now() - 60_000));
    markUserTurnBoundary();
    await write('a', 'v1');
    const { cb, messages } = callbacks({ lastUndoToken: 'older' });
    await dispatchIntent(detectIntent('/undo'), '/undo', cb);
    expect(read('a')).toBe('v0');
    expect(messages()).toContain('Undo of last turn');
  });

  it('a stale patch token whose file is gone does not make the turn stack unreachable', async () => {
    writeFileSync(join(cwd, 'a'), 'v0');
    markUserTurnBoundary();
    await write('a', 'v1');
    const setLastUndoToken = vi.fn();
    const { cb, messages } = callbacks({ lastUndoToken: 'gone', setLastUndoToken });
    await dispatchIntent(detectIntent('/undo'), '/undo', cb);
    expect(read('a')).toBe('v0');
    expect(setLastUndoToken).toHaveBeenCalledWith(null);
    expect(messages()).toContain('Undo of last turn');
  });

  it('declining a named checkpoint leaves later edits untouched', async () => {
    writeFileSync(join(cwd, 'a'), 'v0');
    const snapshot = takeSnapshot('label', cwd, ['a']);
    writeFileSync(join(cwd, 'a'), 'user edit');
    const { cb, messages } = callbacks({ askQuestion: async () => 'n' });
    await dispatchIntent(detectIntent(`/undo ${snapshot.id}`), `/undo ${snapshot.id}`, cb);
    expect(read('a')).toBe('user edit');
    expect(messages()).toContain('not reverted');
  });

  it('a running job blocks /undo so it cannot race the writes of that job', async () => {
    writeFileSync(join(cwd, 'a'), 'v0');
    markUserTurnBoundary();
    await write('a', 'v1');
    const { cb, messages } = callbacks({ jobManager: { running: () => [{ id: '1' }] } });
    await dispatchIntent(detectIntent('/undo'), '/undo', cb);
    expect(read('a')).toBe('v1');
    expect(messages()).toContain('still running');
  });

  it.each([['undo', 'intentVariants:0064'], ['commit', 'intentVariants:0017']])('mod-routed /%s stays out of the job path where it would fail for lack of approval', async (publicId, registryId) => {
    const { cb, runAsJob } = callbacks();
    const eventBus = { emit: vi.fn(async () => {}) };
    await dispatchIntent({ type: publicId, _modSurface: { publicId, registryId, kind: 'intent', value: {} } }, `/${publicId}`, { ...cb, eventBus } as unknown as DispatchCallbacks);
    expect(runAsJob).not.toHaveBeenCalled();
    expect(eventBus.emit.mock.calls.filter(([name]: any) => name === 'post:dispatch')).toHaveLength(1);
  });
});
