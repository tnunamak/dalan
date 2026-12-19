import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { observeHomeStorage, homeStorageRefusal } from '../src/home-storage.mjs';
import { sweepStoreTombstones, pruneNodeStore } from '../src/prepared-store-prune.mjs';
import { sensitiveMasks } from '../src/workspace.mjs';
import * as lent from '../src/lent-run.mjs';

const fault = code => Object.assign(new Error('synthetic inspection fault'), { code });
const scratch = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-unknown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const replace = (t, object, key, fn) => {
  const prior = object[key]; object[key] = (...args) => fn(prior, ...args);
  t.after(() => { object[key] = prior; });
};

// The store refuses a parent folder that others can write to, and a hosted runner's temp folder can be group-writable. A fixture
// that exercises a store folder shows the parents as private so each test reaches the fault it injects on every host; the injected
// fault is the only failure, and the folder checks of the store itself are covered by their own tests.
function privateParents(t, dir, faults = {}) {
  const parents = new Set();
  for (let p = path.dirname(dir); ; p = path.dirname(p)) { parents.add(p); if (p === '/') break; }
  replace(t, fs, 'lstatSync', (original, target, ...args) => {
    if (faults[target]) throw faults[target];
    const found = original(target, ...args);
    return parents.has(target) && found ? Object.assign(Object.create(Object.getPrototypeOf(found)), found, { mode: found.mode & ~0o022 }) : found;
  });
}

test('an incomplete home-marker scan cannot attest local unsynced storage', t => {
  const dir = scratch(t), marker = path.join(dir, '.dropbox');
  replace(t, fs, 'lstatSync', (original, target, ...args) => {
    if (target === marker) throw fault('EMFILE');
    return original(target, ...args);
  });
  const result = observeHomeStorage(dir, { platform: 'linux', statfs: () => ({ type: 0xef53 }) });
  assert.equal(result.supported, 'unknown');
  assert.match(homeStorageRefusal(result), /^home_storage_unverified:/);
});

test('failed prepared-store discovery cannot report an empty sweep', t => {
  const dir = scratch(t);
  privateParents(t, dir);
  replace(t, fs, 'readdirSync', (original, target, ...args) => {
    if (target === dir) throw fault('ENFILE');
    return original(target, ...args);
  });
  assert.throws(() => sweepStoreTombstones(dir), { code: 'ENFILE' });
});

test('unreadable stage preserves a lock directory without attempting removal', t => {
  const dir = scratch(t), stage = path.join(dir, '.stage-fixture'), lock = path.join(dir, 'lock-fixture');
  fs.mkdirSync(stage); fs.mkdirSync(lock);
  fs.utimesSync(lock, new Date(0), new Date(0));
  const attempted = [];
  privateParents(t, dir, { [stage]: fault('ENOMEM') });
  replace(t, fs, 'rmdirSync', (original, target, ...args) => {
    if (target === lock) { attempted.push(target); throw fault('EIO'); }
    return original(target, ...args);
  });
  assert.throws(() => pruneNodeStore({ base: dir }), { code: 'ENOMEM' });
  assert.deepEqual(attempted, []);
});

test('sensitive inventory refuses an unverified candidate path', t => {
  const dir = scratch(t), needle = path.join(dir, '.env');
  assert.equal(spawnSync('git', ['-C', dir, 'init', '-q']).status, 0);
  fs.writeFileSync(needle, 'FIXTURE=1');
  assert.equal(spawnSync('git', ['-C', dir, 'add', '.env']).status, 0);
  // This fixture never launches a check: only the inventory predicate is called.
  replace(t, fs, 'lstatSync', (original, target, ...args) => {
    if (target === needle) throw fault('EIO');
    return original(target, ...args);
  });
  assert.throws(() => sensitiveMasks(dir, 'example/fixture', dir), { code: 'credential_isolation_unavailable' });
});

test('publisher folder inventory accepts proven absence, not unknown', () => {
  assert.equal(typeof lent.inspectPublisherCredentialDirs, 'function');
  assert.deepEqual(lent.inspectPublisherCredentialDirs(['absent'], () => { throw fault('ENOENT'); }), []);
  for (const code of ['EMFILE', 'ENFILE', 'ENOMEM', 'EIO', 'ESTALE', 'ENOTDIR']) {
    assert.throws(() => lent.inspectPublisherCredentialDirs(['unverified'], () => { throw fault(code); }), {code:'credential_isolation_unavailable'});
  }
});
