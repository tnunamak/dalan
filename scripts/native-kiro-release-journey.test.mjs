import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const agent = 'integrations/harnesses/kiro/agents/dalan.json';

function run(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024, ...options,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${path.basename(command)} ${args.slice(0, 2).join(' ')} exited ${result.signal ?? result.status}`);
  return result.stdout;
}

function release(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'dalan-kiro-release-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const [packed] = JSON.parse(run('npm', [
    'pack', '--ignore-scripts', '--json', '--pack-destination', directory,
  ], { cwd: root }));
  assert.equal(packed.name, '@tnunamak/dalan');
  const files = new Set(packed.files.map(file => file.path));
  assert.ok(files.has(agent), 'release archive omits the Kiro agent');
  assert.ok(files.has('bin/dalan.mjs'), 'release archive omits the Dalan command');
  const tarball = path.join(directory, packed.filename);
  assert.ok(existsSync(tarball));
  return { directory, tarball };
}

test('the npm release includes the standalone Kiro agent and Dalan command', t => {
  release(t);
});

test('the installed Kiro CLI validates and discovers the release agent in a fresh project', t => {
  const binary = process.env.DALAN_NATIVE_KIRO_BIN;
  if (!binary) return t.skip('Kiro native discovery is unqualified: set DALAN_NATIVE_KIRO_BIN to an installed Kiro CLI');
  assert.ok(path.isAbsolute(binary), 'supply the absolute path to Kiro CLI');
  const { directory, tarball } = release(t);
  const project = path.join(directory, 'project');
  const home = path.join(directory, 'home');
  const agents = path.join(project, '.kiro', 'agents');
  mkdirSync(agents, { recursive: true });
  mkdirSync(home);
  const options = {
    cwd: project,
    env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
      XDG_CACHE_HOME: path.join(home, 'cache'), NO_COLOR: '1',
    },
  };
  const version = run(binary, ['--version'], options).trim();
  assert.ok(version, 'Kiro must report a host version');
  t.diagnostic(`Kiro host version: ${version}`);
  const listed = output => /(?:^|[^\w-])dalan(?:$|[^\w-])/m.test(output);
  assert.equal(listed(run(binary, ['agent', 'list'], options)), false, 'fresh project unexpectedly contains Dalan');
  run('tar', ['-xzf', tarball, '-C', directory, `package/${agent}`], { cwd: directory });
  const installed = path.join(agents, 'dalan.json');
  copyFileSync(path.join(directory, 'package', agent), installed);
  assert.equal(JSON.parse(readFileSync(installed, 'utf8')).name, 'dalan');
  // Local discovery/validation only; never start chat, authenticate or invoke the bridge.
  run(binary, ['agent', 'validate', '--path', installed], options);
  assert.ok(listed(run(binary, ['agent', 'list'], options)), 'Kiro did not discover the installed release agent');
});
