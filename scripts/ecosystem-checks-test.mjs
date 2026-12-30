#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultOwnerCheck } from '../src/ecosystem-checks.mjs';
import { normalizeOwnerCheck } from '../src/projects.mjs';

const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dalan-eco-'));
let n = 0;
const fixture = files => {
  const dir = path.join(root, `f${n++}`); fs.mkdirSync(dir);
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    if (body !== null) fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
};
const detect = files => defaultOwnerCheck(fixture(files));

try {
  let c = detect({ 'pyproject.toml': '[project]\nname="x"\n', 'uv.lock': '' });
  assert.deepEqual([c.ecosystem, c.argv, c.setup], ['python-uv', ['uv', 'run', '--offline', '--frozen', 'pytest', '-q'], { argv: ['uv', 'sync', '--frozen'], inputs: ['pyproject.toml', 'uv.lock'] }]);

  c = detect({ 'pyproject.toml': '[project]\nname="x"\n', 'requirements.txt': 'pytest\n', 'requirements-dev.txt': 'ruff\n' });
  assert.equal(c.ecosystem, 'python');
  assert.deepEqual(c.argv, ['/cache/venv/bin/python', '-m', 'pytest', '-q']);
  assert.deepEqual(c.setup.argv, ['/usr/bin/sh', '-c', 'python3 -m venv /cache/venv && /cache/venv/bin/pip install pytest && /cache/venv/bin/pip install -r requirements.txt -r requirements-dev.txt && /cache/venv/bin/pip install -e .']);
  assert.deepEqual(c.setup.inputs, ['requirements.txt', 'requirements-dev.txt', 'pyproject.toml']);

  c = detect({ 'requirements.txt': 'pytest\n' });
  assert.equal(c.setup.argv[2], 'python3 -m venv /cache/venv && /cache/venv/bin/pip install pytest && /cache/venv/bin/pip install -r requirements.txt', 'no -e . without a project');
  c = detect({ 'pyproject.toml': '[tool.pytest.ini_options]\n' });
  assert.match(c.setup.argv[2], /pip install pytest$/, 'a tool-only pyproject installs pytest');
  // Many projects name pytest only for tox or their CI; without it here, every job on them came back as failed.
  c = detect({ 'pyproject.toml': '[build-system]\nrequires = []\n[project]\nname="x"\n' });
  assert.equal(c.setup.argv[2], 'python3 -m venv /cache/venv && /cache/venv/bin/pip install pytest && /cache/venv/bin/pip install -e .');
  c = detect({ 'pyproject.toml': '[project]\nname="x"\n[project.optional-dependencies]\ndocs = ["sphinx"]\ntest = [\n  "hypothesis",\n]\n[dependency-groups]\n"dev" = ["mypy"]\nrelease = ["twine"]\n[tool.other]\ntests = 1\n' });
  assert.match(c.setup.argv[2], /install -U pip pytest && .*install -e '\.\[test\]' && .*install --group dev$/, 'test extras and groups by their usual names, nothing else');

  c = detect({ 'pyproject.toml': '[project]\nname="x"\n[project.optional-dependencies] # for tox\ntest = ["hypothesis"]\n[dependency-groups]  # PEP 735\ndev = ["mypy"]\n' });
  assert.match(c.setup.argv[2], /install -e '\.\[test\]' && .*install --group dev$/, 'a comment after a table name hides nothing');

  // JavaScript without a lock file: setup installs from package.json, the check links the result.
  const lib = { scripts: { test: 'mocha' }, devDependencies: { mocha: '^10.0.0' } };
  c = detect({ 'package.json': JSON.stringify(lib) });
  assert.deepEqual([c.ecosystem, c.setup.inputs, c.install_argv], ['node', ['package.json'], undefined]);
  assert.match(c.setup.argv[2], /^mkdir \/cache\/npm && cp package\.json .* install --ignore-scripts --package-lock=false/);
  assert.match(c.argv[2], /^if \[ -d \/cache\/npm\/node_modules \]; then .*ln -s -t node_modules .*; fi; exec .*npm-cli\.js test$/, 'npm makes no folder when there is nothing to install');
  assert.equal(detect({ 'package.json': JSON.stringify(lib), 'package-lock.json': '{}' }).setup, null, 'with a lock file the npm preparer stays');
  assert.equal(detect({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) }).setup, null, 'nothing to install');
  assert.ok(detect({ 'package.json': JSON.stringify(lib), 'yarn.lock': '' }).setup, 'npm installs what a yarn project names');
  for (const other of [{ ...lib, scripts: { test: 'bunx --bun uvu test' } }, { ...lib, scripts: { test: 'yarn lint && mocha' } }, { ...lib, workspaces: ['packages/*'] }])
    assert.equal(detect({ 'package.json': JSON.stringify(other) }).setup, null, 'a layout that npm install alone cannot prepare is still refused by checks enable');

  c = detect({ 'Cargo.toml': '', 'Cargo.lock': '' });
  assert.deepEqual([c.argv, c.setup.argv, c.inputs], [['cargo', 'test', '--offline'], ['cargo', 'fetch', '--locked'], ['Cargo.toml', 'Cargo.lock']]);
  assert.deepEqual(detect({ 'Cargo.toml': '' }).setup.argv, ['cargo', 'fetch']);

  c = detect({ 'Cargo.toml': '[workspace]\nmembers = ["crates/*", "tools/cli"]\n', 'crates/a/Cargo.toml': '', 'crates/b/Cargo.toml': '', 'tools/cli/Cargo.toml': '' });
  assert.deepEqual(c.inputs, ['Cargo.toml', 'crates/a/Cargo.toml', 'crates/b/Cargo.toml', 'tools/cli/Cargo.toml'], 'cargo workspace member manifests are inputs');
  // R-151: more than 16 setup inputs refuse the detection; no lock file or member manifest is dropped silently.
  const members = Array.from({ length: 30 }, (_, i) => `crates/m${String(i).padStart(2, '0')}`);
  c = detect({ 'Cargo.toml': `[workspace]\nmembers = ["crates/*"]\n`, 'Cargo.lock': '', ...Object.fromEntries(members.map(m => [`${m}/Cargo.toml`, ''])) });
  assert.equal(c.refused.reason, 'too_many_setup_inputs');
  assert.equal(c.setup, null);
  assert.deepEqual(c.inputs, []);
  c = detect({ 'Cargo.toml': `[workspace]\nmembers = ["crates/*"]\n`, 'Cargo.lock': '', ...Object.fromEntries(members.slice(0, 14).map(m => [`${m}/Cargo.toml`, ''])) });
  assert.equal(c.refused, undefined, '16 inputs still fit');
  assert.equal(c.inputs.length, 16);
  assert.ok(c.inputs.includes('Cargo.lock'));
  const poms = Array.from({ length: 20 }, (_, i) => `m${i}`);
  c = detect({ 'pom.xml': `<project><modules>${poms.map(m => `<module>${m}</module>`).join('')}</modules></project>`, ...Object.fromEntries(poms.map(m => [`${m}/pom.xml`, '<project/>'])) });
  assert.equal(c.refused.reason, 'too_many_setup_inputs', 'a maven tree with more than 16 poms is refused, not cut');
  c = detect({ 'pom.xml': '<project><modules><module>api</module><module>web</module></modules></project>', 'api/pom.xml': '<project><modules><module>inner</module></modules></project>', 'api/inner/pom.xml': '', 'web/pom.xml': '' });
  assert.deepEqual(c.inputs, ['pom.xml', 'api/pom.xml', 'api/inner/pom.xml', 'web/pom.xml'], 'maven module poms are inputs');
  c = detect({ 'build.gradle': '', gradlew: '' });
  assert.ok(c.setup.inputs.includes('gradlew'), 'relative setup argv[0] is an input');

  c = detect({ 'go.mod': '', 'go.sum': '' });
  assert.deepEqual([c.argv, c.setup, c.inputs], [['go', 'test', './...'], null, ['go.mod', 'go.sum']]);

  c = detect({ 'pom.xml': '' });
  assert.deepEqual([c.argv, c.setup.argv], [['mvn', '-B', '-o', 'test'], ['mvn', '-B', 'dependency:go-offline']]);

  c = detect({ 'build.gradle.kts': '', gradlew: '', 'gradle/wrapper/gradle-wrapper.properties': '' });
  assert.deepEqual([c.argv, c.setup.argv], [['./gradlew', '--no-daemon', '--offline', 'test'], ['./gradlew', '--no-daemon', 'dependencies']]);
  assert.ok(c.inputs.includes('gradle/wrapper/gradle-wrapper.properties'));
  assert.equal(detect({ 'build.gradle': '' }), null, 'gradle without gradlew is not detected');

  c = detect({ 'Gemfile.lock': '', Gemfile: '', Rakefile: 'Rake::TestTask.new do |t|\nend\n' });
  assert.deepEqual([c.argv, c.setup.argv], [['bundle', 'exec', 'rake', 'test'], ['bundle', 'install']]);
  assert.deepEqual(detect({ 'Gemfile.lock': '', 'spec/a_spec.rb': '' }).argv, ['bundle', 'exec', 'rspec']);
  assert.equal(detect({ 'Gemfile.lock': '' }), null, 'no test task and no spec/: no guess');

  c = detect({ 'App.sln': '', 'global.json': '' });
  assert.equal(c.refused.reason,'unsupported_check_layout');
  c = detect({ 'App.csproj': '<Project/>', 'global.json': '{}', 'packages.lock.json': '{}' });
  assert.deepEqual(c.setup.argv, ['dotnet','restore','./App.csproj','--locked-mode']);
  assert.match(c.argv[2], /restore.*--source \/cache\/nuget.*&& dotnet test.*--no-restore/);
  assert.deepEqual(c.inputs,['App.csproj','packages.lock.json','global.json']);

  c = detect({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'package-lock.json': '{}' });
  assert.equal(c.ecosystem, 'node');
  assert.equal(c.setup, null);
  assert.deepEqual(c.argv, ['/runtime/node', '/runtime/npm/bin/npm-cli.js', 'test']);
  assert.ok(c.install_argv.includes('ci'));

  c = detect({ Makefile: 'build:\n\ttrue\ntest:\n\ttrue\n' });
  assert.deepEqual([c.ecosystem, c.argv, c.setup], ['make', ['make', 'test'], null]);

  assert.equal(detect({ 'README.md': 'x' }), null);
  assert.equal(detect({ 'package.json': '{}' }), null, 'package.json without a test script and nothing else');

  // Every detected setup passes the same normalizer the bridge applies to owner checks.
  for (const files of [{ 'uv.lock': '', 'pyproject.toml': '' }, { 'requirements.txt': '' }, { 'Cargo.toml': '' }, { 'pom.xml': '' }, { 'App.csproj': '', 'packages.lock.json': '{}' }]) {
    const found = detect(files);
    const spec = normalizeOwnerCheck({ argv: found.argv, setup: found.setup }, 'default');
    assert.deepEqual(spec.setup, found.setup);
  }

  // M-481: non-standard requirements names are still valid setup inputs, and unpinned setups say so.
  c = detect({ 'requirements-prod.txt': 'pytest\n' });
  assert.deepEqual(c.setup.inputs, ['requirements-prod.txt'], 'requirements-only repo proposes valid setup inputs');
  assert.match(c.setup.argv[2], /pip install -r requirements-prod\.txt/);
  assert.doesNotThrow(() => normalizeOwnerCheck({ argv: c.argv, setup: c.setup }, 'default'));
  c = detect({ 'package.json': JSON.stringify({ scripts: { test: 'yarn lint && node --test' } }), 'yarn.lock': '' });
  assert.match(c.note, /yarn.*not prepared/i, 'yarn note does not claim an npm/pnpm preparer');
  assert.match(detect({ 'Cargo.toml': '' }).note, /Cargo\.lock/, 'cargo without a lockfile notes it is unpinned');
  assert.match(detect({ 'pom.xml': '' }).note, /not pinned|may change/i, 'maven setup notes unpinned resolution');
  assert.match(detect({ 'Gemfile.lock': '', Gemfile: '', 'spec/a_spec.rb': '' }).note, /Gemfile\.lock|network/i, 'bundler setup has a note');
  assert.match(detect({ 'App.csproj': '' }).refused.message, /packages\.lock\.json/, 'dotnet without a lockfile notes it is unpinned');
  assert.match(detect({ 'build.gradle': '', gradlew: '' }).note, /gradle\.lockfile/, 'gradle without a lockfile notes it is unpinned');
  console.log('ecosystem-checks: ok');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
