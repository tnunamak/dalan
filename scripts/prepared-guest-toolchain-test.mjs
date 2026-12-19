import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { normalizeSetup, resolvePreparedEnv, resolveToolchain } from '../src/prepared-env.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-guest-toolchain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nodePath = path.join(dir, 'bin', 'node');
  const npm = path.join(dir, 'lib', 'node_modules', 'npm');
  const dep = path.join(npm, 'node_modules', 'sample', 'index.js');
  for (const dir of [path.dirname(nodePath), path.join(npm, 'bin'), path.dirname(dep)]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(nodePath, 'node build A', { mode: 0o755 });
  fs.writeFileSync(path.join(npm, 'package.json'), '{"name":"npm","version":"1.0.0"}');
  fs.writeFileSync(path.join(npm, 'bin', 'npm-cli.js'), 'npm launcher');
  fs.writeFileSync(path.join(npm, 'bin', 'npx-cli.js'), 'npx launcher');
  fs.writeFileSync(dep, 'implementation A');
  return { dir, nodePath, npm, dep };
}

test('guest npm and npx cache identity changes on dependency edits with exactly the same Node and launchers', t => {
  const { nodePath, dep } = fixture(t);
  const resolve = () => resolveToolchain(['node', 'npm', 'npx'], { nodePath, preparedSetup: true }).identity;
  const time = new Date('2024-01-01T00:00:00Z');
  fs.utimesSync(dep, time, time);
  const first = resolve();
  assert.deepEqual(resolve(), first);
  fs.writeFileSync(dep, 'implementation B');
  fs.utimesSync(dep, time, time);
  const second = resolve();
  assert.deepEqual(second[0], first[0]);
  assert.notDeepEqual(second[1], first[1]);
  assert.notDeepEqual(second[2], first[2]);
  fs.writeFileSync(nodePath, 'node build B');
  const third = resolve();
  for (let i = 0; i < 3; ++i) assert.notDeepEqual(third[i], second[i]);
});

test('incomplete mounted npm evidence prevents a prepared environment lookup', t => {
  const { dir, nodePath, npm } = fixture(t);
  const setup = normalizeSetup({ argv: ['npm', 'ci'], inputs: ['package-lock.json'] });
  const resolve = () => resolvePreparedEnv(dir, setup, resolveToolchain(setup.argv, { nodePath, preparedSetup: true }),
    { cacheDir: path.join(dir, 'inert-cache'), read: () => Buffer.from('fixture') });
  assert.equal(resolve(), null);
  const cli = path.join(npm, 'bin', 'npm-cli.js');
  fs.unlinkSync(cli);
  assert.throws(resolve, { code: 'setup_toolchain_unverified' });
  fs.symlinkSync('../../../bin/node', cli);
  assert.throws(resolve, { code: 'setup_toolchain_unverified' });
});

test('prepared shell commands track mounted npm even without a direct npm command', t => {
  const { dir, nodePath, dep, npm } = fixture(t);
  const setup = normalizeSetup({ argv: ['bash', '-c', 'npm --version'], inputs: ['package-lock.json'] });
  const resolve = preparedSetup => resolveToolchain([setup.argv[0]], { nodePath, preparedSetup });
  const time = new Date('2024-01-01T00:00:00Z');
  fs.utimesSync(dep, time, time);
  const prepared = resolve(true);
  const plain = resolve(false);
  assert.deepEqual(prepared.unverified, []);
  assert.ok(prepared.identity.some(row => row.name === 'bash'));
  fs.writeFileSync(dep, 'implementation B');
  fs.utimesSync(dep, time, time);
  assert.notDeepEqual(resolve(true).identity, prepared.identity);
  assert.deepEqual(resolve(false), plain);
  fs.unlinkSync(path.join(npm, 'bin', 'npm-cli.js'));
  assert.throws(() => resolvePreparedEnv(dir, setup, resolve(true), {
    cacheDir: path.join(dir, 'inert-cache'), read: () => Buffer.from('fixture')
  }), { code: 'setup_toolchain_unverified' });
});

test('cleanly absent optional npm has its own identity; required or broken npm is refused', t => {
  const { dir,nodePath,npm }=fixture(t);
  const setup=normalizeSetup({argv:['python3','-m','venv','prepared'],inputs:['requirements.txt']});
  const options={nodePath,preparedSetup:true};
  const resolve=commands=>resolveToolchain(commands,options);
  const cache=(spec,toolchain)=>resolvePreparedEnv(dir,spec,toolchain,{
    cacheDir:path.join(dir,'inert-cache'),read:()=>Buffer.from('fixture')
  });
  const npmRow=toolchain=>toolchain.identity.find(row=>row.name==='npm');
  const parked=npm+'-parked';
  fs.renameSync(npm,parked);
  const absent=resolve(['python3']);
  assert.deepEqual(absent.unverified,[]);
  assert.equal(npmRow(absent)?.guest_npm,'absent');
  assert.equal(cache(setup,absent),null);
  for(const name of ['npm','npx','/budget/bin/npm','/budget/bin/npx']){
    const required=normalizeSetup({argv:[name,'--version'],inputs:['requirements.txt']});
    assert.throws(()=>cache(required,resolve([name])),{code:'setup_toolchain_unverified'});
  }
  fs.symlinkSync('missing-tree',npm);
  assert.throws(()=>cache(setup,resolve(['python3'])),{code:'setup_toolchain_unverified'});
  fs.unlinkSync(npm);
  fs.renameSync(parked,npm);
  const installed=resolve(['python3']);
  assert.equal(npmRow(installed)?.guest_node,npmRow(absent)?.guest_node);
  assert.notEqual(npmRow(installed)?.guest_npm,'absent');
  fs.unlinkSync(path.join(npm,'bin','npx-cli.js'));
  assert.throws(()=>cache(setup,resolve(['python3'])),{code:'setup_toolchain_unverified'});
});

test('a safely linked npm ancestor preserves the mounted distribution identity', t => {
  const {dir,nodePath,npm}=fixture(t);
  const resolve=()=>resolveToolchain(['npm'],{nodePath,preparedSetup:true});
  const original=resolve();
  assert.deepEqual(original.unverified,[]);
  const ancestor=path.dirname(npm), relocated=path.join(dir,'relocated-packages');
  fs.renameSync(ancestor,relocated);
  fs.symlinkSync('../relocated-packages',ancestor);
  const linked=resolve();
  assert.deepEqual(linked.unverified,[]);
  assert.deepEqual(linked.identity,original.identity);
  assert.equal(linked.guestNpmMount,path.join(fs.realpathSync(relocated),'npm'));

  fs.unlinkSync(ancestor);
  for(const target of ['../missing-tree','node_modules','../../outside']){
    fs.symlinkSync(target,ancestor);
    assert.deepEqual(resolve().unverified,['npm']);
    fs.unlinkSync(ancestor);
  }
  fs.mkdirSync(ancestor);
  assert.equal(resolveToolchain(['node'],{nodePath,preparedSetup:true}).guestNpmMount,null);
  assert.deepEqual(resolve().unverified,['npm']);
});
