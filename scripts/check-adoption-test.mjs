#!/usr/bin/env node
// Two things stop a worker from using run_check: it cannot tell what a bare check id runs, and a check whose lockfile
// has not been prepared by hand fails with an owner-only recovery command. This test pins both fixes:
// - claim, get and workspace_result describe each runnable check (what it executes, its limit, where it runs);
// - run_check prepares the dependencies of an unchanged pinned lockfile once, and never installs a worker-changed one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import childProcess, { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';

const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'check-adoption-'));
process.env.HOME = home;
const { checkSummary } = await import('../src/projects.mjs');
const { Workspace, comparePinnedDependencyInput } = await import('../src/workspace.mjs');
const { gitEnv } = await import('../src/git-env.mjs');
const { resolvePreparedNodeModules, prepareNodeModulesInChild, prepareInChild } = await import('../src/prepared-node-modules.mjs');
const { until, every } = await import('../src/test-support/until.mjs');

try {
  // What a check runs, in one line.
  assert.equal(checkSummary({ argv: ['/runtime/node', '--test', 'tests/a.test.mjs'], install_argv: null, timeout_ms: 120000 }), 'node --test tests/a.test.mjs (limit 120 s)');
  assert.equal(checkSummary({ argv: ['npm', 'test'], install_argv: ['npm', 'ci'], timeout_ms: 90500 }), 'npm ci && npm test (limit 91 s)');
  const long = checkSummary({ argv: ['x'.repeat(400)], install_argv: null, timeout_ms: 1000 });
  assert(long.length < 230 && long.includes('...') && long.endsWith('(limit 1 s)'), long);

  // checkDetails: one line per runnable id; an unreadable definition is described as such, never dropped.
  const assignment = { inputs: [{ github_repo: 'example-owner/fixture', base_sha: '0'.repeat(40) }] };
  const specs = { alpha: { argv: ['/runtime/node', 'a.js'], install_argv: null, timeout_ms: 5000 } };
  const base = { checkMetadataFor: () => specs };
  assert.deepEqual(Workspace.prototype.checkDetails.call(base, assignment, 'example-owner/fixture', ['alpha', 'beta'], null, 'dot'),
    { alpha: 'node a.js (limit 5 s)', beta: 'no summary available' });
  const broken = { checkMetadataFor: () => { throw new Error('invalid check metadata'); } };
  assert.deepEqual(Workspace.prototype.checkDetails.call(broken, assignment, 'example-owner/fixture', ['alpha'], null, 'dot'), { alpha: 'no summary available' });

  // Dependency preparation on demand.
  const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv() }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(home, 'repo-')));
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.test');
  const manifest = { name: 'adoption-fixture', version: '1.0.0' };
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { '': manifest } }));
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'fixture');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  const prepare = (dir) => Workspace.prototype.prepareDependencies.call({}, dir, baseSha);

  assert.throws(() => resolvePreparedNodeModules(repo), { code: 'dependencies_unprepared' }, 'nothing is prepared at first');

  // Keep these independent so the unmodified implementation shows exactly which issue claims still fail.
  const dependencyFailures = [];
  const dependencyCase = async (name, fn) => {
    try { await fn(); console.log(`PASS dependency attribution: ${name}`); }
    catch (error) { dependencyFailures.push(error); console.error(`FAIL dependency attribution: ${name}: ${error.message}`); }
  };
  const dependencyFixture = files => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(home, 'dependency-input-')));
    git(dir, 'init', '-q'); git(dir, 'config', 'user.name', 'Fixture'); git(dir, 'config', 'user.email', 'fixture@example.test');
    git(dir, 'config', 'core.autocrlf', 'false');
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'pinned inputs');
    return { dir, pin: git(dir, 'rev-parse', 'HEAD') };
  };
  const npmFiles = {
    'package.json': JSON.stringify(manifest) + '\n',
    'package-lock.json': JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { '': manifest } }) + '\n',
  };
  const cleanText = '{\n  "name": "dependency-fixture"\n}\n';
  const checkoutText = cleanText.replace(/\n/g, '\r\n');
  await dependencyCase('text=auto eol=crlf keeps an untouched checkout', () => {
    const {dir,pin} = dependencyFixture({'.gitattributes': 'package.json text=auto eol=crlf\n', 'package.json': cleanText});
    fs.unlinkSync(path.join(dir, 'package.json'));
    git(dir, 'checkout', '-q', '--', 'package.json');
    assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), checkoutText);
    assert.equal(git(dir, 'show', 'HEAD:package.json'), cleanText.trim(), 'pinned text is LF');
    assert.equal(comparePinnedDependencyInput(dir, pin, 'package.json'), 'unchanged');
    fs.writeFileSync(path.join(dir, 'package.json'), checkoutText.replace('dependency-fixture', 'edited'));
    assert.equal(comparePinnedDependencyInput(dir, pin, 'package.json'), 'changed');
  });
  await dependencyCase('text=auto does not normalize Git-binary dependency inputs', () => {
    const input = 'before\0after\n';
    const {dir,pin} = dependencyFixture({'.gitattributes': 'package.json text=auto eol=crlf\n', 'package.json': input});
    const file = path.join(dir, 'package.json');
    fs.unlinkSync(file);
    git(dir, 'checkout', '-q', '--', 'package.json');
    assert.equal(fs.readFileSync(file, 'utf8'), input, 'Git kept LF because it detected binary content');
    fs.writeFileSync(file, input.replace(/\n/g, '\r\n'));
    assert.equal(comparePinnedDependencyInput(dir, pin, 'package.json'), 'changed');
  });
  for (const [file, files] of [['package-lock.json', npmFiles], ['go.mod', {'go.mod': 'module example.test/fixture\n\ngo 1.23\n'}]]) {
    const {dir,pin} = dependencyFixture(files);
    fs.unlinkSync(path.join(dir, file));
    await dependencyCase(`deleted ${file} is changed in direct comparison`, () => {
      assert.equal(comparePinnedDependencyInput(dir, pin, file), 'changed');
    });
    await dependencyCase(`deleted ${file} stops dependency preparation`, async () => {
      await assert.rejects(() => Workspace.prototype.prepareDependencies.call({}, dir, pin),
        { code: 'dependencies_changed_by_job', message: new RegExp(` ${file.replace('.', '[.]')} differs`) });
    });
  }
  await dependencyCase('deleted lock is attributed even when another input is unverified', async () => {
    const {dir,pin} = dependencyFixture({
      ...npmFiles, '.gitattributes': 'package.json text eol=crlf filter=inert-fixture-absent\n', 'package.json': cleanText,
    });
    fs.writeFileSync(path.join(dir, 'package.json'), checkoutText);
    assert.equal(comparePinnedDependencyInput(dir, pin, 'package.json'), 'unverified');
    fs.unlinkSync(path.join(dir, 'package-lock.json'));
    await assert.rejects(() => Workspace.prototype.prepareDependencies.call({}, dir, pin),
      { code: 'dependencies_changed_by_job', message: /package-lock[.]json differs/ });
  });
  await dependencyCase('invalid package.json stops dependency preparation', async () => {
    const {dir,pin} = dependencyFixture(npmFiles);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":');
    assert.equal(comparePinnedDependencyInput(dir, pin, 'package.json'), 'changed');
    await assert.rejects(() => Workspace.prototype.prepareDependencies.call({}, dir, pin),
      { code: 'dependencies_changed_by_job', message: /package[.]json differs/ });
  });
  for (const damage of ['deleted','invalid']) {
    await dependencyCase(`${damage} pnpm lock is attributed before parsing`, async () => {
      const {dir,pin}=dependencyFixture({
        'package.json': JSON.stringify(manifest),
        'pnpm-lock.yaml': "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
      });
      const lock=path.join(dir,'pnpm-lock.yaml');
      if(damage==='deleted') fs.unlinkSync(lock); else fs.writeFileSync(lock,'not a lock');
      await assert.rejects(() => Workspace.prototype.prepareDependencies.call({},dir,pin),
        {code:'dependencies_changed_by_job',message:/pnpm-lock[.]yaml differs/});
    });
  }
  await dependencyCase('a new go.work is attributed before workspace preparation is refused', async () => {
    const {dir,pin}=dependencyFixture({'go.mod':'module example.test/fixture\n\ngo 1.23\n'});
    fs.writeFileSync(path.join(dir,'go.work'),'go 1.23\n\nuse .\n');
    await assert.rejects(() => Workspace.prototype.prepareDependencies.call({},dir,pin),
      {code:'dependencies_changed_by_job',message:/go[.]work differs/});
  });
  for (const [suffix, eol, current] of [['CRLF checkout', 'crlf', checkoutText], ['identical bytes', 'lf', cleanText]]) {
    await dependencyCase(`new filter is attributed with ${suffix}`, () => {
      const attrs = `package.json text eol=${eol}`;
      const {dir,pin} = dependencyFixture({'.gitattributes': attrs+'\n', 'package.json': cleanText});
      fs.writeFileSync(path.join(dir, 'package.json'), current);
      assert.equal(comparePinnedDependencyInput(dir, pin, 'package.json'), 'unchanged');
      // The extra attribute is intentionally unconfigured. No Git filter driver is run.
      fs.writeFileSync(path.join(dir, '.gitattributes'), attrs+' filter=inert-fixture-absent\n');
      assert.equal(comparePinnedDependencyInput(dir, pin, 'package.json'), 'changed');
    });
  }
  if (dependencyFailures.length) throw new AggregateError(dependencyFailures, `${dependencyFailures.length} dependency attribution regressions`);

  // A worker-changed lockfile is never installed by the bridge.
  fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { '': { ...manifest, description: 'changed' } } }));
  await assert.rejects(() => prepare(repo), { code: 'dependencies_changed_by_job', message: /package-lock\.json differs/ });
  assert.throws(() => resolvePreparedNodeModules(repo), { code: 'dependencies_unprepared' }, 'a changed lockfile stays unprepared');
  // A changed manifest likewise.
  git(repo, 'checkout', '-q', '--', 'package-lock.json');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ ...manifest, description: 'changed' }));
  await assert.rejects(() => prepare(repo), { code: 'dependencies_changed_by_job', message: /package\.json differs/ });
  assert.throws(() => resolvePreparedNodeModules(repo), { code: 'dependencies_unprepared' }, 'a changed manifest stays unprepared');
  git(repo, 'checkout', '-q', '--', 'package.json');

  // The pinned lockfile is prepared once, even when two checks ask at the same moment.
  await Promise.all([prepare(repo), prepare(repo)]);
  const entry = resolvePreparedNodeModules(repo);
  assert(entry?.treePath && fs.existsSync(entry.treePath), 'the pinned lockfile is prepared');
  await prepare(repo); // already prepared: no second install
  assert.equal(resolvePreparedNodeModules(repo).treePath, entry.treePath);
  const store = path.dirname(path.dirname(path.dirname(entry.treePath))); // store/<lock hash>/<runtime key>/node_modules
  assert(store.startsWith(home), 'the store lives under this test home');
  const lockDirs = fs.readdirSync(store).filter(name => !name.startsWith('.'));
  assert.equal(lockDirs.length, 1, `one prepared entry, saw ${lockDirs}`);
  assert.deepEqual(fs.readdirSync(store).filter(name => name.startsWith('.stage-') || name.startsWith('.replaced-')), [], 'no staging or replaced directories remain');

  // Exact bytes, not decoded text: a manifest with U+FFFD in it and the same file with an invalid byte (0x80) in its place decode alike.
  const bytes = fs.realpathSync(fs.mkdtempSync(path.join(home, 'bytes-')));
  git(bytes, 'init', '-q'); git(bytes, 'config', 'user.name', 'Fixture'); git(bytes, 'config', 'user.email', 'fixture@example.test');
  const fffd = Buffer.from(`{"name":"bytes-fixture","version":"1.0.0","description":"\uFFFD"}`, 'utf8');
  const lock = JSON.stringify({ name: 'bytes-fixture', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'bytes-fixture', version: '1.0.0' } } });
  fs.writeFileSync(path.join(bytes, 'package.json'), fffd); fs.writeFileSync(path.join(bytes, 'package-lock.json'), lock);
  git(bytes, 'add', '.'); git(bytes, 'commit', '-qm', 'fixture');
  const bytesBase = git(bytes, 'rev-parse', 'HEAD');
  const at = fffd.indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
  assert(at > 0);
  fs.writeFileSync(path.join(bytes, 'package.json'), Buffer.concat([fffd.subarray(0, at), Buffer.from([0x80]), fffd.subarray(at + 3)]));
  assert.equal(fs.readFileSync(path.join(bytes, 'package.json'), 'utf8'), fffd.toString('utf8'), 'the two files decode to the same text');
  await assert.rejects(() => Workspace.prototype.prepareDependencies.call({}, bytes, bytesBase),
    { code: 'dependencies_changed_by_job', message: /package\.json differs/ });
  assert.throws(() => resolvePreparedNodeModules(bytes), { code: 'dependencies_unprepared' }, 'different bytes are never prepared');

  // Git installs CRLF text in the checkout although the pinned blob uses LF. Exercise the production
  // comparison directly: this fixture never prepares or installs dependencies.
  const crlf = fs.realpathSync(fs.mkdtempSync(path.join(home, 'crlf-')));
  git(crlf, 'init', '-q'); git(crlf, 'config', 'user.name', 'Fixture'); git(crlf, 'config', 'user.email', 'fixture@example.test');
  git(crlf, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(crlf, '.gitattributes'), 'package.json text eol=crlf\n');
  const crlfManifest = path.join(crlf, 'package.json');
  const originalCrlf = '{\r\n  "name": "crlf-fixture"\r\n}\r\n';
  fs.writeFileSync(crlfManifest, originalCrlf);
  git(crlf, 'add', '.'); git(crlf, 'commit', '-qm', 'fixture');
  const crlfBase = git(crlf, 'rev-parse', 'HEAD');
  const compare = (name = 'package.json', options) => comparePinnedDependencyInput(crlf, crlfBase, name, options);
  assert.equal(git(crlf, 'status', '--porcelain', '--', 'package.json'), '', 'the CRLF checkout is clean in Git');
  assert.equal(fs.readFileSync(crlfManifest, 'utf8'), originalCrlf);
  assert(!git(crlf, 'show', 'HEAD:package.json').includes('\r'), 'the pinned blob uses LF');
  assert.equal(compare(), 'unchanged');
  fs.writeFileSync(crlfManifest, originalCrlf.replace('crlf-fixture', 'actual-edit'));
  assert.equal(compare(), 'changed');
  git(crlf, 'add', '--', 'package.json');
  fs.writeFileSync(crlfManifest, originalCrlf);
  assert.equal(compare(), 'changed', 'a different staged entry must not be ignored');
  git(crlf, 'reset', '-q', 'HEAD', '--', 'package.json');
  fs.chmodSync(crlfManifest, 0o755);
  assert.equal(compare(), 'changed', 'the Git executable bit is part of the input');
  fs.chmodSync(crlfManifest, 0o644);
  assert.equal(compare(), 'unchanged');
  fs.unlinkSync(crlfManifest);
  fs.symlinkSync('missing-fixture', crlfManifest);
  assert.equal(compare(), 'changed', 'a dangling symlink cannot count as the pinned regular file');
  assert.equal(compare('go.sum', { optional: true }), 'unchanged');
  fs.symlinkSync('missing-fixture', path.join(crlf, 'go.sum'));
  assert.equal(compare('go.sum', { optional: true }), 'changed', 'an optional path is absent only if it has no entry at all');

  // A declared but unconfigured clean driver does not grant permission to guess or run a conversion.
  fs.unlinkSync(crlfManifest);
  fs.writeFileSync(crlfManifest, originalCrlf);
  fs.writeFileSync(path.join(crlf, '.gitattributes'), 'package.json text eol=crlf filter=inert-fixture-absent\n');
  git(crlf, 'add', '--', '.gitattributes'); git(crlf, 'commit', '-qm', 'declare an unconfigured filter');
  assert.equal(comparePinnedDependencyInput(crlf, git(crlf, 'rev-parse', 'HEAD'), 'package.json'), 'unverified');

  // A timeout normally waits for the killed child's close, and cleans before rejecting.
  {
    const staging=fs.mkdtempSync(path.join(home,'deadline-race-'));
    const fake=Object.assign(new EventEmitter(),{pid:11773,stdout:new EventEmitter(),stderr:new EventEmitter()});
    const own=path.join(staging,'.stage-11773-fixture'),other=path.join(staging,'.stage-11774-fixture');
    fs.mkdirSync(own);fs.mkdirSync(other);
    const realSpawn=childProcess.spawn,realKill=process.kill;
    childProcess.spawn=()=>fake;
    process.kill=(pid,signal)=>{
      assert.equal(pid,-fake.pid);assert.equal(signal,'SIGKILL');
      setImmediate(()=>fake.emit('close',null));return true;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(prepareInChild({root:staging,base:staging,key:'fixture-staging',flags:[],timeoutMs:5,env:{}}),
        {code:'dependencies_install_failed',message:/timed out/});
      assert.equal(fs.existsSync(own),false,'the stopped install stage is gone before the timeout is reported');
      assert.equal(fs.existsSync(other),true,'another install stage is not touched');
    } finally {
      childProcess.spawn=realSpawn;process.kill=realKill;syncBuiltinESMExports();
      await new Promise(resolve=>setImmediate(resolve));
      fs.rmSync(staging,{recursive:true,force:true});
    }
  }

  // A stalled install is killed with its whole process tree and leaves no staging directory; a retry works.
  const stalled = http.createServer(() => {});
  await new Promise(resolve => stalled.listen(0, '127.0.0.1', resolve));
  // The stalled server is the registry host. npm 12 refuses a tarball URL on any other host (allow-remote defaults to none), which would fail at
  // once instead of stalling; a tarball on the registry's own host is installed the same way by npm 11 and 12.
  const stalledRegistry = { ...process.env, npm_config_registry: `http://127.0.0.1:${stalled.address().port}/` };
  const slow = fs.realpathSync(fs.mkdtempSync(path.join(home, 'slow-')));
  const slowManifest = { name: 'slow-fixture', version: '1.0.0', dependencies: { stalled: '1.0.0' } };
  fs.writeFileSync(path.join(slow, 'package.json'), JSON.stringify(slowManifest));
  fs.writeFileSync(path.join(slow, 'package-lock.json'), JSON.stringify({ name: 'slow-fixture', version: '1.0.0', lockfileVersion: 3,
    packages: { '': slowManifest, 'node_modules/stalled': { version: '1.0.0', resolved: `http://127.0.0.1:${stalled.address().port}/stalled.tgz`, integrity: 'sha512-AAAA' } } }));
  const survivors = () => fs.readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).filter(pid => { try { return fs.readlinkSync(`/proc/${pid}/cwd`).startsWith(home); } catch { return false; } });
  const stages = () => fs.readdirSync(store).filter(name => name.startsWith('.stage-'));
  const describeProcess = pid => {
    const read = file => { try { return fs.readFileSync(`/proc/${pid}/${file}`, 'utf8'); } catch { return null; } };
    const stat = read('stat')?.replace(/^.*\) /, '').split(' ') ?? [];
    return { pid, state: stat[0] ?? null, pgid: stat[2] ?? null, cmdline: read('cmdline')?.split('\0').join(' ').trim().slice(0, 160) ?? null };
  };
  for (const attempt of [1, 2]) {
    await assert.rejects(prepareNodeModulesInChild(slow, { timeoutMs: 2500, env: stalledRegistry }), { code: 'dependencies_install_failed', message: /timed out/ }, `attempt ${attempt} times out`);
    // The timeout settles at most STOP_CLEANUP_GRACE_MS (100 ms) after SIGKILL goes to the install's whole process group, even
    // if the child has not closed yet; its stage is removed when it closes. On a loaded runner a killed process can still be
    // exiting, and its stage still present, at settlement. Wait for both to be gone; a process or stage that outlives the bound
    // was not cleaned up, and the failure names what was left (a process with its state, process group and command line).
    const seen = { stages: stages(), processes: survivors().map(describeProcess) };
    if (process.env.DALAN_TEST_TRACE_SURVIVORS) console.log('left at settlement', attempt, JSON.stringify(seen));
    await until(() => stages().length === 0 && survivors().length === 0, every(25), { timeoutMs: 15000, label: `attempt ${attempt} cleanup` })
      .catch(() => {
        assert.deepEqual(stages(), [], `attempt ${attempt} leaves no staging directory (at settlement: ${JSON.stringify(seen)})`);
        assert.deepEqual(survivors().map(describeProcess), [], `attempt ${attempt} leaves no process running in the store (at settlement: ${JSON.stringify(seen)})`);
      });
  }
  stalled.close();

  // No lockfile at all: nothing to prepare, nothing fails.
  const bare = fs.realpathSync(fs.mkdtempSync(path.join(home, 'bare-')));
  await Workspace.prototype.prepareDependencies.call({}, bare, baseSha);
  console.log('PASS check-adoption: check summaries and on-demand pinned dependency preparation');
} finally { fs.chmodSync(home, 0o700); spawnSync('chmod', ['-R', 'u+w', home]); fs.rmSync(home, { recursive: true, force: true }); }
