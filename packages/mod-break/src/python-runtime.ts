import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, sep } from 'node:path';

/** Found only by looking at files: an interpreter that the repository names must never start outside of the sandbox. */
export interface PythonRuntime {
  /** The interpreter as it was found, to find the same one again for a replay. */
  readonly executable: string;
  readonly program: string;
  readonly version: string;
  /** Folders of the installation that the interpreter reads. */
  readonly read: readonly string[];
  readonly sitePackages: readonly string[];
  /** For the report. */
  readonly source: string;
}

const VENV_FOLDERS = ['.venv', 'venv', 'env'];
const FRAMEWORK = /^(.*\/(Python3?)\.framework\/Versions\/(\d+\.\d+))\/bin\//;
const SHARED_PREFIXES = new Set(['/usr', '/usr/local', '/opt/homebrew']);
const HOMEBREW_PREFIXES = ['/opt/homebrew', '/usr/local'];
const OLDEST_MINOR = 8;

type Installation = Pick<PythonRuntime, 'executable' | 'program' | 'version' | 'read'> & { readonly library: string };

const PACKAGE_FOLDER = /\/lib\/python(3(?:\.\d+)?)\/(?:site|dist)-packages$/;

const isFolder = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };

/** A folder counts only under its own name, so that a link cannot open another folder to the sandbox. */
const isRealFolder = (path: string): boolean => { try { return realpathSync(path) === path && isFolder(path); } catch { return false; } };

function installationOf(executable: string): Installation | string {
  let real: string;
  try { real = realpathSync(executable); } catch { return `${executable} does not exist`; }
  const framework = FRAMEWORK.exec(real);
  const prefix = framework ? framework[1]! : dirname(dirname(real));
  const version = framework?.[3] ?? /^python(3\.\d+)$/.exec(basename(real))?.[1]
    ?? (isFolder(join(prefix, 'lib')) ? readdirSync(join(prefix, 'lib')).map((name) => /^python(3\.\d+)$/.exec(name)?.[1]).find(Boolean) : undefined);
  const library = join(prefix, 'lib', `python${version}`);
  if (!version || !existsSync(join(library, 'os.py'))) return `${executable} does not belong to a complete Python installation`;
  if (Number(version.split('.')[1]) < OLDEST_MINOR) return `Python ${version} is too old, 3.${OLDEST_MINOR} or later is needed`;
  // The program in bin of a framework only starts this one, which the sandbox would refuse.
  const program = framework ? join(prefix, 'Resources/Python.app/Contents/MacOS/Python') : real;
  if (!existsSync(program)) return `${executable} has no program`;
  const homebrew = HOMEBREW_PREFIXES.find((folder) => real.startsWith(`${folder}/Cellar/`));
  const own = framework ? [prefix] : SHARED_PREFIXES.has(prefix) ? [library] : [join(prefix, 'lib')];
  return { executable: real, program, version, library, read: [...own, ...homebrew ? [join(homebrew, 'Cellar'), join(homebrew, 'opt')] : []] };
}

function virtualEnvironment(folder: string, repoRoot: string): PythonRuntime | string | null {
  if (!existsSync(join(folder, 'pyvenv.cfg'))) return null;
  const real = realpathSync(folder);
  const found = installationOf(join(real, 'bin/python'));
  if (typeof found === 'string') return found;
  if (found.program.startsWith(realpathSync(repoRoot) + sep)) return `the interpreter of ${folder} is a file of the repository`;
  const site = join(real, 'lib', `python${found.version}`, 'site-packages');
  if (!isRealFolder(site)) return `${folder} has no packages for Python ${found.version}`;
  return { executable: found.executable, program: found.program, version: found.version, read: [...found.read, site], sitePackages: [site], source: `the virtual environment ${folder}` };
}

function systemCandidates(): string[] {
  const names = (process.env.PATH ?? '').split(':').filter((folder) => folder.startsWith('/'));
  // On macOS /usr/bin/python3 only looks up the real program, which needs services the sandbox denies.
  const stub = process.platform === 'darwin' && names.includes('/usr/bin');
  const found = names.filter((folder) => !stub || folder !== '/usr/bin').map((folder) => join(folder, 'python3')).filter((path) => existsSync(path));
  if (!stub) return found;
  try { return [...found, execFileSync('/usr/bin/xcrun', ['-f', 'python3'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim()]; }
  catch { return found; }
}

/** Checks a saved choice again, because a replay folder can come from somewhere else. */
export function restorePython({ executable, sitePackages }: Pick<PythonRuntime, 'executable' | 'sitePackages'>): PythonRuntime {
  if (typeof executable !== 'string' || !Array.isArray(sitePackages) || sitePackages.some((folder) => typeof folder !== 'string')) throw new Error('The saved program does not say which Python it needs.');
  const found = installationOf(executable);
  if (typeof found === 'string') throw new Error(`The Python of this rule is gone: ${found}`);
  const unknown = sitePackages.find((folder) => !['3', found.version].includes(PACKAGE_FOLDER.exec(folder)?.[1] ?? '') || !isRealFolder(folder));
  if (unknown !== undefined) throw new Error(`${unknown} is not a folder with packages for Python ${found.version}`);
  return { ...found, read: [...found.read, ...sitePackages], sitePackages, source: executable };
}

/** The virtual environment of the project, then the active one, then the first Python 3 on the PATH. A text says why there is none. */
export function findPython(repoRoot: string, folders: readonly string[]): PythonRuntime | string {
  for (const folder of new Set([...folders, repoRoot].flatMap((base) => VENV_FOLDERS.map((name) => join(base, name))))) {
    const found = virtualEnvironment(folder, repoRoot);
    if (found !== null) return found;
  }
  const active = process.env.VIRTUAL_ENV ? virtualEnvironment(process.env.VIRTUAL_ENV, repoRoot) : null;
  if (active !== null && typeof active !== 'string') return active;
  const problems: string[] = [];
  for (const candidate of systemCandidates()) {
    const found = installationOf(candidate);
    if (typeof found === 'string') { problems.push(found); continue; }
    // Debian keeps the packages of all versions in one folder, under another name.
    const sitePackages = [join(found.library, 'site-packages'), join(found.library, 'dist-packages'), join(dirname(found.library), 'python3/dist-packages')].filter(isRealFolder);
    return { ...found, read: [...found.read, ...sitePackages], sitePackages, source: `${candidate}, because the project has no virtual environment in ${VENV_FOLDERS.join(', ')}` };
  }
  return `no usable Python 3 was found${problems.length > 0 ? `: ${problems.join('; ')}` : ' on the PATH'}`;
}
