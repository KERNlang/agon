import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LAUNCHER } from './release-plan.mjs';

const REGISTRY = '--registry=https://registry.npmjs.org/';
const numeric = (version) => version.split('.').map(Number);
const compare = (left, right) => numeric(left).reduce((order, part, index) => order || part - numeric(right)[index], 0);

export function previousRelease(published, version) {
  return published.filter((candidate) => /^\d+\.\d+\.\d+$/.test(candidate)
    && compare(candidate, version) < 0).sort(compare).at(-1) ?? null;
}

/** Install the previous npm release, run its setup, then start and update that state with the release under test. */
export function checkUpgrade({ check, entries, env, launcher, newBinary, tarballDir, work }) {
  const root = join(work, 'upgrade');
  const home = join(root, 'home');
  const consumer = join(root, 'previous');
  mkdirSync(home, { recursive: true });
  mkdirSync(consumer, { recursive: true });
  const upgradeEnv = { ...env, HOME: home, USERPROFILE: home, AGON_HOME: join(home, '.agon'), AGON_MODULAR_HOST_ROOT: undefined,
    npm_config_cache: join(work, 'npm-cache') };
  const run = (command, args, extra = {}) => spawnSync(command, args, { cwd: consumer, env: { ...upgradeEnv, ...extra }, encoding: 'utf8',
    timeout: 10 * 60_000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const step = (id, result, passed = true) => {
    const ok = check(id, result.status === 0 && passed, `exit=${result.status}`);
    if (!ok) console.log(`${result.stdout ?? ''}${result.stderr ?? ''}${result.error?.message ?? ''}`.slice(-1500));
    return ok;
  };

  const published = run('npm', ['view', LAUNCHER, 'versions', '--json', '--loglevel=error', REGISTRY]);
  if (!step('published releases are readable', published)) return;
  const previous = previousRelease([JSON.parse(published.stdout)].flat(), launcher.version);
  if (!previous) { console.log(`SKIP upgrade: no earlier release`); return; }

  writeFileSync(join(consumer, 'package.json'), '{"name":"agon-upgrade-gate","version":"0.0.0","private":true}\n');
  if (!step(`npm install ${LAUNCHER}@${previous}`, run('npm', ['install', `${LAUNCHER}@${previous}`, '--no-audit', '--no-fund', REGISTRY]))) return;
  if (!step(`${previous} setup`, run(join(consumer, 'node_modules/.bin/agon'), ['setup', '--profile', 'minimal']))) return;

  const selectedKernel = () => {
    const host = join(home, '.agon/modular-host');
    const { generation } = JSON.parse(readFileSync(join(host, 'current-generation.json'), 'utf8'));
    return JSON.parse(readFileSync(join(host, 'generations', String(generation).padStart(16, '0'), 'generation.json'), 'utf8')).kernelVersion;
  };
  step(`starts on ${previous} state`, run(newBinary, ['doctor', 'mods']));

  const channel = JSON.parse(readFileSync(join(newBinary, '../../@kernlang/agon/release-channel.json'), 'utf8'));
  const accepted = new Set([...channel.packages, ...channel.compatibilityArtifacts].map(({ id }) => id));
  const specs = join(root, 'specs.json');
  writeFileSync(specs, JSON.stringify(Object.fromEntries(entries.filter(({ name }) => accepted.has(name))
    .map(({ name, filename }) => [name, `file:${join(tarballDir, filename)}`]))));
  // The version under test is not on npm yet, so `update` takes its packages from the tarballs and skips the registry probe.
  const local = { AGON_SETUP_PACKAGE_SPECS_FILE: specs, AGON_SETUP_LAUNCHER_SPEC: `file:${join(tarballDir, launcher.filename)}` };
  const updated = run(newBinary, ['update', launcher.version], local);
  if (!step(`updates ${previous} state to ${launcher.version}`, updated, updated.status === 0 && selectedKernel() === launcher.version)) return;
  step('starts on updated state', run(newBinary, ['doctor', 'mods']));
  const stable = run(join(home, '.agon/bin/agon'), ['--version']);
  step('stable launcher runs the updated version', stable, `${stable.stdout}`.trim().split(/\s+/).at(-1) === launcher.version);
}
