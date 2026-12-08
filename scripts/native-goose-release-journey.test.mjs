import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const recipePath = 'integrations/harnesses/goose/dalan.yaml';

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dalan-goose-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024, ...options,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${path.basename(command)} ${args.slice(0, 2).join(' ')} exited ${result.signal ?? result.status}`);
  return result.stdout;
}

function pack(directory) {
  const [metadata] = JSON.parse(run('npm', [
    'pack', '--ignore-scripts', '--json', '--pack-destination', directory,
  ], { cwd: root }));
  assert.equal(metadata.name, '@tnunamak/dalan');
  const names = new Set(metadata.files.map(file => file.path));
  assert.ok(names.has(recipePath), 'npm release is missing the Goose recipe');
  assert.ok(names.has('bin/dalan.mjs'), 'npm release is missing the Dalan command');
  const archive = path.join(directory, metadata.filename);
  assert.ok(existsSync(archive), 'npm pack did not produce its advertised tarball');
  return archive;
}

test('the release archive includes the standalone Goose recipe and Dalan command', t => {
  pack(scratch(t));
});

test('the installed Goose CLI discovers and renders the packaged recipe by name', t => {
  const binary = process.env.DALAN_NATIVE_GOOSE_BIN;
  if (!binary) return t.skip('Goose native recipe load is unqualified: set DALAN_NATIVE_GOOSE_BIN to an installed Goose executable');
  assert.ok(path.isAbsolute(binary), 'supply the absolute path to the installed Goose executable');
  const directory = scratch(t);
  const archive = pack(directory);
  const recipes = path.join(directory, 'recipes');
  mkdirSync(recipes);
  run('tar', ['-xzf', archive, '-C', directory, `package/${recipePath}`], { cwd: directory });
  const installed = path.join(recipes, 'dalan.yaml');
  copyFileSync(path.join(directory, 'package', recipePath), installed);
  rmSync(path.join(directory, 'package'), { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    USERPROFILE: directory,
    XDG_CONFIG_HOME: path.join(directory, 'config'),
    XDG_DATA_HOME: path.join(directory, 'data'),
    XDG_CACHE_HOME: path.join(directory, 'cache'),
    GOOSE_RECIPE_PATH: recipes,
    GOOSE_DISABLE_KEYRING: '1',
    NO_COLOR: '1',
  };
  const version = run(binary, ['--version'], { cwd: directory, env }).trim();
  assert.ok(version, 'Goose must report its host version');
  t.diagnostic(`Goose host version: ${version}`);
  run(binary, ['recipe', 'validate', installed], { cwd: directory, env });

  // Render is local parsing, not a session, offer, provider call, or bridge qualification.
  const marker = 'dalan-goose-release-journey-local-render';
  const rendered = run(binary, ['run', '--recipe', 'dalan', '--render-recipe', '--params', `work_order=${marker}`],
    { cwd: directory, env });
  assert.match(rendered, new RegExp(`Delegate this work order through Dalan, unchanged: ${marker}`));
  const tools = ['dalan_work_offer', 'dalan_work_recover', 'dalan_work_follow', 'dalan_work_questions',
    'dalan_work_answer', 'dalan_wait'];
  for (const name of tools) assert.ok(rendered.includes(name), `rendered recipe lost ${name}`);
});
