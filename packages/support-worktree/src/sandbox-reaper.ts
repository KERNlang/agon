import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const OSASCRIPT = '/usr/bin/osascript';
const LIMIT_MS = 10_000;

/**
 * The kernel keeps the sandbox of a process for its whole life and passes it on to its children, so it finds a child in
 * spite of a new session, name or parent. It is asked about two existing folders, because a path that does not exist is always refused.
 * The path is passed twice: `sandbox_check` is variadic, and its fourth argument is in a register on Intel but on the stack on ARM.
 */
const REAPER = `
const bind = (name, ...types) => ObjC.bindFunction(name, ['int', types]);
ObjC.bindFunction('strdup', ['void*', ['char*']]);
bind('sandbox_check', 'int', 'void*', 'int', 'void*', 'long', 'long', 'long', 'long', 'void*');
bind('proc_listallpids', 'void*', 'int');
bind('kill', 'int', 'int');
bind('getpid');
bind('usleep', 'int');
function run([inside, outside, limit]) {
  const [operation, allowed, refused] = ['file-write-data', inside, outside].map((text) => $.strdup(text));
  const check = (pid, path) => $.sandbox_check(pid, operation, 1, path, 0, 0, 0, 0, path);
  const own = $.getpid(), list = $.NSMutableData.dataWithLength(400000), started = Date.now();
  let others = new Set(), clean = 0;
  for (let pass = 1; clean < 5; pass += 1) {
    if (Date.now() - started > Number(limit)) return 'left';
    const count = $.proc_listallpids(list.mutableBytes, list.length), bytes = list.bytes;
    let found = false;
    for (let index = 0; index < count * 4; index += 4) {
      const pid = bytes[index] + bytes[index + 1] * 256 + bytes[index + 2] * 65536 + bytes[index + 3] * 16777216;
      if (pid <= 1 || pid === own || others.has(pid)) continue;
      if (check(pid, refused) === 1 && check(pid, allowed) === 0) { $.kill(pid, 9); found = true; } else others.add(pid);
    }
    clean = found || count <= 0 ? 0 : clean + 1;
    if (pass % 50 === 0) others = new Set();
    if (!found) $.usleep(2000);
  }
  return 'clean';
}`;

/**
 * macOS only. Ends every process whose sandbox lets it write to this box but not to a new folder next to it.
 * The box's parent would not do: another app's sandbox can allow everything below a folder, but not the folder itself.
 */
export function reapSandbox(box: string): void {
  const outside = mkdtempSync(join(dirname(box), 'not-the-box-'));
  try {
    const answer = execFileSync(OSASCRIPT, ['-l', 'JavaScript', '-e', REAPER, mkdtempSync(join(box, 'end-')), outside, String(LIMIT_MS)], {
      encoding: 'utf8', timeout: 2 * LIMIT_MS, stdio: ['ignore', 'pipe', 'pipe'], env: {},
    });
    if (answer.trim() !== 'clean') throw new Error('The sandbox could not stop all processes of a build.');
  } finally { rmSync(outside, { recursive: true, force: true }); }
}
