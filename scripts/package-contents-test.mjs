// What `npm publish` would ship. The package must carry everything its commands load and nothing that is only for
// tests, local state or build leftovers. This checks the pack list and installs a local tarball in a scratch prefix; it publishes nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { marked } from 'marked';
import './release/rehearse-upgrade-test.mjs';
import './acceptance/grade-run.test.mjs';
import './release/upgrade-0991-test.mjs';

// npm's launcher may also resolve `node` via PATH. Prefer both tools from
// the running Node installation, while retaining PATH as npm's fallback.
function nodeFirstNpmEnv(env, execPath = process.execPath) {
  const nodeDir = path.dirname(execPath);
  return { ...env, PATH: env.PATH ? nodeDir + path.delimiter + env.PATH : nodeDir };
}

test('package checks prefer npm alongside the running Node and keep the existing fallback', () => {
  const node = path.resolve('current-node', 'bin', 'node');
  const fallback = path.resolve('other-node', 'bin');
  const env = { PATH: fallback, npm_config_offline: 'true' };
  assert.deepEqual(nodeFirstNpmEnv(env, node), { ...env, PATH: [path.dirname(node), fallback].join(path.delimiter) });
  assert.deepEqual(nodeFirstNpmEnv({}, node), { PATH: path.dirname(node) });
});

const repo = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));

// `npm pack --json` prints an array of package entries under npm 11 and an object of package entries under npm 12.
// Read either shape, and refuse anything that is not a list of complete entries instead of guessing at a file list.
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

// Hermetic: the pack list must not depend on the caller's npm configuration or reach the network. Run npm with an
// explicit minimal environment (empty user/global config, scratch cache and HOME), a dead registry and --offline, so a
// release cut on an offline machine or inside an agent session sees the same list as CI.
const packRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-pack-'));
process.on('exit', () => fs.rmSync(packRoot, { recursive: true, force: true }));
for (const name of ['user.npmrc', 'global.npmrc']) fs.writeFileSync(path.join(packRoot, name), '');
const packEnv = {
  PATH: nodeFirstNpmEnv({ PATH: process.env.PATH }).PATH, HOME: packRoot, TMPDIR: packRoot,
  npm_config_cache: path.join(packRoot, 'cache'),
  npm_config_userconfig: path.join(packRoot, 'user.npmrc'),
  npm_config_globalconfig: path.join(packRoot, 'global.npmrc'),
  npm_config_registry: 'http://127.0.0.1:9/',
  npm_config_update_notifier: 'false',
};
const packArgs = ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'];
const packList = () => packEntries(execFileSync('npm', packArgs, { cwd: repo, env: packEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
const packedEntries = packList();
assert.equal(packedEntries.length, 1, 'packing the checkout yields one package');
const [entry] = packedEntries;
assert.equal(entry.name, pkg.name, 'the pack list is for this package');
assert.equal(entry.version, pkg.version, 'the pack list is for this version');
const dependencies = entry.files.filter(file => file.path.startsWith('node_modules/')).map(file => file.path);
const candidate = pkg.dependencies['@tnunamak/gozar'].startsWith('file:vendor/');

test('the pack list reader accepts the npm 11 array and npm 12 object shapes and nothing else', () => {
  const one = { id: 'x@1.0.0', name: 'x', version: '1.0.0', filename: 'x-1.0.0.tgz', integrity: 'sha512-a', files: [{ path: 'a.mjs', size: 1, mode: 420 }, { path: 'package.json', size: 2, mode: 420 }] };
  const two = { ...one, id: 'y@2.0.0', name: 'y', version: '2.0.0', filename: 'y-2.0.0.tgz', files: [{ path: 'b.mjs', size: 1, mode: 420 }] };
  assert.deepEqual(packEntries(JSON.stringify([one])), [one], 'npm 11 array, one package');
  assert.deepEqual(packEntries(JSON.stringify([one, two])), [one, two], 'npm 11 array, several packages');
  assert.deepEqual(packEntries(JSON.stringify({ 'x@1.0.0': one })), [one], 'npm 12 object, one package');
  assert.deepEqual(packEntries(JSON.stringify({ 'x@1.0.0': one, 'y@2.0.0': two })), [one, two], 'npm 12 object, several packages');
  assert.deepEqual(packEntries(JSON.stringify(one)), [one], 'a bare entry object');
  for (const bad of [
    '[]', '{}', 'null', '"x"', '42',
    JSON.stringify({ x: { name: 'x' } }),
    JSON.stringify([{ ...one, files: 'a.mjs' }]),
    JSON.stringify([{ ...one, files: [{ size: 1 }] }]),
    JSON.stringify({ 'x@1.0.0': one, extra: 'nope' }),
    JSON.stringify([one, null]),
  ]) assert.throws(() => packEntries(bad), undefined, `rejects ${bad}`);
});

test('the temporary candidate is the only bundled dependency', () => {
  if (candidate) {
    assert.ok(dependencies.includes('node_modules/@tnunamak/gozar/package.json'));
    assert.ok(dependencies.includes('node_modules/@tnunamak/gozar/packages/gozar-core/generated/gozar_core_bg.wasm'));
    assert.ok(dependencies.every(file => file.startsWith('node_modules/@tnunamak/gozar/')));
  } else assert.deepEqual(dependencies, []);
});
test('hermetic: the npm pack list needs no network and ignores the caller npm environment', () => {
  assert.ok(packArgs.includes('--offline'), 'npm pack runs offline');
  assert.equal(packEnv.npm_config_registry, 'http://127.0.0.1:9/', 'the registry is unreachable, so any fetch would fail');
  assert.deepEqual(Object.keys(packEnv).filter(k => k.startsWith('npm_')).sort(),
    ['npm_config_cache', 'npm_config_globalconfig', 'npm_config_registry', 'npm_config_update_notifier', 'npm_config_userconfig'],
    'no inherited npm_* setting (registry, proxy, token) reaches npm pack');
  const saved = process.env.npm_config_registry;
  try {
    process.env.npm_config_registry = 'http://127.0.0.1:9/poisoned-by-caller/';
    const [againEntry] = packList();
    assert.deepEqual(againEntry.files.map(f => f.path).sort(), entry.files.map(f => f.path).sort(),
      'the same pack list with the network unreachable and a poisoned caller registry');
  } finally {
    if (saved === undefined) delete process.env.npm_config_registry; else process.env.npm_config_registry = saved;
  }
});
const files = new Set(entry.files.map(file => file.path).filter(file => !dependencies.includes(file)));

function markdownDestinations(source) {
  const destinations = [];
  const visit = tokens => {
    for (const token of tokens ?? []) {
      if (token.type === 'link' || token.type === 'image') destinations.push(token.href);
      if (token.type === 'html') {
        for (const match of token.text.matchAll(/\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) destinations.push(match.slice(1).find(Boolean));
      }
      visit(token.tokens);
    }
  };
  visit(marked.lexer(source));
  return destinations;
}

// GitHub heading anchors: plain text lowercased, punctuation dropped, spaces to hyphens, repeats suffixed -1, -2, ...
const plainText = tokens => (tokens ?? []).map(token => token.tokens ? plainText(token.tokens) : (token.type === 'html' ? '' : token.text ?? token.raw ?? '')).join('');
function headingAnchors(source) {
  const seen = new Map();
  const anchors = new Set();
  const visit = tokens => {
    for (const token of tokens ?? []) {
      if (token.type === 'heading') {
        const base = plainText(token.tokens).toLowerCase().trim().replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, '').replace(/ /g, '-');
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        anchors.add(count ? `${base}-${count}` : base);
      }
      if (token.type === 'html') for (const match of token.text.matchAll(/\b(?:id|name)\s*=\s*"([^"]+)"/gi)) anchors.add(match[1]);
      if (token.items) visit(token.items);
      visit(token.tokens);
    }
  };
  visit(marked.lexer(source));
  return anchors;
}

function packedMarkdownLinks() {
  const missing = [];
  const markdownFiles = [...files].filter(file => /\.md$/i.test(file));
  assert.ok(markdownFiles.length > 0, 'the packed file list contains Markdown files to scan');
  const anchorCache = new Map();
  const anchorsOf = file => {
    if (!anchorCache.has(file)) anchorCache.set(file, headingAnchors(fs.readFileSync(path.join(repo, file), 'utf8')));
    return anchorCache.get(file);
  };
  for (const file of markdownFiles) {
    const source = fs.readFileSync(path.join(repo, file), 'utf8');
    for (const destination of markdownDestinations(source)) {
      if (destination?.startsWith('#')) {
        let fragment;
        try { fragment = decodeURIComponent(destination.slice(1)).toLowerCase(); } catch { fragment = destination.slice(1); }
        if (fragment && fragment !== 'top' && !anchorsOf(file).has(fragment)) missing.push(`${file} links to missing heading ${destination}`);
        continue;
      }
      if (!destination || destination.startsWith('/') || destination.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(destination)) continue;
      const pathname = destination.split(/[?#]/, 1)[0];
      let decoded;
      try { decoded = decodeURIComponent(pathname); }
      catch { missing.push(`${file} links malformed URL ${destination}`); continue; }
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), decoded));
      if (target === '..' || target.startsWith('../')) missing.push(`${file} links outside the package with ${destination}`);
      else if (!files.has(target)) missing.push(`${file} links to unpacked ${target} (${destination})`);
      else if (/\.md$/i.test(target) && destination.includes('#')) {
        let fragment = destination.slice(destination.indexOf('#') + 1);
        try { fragment = decodeURIComponent(fragment); } catch { /* compare the raw text */ }
        if (fragment && !anchorsOf(target).has(fragment.toLowerCase())) missing.push(`${file} links to missing heading ${destination} in ${target}`);
      }
    }
  }
  return missing;
}

test('the package names the commands it installs', () => {
  assert.notEqual(pkg.private, true, 'the package can be published');
  assert.equal(pkg.name, '@tnunamak/dalan');
  assert.ok(Array.isArray(pkg.files) && pkg.files.length, 'an allow-list, not "everything not ignored"');
  assert.equal(pkg.bin.dalan, 'bin/dalan.mjs');
  for (const target of Object.values(pkg.bin)) assert.ok(files.has(target), `${target} ships`);
  for (const required of [
    'README.md', 'LICENSE', 'package.json', 'src/try.mjs', 'src/demo-worker.mjs', 'src/server.mjs', 'CONTRIBUTING.md',
    'qualification/mcp.json', 'qualification/protocol-v0.json', 'qualification/README.md',
    'contracts/adapter-qualification.schema.json',
    'integrations/harnesses/copilot/.github/agents/dalan.agent.md',
    // The packaged Codex plugin is generated from these at install time:
    // without any one of them the generated plugin loses the shared
    // when-to-delegate skill text the Claude Code skill carries.
    'integrations/harnesses/codex/generate.mjs',
    'integrations/harnesses/shared/SKILL.md',
    'integrations/harnesses/shared/contract.json',
    'integrations/harnesses/claude/skills/dalan/SKILL.md',
    'scripts/worker-probe-canary.mjs', 'scripts/verify-worker-instruction-canary.mjs',
  ]) assert.ok(files.has(required), `${required} ships`);
});

test('the scripts that the installed-package setup, upgrade and removal documentation runs ship', () => {
  for (const script of ['scripts/worker-bridge-setup.mjs', 'scripts/upgrade-drain.mjs']) assert.ok(files.has(script), `${script} ships`);
  for (const doc of ['docs/service-setup.md', 'docs/dalan-upgrade.md', 'docs/operations.md']) {
    const source = fs.readFileSync(path.join(repo, doc), 'utf8');
    for (const [, script] of source.matchAll(/(?:\$\(npm root -g\)\/@tnunamak\/dalan\/|\bnode )(scripts\/(?:worker-bridge-setup|upgrade-drain)\.mjs)/g)) assert.ok(files.has(script), `${doc} runs ${script}`);
  }
});

test('no tests, fixtures, local state or build leftovers ship', () => {
  assert.ok(![...files].some(file => file.startsWith('scripts/release/') || file.startsWith('scripts/acceptance/')), 'development rehearsal and acceptance tools do not ship');
  const copilotAgent = 'integrations/harnesses/copilot/.github/agents/dalan.agent.md';
  // The small project that a trial gives a new user, with its failing test: exactly these files.
  const example = ['README.md', 'package.json', 'src/cart.js', 'test/cart.test.js'].map(file => `.github/readme/example/${file}`);
  assert.deepEqual([...files].filter(file => file.startsWith('.github/')).sort(), example.sort());
  const leaks = [...files].filter(file => file !== copilotAgent && !example.includes(file) && /(^|\/)(test|tests|test-fixtures|test-support|fixtures|__pycache__|node_modules|\.git[^/]*|\.env[^/]*|\.config|\.local)(\/|$)|(?:-test|\.test)\.mjs$|-e2e\.mjs$|\.pyc$|\.log$|\.sock$|\.tgz$/.test(file));
  assert.deepEqual(leaks, []);
});

test('every relative import of a shipped module resolves to a shipped file', () => {
  const missing = [];
  for (const file of files) {
    if (!file.endsWith('.mjs')) continue;
    const source = fs.readFileSync(path.join(repo, file), 'utf8');
    for (const [, specifier] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      if (!files.has(target)) missing.push(`${file} imports ${specifier}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('every relative link in shipped Markdown targets a packed file', () => {
  assert.deepEqual(packedMarkdownLinks(), []);
});

function unitSections(source) {
  const sections = new Map();
  let section;
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[#;]/.test(line)) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1];
      if (!sections.has(section)) sections.set(section, new Map());
      continue;
    }
    const directive = /^([^=]+)=(.*)$/.exec(line);
    assert.ok(section && directive, 'unit fixture uses simple section/key=value syntax');
    sections.get(section).set(directive[1].trim(), directive[2].trim());
  }
  return sections;
}

function assertDeadmanRestartPolicy(source) {
  const sections = unitSections(source);
  assert.equal(sections.get('Service')?.get('Restart'), 'always', 'restart on clean and failed exits');
  assert.equal(sections.get('Service')?.get('RestartSec'), '3s', 'retain crash-loop backoff');
  assert.equal(sections.get('Unit')?.get('StartLimitIntervalSec'), '0', 'never park permanently at the start-rate limit');
}

test('shipped deadman unit restarts on any exit without start-limit parking', () => {
  const unit = 'systemd/dot-deadman.service';
  assert.ok(files.has(unit), unit + ' ships');
  const source = fs.readFileSync(path.join(repo, unit), 'utf8');
  assertDeadmanRestartPolicy(source);
  assert.throws(() => assertDeadmanRestartPolicy(source.replace('Restart=always', 'Restart=on-failure')));
  assert.throws(() => assertDeadmanRestartPolicy(source.replace('StartLimitIntervalSec=0', 'StartLimitIntervalSec=10s')));
  assert.throws(() => assertDeadmanRestartPolicy(source.replace('StartLimitIntervalSec=0', '# StartLimitIntervalSec=0')));
});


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

test('staging a dependency drops only its top-level node_modules and keeps shipped names and symlinks', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-stage-')));
  try {
    const directory = path.join(root, 'dep');
    fs.mkdirSync(path.join(directory, 'node_modules', 'nested-dep'), { recursive: true });
    fs.mkdirSync(path.join(directory, 'lib', 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'lib', 'manifest.json'),
      JSON.stringify({ name: 'dep', version: '1.0.0', scripts: { prepare: 'exit 1' } }));
    fs.chmodSync(path.join(directory, 'lib', 'manifest.json'), 0o444);
    fs.symlinkSync(path.join('lib', 'manifest.json'), path.join(directory, 'package.json'));
    fs.writeFileSync(path.join(directory, 'node_modules', 'nested-dep', 'index.js'), 'nested');
    fs.writeFileSync(path.join(directory, 'lib', 'node_modules', 'keep.txt'), 'shipped');
    fs.writeFileSync(path.join(directory, 'lib', 'real.txt'), 'real');
    fs.symlinkSync('real.txt', path.join(directory, 'lib', 'link.txt'));
    const copy = stageDependency(directory, path.join(root, 'copy'), root);
    assert.equal(fs.existsSync(path.join(copy, 'node_modules')), false,
      'top-level node_modules are separate lock entries and are not copied');
    assert.equal(fs.readFileSync(path.join(copy, 'lib', 'node_modules', 'keep.txt'), 'utf8'), 'shipped',
      'a shipped nested node_modules stays');
    assert.ok(fs.lstatSync(path.join(copy, 'lib', 'link.txt')).isSymbolicLink(), 'a shipped symlink stays a symlink');
    assert.equal(fs.readlinkSync(path.join(copy, 'lib', 'link.txt')), 'real.txt', 'with its target unchanged');
    assert.equal(JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8')).scripts.prepare, undefined,
      'pack lifecycle scripts are removed from the staged copy');
    assert.equal(fs.lstatSync(path.join(copy, 'package.json')).isSymbolicLink(), false,
      'the edited staged manifest is a regular file, not a link into the prepared dependency');
    assert.equal(JSON.parse(fs.readFileSync(path.join(copy, 'lib', 'manifest.json'), 'utf8')).scripts.prepare, 'exit 1',
      'editing the staged manifest does not write through to its link target');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('staging resolves a sibling manifest in the original prepared tree', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-sibling-stage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prepared = path.join(root, 'prepared');
  const dependency = path.join(prepared, 'dep');
  const shared = path.join(prepared, 'shared');
  const source = path.join(shared, 'manifest.json');
  const staged = path.join(root, 'stage', '0');
  fs.mkdirSync(dependency, { recursive: true });
  fs.mkdirSync(shared);
  fs.mkdirSync(path.dirname(staged));
  const original = '{"name":"dep","version":"1.0.0","scripts":{"prepare":"exit 1","test":"exit 0"}}';
  fs.writeFileSync(source, original, { mode: 0o444 });
  fs.symlinkSync('../shared/manifest.json', path.join(dependency, 'package.json'));

  assert.equal(stageDependency(dependency, staged, prepared), staged);
  assert.ok(fs.lstatSync(path.join(staged, 'package.json')).isFile());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(staged, 'package.json'), 'utf8')),
    { name: 'dep', version: '1.0.0', scripts: { test: 'exit 0' } });
  assert.equal(fs.readFileSync(source, 'utf8'), original);
  assert.equal(fs.readlinkSync(path.join(dependency, 'package.json')), '../shared/manifest.json');
});

test('staging rejects escaping, chained, dangling and oversized manifests before copying', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-unsafe-stage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prepared = path.join(root, 'prepared');
  const dependency = path.join(prepared, 'dep');
  const link = path.join(dependency, 'package.json');
  const staged = path.join(root, 'stage');
  fs.mkdirSync(dependency, { recursive: true });
  fs.writeFileSync(path.join(root, 'fixture-outside.json'), '{"name":"fixture"}');
  fs.symlinkSync('..', path.join(prepared, 'alias'));
  for (const target of ['../../fixture-outside.json', '../alias/fixture-outside.json', '../missing.json']) {
    fs.symlinkSync(target, link);
    assert.throws(() => stageDependency(dependency, staged, prepared), /unverified prepared manifest/);
    assert.equal(fs.existsSync(staged), false);
    fs.unlinkSync(link);
  }
  fs.closeSync(fs.openSync(link, 'w'));
  fs.truncateSync(link, 1024 ** 2 + 1);
  assert.throws(() => stageDependency(dependency, staged, prepared), /unverified prepared manifest/);
  assert.equal(fs.existsSync(staged), false);
});

test('an offline packed install returns a first job with the built-in worker and stops', { timeout: 170_000 }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-pkg-')));
  try {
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
    const inputs = new Map([[pkg.name + '@' + pkg.version, repo]]);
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
    const packed = packedLock(pkg.name + '@' + pkg.version);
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
    assert.equal(fs.realpathSync(bin), path.join(prefix, 'node_modules', pkg.name, pkg.bin.dalan));

    // The installed bin sees Node but no Git, so the only job is the built-in text self-check. EOF prevents
    // a second, interactive job and exercises normal shutdown. The trial takes no hosted/provider path.
    fs.symlinkSync(process.execPath, path.join(runtime, 'node'));
    const run = args => execFileSync(bin, args, {
      cwd: prefix, env: { PATH: runtime, HOME: home, TMPDIR: temp }, encoding: 'utf8',
      timeout: 45_000, killSignal: 'SIGTERM', stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(run(['--version']).trim(), pkg.version);
    const stdout = run(['try', '--local', '--home', path.join(home, 'trial')]);
    assert.match(stdout, /Bridge up on http:\/\/127\.0\.0\.1:\d+\. Loopback only/);
    assert.match(stdout, /Self-check passed in [\d.]+ s: a demo worker, approved by this command, finished a job\./);
    assert.match(stdout, /^Stopped\. Trial home kept /m);
  } finally {
    try { makeWritable(root); } catch { /* cleanup below reports what it cannot remove */ }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
