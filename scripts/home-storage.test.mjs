#!/usr/bin/env node
// v3 W6.4: Dalan refuses homes on synced or network storage and records the owner's local-unsynced declaration.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, after } from 'node:test';
import { observeHomeStorage, observeServiceHome, homeStorageRefusal, UNSUPPORTED_FS_MAGIC } from '../src/home-storage.mjs';
import { installService } from '../src/service.mjs';
import { updateService } from '../src/service-update.mjs';
import { updateFixture } from '../src/test-support/service-update-fixture.mjs';
import { installBox, makeRoot } from '../src/test-support/service-install-box.mjs';

const statfsOf = type => () => ({ type });
const none = () => false;
const root = makeRoot();
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('NFS, SMB, CIFS and FUSE magic are refused', () => {
  for (const [magic, fstype] of [[0x6969, 'nfs'], [0x517b, 'smb'], [0xff534d42, 'cifs'], [0xfe534d42, 'smb'], [0x65735546, 'fuse']]) {
    const o = observeHomeStorage('/srv/dalan', { platform: 'linux', statfs: statfsOf(magic), exists: none });
    assert.equal(o.supported, false); assert.equal(o.fstype, fstype);
    assert.match(homeStorageRefusal(o), /^home_storage_unsupported: .*Use a home on a local, unsynced disk\.$/);
    assert.ok(UNSUPPORTED_FS_MAGIC.has(magic));
  }
});
test('only known local filesystems are supported; tmpfs, overlayfs and any unlisted magic are unknown, not refused', () => {
  for (const magic of [0x01021994, 0x794c7630, 0x1234abcd]) {
    const o = observeHomeStorage('/srv/dalan', { platform: 'linux', statfs: statfsOf(magic), exists: none });
    assert.deepEqual([o.supported, o.fstype], ['unknown', 'unknown'], magic.toString(16));
    assert.equal(homeStorageRefusal(o), null);
  }
});
test('local Linux filesystems are supported', () => {
  for (const magic of [0xef53, 0x9123683e, 0x58465342, 0x2fc12fc1, 0xf2f52010, 0xca451a4e, 0x3153464a, 0x52654973]) {
    const o = observeHomeStorage('/srv/dalan', { platform: 'linux', statfs: statfsOf(magic), exists: none });
    assert.deepEqual([o.supported, o.fstype, o.sync_markers], [true, 'local', []], magic.toString(16));
    assert.equal(homeStorageRefusal(o), null);
  }
});
test('a sync marker in any ancestor is refused', () => {
  const marked = marker => path => path === marker;
  for (const [marker, label] of [['/home/u/.dropbox', 'Dropbox'], ['/home/.stfolder', 'Syncthing'], ['/home/u/.sync/ID', 'Resilio'], ['/home/u/.dropbox.cache', 'Dropbox']]) {
    const o = observeHomeStorage('/home/u/work/dalan', { platform: 'linux', statfs: statfsOf(0xef53), exists: marked(marker) });
    assert.equal(o.supported, false, marker);
    assert.match(o.reason, new RegExp(label));
  }
});
test('cloud folder path segments are refused', () => {
  for (const dir of ['/Users/u/Library/Mobile Documents/com~apple~CloudDocs/dalan', '/Users/u/Library/CloudStorage/OneDrive-X/dalan', '/home/u/Dropbox/dalan', '/home/u/Google Drive/dalan', '/home/u/OneDrive/dalan', '/Users/u/iCloud Drive/dalan']) {
    const o = observeHomeStorage(dir, { platform: 'linux', statfs: statfsOf(0xef53), exists: none });
    assert.equal(o.supported, false, dir);
    assert.ok(o.sync_markers.length);
  }
});
test('darwin with no usable type is unknown, never supported', () => {
  const o = observeHomeStorage('/Users/u/dalan', { platform: 'darwin', statfs: () => ({}), exists: none });
  assert.deepEqual([o.supported, o.fstype], ['unknown', 'unknown']);
  assert.equal(homeStorageRefusal(o), null);
  const missing = observeHomeStorage('/Users/u/dalan', { platform: 'linux', statfs: () => { const e = new Error('x'); e.code = 'EACCES'; throw e; }, exists: none });
  assert.equal(missing.supported, 'unknown');
  const marked = observeHomeStorage('/Users/u/Dropbox/dalan', { platform: 'darwin', statfs: () => ({}), exists: none });
  assert.equal(marked.supported, false);
});
test('a home that does not exist yet is observed through its nearest existing ancestor', () => {
  const seen = [];
  const o = observeHomeStorage('/a/b/c', { platform: 'linux', exists: none, statfs: dir => { seen.push(dir); if (dir !== '/a') { const e = new Error('x'); e.code = 'ENOENT'; throw e; } return { type: 0x6969 }; } });
  assert.deepEqual(seen, ['/a/b/c', '/a/b', '/a']);
  assert.equal(o.fstype, 'nfs');
});
test('the real filesystem walk follows where the data lives, not a link that points away', () => {
  const synced = `${root}/synced`, clean = `${root}/clean`;
  fs.mkdirSync(`${synced}/inner`, { recursive: true }); fs.writeFileSync(`${synced}/.stfolder`, '');
  fs.mkdirSync(`${clean}/inner`, { recursive: true });
  const opts = { platform: 'linux', statfs: statfsOf(0xef53) };
  // A link into a synced tree is synced; a link out of one (the marker sits beside the link, not above the data) is not.
  fs.symlinkSync(`${synced}/inner`, `${root}/into-synced`);
  assert.equal(observeHomeStorage(`${root}/into-synced/home`, opts).supported, false);
  fs.mkdirSync(`${root}/marked`); fs.writeFileSync(`${root}/marked/.stfolder`, '');
  fs.symlinkSync(`${clean}/inner`, `${root}/marked/out`);
  assert.equal(observeHomeStorage(`${root}/marked/out/home`, opts).supported, true);
});
test('install refuses an unsupported observation and writes nothing', async () => {
  const box = installBox(root, 'refuse');
  const bad = { ...box.seams, observeHomeStorage: dir => ({ path: dir, fstype: 'nfs', sync_markers: [], supported: false, reason: `${dir} is on NFS storage` }) };
  await assert.rejects(installService(box.options(), bad), /home_storage_unsupported: .* is on NFS storage\. Use a home on a local, unsynced disk\./);
  assert.equal(fs.existsSync(box.home), false);
  assert.equal(fs.existsSync(box.unitDir), false);
  assert.equal(box.calls.length, 0);
});
test('install records the declaration and the observation', async () => {
  const box = installBox(root, 'record');
  await installService(box.options(), box.seams);
  const receipt = box.receipt();
  assert.equal(receipt.storage_class, 'local-unsynced');
  assert.deepEqual(Object.keys(receipt.storage_observation).sort(), ['fstype', 'supported', 'sync_markers']);
  assert.equal(receipt.storage_observation.supported, true);
  assert.equal(receipt.install_phase, 'completed');
});
const statfsFault = code => { throw Object.assign(new Error('fixture inspection detail'), { code }); };

test('operational statfs failures refuse inspection without falling back to a safe ancestor', () => {
  for (const code of ['EIO','EACCES','ENOMEM']) {
    const target = `${root}/missing-target`, visited = [];
    const o = observeHomeStorage(target, { platform:'linux', exists:none, statfs:dir=>{
      visited.push(dir);
      if(dir===target)statfsFault(code);
      return {type:0xef53};
    } });
    assert.deepEqual(visited,[target]);
    assert.deepEqual([o.supported,o.fstype,o.inspection_failed],['unknown','unknown',true]);
    assert.match(homeStorageRefusal(o),/^home_storage_unverified:/);
    assert.doesNotMatch(homeStorageRefusal(o),/fixture inspection detail/);
  }
});

test('an operational failure remains worse than a healthy home root and weaker than a proven sync marker', () => {
  const home = `${root}/typed-home`;
  const type = dir => dir.endsWith('/.local/state/dalan') ? statfsFault('EIO') : {type:0xef53};
  const mixed = observeServiceHome(home,{platform:'linux',exists:none,statfs:type});
  assert.equal(mixed.path,`${home}/.local/state/dalan`);
  assert.match(homeStorageRefusal(mixed),/^home_storage_unverified:/);
  const synced = observeServiceHome(home,{platform:'linux',exists:path=>path===`${home}/.dropbox`,statfs:type});
  assert.match(homeStorageRefusal(synced),/^home_storage_unsupported:/);
});

test('install refuses an operational statfs fault before writing the home or unit', async () => {
  const box = installBox(root, 'statfs-fault');
  await assert.rejects(installService(box.options(), { ...box.seams, statfs:()=>statfsFault('EIO') }),
    /home_storage_unverified:/);
  assert.equal(fs.existsSync(box.home), false);
  assert.equal(fs.existsSync(box.unitDir), false);
  assert.equal(box.calls.length, 0);
});

test('an unavailable statfs operation or unlisted type remains unknown, not refused', async () => {
  for (const code of ['ENOSYS','ENOTSUP','EOPNOTSUPP']) {
    const observation=observeHomeStorage(root,{platform:'linux',statfs:()=>statfsFault(code),exists:none});
    assert.equal(observation.supported,'unknown');
    assert.equal(homeStorageRefusal(observation),null);
  }
  const box = installBox(root, 'unknown');
  await installService(box.options(), { ...box.seams, platform: 'linux', statfs:statfsOf(0x794c7630) });
  assert.equal(box.receipt().storage_observation.supported, 'unknown');
  assert.equal(box.receipt().storage_class, 'unobserved', 'a receipt never claims local-unsynced for storage that was not observed');
});
test('update refuses an unsupported observation before the switch, with or without a declaration', async () => {
  for (const extra of [{ storage_class: 'local-unsynced' }, {}]) {
    const f = updateFixture(root, extra);
    const seams = { ...f.seams, observeHomeStorage: dir => ({ path: dir, fstype: 'nfs', sync_markers: [], supported: false, reason: `${dir} is on NFS storage` }) };
    await assert.rejects(updateService({ home: f.home }, seams), /home_storage_unsupported: .* is on NFS storage\. Use a home on a local, unsynced disk\./);
    assert.deepEqual(f.events, []);
    assert.equal(fs.realpathSync(`${f.home}/current`), f.repo);
  }
});
test('a committed update refreshes storage_observation and never writes storage_class', async () => {
  const f = updateFixture(root);
  assert.equal((await updateService({ home: f.home }, { ...f.seams, statfs: statfsOf(0xef53) })).outcome, 'updated');
  const receipt = f.receipt();
  assert.equal(receipt.storage_observation.supported, true);
  assert.equal('storage_class' in receipt, false);
  const g = updateFixture(root, { storage_class: 'local-unsynced', storage_observation: { fstype: 'unknown', sync_markers: [], supported: 'unknown' } });
  await updateService({ home: g.home }, { ...g.seams, statfs: statfsOf(0xef53) });
  assert.equal(g.receipt().storage_class, 'local-unsynced');
  assert.equal(g.receipt().storage_observation.fstype, 'local');
});
test('the config and state roots are observed too: a synced config directory is refused', () => {
  const home = `${root}/cfg-home`;
  fs.mkdirSync(`${home}/.config/dot-bridge`, { recursive: true });
  fs.mkdirSync(`${home}/.local/share/dot-bridge`, { recursive: true });
  fs.writeFileSync(`${home}/.config/dot-bridge/.stfolder`, '');
  const o = observeServiceHome(home, { platform: 'linux', statfs: statfsOf(0xef53) });
  assert.equal(o.supported, false);
  assert.match(o.reason, /\.config\/dot-bridge.*Syncthing|Syncthing/);
  const mixed = observeServiceHome(home, { observe: dir => ({ path: dir, fstype: 'x', sync_markers: [], supported: dir.includes('state') ? 'unknown' : true, reason: 'r' }) });
  assert.equal(mixed.supported, 'unknown');
});
