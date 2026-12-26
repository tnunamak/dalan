#!/usr/bin/env node
// Prepared pnpm trees: pnpm-lock.yaml plus the root and importer manifests select a host-prepared tree set that the offline sandbox mounts
// read-only. A fixture registry on loopback (a child process, so the blocking pnpm calls cannot stall it) serves two tiny packages, so the
// suite needs no outside network and never touches the live store: every call passes a temp cacheDir.
import './prepared-pnpm-linked-inputs-test.mjs';
import './delegated-pnpm-cache-proof-test.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, before, after } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'pnpm-prepared-test-')));
const realHome = process.env.HOME;
const thaw = dir => { try { const st = fs.lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink()) return; fs.chmodSync(dir, 0o700); for (const name of fs.readdirSync(dir)) thaw(path.join(dir, name)); } catch {} };
process.on('exit', () => { thaw(root); fs.rmSync(root, { recursive: true, force: true }); });
const { preparePnpm, resolvePreparedPnpm, pnpmUnsupportedReason, pnpmUnsupported, pnpmInputFiles, parseLock, workspaceGlobs, workspaceYamlReason } = await import('../src/prepared-pnpm.mjs');
const { PlainWord, readYaml } = await import('../src/strict-yaml.mjs');
const { validateTree, freezeTree, npmCliPath } = await import('../src/prepared-node-modules.mjs');
const { markUsed } = await import('../src/prepared-node-modules.mjs');
const { pruneNodeStore } = await import('../src/prepared-store-prune.mjs');
const { runHostBudget, HOST_BUDGET_CEILINGS } = await import('../src/host-budget.mjs');

const neutral = path.join(root, 'neutral'); fs.mkdirSync(neutral); fs.writeFileSync(path.join(neutral, 'package.json'), '{}');
const probe = spawnSync('pnpm', ['--version'], { cwd: neutral, encoding: 'utf8' });
const pnpmVersion = probe.status === 0 ? probe.stdout.trim() : null;
const linux = process.platform === 'linux';
const put = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), typeof text === 'string' ? text : JSON.stringify(text)); };
const cacheOf = name => { const dir = path.join(root, name); fs.mkdirSync(dir, { mode: 0o700 }); return dir; };

// ---- fixture registry (child process) ----
const registryScript = path.join(root, 'registry.mjs');
fs.writeFileSync(registryScript, `
import http from 'node:http'; import fs from 'node:fs';
const packages = JSON.parse(process.argv[2]);
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url), origin = 'http://127.0.0.1:' + server.address().port;
  for (const pkg of packages) {
    const tarball = '/' + pkg.name + '/-/' + pkg.name + '-' + pkg.version + '.tgz';
    if (url === '/' + pkg.name) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ name: pkg.name, 'dist-tags': { latest: pkg.version }, versions: { [pkg.version]: { name: pkg.name, version: pkg.version, dist: { tarball: origin + tarball, shasum: pkg.shasum, integrity: pkg.integrity } } } })); }
    if (url === tarball) return res.end(fs.readFileSync(pkg.file));
  }
  res.statusCode = 404; res.end('{}');
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`);
let registry, registryUrl;
function packTarball(name, version, body) {
  const dir = path.join(root, `pack-${name}`);
  put(dir, 'package.json', { name, version, main: 'index.js' }); put(dir, 'index.js', body);
  const r = spawnSync(process.execPath, [npmCliPath(), 'pack', '--pack-destination', dir], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  const file = path.join(dir, `${name}-${version}.tgz`), bytes = fs.readFileSync(file);
  return { name, version, file, shasum: crypto.createHash('sha1').update(bytes).digest('hex'), integrity: 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64') };
}
const emptyRc = path.join(root, 'empty-npmrc'); fs.writeFileSync(emptyRc, '');
const fixtureEnv = {};
const deadRegistryEnv = () => ({ ...process.env, ...fixtureEnv, pnpm_config_registry: 'http://127.0.0.1:9/', pnpm_config_fetch_retries: '0' }); // a pnpm that tries to fetch a missing release must not reach the real registry
const offlineEnv = () => ({ ...process.env, ...fixtureEnv, pnpm_config_registry: registryUrl, pnpm_config_fetch_retries: '0', npm_config_userconfig: emptyRc });
before(async () => {
  if (!pnpmVersion) return;
  // A stand-in `pnpm` release: a lock written under a pinned packageManager records pnpm itself, and pnpm resolves it from the registry.
  const packages = [packTarball('tiny-a', '1.0.0', 'module.exports = "a";\n'), packTarball('tiny-b', '1.0.0', 'module.exports = "b";\n'), packTarball('pnpm', pnpmVersion, 'module.exports = "stand-in";\n')];
  registry = spawn(process.execPath, [registryScript, JSON.stringify(packages)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve, reject) => { registry.stdout.once('data', chunk => resolve(String(chunk).trim())); registry.once('error', reject); });
  registryUrl = `http://127.0.0.1:${port}/`;
});
after(() => { registry?.kill(); });

// A workspace: root depends on tiny-a; packages/w1 on tiny-b and on packages/w2 (which has no dependencies, so the lock has no importer block for it).
function makeRepo(name, linked = {}) {
  const dir = path.join(root, name);
  const manifest = { name: 'root', version: '1.0.0', private: true, packageManager: `pnpm@${pnpmVersion}`, dependencies: { 'tiny-a': '1.0.0' } };
  put(dir, 'package.json', manifest);
  put(dir, 'pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n');
  put(dir, 'packages/w1/package.json', { name: 'w1', version: '1.0.0', dependencies: { 'tiny-b': '1.0.0', w2: 'workspace:*' } });
  put(dir, 'packages/w1/index.js', "module.exports = [require('tiny-a'), require('tiny-b'), require('w2')];\n");
  put(dir, 'packages/w2/package.json', { name: 'w2', version: '1.0.0', main: 'index.js', ...linked });
  put(dir, 'packages/w2/index.js', "module.exports = 'w2';\n");
  const lock = spawnSync('pnpm', ['install', '--lockfile-only', '--ignore-scripts', '--registry', registryUrl, '--store-dir', path.join(root, 'lock-store')], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...fixtureEnv, CI: 'true', npm_config_userconfig: emptyRc } });
  if (lock.status !== 0) throw new Error(lock.stderr || lock.stdout);
  return dir;
}
const walkFiles = (dir, visit) => { for (const name of fs.readdirSync(dir)) { const full = path.join(dir, name), st = fs.lstatSync(full); if (st.isSymbolicLink()) continue; if (st.isDirectory()) walkFiles(full, visit); else visit(full, st); } };
const readFrom = dir => file => { try { return fs.readFileSync(path.join(dir, file)); } catch { return null; } };

// ---- pure cases: no pnpm, no registry ----
const lockText = (importers = ['.', 'packages/w1']) => `lockfileVersion: '9.0'\n\nimporters:\n\n${importers.map(name => `  ${name}:\n    dependencies:\n      x:\n        specifier: 1.0.0\n        version: 1.0.0\n`).join('\n')}\npackages:\n\n  x@1.0.0:\n    resolution: {integrity: sha512-aaa}\n`;
const reasonOf = (files) => pnpmUnsupportedReason(name => files[name] === undefined ? null : Buffer.from(files[name]));
const base = (extra = {}) => ({ 'pnpm-lock.yaml': lockText(), 'package.json': JSON.stringify({ packageManager: 'pnpm@12.0.0' }), 'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n', ...extra });

// Each of these hides an outside source, a patch or a weaker hash from a reader that looks at lines (#640, #641, #643). pnpm reads them all.
const importerLine = '    dependencies:\n      x:\n        specifier: 1.0.0\n        version: 1.0.0\n';
const respelled = (from, to) => { const text = lockText(['.']); assert.ok(text.includes(from), from); return text.replace(from, () => to); };
const importerWith = to => respelled(importerLine, to);
const packageWith = to => respelled('  x@1.0.0:\n    resolution: {integrity: sha512-aaa}\n', to);
test('a source outside the repository is refused however its key or value is spelled', () => {
  const spelled = value => [
    importerWith(`    dependencies:\n      x:\n        specifier: 1.0.0\n        'version': ${value}\n`),
    importerWith(`    dependencies:\n      x:\n        specifier: 1.0.0\n        "version": ${value}\n`),
    importerWith(`    dependencies:\n      x:\n        specifier: 1.0.0\n        version : ${value}\n`),
    importerWith(`    dependencies:\n      x:\n        specifier: 1.0.0\n        version:\n          ${value}\n`),
    importerWith(`    dependencies:\n      x:\n        specifier: 1.0.0\n        version: '${value}'\n`),
    importerWith(`    dependencies:\n      x:\n        specifier: 1.0.0\n        version: ${value} # as before\n`),
    importerWith(`    dependencies:\n      x: {specifier: 1.0.0, version: ${value}}\n`),
    importerWith(`    dependencies: {x: {specifier: 1.0.0, version: ${value}}}\n`),
    importerWith(`    'dependencies':\n      x:\n        specifier: 1.0.0\n        version: ${value}\n`),
    importerWith(`     dependencies:\n         x:\n             specifier: 1.0.0\n             version: ${value}\n`),
    respelled('importers:\n\n  .:\n' + importerLine, `importers: {.: {dependencies: {x: {specifier: 1.0.0, version: ${value}}}}}\n`),
    lockText(['.']) + `snapshots:\n  x@1.0.0:\n    dependencies:\n      'z': ${value}\n`,
    lockText(['.']) + `snapshots:\n  x@1.0.0: {dependencies: {z: ${value}}}\n`,
    lockText(['.']) + `'snapshots':\n    x@1.0.0:\n        optionalDependencies:\n            z: ${value}\n`,
  ];
  for (const lock of spelled('1.0.0')) assert.equal(reasonOf(base({ 'pnpm-lock.yaml': lock })), null, 'the spelling itself is read: ' + lock);
  for (const value of ['link:../outside', 'link:/outside', 'link:..', 'portal:../outside', 'file:../outside.tgz', 'https://example.invalid/y.tgz', 'http://example.invalid/y.tgz',
    'git+https://example.invalid/y.git#abc', 'git+ssh://git@example.invalid/y.git#abc', 'github:o/y#abc', 'https://codeload.github.com/o/y/tar.gz/abc', 'y@https://example.invalid/y.tgz', 'runtime:22.0.0', 'workspace:../outside'])
    for (const lock of spelled(value)) assert.ok(reasonOf(base({ 'pnpm-lock.yaml': lock })), lock);
  for (const lock of spelled("'link:../out side'")) assert.ok(reasonOf(base({ 'pnpm-lock.yaml': lock })), lock);
});
test('a package resolution names one registry hash and nothing else, however it is spelled', () => {
  for (const good of ["  x@1.0.0:\n    'resolution': {'integrity': sha512-aaa}\n", '  x@1.0.0: {resolution: {integrity: sha512-aaa}, engines: {node: ">=18"}, hasBin: true}\n', "  'url@1.0.0':\n    resolution:\n        integrity: sha512-aaa\n    deprecated: moved to file:x, see https://example.invalid\n"])
    assert.equal(reasonOf(base({ 'pnpm-lock.yaml': packageWith(good) })), null, good);
  for (const bad of ["resolution: {'tarball': 'https://example.invalid/x.tgz', integrity: sha512-aaa}", 'resolution : {tarball : https://example.invalid/x.tgz}', "'resolution':\n      'type':\n        git\n      'repo': https://example.invalid/x.git\n      commit: abc",
    'resolution: {integrity: sha512-aaa, path: ../x}', 'resolution: {integrity: sha512-aaa, "type": variations, variants: []}', 'resolution: {integrity: [sha512-aaa]}', 'resolution: 1', 'engines: {node: 18}', 'resolution: {integrity: sha512-aaa}\n    x: file:../y'])
    assert.ok(reasonOf(base({ 'pnpm-lock.yaml': packageWith('  x@1.0.0:\n    ' + bad + '\n') })), bad);
  for (const key of ["'x@https://example.invalid/x.tgz'", 'x@runtime:22.0.0', "'x@git+ssh://git@example.invalid/x.git#abc'", "'x@link:../x'", 'x', "'@../x@1.0.0'"])
    assert.ok(reasonOf(base({ 'pnpm-lock.yaml': packageWith('  ' + key + ':\n    resolution: {integrity: sha512-aaa}\n') })), key);
});
test('a field that pnpm does not write in that place of a lock is refused', () => {
  const snapshot = entry => reasonOf(base({ 'pnpm-lock.yaml': lockText(['.']) + 'snapshots:\n  x@1.0.0:\n' + entry }));
  assert.equal(snapshot('    dependencies: {z: 1.0.0}\n    optionalDependencies: {v: 1.0.0}\n    transitivePeerDependencies: [w]\n    optional: true\n'), null);
  // pnpm joins a snapshot over its package, so each of these would replace the source that was checked.
  for (const bad of ['resolution: {integrity: sha512-bbb, tarball: https://example.invalid/x.tgz}', 'resolution: {type: directory, directory: ../x}', 'resolution: {integrity: sha512-aaa}', 'id: y@1.0.0', 'patched: true'])
    assert.match(snapshot('    ' + bad + '\n'), /unsupported \w+ field in a snapshot/, bad);
  for (const bad of ['dependencies: {z: 1.0.0}', "dependencies: {z: 'link:../../x'}", 'optionalDependencies: {z: 1.0.0}', 'version: 1.0.0', 'patched: true', 'bin: x', 'name: y'])
    assert.match(reasonOf(base({ 'pnpm-lock.yaml': packageWith('  x@1.0.0:\n    resolution: {integrity: sha512-aaa}\n    ' + bad + '\n') })), /unsupported \w+ field in a package/, bad);
  for (const good of ['publishDirectory: dist', 'publishDirectory: build/npm', 'dependenciesMeta: {x: {built: false}}', "dependenciesMeta: {'@a/x': {built: true}}"])
    assert.equal(reasonOf(base({ 'pnpm-lock.yaml': importerWith(importerLine + '    ' + good + '\n') })), null, good);
  for (const bad of ['publishDirectory: ../x', 'publishDirectory: /x', 'publishDirectory: node_modules/x', 'publishDirectory: {a: b}', 'dependenciesMeta: {x: {injected: true}}', 'dependenciesMeta: {x: {built: false, injected: true}}',
    'dependenciesMeta: {x: {built: "no"}}', "dependenciesMeta: {'../x': {built: true}}", 'other: x'])
    assert.match(reasonOf(base({ 'pnpm-lock.yaml': importerWith(importerLine + '    ' + bad + '\n') })), /unsupported \w+ field in an importer/, bad);
  for (const key of ['y@1.0.0', 'x@1.0.1', 'x@1.0.1(z@1.0.0)']) assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText(['.']) + `snapshots:\n  ${key}: {}\n` })), /snapshot without its package/, key);
  assert.equal(reasonOf(base({ 'pnpm-lock.yaml': lockText(['.']) + 'snapshots:\n  x@1.0.0(z@1.0.0(y@1.0.0)): {}\n' })), null);
});
test('a dependency name that is a path is refused in every place that names a dependency', () => {
  const places = {
    importer: name => importerWith(`    dependencies:\n      ${name}:\n        specifier: npm:x@1.0.0\n        version: x@1.0.0\n`),
    snapshot: name => lockText(['.']) + `snapshots:\n  x@1.0.0:\n    dependencies:\n      ${name}: x@1.0.0\n`,
    'optional snapshot': name => lockText(['.']) + `snapshots:\n  x@1.0.0:\n    optionalDependencies:\n      ${name}: x@1.0.0\n`,
  };
  for (const [place, lock] of Object.entries(places)) {
    for (const name of ["'@types/node'", 'lodash.merge', 'JSONStream', 'a_b', "'@a-b/c.d_e'"]) assert.equal(reasonOf(base({ 'pnpm-lock.yaml': lock(name) })), null, place + ' ' + name);
    for (const name of ["'../../../../planted'", "'../x'", "'..'", "'.'", "'.bin'", "'.pnpm'", "'/x'", "'a/b'", "'@a/../b'", "'@a/..'", "'@../b'", "'@a/b/c'", "'@/b'", "'@a/'", "'a\\b'", "'a b'", "''", "'_x'", 'node_modules', 'Node_Modules', "'@a/node_modules'"])
      assert.match(reasonOf(base({ 'pnpm-lock.yaml': lock(name) })), /unsupported dependency name/, place + ' ' + name);
  }
  assert.ok(reasonOf(base({ 'pnpm-lock.yaml': packageWith("  'node_modules@1.0.0':\n    resolution: {integrity: sha512-aaa}\n") })));
});
test('the name of an in-repo archive is a package name too', () => {
  const files = localArchiveFixture(), named = name => pnpmUnsupportedReason(localRead({ ...files, 'pnpm-lock.yaml': files['pnpm-lock.yaml'].replaceAll(archiveName + '@file:', name + '@file:') }));
  assert.equal(named(archiveName), null);
  for (const bad of ['..', '@x/..', '.bin', 'node_modules', '@x/node_modules']) assert.match(named(bad), /relative in-tree/, bad);
});
test('a link in package.json must stand in the lock too, in the same group and letter for letter', () => {
  const lock = respelled('specifier: 1.0.0\n        version: 1.0.0', "specifier: 'link:packages/w1'\n        version: 'link:packages/w1'");
  const withManifest = manifest => reasonOf(base({ 'pnpm-lock.yaml': lock, 'package.json': JSON.stringify({ packageManager: 'pnpm@12.0.0', ...manifest }) }));
  assert.equal(withManifest({ dependencies: { x: 'link:packages/w1' } }), null);
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) for (const value of ['link:../outside', 'portal:../outside', ' link:../outside', 'LINK:../outside'])
    assert.match(withManifest({ [group]: { x: value } }), /does not match the importer lock/, group + value);
  assert.match(withManifest({ peerDependencies: { x: 'link:packages/w1' } }), /does not match the importer lock/);
  assert.match(withManifest({ dependencies: { y: 'link:packages/w1' } }), /does not match the importer lock/);
});
test('devEngines may only repeat the pinned pnpm release', () => {
  const engine = packageManager => reasonOf(base({ 'package.json': JSON.stringify({ packageManager: 'pnpm@12.0.0', devEngines: { runtime: { name: 'node', version: '24' }, packageManager } }) }));
  assert.equal(engine(undefined), null);
  assert.equal(engine({ name: 'pnpm', version: '12.0.0', onFail: 'download' }), null);
  for (const bad of [{ name: 'pnpm', version: '12.0.1' }, { name: 'pnpm', version: '^12.0.0' }, { name: 'pnpm' }, { name: 'yarn', version: '12.0.0' }, [{ name: 'pnpm', version: '12.0.0' }], 'pnpm@12.0.1', null])
    assert.match(engine(bad), /another package manager/, JSON.stringify(bad));
});
test('the first document of a lock names only exact releases of pnpm', () => {
  const release = ({ dep = 'pnpm', specifier = '12.0.0', version = '12.0.0', more = '', key = 'pnpm@12.0.0', field = '', snapshot = "optionalDependencies: {'@pnpm/exe.linux-x64': 12.0.0}" } = {}) =>
    parseLock(`---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      '${dep}':\n        specifier: '${specifier}'\n        version: '${version}'\n${more}packages:\n  '${key}':\n    resolution: {integrity: sha512-aaa}\n${field}snapshots:\n  '${key}': {${snapshot}}\n---\n` + lockText()).error;
  assert.equal(release(), undefined);
  assert.equal(release({ dep: '@pnpm/exe', key: '@pnpm/exe@12.0.0-rc.1' }), undefined);
  for (const needed of ['detect-libc', '@reflink/reflink', '@reflink/reflink-linux-x64-gnu']) assert.equal(release({ key: needed + '@2.0.4', snapshot: `dependencies: {'${needed}': 2.0.4}` }), undefined, needed);
  for (const [name, bad] of Object.entries({
    'another libc': { key: 'evil-libc@2.0.4' }, 'another package': { dep: 'evil' }, 'an alias': { version: 'evil@12.0.0' }, 'an alias specifier': { specifier: 'npm:evil@12.0.0' }, 'a range': { specifier: '^12.0.0' }, 'a path as name': { dep: '@pnpm/../../x' },
    'a link': { specifier: 'link:../x', version: 'link:../x' }, 'another importer field': { more: '    dependencies: {}\n' }, 'another package key': { key: 'evil@12.0.0' }, 'another package field': { field: '    dependencies: {}\n' },
    'another snapshot field': { snapshot: 'resolution: {integrity: sha512-bbb}' }, 'a snapshot dependency': { snapshot: 'dependencies: {evil: 1.0.0}' }, 'a snapshot alias': { snapshot: 'dependencies: {pnpm: evil@1.0.0}' },
  })) assert.ok(release(bad), name);
});
test('a workspace glob that can reach outside the repository is refused', () => {
  const globs = value => workspaceYamlReason(`packages: ['${value}']\n`);
  for (const good of ['packages/*', './packages/*', '.', '**', '!**/test/**', 'packages/{a,b}', './packages/{a,b}', '!./packages/{a,b}', 'apps/*.site']) assert.equal(globs(good), null, good);
  for (const bad of ['../*', 'packages/../../x', '!../x', '/etc/*', '!/etc', '~/x', 'C:/x', '.{.,}/x', './{.,}./x', './.{.,}/x', '././../x', '[.][.]/x', '@(.)./x', '..', 'a\\b']) assert.match(globs(bad), /outside the repository/, bad);
});
test('patches, settings and unknown sections of a lock are seen however they are spelled', () => {
  for (const key of ['patchedDependencies:', "'patchedDependencies':", '"patchedDependencies":', 'patchedDependencies :', 'patchedDependencies:\n ']) {
    const lock = lockText() + '\n' + key + ' {x@1.0.0: {hash: abc, path: patches/x.patch}}\n';
    assert.equal(parseLock(lock).patched, true, key);
    assert.match(reasonOf(base({ 'pnpm-lock.yaml': lock })), /patchedDependencies are unsupported/, key);
  }
  const files = localArchiveFixture(), settings = 'settings:\n  integrityTarget: resource\n';
  assert.ok(files['pnpm-lock.yaml'].includes(settings));
  const withSettings = text => pnpmUnsupportedReason(localRead({ ...files, 'pnpm-lock.yaml': files['pnpm-lock.yaml'].replace(settings, text + '\n') }));
  for (const spell of [v => `settings:\n  'integrityTarget': ${v}`, v => `settings:\n  integrityTarget : ${v}`, v => `settings: {integrityTarget: ${v}}`, v => `'settings':\n    "integrityTarget": '${v}'`, v => `settings:\n  {integrityTarget: ${v}} # note`]) {
    assert.equal(withSettings(spell('resource')), null, spell('resource'));
    assert.match(withSettings(spell('tar')), /compressed resource/, spell('tar'));
  }
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText() + '\nnewSection: {}\n' })), /unsupported newSection section/);
  assert.equal(parseLock('\uFEFF' + lockText()).error, undefined);
});
test('a lock holds one document, or the two that pnpm writes, with the border where pnpm looks for it', () => {
  const release = (extra = '') => `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.0.0\n        version: 12.0.0\n\npackages:\n\n  pnpm@12.0.0:\n    resolution: {integrity: sha512-aaa}\n${extra}\n---\n`;
  assert.equal(parseLock(release() + lockText()).error, undefined);
  for (const [name, lock] of Object.entries({
    'three documents': release() + lockText() + '\n---\n' + lockText(), 'no marker at the start': (release() + lockText()).slice(4),
    'a border with a comment': (release() + lockText()).replace('\n---\n', '\n--- # project\n'), 'a document end': lockText() + '...\n', 'one document behind a marker': '---\n' + lockText(),
    'an outside tarball in front': release('  y@1.0.0:\n    resolution: {tarball: https://example.invalid/y.tgz}\n') + lockText(),
    'a local path in front': release('snapshots:\n  y@1.0.0: {dependencies: {z: file:../z}}\n') + lockText(), 'an unknown section in front': release('patchedDependencies: {}\n') + lockText(),
    'config dependencies': (release() + lockText()).replace('configDependencies: {}', 'configDependencies: {hook: {specifier: 1.0.0, version: 1.0.0}}'),
  })) assert.ok(parseLock(lock).error, name);
});
test('a setting that counts takes only a real true or false, with or without a comment', () => {
  for (const key of ['linkWorkspacePackages', 'preferWorkspacePackages', 'verifyDepsBeforeRun']) {
    for (const value of ['true', 'false # as pnpm did', '\n  false']) assert.equal(workspaceYamlReason(`'${key}' : ${value}\n`), null, key + value);
    for (const value of ['"false"', 'no', 'off', 'False', '0', '', 'install', '[false]']) assert.match(workspaceYamlReason(`${key}: ${value}\n`), /unsupported/, key + value);
  }
  assert.equal(workspaceYamlReason("linkWorkspacePackages: 'deep' # all\n"), null);
  for (const value of ['yes', '"false"', 'on', '1']) assert.match(workspaceYamlReason(`permissions: {a: {skills: ${value}}}\n`), /unsupported permissions/, value);
  assert.match(workspaceYamlReason('permissions: {a: {"skills" : true}}\n'), /cannot enable skill linking/);
  for (const yaml of ['packages: [no]\n', 'packages: [012]\n', 'on: x\n', '012: x\n', 'null: x\n', 'true: x\n']) assert.ok(workspaceYamlReason(yaml), yaml);
});
test('local tarballs in a flow mapping or a catalog are checked like the block spelling', () => {
  const files = localArchiveFixture(), ws = extra => pnpmUnsupportedReason(localRead({ ...files, 'pnpm-workspace.yaml': 'packages: [packages/*]\n' + extra + '\n' }));
  const spelled = file => `{'${archiveName}': 'file:${file}'}`;
  assert.equal(ws('overrides: ' + spelled(archivePath)), null);
  assert.match(ws('overrides: ' + spelled('vendor/other.tgz')), /does not match/);
  assert.match(ws('overrides: ' + spelled('../outside.tgz')), /relative in-tree/);
  for (const bad of ['catalog: ' + spelled(archivePath), 'catalogs: {a: ' + spelled('../x.tgz') + '}', "publicHoistPattern: ['file:x']", `overrides: {'a>b': 'file:${archivePath}'}`, `overrides: {'a': ['file:${archivePath}']}`, `onlyBuiltDependencies: ['${archiveName}@file:${archivePath}']`])
    assert.match(ws(bad), /unsupported local \.tgz/, bad);
});
test('a lock of a large repository is read in a moment, and a hostile one ends with a reason', () => {
  const names = Array.from({ length: 6000 }, (_, i) => `pkg-${i}@1.0.${i}`);
  const lock = lockText(['.']) + names.map(name => `\n  ${name}:\n    resolution: {integrity: sha512-${'a'.repeat(86)}==}\n    engines: {node: '>=18'}\n`).join('') + '\nsnapshots:\n' + names.map(name => `\n  ${name}: {}\n`).join('');
  const started = performance.now();
  assert.equal(parseLock(lock).error, undefined);
  assert.ok(performance.now() - started < 5000, 'about a third of a second on the machine this was written on');
  for (const bad of ['a: ' + '['.repeat(200000), 'a: ' + '{b: '.repeat(20000), '- '.repeat(20000)]) assert.ok(parseLock(lockText() + bad).error);
  assert.match(parseLock('#'.repeat(9 * 1024 * 1024)).error, /exceeds the supported size/);
});

test('metadata readers refuse YAML features outside the supported literal format', () => {
  const reason = /YAML anchors, aliases, tags, explicit keys and block scalars are unsupported/;
  const neutral = [
    '? color\n: blue', // explicit key
    '&label color: blue', 'color: &label blue', // anchor at key and value
    '*label: blue', 'color: *label', // alias at key and value
    '!!str color: blue', 'color: !!str blue', // tag at key and value
    'colors:\n  - &label blue', 'colors:\n  - *label', 'colors:\n  - !!str blue',
    'color: |\n  blue', 'color: >-2\n  blue',
    'colors: [blue, &label green]', 'colors: {"first":*label}', 'colors: {"first"\n  :*label}', 'colors: {? first: blue}',
  ];
  for (const yaml of neutral) {
    if (yaml === '*label: blue') { assert.ok(readYaml(yaml + '\n').error); continue; } // the colon belongs to the name of the alias
    assert.match(parseLock(lockText() + '\n' + yaml + '\n').error, reason, yaml);
    assert.ok(readYaml(yaml + '\n').error, yaml);
    assert.match(workspaceYamlReason(yaml + '\n'), reason, yaml);
    assert.match(reasonOf(base({ 'pnpm-workspace.yaml': yaml + '\n' })), reason, yaml);
  }
  assert.match(parseLock('---\ncolor: &label blue\n---\n' + lockText()).error, reason, 'the lock guard covers both documents');
});
test('workspace metadata requires an unindented mapping before indented content', () => {
  assert.match(readYaml('  packages: []\n').error, /must start without indentation/);
  assert.deepEqual(readYaml('- packages/*\n').docs, [['packages/*']]);
  const reason = /must start without indentation|must be a mapping|at node end/;
  for (const yaml of ['  packages:\n    - packages/*\n', '# comment\n\n  shade: blue\npackages:\n  - packages/*\n',
    '---\n  packages:\n    - packages/*\n', '- packages/*\n', 'packages: []\n---\n  shade: blue\n']) {
    assert.match(workspaceYamlReason(yaml), reason, yaml);
    assert.match(reasonOf(base({ 'pnpm-workspace.yaml': yaml })), reason, yaml);
  }
});
test('metadata readers keep plain globs, quoted stars and literal indicator characters', () => {
  const yaml = "# comment: &literal\n---\npackages:\n  - packages/*\n  - '*'\n  - 'packages/!color'\npublicHoistPattern: ['*', \"? * & ! | >\", 'it''s *'] # *literal\n";
  assert.deepEqual(readYaml(yaml).docs, [new Map([
    ['packages', ['packages/*', '*', 'packages/!color']],
    ['publicHoistPattern', ['*', '? * & ! | >', "it's *"]],
  ])]);
  const lock = lockText().replaceAll('specifier: 1.0.0', "specifier: '*'");
  assert.equal(workspaceYamlReason(yaml), null);
  assert.deepEqual(parseLock(lock).importers, ['.', 'packages/w1']);
  assert.equal(reasonOf(base({ 'pnpm-lock.yaml': lock, 'pnpm-workspace.yaml': yaml })), null);
});

test('workspace admission uses the parsed package sequence from flow YAML', () => {
  const workspace = "packages: ['packages/*', '!packages/example']\n";
  assert.deepEqual(workspaceGlobs(workspace), ['packages/*', '!packages/example']);
  assert.equal(workspaceYamlReason(workspace), null);
  const linked = target => reasonOf(base({
    'pnpm-workspace.yaml': workspace,
    'pnpm-lock.yaml': lockText().replace('version: 1.0.0', 'version: link:' + target),
  }));
  assert.equal(linked('packages/new-package'), null);
  assert.match(linked('packages/example'), /not workspace packages/);
});

test('workspace admission refuses duplicate unambiguous settings', () => {
  assert.match(workspaceYamlReason('packages: []\npackages: []\n'), /duplicate key packages/);
});

test('workspace admission refuses an additional YAML document', () => {
  assert.match(workspaceYamlReason('packages: []\n---\npackages: []\n'), /one document/);
});

test('strict workspace YAML parser refuses out-of-subset and malformed inputs with reasons', () => {
  for (const [yaml, reason] of [
    ['colors:\n  blue: light\n  "blue": dark\n', /duplicate key blue/],
    ['colors: {blue: light, blue: dark}\n', /duplicate key blue/],
    ['colors:\n  <<: plain\n', /merge keys/],
    ['%YAML 1.2\n---\ncolors: []\n', /directives/],
    ['colors:\n\t- blue\n', /tab indentation/],
    ['colors: {[blue, green]: bright}\n', /non-scalar mapping keys/],
    ['colors: [blue, green\n', /end with a \]/],
    ['colors: "blue\n', /closing "quote/],
    ['colors: "blue\n  green"\n', /multiline scalars/],
    ['colors: blue\n  green\n', /multiline scalars/],
    ['colors: [blue: light]\n', /mapping without braces/],
    ['colors: {blue}\n', /expected a colon/],
    ['---colors: blue\n', /document marker/], ['colors: []\n...shade: blue\n', /document marker/],
    ['colors:\r  - blue\n', /line breaks other than LF/],
    ['colors:\u2028  - blue\n', /line breaks other than LF/],
    ['colors: "bl\\u0075e"\n', /escape sequences/],
    ['colors: ' + '['.repeat(55) + 'blue' + ']'.repeat(55), /nesting/],
  ]) assert.match(readYaml(yaml).error, reason, yaml);
  assert.match(readYaml(null).error, /must be text/);
});

test('strict workspace YAML parser preserves single-document values and separates documents', () => {
  assert.deepEqual(readYaml('\uFEFF---\r\ncolors:\r\n- blue\r\n- "green # leaves"\r\n').docs,
    [new Map([['colors', ['blue', 'green # leaves']]])]);
  assert.deepEqual(readYaml('---\ncolors: ["blue", green]\n---\ncount: 2\n').docs,
    [new Map([['colors', ['blue', 'green']]]), new Map([['count', new PlainWord('2')]])]);
  assert.deepEqual(readYaml('choose: {"color":"blue # sky", shade: bright}\nnone:\n').docs,
    [new Map([['choose', new Map([['color', 'blue # sky'], ['shade', 'bright']])], ['none', null]])]);
  assert.match(workspaceYamlReason('preferWorkspacePackages: "false"\n'), /unsupported preferWorkspacePackages setting/);
});

test('lock parser: importers come from the project document of a two-document lock', () => {
  const two = `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.0.0\n        version: 12.0.0\n\n---\n${lockText(['.', 'apps/site', "'packages/q'"])}`;
  assert.deepEqual(parseLock(two).importers, ['.', 'apps/site', 'packages/q']);
  assert.match(parseLock("lockfileVersion: '6.0'\nimporters:\n").error, /version 9/);
  assert.match(parseLock("lockfileVersion: '9.0'\n").error, /importers/);
  assert.deepEqual(pnpmInputFiles(Buffer.from(lockText())), ['package.json', 'packages/w1/package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']);
});
test('lock parser: an importer written as `{}` is still an importer', () => {
  assert.deepEqual(parseLock("lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  packages/w2: {}\n").importers, ['.', 'packages/w2']);
});
test('repository settings that run code or reach other hosts are refused however they are spelled', () => {
  const yamlReason = yaml => reasonOf(base({ 'pnpm-workspace.yaml': yaml }));
  const pkg = 'packages:\n  - "packages/*"\n';
  for (const bad of ['"pnpmfile": ./hook.cjs\n', "'registry': https://evil.example/\n", '"configDependencies":\n  x: 1.0.0\n', 'registry : https://evil.example/\n', 'globalPnpmfile: x.cjs\n', 'hooks: {}\n', 'patchedDependencies:\n  x: p\n', 'storeDir: /tmp/x\n'])
    assert.match(yamlReason(pkg + bad), /unsupported|does not understand/, bad);
  for (const bad of ['{packages: [a], registry: https://evil.example/}\n', '? pnpmfile\n: x.cjs\n', '<<: *x\n'])
    assert.match(yamlReason(bad), /does not understand|sets registry/, bad);
  // pdpp's own settings stay supported.
  assert.equal(yamlReason(pkg + "overrides:\n  a: 1.0.0\n  \"@pdpp/x\": \"workspace:*\"\n# comment\npublicHoistPattern:\n  - \"@types/react\"\nchildConcurrency: 1\nallowBuilds:\n  \"esbuild\": true\nminimumReleaseAgeExclude:\n  - a@1.0.0\n"), null);
  const manifestReason = pnpm => reasonOf(base({ 'package.json': JSON.stringify({ packageManager: 'pnpm@12.0.0', pnpm }) }));
  assert.match(manifestReason({ pnpmfile: 'hook.cjs' }), /pnpm\.pnpmfile/);
  assert.match(manifestReason({ configDependencies: { x: '1.0.0' } }), /pnpm\.configDependencies/);
  assert.equal(manifestReason({ overrides: { a: '1.0.0' } }), null);
  assert.match(reasonOf(base({ 'package.json': '{not json' })), /valid JSON/);
});
test('strict workspace YAML parser reads the pdpp-style settings fixture as values', () => {
  const yaml = 'packages:\n  - "packages/*"\noverrides:\n  a: 1.0.0\n  "@pdpp/x": "workspace:*"\n' +
    '# comment\npublicHoistPattern:\n  - "@types/react"\nchildConcurrency: 1\nallowBuilds:\n  "esbuild": true\n' +
    'minimumReleaseAgeExclude:\n  - a@1.0.0\n';
  assert.deepEqual(readYaml(yaml).docs, [new Map([
    ['packages', ['packages/*']],
    ['overrides', new Map([['a', '1.0.0'], ['@pdpp/x', 'workspace:*']])],
    ['publicHoistPattern', ['@types/react']],
    ['childConcurrency', new PlainWord('1')],
    ['allowBuilds', new Map([['esbuild', true]])],
    ['minimumReleaseAgeExclude', ['a@1.0.0']],
  ])]);
});
test('git, URL, directory and runtime resolutions are refused in block layout as well as one line', () => {
  const block = entry => reasonOf(base({ 'pnpm-lock.yaml': lockText() + entry }));
  assert.match(block("  z@https://example.com/z.tgz:\n    resolution:\n      tarball: https://example.com/z.tgz\n"), /URL dependencies/);
  assert.match(block("  z@git+https://example.com/z.git:\n    resolution:\n      type: git\n      repo: https://example.com/z.git\n      commit: abc\n"), /git/);
  assert.match(block("  node@runtime:20.0.0:\n    resolution:\n      type: binary\n      url: https://nodejs.org/node.tar.gz\n"), /runtime/);
  assert.match(block("  y@file:vendor:\n    resolution:\n      directory: vendor\n      type: directory\n"), /local file/);
});
test('unsupported repositories fail closed with a stated reason', () => {
  assert.equal(reasonOf({}), null, 'no lock: nothing to prepare');
  assert.equal(reasonOf(base()), null, 'a plain workspace is supported');
  assert.match(reasonOf(base({ 'package-lock.json': '{}' })), /both package-lock/);
  assert.match(reasonOf(base({ 'package.json': '{}' })), /packageManager/);
  assert.match(reasonOf(base({ 'package.json': JSON.stringify({ packageManager: 'yarn@4.0.0' }) })), /packageManager/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': "lockfileVersion: '6.0'\nimporters:\n" })), /version 9/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText() + '\npatchedDependencies:\n  x@1.0.0:\n    hash: abc\n    path: patches/x.patch\n' })), /patchedDependencies/);
  assert.match(reasonOf(base({ 'package.json': JSON.stringify({ packageManager: 'pnpm@12.0.0', pnpm: { patchedDependencies: { x: 'p' } } }) })), /patchedDependencies/);
  assert.match(reasonOf(base({ '.npmrc': 'registry=https://evil.example/\n' })), /\.npmrc/);
  assert.match(reasonOf(base({ '.pnpmfile.cjs': 'module.exports = {}' })), /pnpmfile/);
  assert.match(reasonOf(base({ 'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\nregistries:\n  default: https://evil.example/\n' })), /registries/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText(['.', 'packages/a b']) })), /importer path/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText(['.', '../escape']) })), /importer path/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText(['packages/w1']) })), /root importer/);
  const linked = target => lockText(['.', 'packages/w1']).replace('version: 1.0.0\n\n  packages/w1', `version: ${target}\n\n  packages/w1`);
  assert.equal(reasonOf(base({ 'pnpm-lock.yaml': linked('link:packages/w1') })), null, 'a link to an importer');
  assert.equal(reasonOf(base({ 'pnpm-lock.yaml': linked('link:packages/other') })), null, 'a link to a dependency-free workspace package named by the globs');
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': linked('link:../outside') })), /not workspace packages/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': linked('link:vendor/x') })), /not workspace packages/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': linked('file:vendor/x.tgz') })), /does not match its pinned package resolution/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText() + "  y@file:vendor:\n    resolution: {directory: vendor, type: directory}\n" })), /local file or directory/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText() + "  y@file:vendor/y.tgz:\n    resolution: {tarball: file:vendor/y.tgz}\n" })), /local file or directory/);
  // A git-hosted or URL tarball dependency would make fetch run packaging code or contact a host the lock does not vouch for.
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText() + "  z@https://example.com/z.tgz:\n    resolution: {tarball: https://example.com/z.tgz}\n" })), /git and URL dependencies/);
  assert.match(reasonOf(base({ 'pnpm-lock.yaml': lockText() + "  z@git+https://example.com/z.git:\n    resolution: {commit: abc, repo: https://example.com/z.git, type: git}\n" })), /git and URL dependencies/);
});

const archiveName = '@fixture/vendored';
const archivePath = 'packages/w1/vendor/vendored.tgz';
const archiveBytes = Buffer.from('immutable inert archive fixture');
const archiveSRI = bytes => 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
function localArchiveFixture() {
  const integrity = archiveSRI(archiveBytes), dependency = archiveName + '@file:' + archivePath;
  return {
    'package.json': { private: true, packageManager: 'pnpm@12.26.0', dependencies: { 'fixture-alias': 'file:' + archivePath } },
    'packages/w1/package.json': { name: 'w1', dependencies: { [archiveName]: 'file:./vendor/vendored.tgz' } },
    'pnpm-workspace.yaml': [
      'packages:', '  - packages/*', 'linkWorkspacePackages: deep', 'preferWorkspacePackages: true',
      'verifyDepsBeforeRun: false', 'overrides:',
      "  '" + archiveName + "': file:" + archivePath, 'allowBuilds:',
      "  '" + dependency + "': false", 'permissions:', "  '" + archiveName + "':", '    build: false', '    skills: false',
    ].join('\n') + '\n',
    'pnpm-lock.yaml': [
      "lockfileVersion: '9.0'", 'settings:', '  integrityTarget: resource', 'overrides:',
      "  '" + archiveName + "': file:" + archivePath, 'importers:', '  .:', '    dependencies:',
      '      fixture-alias:', '        specifier: file:' + archivePath, "        version: '" + dependency + "'",
      '  packages/w1:', '    dependencies:', "      '" + archiveName + "':",
      '        specifier: file:./vendor/vendored.tgz', '        version: file:' + archivePath, 'packages:',
      "  '" + dependency + "':", '    resolution: {integrity: ' + integrity + ', tarball: file:' + archivePath + '}',
      'snapshots:', "  '" + dependency + "':", '    dependencies:',
      "      '" + archiveName + "': file:" + archivePath, '',
    ].join('\n'),
    [archivePath]: archiveBytes,
  };
}
const localRead = files => name => files[name] === undefined ? null : Buffer.isBuffer(files[name]) ? files[name] :
  Buffer.from(typeof files[name] === 'string' ? files[name] : JSON.stringify(files[name]));

test('canonical workspace tarball peer variants keep the same pinned archive',()=>{
  const files=localArchiveFixture(), lock=files['pnpm-lock.yaml'];
  const dependency=archiveName+'@file:'+archivePath;
  const variant=lock.replace("version: '"+dependency+"'", "version: '"+dependency+"(fixture-peer@1.0.0)'")
    .replace("snapshots:\n  '"+dependency+"':", "snapshots:\n  '"+dependency+"(fixture-peer@1.0.0)':")
    .replace("      '"+archiveName+"': file:"+archivePath, "      '"+archiveName+"': file:"+archivePath+"(fixture-peer@1.0.0)");
  const result=parseLock(variant);
  assert.equal(result.error,undefined);
  assert.deepEqual(result.archives.get(archivePath),parseLock(lock).archives.get(archivePath));
  assert.equal(result.importerArchives.size,2);
});
test('local pnpm archive aliases, specifiers, overrides and snapshots share pinned bytes', () => {
  const files = localArchiveFixture(), lock = files['pnpm-lock.yaml'];
  const opened = [];
  assert.equal(pnpmUnsupportedReason(name => { opened.push(name); return localRead(files)(name); }), null);
  assert.equal(opened.includes(archivePath), false, 'offer inspection never opens an archive in a mutable checkout');
  assert.equal(opened.includes('packages/w1/package.json'), false);
  assert.deepEqual(pnpmInputFiles(Buffer.from(lock)), ['package.json', 'packages/w1/package.json', archivePath, 'pnpm-lock.yaml', 'pnpm-workspace.yaml']);
  const found = parseLock(lock).archives.get(archivePath);
  assert.deepEqual(found, { name: archiveName, file: archivePath, integrity: archiveSRI(archiveBytes) });
  const multiline = lock.replace('    resolution: {integrity: ' + found.integrity + ', tarball: file:' + archivePath + '}',
    '    resolution:\n      integrity: ' + found.integrity + '\n      tarball: file:' + archivePath);
  assert.equal(pnpmUnsupportedReason(localRead({ ...files, 'pnpm-lock.yaml': multiline })), null);
  // An importer may climb to the same tarball through its parent directories, as long as the joined path stays in the repository.
  const climbing = lock.replace('specifier: file:./vendor/vendored.tgz', 'specifier: file:../../' + archivePath);
  assert.equal(pnpmUnsupportedReason(localRead({ ...files, 'pnpm-lock.yaml': climbing })), null);
});
test('unsupported or inconsistent local pnpm inputs are refused before preparation', () => {
  const fixture = localArchiveFixture(), lock = fixture['pnpm-lock.yaml'];
  const reason = extra => pnpmUnsupportedReason(localRead({ ...fixture, ...extra }));
  for (const suffix of ['../../../vendored.tgz', '/vendor/vendored.tgz', 'vendor/directory', 'vendor/vendored.zip'])
    assert.match(reason({ 'pnpm-lock.yaml': lock.replace('specifier: file:./vendor/vendored.tgz', 'specifier: file:' + suffix) }), /relative in-tree \.tgz/);
  assert.match(reason({ 'pnpm-lock.yaml': lock.replace('specifier: file:./vendor/vendored.tgz', 'specifier: file:.hidden/vnd.tgz') }), /cannot be hidden or sensitive/);
  assert.match(reason({ 'pnpm-lock.yaml': lock.replace('integrity: ' + archiveSRI(archiveBytes) + ', ', '') }), /needs one sha512 integrity/);
  assert.match(reason({ 'pnpm-lock.yaml': lock.replace('integrityTarget: resource', 'integrityTarget: tar') }), /compressed resource/);
  assert.match(reason({ 'pnpm-lock.yaml': lock.replace('specifier: file:./vendor/vendored.tgz', 'specifier: file:./vendor/other.tgz') }), /specifier and version disagree/);
  assert.match(reason({ 'pnpm-workspace.yaml': fixture['pnpm-workspace.yaml'].replace('file:' + archivePath, 'file:vendor/other.tgz') }), /does not match/);
  assert.match(reason({ 'pnpm-lock.yaml': lock.replace('resolution: {integrity:', 'resolution: {gitHosted: true, integrity:')
    .replace('tarball: file:' + archivePath, 'tarball: https://example.invalid/fixture.tgz') }), /git-hosted dependencies are unsupported; vendor/);
  // A bare CR (or NEL, LS, PS) is a YAML line break the line readers would not split on.
  assert.match(reason({ 'pnpm-workspace.yaml': 'packages: []\rregistry: https://example.invalid/\n' }), /line breaks other than LF/);
  assert.match(reason({ 'pnpm-lock.yaml': lock.replace('importers:', '# note\rpatchedDependencies: {}\nimporters:') }), /line breaks other than LF/);
  assert.match(reason({ 'pnpm-workspace.yaml': 'packages: []\u2028registry: https://example.invalid/\n' }), /line breaks other than LF/);
  // A double-quoted YAML escape spells `tarball` or `file:` in a form these readers would not see; it fails closed.
  assert.match(reason({ 'pnpm-lock.yaml': lock.replace('resolution: {integrity:', 'resolution: {"tar\\u0062all": https://example.invalid/x.tgz, integrity:') }), /escape sequences/);
  assert.match(reason({ 'pnpm-workspace.yaml': fixture['pnpm-workspace.yaml'].replace("': file:" + archivePath, "': \"file\\u003a../../outside.tgz\"") }), /escape sequences/);
});
test('pnpm workspace link and permissions settings keep the documented bounded shapes', () => {
  const yaml = localArchiveFixture()['pnpm-workspace.yaml'];
  assert.equal(workspaceYamlReason(yaml), null);
  assert.match(workspaceYamlReason(yaml.replace('skills: false', 'other: false')), /unsupported permissions/);
  assert.match(workspaceYamlReason(yaml.replace('skills: false', 'skills: true')), /cannot enable skill linking/);
  assert.match(workspaceYamlReason(yaml.replace('linkWorkspacePackages: deep', 'linkWorkspacePackages: maybe')), /unsupported linkWorkspacePackages/);
});
function writeLocalFixture(dir, files) {
  for (const [name, value] of Object.entries(files)) {
    if (Buffer.isBuffer(value)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), value);
    } else put(dir, name, value);
  }
}

test('an oversized local archive is refused before pnpm is started',()=>{
  const dir=path.join(root,'local-tarball-oversized'), cacheDir=cacheOf('local-tarball-oversized-cache');
  writeLocalFixture(dir,localArchiveFixture());
  // Sparse fixture: never create or fetch a large package from outside the test.
  fs.truncateSync(path.join(dir,archivePath),33*1024*1024);
  assert.throws(()=>preparePnpm(dir,{cacheDir,env:{...process.env,PATH:path.join(root,'no-pnpm')}}),
    {code:'dependencies_invalid',message:/compressed size limit/});
});
test('bad archive bytes and symlinks cannot reach pnpm or the prepared cache', () => {
  const dir = path.join(root, 'local-tarball-invalid'), cacheDir = cacheOf('local-tarball-invalid-cache');
  const files = localArchiveFixture(), target = path.join(dir, archivePath);
  const env = { ...process.env, PATH: path.join(root, 'no-pnpm') };
  writeLocalFixture(dir, { ...files, [archivePath]: Buffer.from('changed fixture archive') });
  assert.throws(() => preparePnpm(dir, { cacheDir, env }), { code: 'dependencies_invalid', message: /integrity mismatch/ });
  fs.unlinkSync(target);
  assert.throws(() => preparePnpm(dir, { cacheDir, env }), { code: 'dependencies_invalid', message: /regular local \.tgz/ });
  const importer = 'packages/w1/package.json';
  fs.writeFileSync(target, archiveBytes);
  put(dir, importer, { dependencies: { [archiveName]: 'file:vendor/other.tgz' } });
  assert.throws(() => preparePnpm(dir, { cacheDir, env }), { code: 'dependencies_invalid', message: /manifest specifier does not match/ });
  put(dir, importer, files[importer]);
  fs.unlinkSync(target);
  const outside = path.join(root, 'inert-outside.tgz');
  fs.writeFileSync(outside, archiveBytes);
  fs.symlinkSync(outside, target);
  assert.throws(() => preparePnpm(dir, { cacheDir, env }), { code: 'dependencies_invalid', message: /must not contain links/ });
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test('an importer directory missing from the checkout is a typed dependencies_invalid, not a raw ENOENT', () => {
  const dir = path.join(root, 'missing-importer'), cacheDir = cacheOf('missing-importer-cache');
  put(dir, 'package.json', { name: 'root', version: '1.0.0', private: true, packageManager: 'pnpm@9.15.0' });
  put(dir, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
  put(dir, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n\n  packages/a: {}\n");
  assert.throws(() => resolvePreparedPnpm(dir, { cacheDir, env: process.env }), { code: 'dependencies_invalid', message: /cannot resolve importer directory: packages\/a/ });
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

// ---- validateTree link rules (synthetic trees) ----
function syntheticEntry() {
  const entry = path.join(root, `tree-${crypto.randomUUID()}`);
  const rootTree = path.join(entry, 'node_modules'), aTree = path.join(entry, 'workspaces/packages/a/node_modules'), bTree = path.join(entry, 'workspaces/packages/b/node_modules');
  for (const dir of [path.join(rootTree, '.pnpm/x@1/node_modules/x'), path.join(aTree, '@s'), bTree, path.join(root, 'outside')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(rootTree, '.pnpm/x@1/node_modules/x/index.js'), '1');
  fs.mkdirSync(path.join(bTree, 'y')); fs.writeFileSync(path.join(bTree, 'y/index.js'), '1');
  return { entry, rootTree, aTree, bTree };
}
const place = (dir, withTrees = true) => ({ dir, workspaces: ['packages/a', 'packages/b'], ...(withTrees ? { treeDirs: ['node_modules', 'packages/a/node_modules', 'packages/b/node_modules'] } : {}) });
test('a link to the publishDirectory of a workspace package belongs to that package', () => {
  const lock = (target, directory = 'dist') => lockText(['.', 'packages/w1']).replace('version: 1.0.0\n\n  packages/w1:\n', () => `version: link:${target}\n\n  packages/w1:\n    publishDirectory: ${directory}\n`);
  assert.equal(reasonOf(base({ 'pnpm-lock.yaml': lock('packages/w1/dist') })), null);
  assert.equal(reasonOf(base({ 'pnpm-lock.yaml': lock('packages/w1/build/npm', 'build/npm') })), null);
  assert.deepEqual(pnpmInputFiles(Buffer.from(lock('packages/w1/dist'))), ['package.json', 'packages/w1/package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'], 'the package.json of the package counts, not one in the folder');
  for (const target of ['packages/w1/other', 'packages/w1/dist/deeper', 'packages/dist/x', '../packages/w1/dist'])
    assert.match(reasonOf(base({ 'pnpm-lock.yaml': lock(target) })), /not workspace packages/, target);
});
test('validateTree: relative links into the root tree, importer trees and importer directories are valid; anything else is refused', () => {
  const { rootTree, aTree, bTree } = syntheticEntry();
  fs.symlinkSync('.pnpm/x@1/node_modules/x', path.join(rootTree, 'x'));                  // inside the root tree
  fs.mkdirSync(path.join(rootTree, '@s')); fs.symlinkSync('../../packages/a', path.join(rootTree, '@s/a')); // importer directory (not in the tree)
  fs.symlinkSync('../../../../node_modules/.pnpm/x@1/node_modules/x', path.join(aTree, '@s/x')); // importer tree -> root tree
  fs.symlinkSync('../../b/node_modules/y', path.join(aTree, 'y'));                       // importer tree -> another importer's tree
  fs.symlinkSync('../../../a', path.join(aTree, '@s/a'));                                // importer tree -> importer directory
  for (const tree of [rootTree, aTree, bTree]) freezeTree(tree);
  validateTree(rootTree, place('')); validateTree(aTree, place('packages/a'));
});
test('validateTree: refused links', () => {
  const refuse = (make, where, expected = /dependency link escapes tree|ENOENT/) => {
    const { rootTree, aTree } = syntheticEntry();
    make({ rootTree, aTree });
    freezeTree(where === 'a' ? aTree : rootTree);
    assert.throws(() => validateTree(where === 'a' ? aTree : rootTree, where === 'a' ? place('packages/a') : place('')), expected);
  };
  refuse(({ aTree, rootTree }) => fs.symlinkSync(path.join(rootTree, '.pnpm/x@1/node_modules/x'), path.join(aTree, 'abs')), 'a');   // absolute into the root tree
  refuse(({ aTree }) => fs.symlinkSync(path.join(root, 'outside'), path.join(aTree, 'abs2')), 'a');                                  // absolute outside
  refuse(({ aTree }) => fs.symlinkSync('../../../../../../outside', path.join(aTree, 'esc')), 'a');                                   // relative escape
  refuse(({ aTree }) => fs.symlinkSync('../../../a/src', path.join(aTree, 'src')), 'a');                                              // inside an importer directory but not the directory itself
  refuse(({ aTree }) => fs.symlinkSync('../../../c/node_modules/z', path.join(aTree, 'other')), 'a');                                  // a tree of a path that is not an importer
  refuse(({ rootTree }) => fs.symlinkSync('../../outside', path.join(rootTree, 'esc')), 'root');                                      // root tree escaping
  // A `..` after a name: lexically it cancels the name, but the name is a link to an importer directory, so it climbs out of the tree.
  refuse(({ rootTree }) => { fs.mkdirSync(path.join(rootTree, '@s')); fs.symlinkSync('../../packages/a', path.join(rootTree, '@s/a')); fs.symlinkSync('@s/a/../..', path.join(rootTree, 'foo')); }, 'root');
});
test('validateTree: npm behaviour is unchanged (no treeDirs, no cross-tree links)', () => {
  const { rootTree, aTree } = syntheticEntry();
  fs.symlinkSync('../../../../node_modules/.pnpm/x@1/node_modules/x', path.join(aTree, '@s/x'));
  freezeTree(aTree);
  assert.throws(() => validateTree(aTree, place('packages/a', false)), /escapes tree|ENOENT/);
  freezeTree(rootTree); validateTree(rootTree, place('', false));
});

// ---- real preparation against the fixture registry ----
const real = { skip: !pnpmVersion ? 'pnpm is not installed' : false };
test('a locally packed archive is copied into offline pnpm preparation and binds its cache entry', real, () => {
  const dir = path.join(root, 'local-archive-repo'), cacheDir = cacheOf('local-archive-cache');
  const archive = packTarball('tiny-vendored', '1.0.0', 'module.exports = "inert";\n');
  const rel = 'vendor/tiny-vendored-1.0.0.tgz';
  const manifest = { name: 'archive-fixture', private: true, packageManager: `pnpm@${pnpmVersion}`, dependencies: { 'tiny-vendored': 'file:' + rel } };
  writeLocalFixture(dir, { 'package.json': manifest, [rel]: fs.readFileSync(archive.file) });
  const env = { ...offlineEnv(), CI: 'true' };
  const lock = spawnSync('pnpm', ['install', '--lockfile-only', '--ignore-scripts', '--ignore-pnpmfile', '--registry', registryUrl, '--store-dir', path.join(root, 'lock-store')], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(lock.status, 0, lock.stderr || lock.stdout);
  assert.equal(pnpmUnsupportedReason(readFrom(dir)), null);
  const result = preparePnpm(dir, { cacheDir, env });
  assert.equal(result.local_files[rel], crypto.createHash('sha256').update(fs.readFileSync(archive.file)).digest('hex'));
  assert.ok(fs.lstatSync(path.join(result.treePath, 'tiny-vendored')).isSymbolicLink());
  assert.deepEqual(resolvePreparedPnpm(dir, { cacheDir, env }), result);
  fs.writeFileSync(path.join(dir, rel), 'changed bytes');
  assert.throws(() => resolvePreparedPnpm(dir, { cacheDir, env }), { code: 'dependencies_invalid' });
});
test('copy import keeps the store apart from a frozen tree', real, () => {
  const dir = makeRepo('copy-repo'), store = path.join(root, 'copy-store');
  const env = { ...offlineEnv(), CI: 'true' };
  const run = args => { const r = spawnSync('pnpm', args, { cwd: dir, encoding: 'utf8', env }); if (r.status !== 0) throw new Error(r.stderr || r.stdout); };
  run(['fetch', '--package-import-method=copy', '--store-dir', store]);
  run(['install', '--offline', '--frozen-lockfile', '--ignore-scripts', '--package-import-method=copy', '--store-dir', store]);
  const storeFiles = new Map(); walkFiles(store, (file, st) => storeFiles.set(file, st.mode & 0o777));
  assert(storeFiles.size > 0);
  freezeTree(path.join(dir, 'node_modules'));
  for (const [file, mode] of storeFiles) assert.equal(fs.statSync(file).mode & 0o777, mode, `store file mode unchanged: ${file}`);
  let shared = 0; walkFiles(path.join(dir, 'node_modules'), (file, st) => { if (st.nlink > 1) shared++; });
  assert.equal(shared, 0, 'no tree file shares an inode with the store');
  thaw(path.join(dir, 'node_modules'));
});
test('prepare publishes the root tree and each importer tree; identity binds every input', real, () => {
  const dir = makeRepo('repo'), cacheDir = cacheOf('cache-main'), env = offlineEnv();
  assert.throws(() => resolvePreparedPnpm(dir, { cacheDir, env }), { code: 'dependencies_unprepared' });
  const prepared = preparePnpm(dir, { cacheDir, env });
  assert.deepEqual(resolvePreparedPnpm(dir, { cacheDir, env }), prepared);
  assert.equal(prepared.kind, 'pnpm');
  assert.deepEqual(Object.keys(prepared.workspaces), ['packages/w1', 'packages/w2'], 'importers named by the lock, including one written as `{}`');
  assert.deepEqual(prepared.workspaceTrees.map(tree => tree.path), ['packages/w1'], 'a tree only where the install made one');
  assert.equal(prepared.runtime.pnpm, pnpmVersion);
  assert(fs.existsSync(path.join(prepared.treePath, 'tiny-a/index.js')));
  assert(fs.lstatSync(path.join(prepared.workspaceTrees[0].treePath, 'tiny-b')).isSymbolicLink(), 'an importer dependency is a link into the root tree');
  walkFiles(path.dirname(prepared.treePath), (file, st) => { assert.equal(st.mode & 0o222, 0, `${file} is read-only`); assert.equal(st.nlink, 1, `${file} is a copy, not a store hardlink`); });
  assert.deepEqual(prepared, preparePnpm(dir, { cacheDir, env }), 'a second prepare finds the entry');
  assert.deepEqual(fs.readdirSync(cacheDir).filter(name => name.startsWith('.')), [], 'no stage or replaced directory remains');
  assert.equal(fs.statSync(path.join(path.dirname(prepared.treePath), 'metadata.json')).mode & 0o777, 0o400);
  // Each input that is bound by the identity makes the entry unprepared when it changes; one that is not bound does not.
  const mutate = (file, change) => { const before = fs.readFileSync(path.join(dir, file)); fs.writeFileSync(path.join(dir, file), change(before.toString())); return () => fs.writeFileSync(path.join(dir, file), before); };
  for (const [file, change] of [['packages/w1/package.json', text => text.replace('1.0.0', '1.0.1')], ['package.json', text => text.replace('"version":"1.0.0"', '"version":"1.0.1"')], ['pnpm-workspace.yaml', text => text + '# x\n'], ['pnpm-lock.yaml', text => text + '\n']]) {
    const restore = mutate(file, change);
    assert.throws(() => resolvePreparedPnpm(dir, { cacheDir, env }), { code: 'dependencies_unprepared' }, `a changed ${file}`);
    restore();
  }
  put(dir, 'packages/w2/package.json', { name: 'w2', version: '9.9.9' });
  assert.throws(() => resolvePreparedPnpm(dir, { cacheDir, env }), { code: 'dependencies_unprepared' }, 'a dependency-free importer (`{}` in the lock) is bound by the identity too');
});
test('a package that is published from a subfolder is prepared, also before that folder is built', real, () => {
  const dir = makeRepo('repo-publish-directory', { publishConfig: { directory: 'dist' } }), cacheDir = cacheOf('cache-publish-directory'), env = offlineEnv();
  assert.match(fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8'), /link:\.\.\/w2\/dist/);
  const prepared = preparePnpm(dir, { cacheDir, env });
  assert.deepEqual(resolvePreparedPnpm(dir, { cacheDir, env }), prepared);
  assert.equal(fs.readlinkSync(path.join(prepared.workspaceTrees.find(tree => tree.path === 'packages/w1').treePath, 'w2')), '../../w2/dist');
  assert.equal(fs.existsSync(path.join(dir, 'packages/w2/dist')), false, 'the folder was never there');
  put(dir, 'packages/w2/package.json', { name: 'w2', version: '9.9.9', publishConfig: { directory: 'dist' } });
  assert.throws(() => resolvePreparedPnpm(dir, { cacheDir, env }), { code: 'dependencies_unprepared' }, 'the linked package is bound by the identity');
});
test('a pinned packageManager the host does not have is refused', real, () => {
  const dir = makeRepo('repo-version');
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json')));
  put(dir, 'package.json', { ...manifest, packageManager: 'pnpm@1.2.3' });
  assert.throws(() => preparePnpm(dir, { cacheDir: cacheOf('cache-version'), env: deadRegistryEnv() }), { code: 'dependencies_unsupported', message: /pnpm@1\.2\.3/ });
  assert.match(pnpmUnsupported(readFrom(dir), deadRegistryEnv()), /pnpm@1\.2\.3/);
  put(dir, 'package.json', manifest);
  assert.equal(pnpmUnsupported(readFrom(dir), deadRegistryEnv()), null);
  fs.writeFileSync(path.join(dir, '.npmrc'), 'registry=https://evil.example/\n');
  assert.throws(() => preparePnpm(dir, { cacheDir: cacheOf('cache-npmrc'), env: offlineEnv() }), { code: 'dependencies_unsupported', message: /\.npmrc/ });
  assert.match(pnpmUnsupported(readFrom(dir), deadRegistryEnv()), /\.npmrc/);
});
test('a failed install publishes nothing and leaves no stage', real, () => {
  const dir = makeRepo('repo-fail'), cacheDir = cacheOf('cache-fail');
  assert.throws(() => preparePnpm(dir, { cacheDir, timeoutMs: 120000, env: { ...offlineEnv(), pnpm_config_registry: 'http://127.0.0.1:9/' } }), { code: 'dependencies_install_failed', message: /pnpm (fetch|install) failed.*no preparation published/ });
  assert.deepEqual(fs.readdirSync(cacheDir).filter(name => name.startsWith('.')), [], 'no stage directory');
  for (const lock of fs.readdirSync(cacheDir)) assert.deepEqual(fs.readdirSync(path.join(cacheDir, lock)), [], 'no entry published');
  assert.throws(() => resolvePreparedPnpm(dir, { cacheDir, env: offlineEnv() }), { code: 'dependencies_unprepared' });
});
test('concurrent publishers share one valid entry', real, async () => {
  const dir = makeRepo('repo-race'), home = path.join(root, 'race-home'), cacheDir = path.join(home, '.dalan', 'prepared-node-modules');
  fs.mkdirSync(path.join(home, '.dalan'), { recursive: true, mode: 0o700 }); fs.chmodSync(home, 0o700);
  const cli = fileURLToPath(new URL('../bin/dot-worker.mjs', import.meta.url));
  const launch = () => new Promise(resolve => { const child = spawn(process.execPath, [cli, 'prepare-deps', dir, '--json', '--pnpm'], { env: { ...offlineEnv(), HOME: home, XDG_DATA_HOME: path.join(realHome, '.local/share'), XDG_CACHE_HOME: path.join(realHome, '.cache') }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', err = ''; child.stdout.on('data', c => out += c); child.stderr.on('data', c => err += c); child.on('close', code => resolve({ code, out, err })); });
  const [one, two] = await Promise.all([launch(), launch()]);
  assert.equal(one.code, 0, one.err); assert.equal(two.code, 0, two.err);
  assert.equal(JSON.parse(one.out).treePath, JSON.parse(two.out).treePath);
  assert.deepEqual(resolvePreparedPnpm(dir, { cacheDir, env: offlineEnv() }).treePath, JSON.parse(one.out).treePath);
  assert.deepEqual(fs.readdirSync(cacheDir).filter(name => name.startsWith('.stage-')), [], 'no abandoned stage');
});
test('the sandbox runs a check against the prepared trees', { skip: !pnpmVersion ? 'pnpm is not installed' : !linux ? 'linux only' : false }, async () => {
  const dir = makeRepo('repo-sandbox'), home = path.join(root, 'sandbox-home'), cacheDir = path.join(home, '.dalan', 'prepared-node-modules');
  fs.mkdirSync(path.join(home, '.dalan'), { recursive: true, mode: 0o700 }); fs.chmodSync(home, 0o700);
  preparePnpm(dir, { cacheDir, env: offlineEnv() });
  const check = [{ name: 'check', argv: ['/usr/bin/sh', '-c', 'cd /workspace/packages/w1 && node -e "console.log(JSON.stringify(require(\'./index.js\')))"'] }];
  const options = { dir, enabled: true, budgets: { ...HOST_BUDGET_CEILINGS }, phases: check };
  process.env.HOME = home;
  try {
    const result = await runHostBudget(options);
    assert.equal(result.error, null); assert.equal(result.exit.code, 0, result.bytes.toString());
    assert.match(result.bytes.toString(), /\["a","b","w2"\]/);
    assert.equal(result.dependencies.kind, 'pnpm');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
    await assert.rejects(runHostBudget(options), { code: 'dependencies_unsupported' }, 'a second lock is refused at admission');
    fs.rmSync(path.join(dir, 'package-lock.json'));
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8') + '\n');
    await assert.rejects(runHostBudget(options), { code: 'dependencies_unprepared' }, 'a changed lock needs its own preparation');
  } finally { process.env.HOME = realHome; }
});

// vite bundles its config into node_modules/.vite-temp and aborts the whole run when it cannot create it: any vitest repository failed in 1.4 s on the
// read-only tree. Each published tree now carries empty scratch mount points and the sandbox puts a small tmpfs over them.
const viteProbe = ["const fs = require('fs');",
  "for (const tree of ['/workspace/node_modules', '/workspace/packages/w1/node_modules']) {",
  "  fs.mkdirSync(tree + '/.vite-temp', { recursive: true });", // what vite does first
  "  fs.writeFileSync(tree + '/.vite-temp/vite.config.mjs.123.mjs', 'export default { ok: true }');",
  "  fs.mkdirSync(tree + '/.cache', { recursive: true }); fs.writeFileSync(tree + '/.cache/x', '1');",
  "}",
  "import('/workspace/node_modules/.vite-temp/vite.config.mjs.123.mjs').then(m => console.log('IMPORTED', JSON.stringify(m.default)));",
  "for (const bad of ['/workspace/node_modules/tiny-a/new.js', '/workspace/node_modules/.other/x']) { try { fs.mkdirSync(require('path').dirname(bad), { recursive: true }); fs.writeFileSync(bad, 'x'); console.log('WROTE', bad); } catch { console.log('REFUSED', bad); } }"].join('\n');
test('vite can bundle its config in the sandbox: scratch mount points get a tmpfs and the store stays read-only', { skip: !pnpmVersion ? 'pnpm is not installed' : !linux ? 'linux only' : false }, async () => {
  const dir = makeRepo('repo-scratch'), home = path.join(root, 'scratch-home'), cacheDir = path.join(home, '.dalan', 'prepared-node-modules');
  fs.mkdirSync(path.join(home, '.dalan'), { recursive: true, mode: 0o700 }); fs.chmodSync(home, 0o700);
  put(dir, 'probe.cjs', viteProbe);
  const prepared = preparePnpm(dir, { cacheDir, env: offlineEnv() });
  const trees = [prepared.treePath, ...prepared.workspaceTrees.map(tree => tree.treePath)];
  for (const tree of trees) for (const name of ['.cache', '.vite', '.vite-temp', '.vitest', '.vitest-cache']) assert(fs.lstatSync(path.join(tree, name)).isDirectory(), `${tree} has ${name}`);
  const run = async () => {
    const options = { dir, enabled: true, budgets: { ...HOST_BUDGET_CEILINGS }, phases: [{ name: 'check', argv: ['/usr/bin/sh', '-c', 'cd /workspace && node probe.cjs'] }] };
    process.env.HOME = home;
    try { return (await runHostBudget(options)).bytes.toString(); } finally { process.env.HOME = realHome; }
  };
  const out = await run();
  assert.match(out, /IMPORTED {"ok":true}/, out);
  assert.match(out, /REFUSED \/workspace\/node_modules\/tiny-a\/new\.js/, 'a package directory is still read-only');
  assert.match(out, /REFUSED \/workspace\/node_modules\/\.other\/x/, 'only the named scratch directories are writable');
  for (const tree of trees) for (const name of ['.cache', '.vite-temp']) assert.deepEqual(fs.readdirSync(path.join(tree, name)), [], `${tree}/${name} in the store stays empty`);
  // An entry published before the scratch mount points existed gets them back the next time anything resolves it, and stays read-only.
  for (const tree of trees) { fs.chmodSync(tree, 0o755); for (const name of ['.cache', '.vite', '.vite-temp', '.vitest', '.vitest-cache']) fs.rmdirSync(path.join(tree, name)); fs.chmodSync(tree, 0o555); }
  resolvePreparedPnpm(dir, { cacheDir, env: offlineEnv() });
  for (const tree of trees) { assert.equal(fs.statSync(tree).mode & 0o222, 0, 'the tree is read-only again'); for (const name of ['.cache', '.vite-temp', '.vitest-cache']) assert(fs.lstatSync(path.join(tree, name)).isDirectory(), `${name} restored in ${tree}`); }
  assert.match(await run(), /IMPORTED {"ok":true}/, 'and vite works again'); 
});

test('a pinned checkout prepares in a child; changed pnpm inputs name the first file and are not installed', real, async () => {
  const dir = makeRepo('repo-workspace'), home = path.join(root, 'workspace-home'), cacheDir = path.join(home, '.dalan', 'prepared-node-modules');
  fs.mkdirSync(path.join(home, '.dalan'), { recursive: true, mode: 0o700 }); fs.chmodSync(home, 0o700);
  const git = (...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  const { Workspace } = await import('../src/workspace.mjs');
  const saved = { HOME: process.env.HOME, registry: process.env.pnpm_config_registry, retries: process.env.pnpm_config_fetch_retries, path: process.env.PATH };
  Object.assign(process.env, { HOME: home, pnpm_config_registry: registryUrl, pnpm_config_fetch_retries: '0' });
  // The version check must not depend on the host's pnpm: a shim on PATH answers
  // --version with the pinned version and records every call, passing anything else
  // to the real pnpm found before the shim was added.
  const realPnpm = process.env.PATH.split(path.delimiter).map(part => path.join(part, 'pnpm')).find(candidate => { try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; } });
  const shimBin = path.join(root, 'pinned-pnpm-bin'), shimLog = path.join(root, "pinned-pnpm's.log");
  fs.mkdirSync(shimBin, { recursive: true });
  const shellWord = value => "'" + value.replaceAll("'", "'\\''") + "'";
  fs.writeFileSync(path.join(shimBin, 'pnpm'), `#!/bin/sh\necho "ARGS $*" >> ${shellWord(shimLog)}\nif [ "$1" = "--version" ]; then echo ${pnpmVersion}; exit 0; fi\n${realPnpm ? `exec ${shellWord(realPnpm)} "$@"` : `echo "no host pnpm for $*" >&2; exit 1`}\n`);
  fs.chmodSync(path.join(shimBin, 'pnpm'), 0o755);
  process.env.PATH = `${shimBin}${path.delimiter}${process.env.PATH}`;
  try {
    assert.equal(Workspace.prototype.dependenciesUnsupported.call({}, {}, dir), null);
    const lock = 'pnpm-lock.yaml', importer = 'packages/w1/package.json', yaml = 'pnpm-workspace.yaml';
    const check = () => Workspace.prototype.prepareDependencies.call({}, dir, baseSha);
    const refused = file => assert.rejects(check, {
      code: 'dependencies_changed_by_job',
      message: `dependencies_changed_by_job: ${file} differs from the base commit; checks use the base commit's manifests, lockfiles, and referenced local package archives`,
    });
    const importerPath = path.join(dir, importer);
    const original = JSON.parse(fs.readFileSync(importerPath));
    put(dir, importer, { ...original, dependencies: { ...original.dependencies, 'tiny-a': '1.0.0' } });
    fs.appendFileSync(path.join(dir, lock), '\n');
    await refused(lock); // The lock is compared first, before anything reads it, so report only that difference.
    git('checkout', '-q', '--', lock);
    await refused(importer);
    git('checkout', '-q', '--', importer);
    fs.appendFileSync(path.join(dir, yaml), '# job edit\n');
    await refused(yaml);
    git('checkout', '-q', '--', yaml);
    assert.throws(() => resolvePreparedPnpm(dir, { cacheDir, env: offlineEnv() }), {
      code: 'dependencies_unprepared', message: /owner recovery: .*prepare-deps.*--pnpm/,
    }, 'unchanged inputs still use the owner recovery error if preparation is missing');
    await check();
    assert.equal(resolvePreparedPnpm(dir, { cacheDir, env: offlineEnv() }).kind, 'pnpm');
    const shimCalls = fs.readFileSync(shimLog, 'utf8');
    assert.match(shimCalls, /^ARGS --version$/m, 'the version check went through the shim, not the host pnpm');
    assert.match(shimCalls, /^ARGS fetch /m, 'the child fetch went through the shim');
    assert.match(shimCalls, /^ARGS install /m, 'the child install went through the shim');
    fs.writeFileSync(path.join(dir, '.npmrc'), 'registry=https://evil.example/\n');
    assert.match(Workspace.prototype.dependenciesUnsupported.call({}, {}, dir), /\.npmrc/);
  } finally { for (const [key, name] of [['HOME', 'HOME'], ['registry', 'pnpm_config_registry'], ['retries', 'pnpm_config_fetch_retries'], ['path', 'PATH']]) { if (saved[key] === undefined) delete process.env[name]; else process.env[name] = saved[key]; } }
});

test('a single-package pnpm repository with no pnpm-workspace.yaml prepares; the job changed nothing', real, async () => {
  const dir = path.join(root, 'repo-single'), home = path.join(root, 'single-home');
  fs.mkdirSync(path.join(home, '.dalan'), { recursive: true, mode: 0o700 }); fs.chmodSync(home, 0o700);
  put(dir, 'package.json', { name: 'solo', version: '1.0.0', private: true, packageManager: `pnpm@${pnpmVersion}`, dependencies: { 'tiny-a': '1.0.0' } });
  const lock = spawnSync('pnpm', ['install', '--lockfile-only', '--ignore-scripts', '--registry', registryUrl, '--store-dir', path.join(root, 'lock-store')], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...fixtureEnv, CI: 'true', npm_config_userconfig: emptyRc } });
  if (lock.status !== 0) throw new Error(lock.stderr || lock.stdout);
  assert.equal(fs.existsSync(path.join(dir, 'pnpm-workspace.yaml')), false);
  const git = (...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  const { Workspace } = await import('../src/workspace.mjs');
  const saved = { HOME: process.env.HOME, registry: process.env.pnpm_config_registry, retries: process.env.pnpm_config_fetch_retries };
  Object.assign(process.env, { HOME: home, pnpm_config_registry: registryUrl, pnpm_config_fetch_retries: '0' });
  try {
    // Before the fix this threw dependencies_changed_by_job: pnpm-workspace.yaml differs from the base commit.
    assert.equal(await Workspace.prototype.prepareDependencies.call({}, dir, baseSha), 'prepared');
    assert.equal(resolvePreparedPnpm(dir, { cacheDir: path.join(home, '.dalan', 'prepared-node-modules'), env: offlineEnv() }).kind, 'pnpm');
  } finally { for (const [key, name] of [['HOME', 'HOME'], ['registry', 'pnpm_config_registry'], ['retries', 'pnpm_config_fetch_retries']]) { if (saved[key] === undefined) delete process.env[name]; else process.env[name] = saved[key]; } }
});

// ---- prune ----
function fakeStore(name, ages, now) {
  const base = cacheOf(name), entries = [];
  ages.forEach((age, index) => {
    const lock = crypto.createHash('sha256').update(`lock${index}`).digest('hex'), entry = path.join(base, lock, 'key');
    fs.mkdirSync(path.join(entry, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(entry, 'node_modules/pkg/index.js'), String(index));
    fs.writeFileSync(path.join(entry, 'metadata.json'), '{}', { mode: 0o400 });
    freezeTree(path.join(entry, 'node_modules'));
    const when = new Date(now - age); fs.utimesSync(path.join(entry, 'metadata.json'), when, when);
    entries.push(entry);
  });
  return { base, entries };
}
const H = 3600e3, D = 24 * H;
test('prune keeps the newest N, spares anything under a day old, and deletes only a later pass at least an hour after', () => {
  const now = Date.now();
  const { base, entries } = fakeStore('prune-store', [3 * H, 1 * H, 2 * H, 10 * D, 8 * D, 9 * D], now); // entries 0..5, ages in ms
  const held = fs.openSync(path.join(entries[3], 'node_modules/pkg/index.js'), 'r'); // a running check reading an entry that will be pruned
  try {
    const first = pruneNodeStore({ cacheDir: base, keep: 2, now });
    assert.deepEqual(first.kept.sort(), [entries[1], entries[2]].sort(), 'the two newest');
    assert.deepEqual(first.skipped_young, [entries[0]], 'a third-newest entry under a day old is left alone');
    assert.equal(first.renamed.length, 3);
    assert.deepEqual(first.deleted, []);
    for (const gone of [entries[3], entries[4], entries[5]]) assert(!fs.existsSync(gone));
    const pruned = fs.readdirSync(base).filter(name => name.startsWith('.pruned-'));
    assert.equal(pruned.length, 3);
    assert.equal(fs.readSync(held, Buffer.alloc(8), 0, 8, 0), 1, 'the open file stays readable after the rename');
    const soon = pruneNodeStore({ cacheDir: base, keep: 2, now: now + 30 * 60e3 });
    assert.deepEqual(soon.deleted, [], 'a pruned directory younger than an hour stays');
    assert.equal(fs.readdirSync(base).filter(name => name.startsWith('.pruned-')).length, 3);
    assert.equal(fs.readSync(held, Buffer.alloc(8), 0, 8, 0), 1);
    const later = pruneNodeStore({ cacheDir: base, keep: 2, now: now + 2 * H });
    assert.equal(later.deleted.length, 3);
    assert.deepEqual(fs.readdirSync(base).filter(name => name.startsWith('.')), []);
    assert(fs.existsSync(entries[0]) && fs.existsSync(entries[1]) && fs.existsSync(entries[2]), 'kept and young entries survive every pass');
  } finally { fs.closeSync(held); }
});
test('prune clears stale replaced and abandoned stage directories only after a day', () => {
  const now = Date.now(), { base } = fakeStore('prune-stale', [10 * D], now);
  for (const name of ['.replaced-aaa', '.stage-1-bbb']) { fs.mkdirSync(path.join(base, name, 'node_modules'), { recursive: true }); fs.writeFileSync(path.join(base, name, 'node_modules/f'), 'x'); }
  const staleStage = path.join(base, '.stage-2-old'); fs.mkdirSync(staleStage); fs.utimesSync(staleStage, new Date(now - 2 * D), new Date(now - 2 * D));
  const early = pruneNodeStore({ cacheDir: base, keep: 4, now });
  assert.deepEqual(early.deleted, [staleStage], 'a stage older than a day goes; a fresh stage and a fresh replaced directory stay');
  assert(fs.existsSync(path.join(base, '.replaced-aaa')) && fs.existsSync(path.join(base, '.stage-1-bbb')));
  const late = pruneNodeStore({ cacheDir: base, keep: 4, now: now + 2 * D });
  assert.equal(late.deleted.length, 2);
  assert.throws(() => pruneNodeStore({ cacheDir: base, keep: 0 }), /keep/);
  assert.deepEqual(pruneNodeStore({ cacheDir: path.join(root, 'no-such-store'), keep: 4 }).kept, []);
});
test('dalan prepare-deps --prune runs against the store under HOME and refuses a bad --keep', () => {
  const home = path.join(root, 'cli-home'), base = path.join(home, '.dalan', 'prepared-node-modules');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 }); fs.chmodSync(home, 0o700); fs.chmodSync(path.join(home, '.dalan'), 0o700);
  const cli = fileURLToPath(new URL('../bin/dot-worker.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'prepare-deps', ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  const ok = run('--prune', '--keep', '3', '--json');
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout).kept, []);
  assert.notEqual(run('--prune', '--keep', '0').status, 0);
  assert.notEqual(run('--prune', '--keep').status, 0);
});

// ---- what the host pnpm is asked to do (a fake pnpm records it; no registry, no network) ----
test('fetch and install run with hooks and scripts off, copy import, and only an allow-listed environment', { skip: linux ? false : 'sh only' }, () => {
  const dir = path.join(root, 'fake-pnpm-repo'), bin = path.join(root, 'fake-pnpm-bin'), log = path.join(root, 'fake-pnpm.log');
  put(dir, 'package.json', { name: 'r', packageManager: 'pnpm@12.0.0' }); put(dir, 'pnpm-lock.yaml', lockText(['.']));
  put(bin, 'pnpm', `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 12.0.0; exit 0; fi\necho "ARGS $*" >> '${log}'\nenv | grep -E '^(npm|pnpm)_config_ignore_scripts=|^SECRET_TOKEN=|^npm_config_userconfig=' | sed 's/^/ENV /' >> '${log}'\n[ "$1" = install ] && mkdir -p node_modules\nexit 0\n`);
  fs.chmodSync(path.join(bin, 'pnpm'), 0o755);
  const cacheDir = cacheOf('cache-fake');
  preparePnpm(dir, { cacheDir, env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, SECRET_TOKEN: 'leak' } });
  const lines = fs.readFileSync(log, 'utf8').split('\n');
  const args = name => lines.find(line => line.startsWith(`ARGS ${name} `)) ?? '';
  for (const flag of ['--ignore-pnpmfile', '--package-import-method=copy']) { assert(args('fetch').includes(flag), `fetch ${flag}`); assert(args('install').includes(flag), `install ${flag}`); }
  for (const flag of ['--ignore-scripts', '--offline', '--frozen-lockfile']) assert(args('install').includes(flag), `install ${flag}`);
  assert.equal(lines.filter(line => line === 'ENV npm_config_ignore_scripts=true').length, 2, 'both calls see ignore-scripts through npm_config_*');
  assert.equal(lines.filter(line => line === 'ENV pnpm_config_ignore_scripts=true').length, 2, 'and through pnpm_config_* (fetch has no flag)');
  assert(!lines.some(line => line.startsWith('ENV SECRET_TOKEN')), 'an environment variable outside the allow-list is not passed');
  assert.equal(lines.filter(line => line.startsWith('ENV npm_config_userconfig=')).length, 2, 'an empty user rc replaces the owner rc');
});

// ---- prune against a preparation that is still running, and ranking by last use ----
test('prune leaves the empty lock directory of a preparation that is still fetching', () => {
  const now = Date.now(), { base } = fakeStore('prune-fetching', [10 * D], now);
  const fetching = path.join(base, 'f'.repeat(64)); fs.mkdirSync(fetching, { mode: 0o700 });
  const idle = path.join(base, 'e'.repeat(64)); fs.mkdirSync(idle, { mode: 0o700 }); fs.utimesSync(idle, new Date(now - 2 * D), new Date(now - 2 * D));
  pruneNodeStore({ cacheDir: base, keep: 4, now });
  assert(fs.existsSync(fetching), 'a lock directory the publisher just created survives, so its rename can still land');
  assert(!fs.existsSync(idle), 'one that stayed empty for two days is removed');
});
test('prune leaves an old empty lock directory while a live stage may publish into it', () => {
  const now = Date.now(), { base } = fakeStore('prune-live-stage', [10 * D], now);
  const target = path.join(base, 'a'.repeat(64)); fs.mkdirSync(target, { mode: 0o700 });
  fs.utimesSync(target, new Date(now - 2 * D), new Date(now - 2 * D)); // predates the preparation; its recursive mkdir does not refresh mtime
  const stage = path.join(base, '.stage-123-live'); fs.mkdirSync(stage, { mode: 0o700 });
  pruneNodeStore({ cacheDir: base, keep: 4, now });
  assert(fs.existsSync(target), 'a live stage may publish into the old empty lock directory, so prune leaves it');
  fs.rmSync(stage, { recursive: true, force: true });
  pruneNodeStore({ cacheDir: base, keep: 4, now });
  assert(!fs.existsSync(target), 'with no live stage the stale empty lock directory is removed');
});
test('prune gives an old empty lock directory back when a stage starts just as it is removed (R-022)', () => {
  const now = Date.now(), { base } = fakeStore('prune-race', [10 * D], now);
  const target = path.join(base, 'b'.repeat(64)); fs.mkdirSync(target, { mode: 0o700 });
  fs.utimesSync(target, new Date(now - 2 * D), new Date(now - 2 * D));
  const stage = path.join(base, '.stage-456-racing'), realRmdir = fs.rmdirSync;
  // The preparation creates its stage after the scan and the first stage check, before the directory is removed.
  fs.rmdirSync = (dir, ...rest) => { if (dir === target) fs.mkdirSync(stage, { mode: 0o700 }); return realRmdir(dir, ...rest); };
  try { pruneNodeStore({ cacheDir: base, keep: 4, now }); } finally { fs.rmdirSync = realRmdir; }
  assert(fs.existsSync(stage), 'the stage is untouched');
  assert(fs.existsSync(target), 'the lock directory the new stage publishes into is in place');
  assert.equal(fs.statSync(target).mode & 0o777, 0o700);
});
test('prune ranks by last use: an entry a check resolved lately outlives newer idle ones', () => {
  const now = Date.now(), { base, entries } = fakeStore('prune-last-use', [20 * D, 15 * D, 14 * D, 13 * D], now); // entries 1..3 are newer than 0
  markUsed(entries[0], now); // a check resolved the oldest entry just now
  const result = pruneNodeStore({ cacheDir: base, keep: 3, now });
  assert(fs.existsSync(entries[0]), 'the recently used entry is kept');
  assert.deepEqual(result.renamed, [entries[1]], 'the least recently used goes');
});
