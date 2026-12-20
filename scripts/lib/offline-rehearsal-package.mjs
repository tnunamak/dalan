// Hermetic packed install for synthetic release tests. Never consult the user's npm home, cache or registry.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function nodeFirstNpmEnv(env, execPath = process.execPath) {
  const nodeDir = path.dirname(execPath);
  return { ...env, PATH: env.PATH ? nodeDir + path.delimiter + env.PATH : nodeDir };
}

function isPackEntry(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && typeof value.name === 'string' && typeof value.version === 'string' && typeof value.filename === 'string'
    && Array.isArray(value.files) && value.files.every(file => file && typeof file === 'object' && typeof file.path === 'string');
}
function packEntries(output) {
  const parsed = JSON.parse(output);
  let entries = [];
  if (Array.isArray(parsed)) entries = parsed;
  else if (parsed && typeof parsed === 'object') entries = isPackEntry(parsed) ? [parsed] : Object.values(parsed);
  assert.ok(entries.length > 0 && entries.every(isPackEntry), 'npm pack --json printed package entries with file lists');
  return entries;
}


const MAX_PREPARED_MANIFEST_BYTES = 1024 ** 2;

function preparedPathStat(root, file) {
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('path is outside the prepared dependencies');
  let current = root;
  let info = fs.lstatSync(root);
  for (const part of relative.split(path.sep)) {
    if (!info.isDirectory()) throw new Error('path crosses a non-directory or symbolic link');
    current = path.join(current, part);
    info = fs.lstatSync(current);
  }
  return info;
}

function readPreparedManifest(directory, preparedRoot) {
  try {
    let file = path.join(directory, 'package.json');
    let info = preparedPathStat(preparedRoot, file);
    if (info.isSymbolicLink()) {
      const target = fs.readlinkSync(file);
      // Resolve this one relative link against the original package. Reject
      // intermediate links and paths whose normalization could skip a component.
      if (path.isAbsolute(target) || path.normalize(target) !== target || target.endsWith(path.sep))
        throw new Error('manifest link must be a normalized relative path');
      file = path.resolve(directory, target);
      info = preparedPathStat(preparedRoot, file);
    }
    if (!info.isFile() || info.size > MAX_PREPARED_MANIFEST_BYTES)
      throw new Error('manifest must be a bounded regular file');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
        throw new Error('manifest changed before reading');
      const bytes = Buffer.alloc(info.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
        if (!count) break;
        size += count;
      }
      if (size !== info.size) throw new Error('manifest changed during reading');
      const manifest = JSON.parse(bytes.toString('utf8', 0, size));
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
        throw new Error('manifest must be a JSON object');
      return manifest;
    } finally { fs.closeSync(fd); }
  } catch {
    // Do not echo a parser error that might include source bytes.
    throw new Error('unverified prepared manifest: expected a bounded regular JSON file inside the prepared dependencies');
  }
}

// Stage a prepared dependency for packing: copy it without its top-level node_modules (nested dependencies are
// separate lock entries, packed on their own) and without its pack lifecycle scripts. A shipped file or directory
// that happens to be named node_modules deeper in the package stays, and symlinks stay symlinks with their targets
// unchanged, so the staged tarball is the published dependency, not a dereferenced approximation of it.
function stageDependency(directory, copy, preparedRoot) {
  const manifest = readPreparedManifest(directory, preparedRoot);
  for (const hook of ['prepare', 'prepack', 'prepublish', 'prepublishOnly']) delete manifest.scripts?.[hook];
  const topLevelModules = path.join(directory, 'node_modules');
  const sourceManifest = path.join(directory, 'package.json');
  fs.cpSync(directory, copy, { recursive: true, dereference: false, verbatimSymlinks: true,
    filter: source => source !== topLevelModules && source !== sourceManifest });
  makeWritable(copy);
  // Stage just the edited manifest as a new regular file. No other shipped
  // symlinks are rewritten, and the prepared source is never edited.
  fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return copy;
}

// Prepared dependencies may be read-only; a staged copy (and the offline-install scratch tree holding it) must stay
// removable in a sandbox. Walk by lstat, never following a symlink: its target is not ours to chmod or remove.
function makeWritable(dir) {
  fs.chmodSync(dir, 0o700);
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    const stat = fs.lstatSync(child);
    if (stat.isDirectory()) makeWritable(child);
    else if (!stat.isSymbolicLink()) fs.chmodSync(child, stat.mode | 0o200);
  }
}

export function installRehearsalPackage({repo, root, previous}) {
    const base = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
    const pkg = previous ? JSON.parse(execFileSync('tar', ['-xOzf', previous, 'package/package.json'], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024,
    })) : base;
    assert.equal(pkg.name, base.name, 'the previous archive must be Dalan');
    assert.deepEqual(pkg.dependencies, base.dependencies,
      'previous dependencies differ; prepare the previous release with its own exact runtime lock first');
    const home = path.join(root, 'home');
    const prefix = path.join(root, 'prefix');
    const archives = path.join(prefix, 'archives');
    const temp = path.join(root, 'tmp');
    const runtime = path.join(root, 'runtime');
    for (const dir of [home, archives, temp, runtime]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const userconfig = path.join(root, 'user.npmrc');
    const globalconfig = path.join(root, 'global.npmrc');
    fs.writeFileSync(userconfig, '');
    fs.writeFileSync(globalconfig, '');
    const npmEnv = {
      PATH: process.env.PATH, HOME: home, TMPDIR: temp,
      npm_config_cache: path.join(root, 'cache'),
      npm_config_userconfig: userconfig, npm_config_globalconfig: globalconfig,
      npm_config_registry: 'http://127.0.0.1:9/',
    };
    const npm = args => execFileSync('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: prefix, env: nodeFirstNpmEnv(npmEnv), encoding: 'utf8', timeout: 75_000, maxBuffer: 24 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // npm ci has already prepared these exact dependency versions for CI. Pack only those runtime inputs for
    // the scratch lock; neither the user's npm cache/config nor registry metadata is needed inside the smoke.
    const lock = JSON.parse(fs.readFileSync(path.join(repo, 'package-lock.json'), 'utf8'));
    assert.equal(lock.lockfileVersion, 3);
    assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
    const moduleRoot = fs.realpathSync(path.join(repo, 'node_modules'));
    const locations = new Map();
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (!key || entry.dev) continue;
      assert.ok(key.startsWith('node_modules/') && path.posix.normalize(key) === key && !entry.link, 'smoke requires locked runtime packages, not workspace links');
      const directory = path.join(moduleRoot, key.slice('node_modules/'.length));
      let info;
      try { info = preparedPathStat(moduleRoot, directory); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!info) {
        assert.ok(entry.optional, 'missing prepared runtime package: ' + key);
        locations.set(key, null);
        continue;
      }
      assert.ok(info.isDirectory(), 'runtime input must be a directory within the prepared dependencies');
      const metadata = readPreparedManifest(directory, moduleRoot);
      assert.equal(metadata.version, entry.version, 'prepared runtime version: ' + key);
      assert.equal(metadata.name, entry.name ?? key.split('node_modules/').at(-1), 'prepared runtime identity: ' + key);
      locations.set(key, { directory, id: metadata.name + '@' + metadata.version });
    }
    const inputs = new Map(previous ? [] : [[pkg.name + '@' + pkg.version, repo]]);
    for (const item of locations.values()) if (item && !inputs.has(item.id)) inputs.set(item.id, item.directory);
    // Hermetic local tarballs: `npm pack <dir>` always runs the package's prepare/prepack lifecycle (even with
    // --ignore-scripts), and a prepared dependency's prepare needs its own dev tools (koa's gen-esm-wrapper), which
    // are not installed and would need the network. The prepared node_modules copy is already the published content,
    // so pack a staged copy of each dependency with those lifecycle scripts removed; its top-level node_modules are
    // separate lock entries and are not copied. This package itself has no pack lifecycle and packs from the checkout as-is.
    const staging = path.join(root, 'staging');
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    const staged = [...inputs.entries()].map(([id, directory], index) =>
      directory === repo ? directory : stageDependency(directory, path.join(staging, String(index)), moduleRoot));
    const artifacts = new Map(packEntries(npm(['pack', '--json', '--pack-destination', archives, ...staged]))
      .map(item => [item.name + '@' + item.version, item]));
    const packedLock = id => {
      const item = artifacts.get(id);
      assert.ok(item && path.basename(item.filename) === item.filename && item.integrity.startsWith('sha512-'), 'missing packed fixture: ' + id);
      return { resolved: 'file:archives/' + item.filename, integrity: item.integrity };
    };
    const packed = previous ? (() => {
      const bytes = fs.readFileSync(previous);
      fs.writeFileSync(path.join(archives, 'previous.tgz'), bytes, { flag: 'wx' });
      return { resolved: 'file:archives/previous.tgz', integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
    })() : packedLock(pkg.name + '@' + pkg.version);
    const project = { name: 'dalan-install-fixture', version: '1.0.0', private: true, dependencies: { [pkg.name]: packed.resolved } };
    const packages = {
      '': project,
      ['node_modules/' + pkg.name]: { version: pkg.version, ...packed, bin: pkg.bin, engines: pkg.engines, dependencies: pkg.dependencies },
    };
    for (const [key, item] of locations) {
      const entry = { ...lock.packages[key] };
      if (item) Object.assign(entry, packedLock(item.id));
      else {
        // Platform-optional package absent from the prepared inputs must not resolve against the real registry.
        entry.resolved = 'file:archives/unavailable-optional-input.tgz';
        delete entry.integrity;
      }
      packages[key] = entry;
    }
    fs.writeFileSync(path.join(prefix, 'package.json'), JSON.stringify(project));
    fs.writeFileSync(path.join(prefix, 'package-lock.json'), JSON.stringify({
      name: project.name, version: project.version, lockfileVersion: 3, requires: true, packages,
    }));
    npm(['ci', '--omit=dev']);
    const bin = path.join(prefix, 'node_modules', '.bin', 'dalan');
    return { bin, installed: path.join(prefix, 'node_modules', pkg.name), version: pkg.version, integrity: packed.integrity };
}
export { makeWritable };
