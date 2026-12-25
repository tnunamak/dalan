#!/usr/bin/env node
// A CLI prune pass renames an old prepared entry to `.pruned-<uuid>` and deletes it only on a later CLI pass. On 12-08 the hourly pass
// stopped and 18 frozen (0500) trees, 13 GB, stayed in the store. The bridge's own hourly cleanup (also run at start) must finish that
// work, hold a tombstone a live check may still have mounted, and report a store it cannot sweep instead of skipping it silently.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';

// The stores resolve under HOME, so the fixture HOME is set before any bridge module loads.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'prepared-tombstone-test-')));
const home = path.join(root, 'home');
fs.mkdirSync(home, { mode: 0o700 });
process.env.HOME = home;
delete process.env.DALAN_HOME; delete process.env.DALAN_WORKSPACE_ROOT;
const thaw = dir => { try { const st = fs.lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink()) return; fs.chmodSync(dir, 0o700); for (const name of fs.readdirSync(dir)) thaw(path.join(dir, name)); } catch {} };
process.on('exit', () => { thaw(root); fs.rmSync(root, { recursive: true, force: true }); });

const { Store } = await import('../src/store.mjs');
const { Workspace } = await import('../src/workspace.mjs');
const { preparedNodeStore } = await import('../src/prepared-node-modules.mjs');
const { preparedGoStore } = await import('../src/prepared-go-modules.mjs');
const { bridgePreparedRetentionOptions, pruneBridgePreparedStore, rememberBridgePreparation } = await import('../src/bridge-prepared-retention.mjs');

const H = 3600e3;
const dalan = path.join(home, '.dalan');
fs.mkdirSync(dalan, { mode: 0o700 });
for (const base of [preparedNodeStore({}), preparedGoStore({})]) {
  assert.ok(base.startsWith(dalan + path.sep), base);
  fs.mkdirSync(base, { mode: 0o700 });
}
// A tombstone as a CLI pass leaves it: a frozen tree (directories 0500) renamed `hoursAgo` ago (ctime moves on rename, so the
// rename happens at that faked clock: we shift `now` instead of ctime, which a test cannot set).
function tombstone(base, prefix = '.pruned-') {
  const dir = path.join(base, `${prefix}${randomUUID()}`), pkg = path.join(dir, 'node_modules', 'pkg');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = 1;\n', { mode: 0o400 });
  for (const d of [pkg, path.dirname(pkg), dir]) fs.chmodSync(d, 0o500);
  return dir;
}
const store = new Store(path.join(root, 'bridge.db'));
const workspace = new Workspace(store, false);
const sweep = async () => { const logs = []; const summary = await workspace.cleanupExpired({ log: entry => logs.push(entry) }); return { summary, logs }; };

test('the bridge cleanup deletes a frozen tombstone over an hour old in the node and Go stores, and keeps a young one', async () => {
  const nodeOld = tombstone(preparedNodeStore({})), goOld = tombstone(preparedGoStore({}));
  assert.throws(() => fs.rmSync(nodeOld, { recursive: true }), /EACCES|permission denied/i, 'a plain rm cannot delete the frozen tree');
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * H;
  let result;
  try { result = await sweep(); } finally { Date.now = realNow; }
  assert.equal(fs.existsSync(nodeOld), false, 'the node tombstone is gone');
  assert.equal(fs.existsSync(goOld), false, 'the Go tombstone is gone');
  assert.equal(result.summary.prepared_tombstones_removed, 2);
  assert.equal(result.summary.errors, 0, JSON.stringify(result.logs));
  const young = tombstone(preparedNodeStore({}));
  assert.equal((await sweep()).summary.prepared_tombstones_removed, 0);
  assert.ok(fs.existsSync(young), 'a tombstone renamed under an hour ago stays: a check may still read it');
});

test('the hourly bridge sweep finishes its own renamed entries without another preparation', async () => {
  const old = tombstone(preparedNodeStore({}), '.bridge-pruned-');
  const young = tombstone(preparedGoStore({}), '.bridge-pruned-');
  await sweep();
  assert.ok(fs.existsSync(old));
  assert.ok(fs.existsSync(young));
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * H;
  try { assert.ok((await sweep()).summary.prepared_tombstones_removed >= 2); }
  finally { Date.now = realNow; }
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(young), false);
});

test('a tombstone is held while a check that started before its rename may still be live', async () => {
  const dir = tombstone(preparedNodeStore({}));
  store.db.exec('PRAGMA foreign_keys=OFF');
  store.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at) VALUES('chk_live','req_live','c','default','x','running',?)")
    .run(new Date(Date.now() - 60e3).toISOString());
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * H;
  try {
    assert.equal((await sweep()).summary.prepared_tombstones_removed, 0);
    assert.ok(fs.existsSync(dir), 'held while the earlier check runs');
    store.db.prepare("UPDATE check_jobs SET status='completed',stop_verified=1 WHERE id='chk_live'").run();
    assert.ok((await sweep()).summary.prepared_tombstones_removed >= 1);
    assert.equal(fs.existsSync(dir), false, 'deleted once that check has ended');
  } finally { Date.now = realNow; store.db.prepare("DELETE FROM check_jobs WHERE id='chk_live'").run(); }
});

test('default pruning renames an old attributed entry only when its repository still has a newer kept entry', () => {
  const base=fs.mkdtempSync(path.join(root,'bridge-retention-'));
  const otherBase=fs.mkdtempSync(path.join(root,'bridge-retention-other-kind-'));
  const now=Date.now();
  const seed=(lock,repo,ageHours,inBase=base)=>{
    const key=lock.repeat(64)+'/'+ 'd'.repeat(64);
    const dir=path.join(inBase,key),tree=path.join(dir,inBase===base?'node_modules':'modcache');
    fs.mkdirSync(tree,{recursive:true,mode:0o700});
    const meta=path.join(dir,'metadata.json');
    fs.writeFileSync(meta,'{}\n',{mode:0o400});
    const when=(now-ageHours*H)/1000;
    fs.utimesSync(meta,when,when);
    if(repo) assert.ok(rememberBridgePreparation(tree,repo));
    return {dir,key};
  };
  const cold=seed('a','local/repo',48);
  const replacement=seed('b','local/repo',2);
  const sole=seed('c','local/other',240);
  const unknown=seed('e',null,240);
  const otherKind=seed('f','local/other',2,otherBase);
  const options={bases:[base,otherBase],capBytes:2**30,keep:1,now};
  const held=pruneBridgePreparedStore({...options,mayEvict:()=>false});
  assert.deepEqual(held.renamed,[]);
  const invalid=bridgePreparedRetentionOptions({DALAN_PREPARED_DEFAULTS_JSON:'{'});
  assert.deepEqual(pruneBridgePreparedStore({...options,...invalid,mayEvict:()=>true}).renamed,[]);
  const pass=pruneBridgePreparedStore({...options,mayEvict:()=>true});
  assert.deepEqual(pass.renamed,[cold.key]);
  assert.deepEqual(pass.deleted,[], 'rename first; no deletion in the same pass');
  assert.ok(!fs.existsSync(cold.dir));
  for(const entry of [replacement,sole,unknown,otherKind]) assert.ok(fs.existsSync(entry.dir),entry.key);
  assert.equal(pass.unattributed_entries,1);
});

test('pressure evicts old attributed entries but keeps default pins and the last hour',()=>{
  const base=fs.mkdtempSync(path.join(root,'bridge-cap-fixture-'));
  const now=Date.now(),repo='fixture/cap';
  const seed=(lock,ageHours)=>{
    const key=lock.repeat(64)+'/'+ 'd'.repeat(64),dir=path.join(base,key),tree=path.join(dir,'node_modules');
    fs.mkdirSync(tree,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(tree,'fixture'),'fictional cache');
    const meta=path.join(dir,'metadata.json');
    fs.writeFileSync(meta,'{}',{mode:0o400});
    const at=(now-ageHours*H)/1000;
    fs.utimesSync(meta,at,at);
    assert.ok(rememberBridgePreparation(tree,repo));
    return {key,dir};
  };
  const pinned=seed('a',48),old=seed('b',6),older=seed('c',3),recent=seed('d',0.5);
  const options={base,defaults:{[repo]:[pinned.key]},capBytes:1,keep:1,mayEvict:()=>true};
  const pass=pruneBridgePreparedStore({...options,now});
  assert.deepEqual(pass.renamed,[old.key,older.key]);
  assert.deepEqual(pass.deleted,[]);
  assert.equal(pass.over_cap,true,'protected entries can keep the store over cap');
  assert.ok(fs.existsSync(pinned.dir));
  assert.ok(fs.existsSync(recent.dir));
  assert.deepEqual(pruneBridgePreparedStore({...options,now:now+H/2-1000}).deleted,[]);
  // Keep the currently resolved entry recent on the later pass.
  const later=now+H+2000;
  fs.utimesSync(path.join(recent.dir,'metadata.json'),later/1000,later/1000);
  assert.equal(pruneBridgePreparedStore({...options,now:later}).deleted.length,2);
});

test('a store that fails its safety check is reported as a cleanup error, not skipped silently', async () => {
  const base = preparedNodeStore({});
  const dir = tombstone(base);
  fs.chmodSync(base, 0o770); // group-writable: the store check refuses it
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * H;
  let result;
  try { result = await sweep(); } finally { Date.now = realNow; fs.chmodSync(base, 0o700); }
  assert.ok(fs.existsSync(dir), 'nothing is deleted from an unsafe store');
  assert.ok(result.summary.errors >= 1);
  const reported = result.logs.find(entry => entry.kind === 'prepared_tombstone_error' && entry.prepared_store === base);
  assert.ok(reported, JSON.stringify(result.logs));
  assert.match(reported.reason, /dependencies_invalid: unsafe cache/);
});

test('an invalid DALAN_PREPARED_BYTE_CAP logs and falls back to the default instead of disabling pruning', () => {
  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    for (const bad of ['20G', '0', '-1', '1.5', '', 'Infinity']) {
      assert.equal(bridgePreparedRetentionOptions({ DALAN_PREPARED_BYTE_CAP: bad }).capBytes, 20 * 2 ** 30, bad);
    }
    assert.equal(errors.length, 6);
    assert.match(errors[0], /DALAN_PREPARED_BYTE_CAP/);
    assert.equal(bridgePreparedRetentionOptions({ DALAN_PREPARED_BYTE_CAP: '12345' }).capBytes, 12345);
    assert.equal(bridgePreparedRetentionOptions({}).capBytes, 20 * 2 ** 30);
    assert.equal(errors.length, 6, 'valid and unset caps do not log');
  } finally { console.error = realError; }
});

test('attribution past 64 repositories caps to the oldest markers and stays prunable; the limit refuses instead of throwing', () => {
  const base = fs.mkdtempSync(path.join(root, 'bridge-retention-over-limit-'));
  const key = 'a'.repeat(64) + '/' + 'b'.repeat(64);
  const dir = path.join(base, key), tree = path.join(dir, 'node_modules');
  fs.mkdirSync(tree, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'metadata.json'), '{}\n', { mode: 0o400 });
  const marker = repo => path.join(dir, '.bridge-repository-' + createHash('sha256').update(repo).digest('hex'));
  const repos = Array.from({ length: 64 }, (_, i) => `local/repo-${i}`);
  for (const repo of repos) assert.ok(rememberBridgePreparation(tree, repo), repo);
  // Deterministic marker ages: repo-1 oldest ... repo-63 newest.
  const epoch = Date.now() / 1000 - 10000;
  repos.slice(1).forEach((repo, i) => fs.utimesSync(marker(repo), epoch + i, epoch + i));
  assert.equal(rememberBridgePreparation(tree, 'local/one-too-many'), null, 'typed refusal at the limit, not a throw');
  // Simulate the concurrent race: two more markers land past the limit, older than the rest.
  for (const [repo, age] of [['local/extra-1', epoch - 2], ['local/extra-2', epoch - 1]]) {
    fs.writeFileSync(marker(repo), JSON.stringify({ repo }), { mode: 0o600 });
    fs.utimesSync(marker(repo), age, age);
  }
  const pass = pruneBridgePreparedStore({ bases: [base], capBytes: 2 ** 30, keep: 1, now: Date.now(), mayEvict: () => false });
  assert.equal(pass.unattributed_entries, 0, 'over-limit entry is attributed, not unprunable forever');
  assert.ok(pass.live_bytes > 0);
  assert.ok(rememberBridgePreparation(tree, 'local/extra-1'), 'oldest markers are kept in the capped attribution');
  assert.equal(rememberBridgePreparation(tree, 'local/repo-63'), null, 'newest markers fall off the 64 cap');
});
