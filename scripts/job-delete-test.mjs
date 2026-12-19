#!/usr/bin/env node
// W2a-61 (v3 Amendment 5 item 2): the owner deletes a job. Its result and artifact bytes go at once, inside the 30 day floor too;
// a later get, artifact fetch or inbox read says `deleted`, never an empty success; a caller that is not the owner is refused.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { defaultPath, ownerReceiptFile } from '../src/paths.mjs';
import { buildInbox } from '../src/inbox.mjs';
import * as journal from '../src/w2-return-journal.mjs';
import { harness } from './fault-cancel-finish-e2e.mjs';

import { unlinkTombstonedFiles } from '../src/job-delete.mjs';

// Inert namespace and database: prove retry bookkeeping without deleting a file.
{
  const fixtureFile='/fixture/artifacts/entry', artifactId='fixture_artifact';
  for(const code of ['EIO','ENOENT']){
    let pending=true,unlinked=false;
    const db={prepare(sql){
      if(sql.startsWith('SELECT'))return {all:()=>pending?[{artifact_id:artifactId,path:fixtureFile}]:[]};
      return {run:(id,file)=>{assert.equal(id,artifactId);if(file!==undefined)assert.equal(file,fixtureFile);pending=false;return {changes:1};}};
    }};
    const rm=(file,options)=>{assert.equal(file,fixtureFile);assert.equal(options.force,true);unlinked=true;};
    const failed=unlinkTombstonedFiles(db,{rm,sync:()=>{throw Object.assign(Error('fixture sync failure'),{code});}});
    assert.equal(unlinked,true);
    assert.equal(pending,true,'unconfirmed removal must keep its retry record');
    assert.deepEqual(failed,{removed:0,failed:[{path:fixtureFile,code}],refused:[]});
    const replay=unlinkTombstonedFiles(db,{rm,sync:dir=>assert.equal(dir,'/fixture/artifacts')});
    assert.deepEqual(replay,{removed:1,failed:[],refused:[]});
    assert.equal(pending,false);
  }
}

const h = await harness('job-delete', {isolatedServiceHome:true,cleanEnvironment:true});
let passed = false;
try {
  await h.start();
  const auth = f => ({ 'x-owner-capability': f.owner });
  const row = (sql, ...args) => h.inspect(s => s.db.prepare(sql).get(...args));
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'job-delete-'));
  const f = h.fixture(); await h.submit(f);
  const claim = h.inspect(s => s.claim(f.id, 'dot'));
  h.inspect(s => s.finish(f.id, claim.claim_id, 'completed', 'the summary', 'the result text'));
  const syntheticPatch = Buffer.from('synthetic candidate for deletion');
  const digest = createHash('sha256').update(syntheticPatch).digest('hex');
  h.inspect(s => {
    const {receipt_id: receipt} = s.db.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(f.id);
    s.db.prepare(`INSERT INTO integration_candidates(candidate_id,request_id,kind,patch,patch_digest,patch_base_sha,target_sha,created_at)
      VALUES (?,?, 'patch', ?,?,?,?,?)`).run('candidate-delete-test', f.id, syntheticPatch, digest, 'a'.repeat(40), 'b'.repeat(40), new Date().toISOString());
    s.db.prepare("INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?) ON CONFLICT(report_id) DO UPDATE SET fields=excluded.fields")
      .run(receipt, f.id, JSON.stringify({reason: 'synthetic reason'}));
  });
  const bytes = Buffer.from('artifact bytes');
  const file = path.join(dir, 'art_deletefixture01');
  fs.writeFileSync(file, bytes);
  h.inspect(s => s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,retention_until) VALUES(?,?,?,?,?,?,?,1,?,?)")
    .run('art_deletefixture01', f.id, claim.claim_id, 'check-output', file, bytes.length, createHash('sha256').update(bytes).digest('hex'), new Date().toISOString(), new Date(Date.now() + 30 * 86400000).toISOString()));

  // A queued job is not deletable: cancel it first.
  const queued = h.fixture(); await h.submit(queued);
  const notYet = await h.admin('/delete', { id: queued.id }, auth(queued));
  assert.equal(notYet.status, 400, JSON.stringify(notYet)); assert.match(notYet.body.error, /cancel it first/);
  // W1 (v3:210): cancel it as the refusal says; left queued, this older job
  // correctly blocks every later exact-ID claim with allocation_order.
  assert.equal((await h.cancel(queued)).status, 200);

  // A caller that is not the owner is refused, and nothing is removed.
  const other = h.fixture();
  const refused = await h.admin('/delete', { id: f.id }, auth(other));
  assert.notEqual(refused.status, 200, JSON.stringify(refused));
  assert.ok(fs.existsSync(file), 'a refused delete leaves the bytes');
  assert.equal(row('SELECT result FROM reports WHERE request_id=?', f.id).result, 'the result text');

  // The owner deletes inside the retention floor.
  const done = await h.admin('/delete', { id: f.id }, auth(f));
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.equal(done.body.deleted, true);
  assert.ok(!fs.existsSync(file), 'the artifact bytes are gone from disk');
  assert.equal(row('SELECT count(*) n FROM artifacts WHERE request_id=?', f.id).n, 0);
  const report = row('SELECT summary,result FROM reports WHERE request_id=?', f.id);
  assert.deepEqual([report.summary, report.result], ['', ''], 'the stored result text is gone');
  const candidate = row('SELECT length(patch) AS bytes,patch_digest FROM integration_candidates WHERE candidate_id=?', 'candidate-delete-test');
  assert.equal(candidate.bytes, 0, 'the deleted job no longer retains candidate patch bytes');
  assert.equal(candidate.patch_digest, digest, 'the immutable candidate audit digest remains');
  assert.deepEqual(JSON.parse(row('SELECT fields FROM delegated_results WHERE request_id=?', f.id).fields), {}, 'the stored delegated fields are gone');

  // Every later fetch is the typed refusal.
  const got = await h.admin('/get?id=' + f.id + '&peek=1', null, auth(f));
  assert.equal(got.status, 410, JSON.stringify(got)); assert.equal(got.body.code, 'deleted');
  const art = await h.admin('/artifact?id=art_deletefixture01', null, auth(f));
  assert.equal(art.status, 410, JSON.stringify(art)); assert.equal(art.body.code, 'deleted');
  // The inbox shows the job as deleted, not missing.
  const inbox = await h.admin('/owner/v1/job?id=' + f.id + '&projection=w2-inbox', null, auth(f));
  assert.equal(inbox.status, 200, JSON.stringify(inbox));
  assert.equal(inbox.body.w2_return.state, 'deleted');
  // A replay is not an error, and a non-owner still cannot read the tombstone.
  assert.equal((await h.admin('/delete', { id: f.id }, auth(f))).body.replayed, true);
  assert.notEqual((await h.admin('/get?id=' + f.id + '&peek=1', null, auth(other))).status, 200);

  // W2a-61 review 1: a cancelled job's late evidence is result text too. The delete removes it, and a late finish after the
  // delete stores nothing.
  const late = h.fixture(); await h.submit(late);
  const lateClaim = h.inspect(s => s.claim(late.id, 'dot'));
  assert.equal((await h.cancel(late)).status, 200);
  const lateFinish = (a, b) => h.inspect(s => { try { s.finish(late.id, lateClaim.claim_id, 'completed', a, b); } catch (e) { assert.match(e.message, /assignment_cancelled|was deleted by its owner/); } });
  lateFinish('late summary text', 'late result text');
  assert.equal(row('SELECT count(*) n FROM late_evidence WHERE request_id=?', late.id).n, 1, 'the late finish is kept as evidence');
  assert.equal((await h.admin('/delete', { id: late.id }, auth(late))).status, 200);
  assert.equal(row('SELECT count(*) n FROM late_evidence WHERE request_id=?', late.id).n, 0, 'no late evidence text remains');
  lateFinish('later summary text', 'later result text');
  assert.equal(row('SELECT count(*) n FROM late_evidence WHERE request_id=?', late.id).n, 0, 'a finish after the delete stores nothing');

  // W2a-61 review 2: a deleted job is out of the owner's unread work, and the expiry sweep does not name its result.
  const states = id => [{ request_id: id, status: 'finished', inbox: h.inspect(s => s.ownerInbox(id)) }];
  assert.deepEqual(buildInbox(states(f.id), 'all').items, [], 'a deleted job is not an inbox item');
  const kept = h.fixture(); await h.submit(kept);
  const keptClaim = h.inspect(s => s.claim(kept.id, 'dot'));
  h.inspect(s => s.finish(kept.id, keptClaim.claim_id, 'completed', 'kept summary', 'kept result'));
  assert.equal(buildInbox(states(kept.id), 'all').items.length, 1, 'an undeleted finished job still lists');
  const expiring = id => h.inspect(s => s.db.prepare("SELECT count(*) n FROM continuing_events WHERE request_id=? AND kind='result_expiring'").get(id).n);
  const terminal = id => h.inspect(s => s.db.prepare('SELECT occurred_ms FROM w2_return_terminal WHERE request_id=?').get(id));
  const sweepAt = id => { const t = terminal(id); return t.occurred_ms + 29.5 * 86400000; };
  const sweepTime = Math.max(sweepAt(f.id), sweepAt(kept.id));
  h.inspect(s => { s.db.exec('BEGIN IMMEDIATE'); journal.appendW2ExpiryNotices(s.db, sweepTime); s.db.exec('COMMIT'); });
  assert.equal(expiring(f.id), 0, 'no expiry notice for a deleted result');
  assert.equal(expiring(kept.id), 1, 'the sweep still warns for a kept result');

  // W2a-61 review 3: the CLI and its JSON carry the typed `deleted` code.
  const receipts = path.join(defaultPath(h.home, '.local/share/dot-bridge'), 'receipts');
  fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
  fs.writeFileSync(ownerReceiptFile(receipts, f.id), JSON.stringify({ request_id: f.id, token: f.owner, body: 'x', delivery: 'none' }) + '\n');
  const cli = args => new Promise(resolve => {
    const child = spawn(process.execPath, [new URL('../bin/dot-worker.mjs', import.meta.url).pathname, ...args], { env: { ...process.env, HOME: h.home, DALAN_HOME: h.home, DALAN_LEGACY_PROFILE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b);
    child.on('close', code => resolve({ code, out, err }));
  });
  const viaCli = await cli(['get', f.id, '--json']);
  assert.notEqual(viaCli.code, 0, viaCli.out + viaCli.err);
  const shown = JSON.parse((viaCli.err.trim() || viaCli.out.trim()).split('\n').filter(l => l.startsWith('{')).at(-1));
  assert.equal(shown.code, 'deleted', JSON.stringify(shown));
  assert.equal(shown.http_status, 410);

  // Compose a real isolated unlink and SQLite tombstone with one injected parent-sync error.
  // Repeating the request reports the original deletion and current pending cleanup; it does not unlink again.
  const syncRoot=fs.mkdtempSync(path.join(dir,'sync-delete-')), syncId='art_delete_parent_sync01';
  const syncFile=path.join(syncRoot,syncId), durable=h.fixture();
  try {
    await h.submit(durable);
    const c=h.inspect(s=>s.claim(durable.id,'dot'));
    h.inspect(s=>s.finish(durable.id,c.claim_id,'completed','synthetic summary','synthetic result'));
    const content=Buffer.from('synthetic bytes');
    fs.writeFileSync(syncFile,content);
    h.inspect(s=>s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,retention_until) VALUES(?,?,?,?,?,?,?,1,?,?)")
      .run(syncId,durable.id,c.claim_id,'check-output',syncFile,content.length,createHash('sha256').update(content).digest('hex'),new Date().toISOString(),new Date(Date.now()+86400000).toISOString()));
    const before=fs.statSync(syncRoot), fsync=fs.fsyncSync;
    let injected=0, initial, pending;
    fs.fsyncSync=fd=>{
      const descriptor=fs.fstatSync(fd);
      if(descriptor.dev===before.dev&&descriptor.ino===before.ino){
        injected++;
        throw Object.assign(Error('synthetic parent sync failure'),{code:'EIO'});
      }
      return fsync(fd);
    };
    try {
      initial=h.inspect(s=>s.deleteJob(durable.id,durable.owner));
      pending=h.inspect(s=>s.deleteJob(durable.id,durable.owner));
    } finally {
      fs.fsyncSync=fsync;
    }
    assert.equal(injected,1,'replay does not attempt another namespace mutation');
    assert.equal(initial.files_not_removed,1);
    assert.equal(fs.existsSync(syncFile),false,'real unlink happened but its directory sync did not');
    assert.equal(row('SELECT path FROM job_deleted_artifacts WHERE artifact_id=?',syncId).path,syncFile);
    assert.deepEqual(pending,{...initial,replayed:true});
    assert.equal(h.inspect(s=>s.retryDeletedFileUnlinks(syncRoot)).removed,1,'the default directory sync completes the pending row');
    assert.equal(row('SELECT path FROM job_deleted_artifacts WHERE artifact_id=?',syncId).path,null);
    const complete=h.inspect(s=>s.deleteJob(durable.id,durable.owner));
    assert.deepEqual(complete,{request_id:durable.id,deleted:true,deleted_at:initial.deleted_at,replayed:true});
  } finally {
    fs.rmSync(syncRoot,{recursive:true,force:true});
  }
  // W2a-61 review 4: a crash between the commit and the unlinks leaves tombstoned files; the retry removes those inside the
  // artifact directory and never touches a path outside it.
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'job-delete-root-'));
  const inside = path.join(root, 'art_crashleftover01'), outside = path.join(dir, 'outside-file'), linked = path.join(root, 'link');
  fs.writeFileSync(inside, 'left behind'); fs.writeFileSync(outside, 'not ours');
  fs.symlinkSync(dir, linked);
  const viaLink = path.join(linked, 'outside-file');
  const crashed = h.fixture(); await h.submit(crashed);
  h.inspect(s => {
    s.db.prepare('INSERT INTO job_deletions(request_id,deleted_at,status_before) VALUES(?,?,?)').run(crashed.id, new Date().toISOString(), 'finished');
    for (const [id, p] of [['art_crashleftover01', inside], ['art_crashoutside001', outside], ['art_crashsymlink001', viaLink]])
      s.db.prepare('INSERT INTO job_deleted_artifacts(artifact_id,request_id,path) VALUES(?,?,?)').run(id, crashed.id, p);
  });
  const replay = h.inspect(s => s.deleteJob(crashed.id,crashed.owner));
  assert.equal(replay.replayed,true);
  assert.equal(replay.files_not_removed,3,'logical deletion does not certify physical cleanup');
  const retried = h.inspect(s => s.retryDeletedFileUnlinks(root));
  assert.ok(!fs.existsSync(inside), 'the leftover file inside the root is removed');
  assert.ok(fs.existsSync(outside), 'a tombstone path outside the root is never touched');
  assert.equal(retried.removed, 1);
  assert.deepEqual(retried.refused.sort(), [outside, viaLink].sort());
  assert.equal(row('SELECT path FROM job_deleted_artifacts WHERE artifact_id=?', 'art_crashleftover01').path, null, 'a removed file is not retried');
  assert.equal(h.inspect(s => s.retryDeletedFileUnlinks(root)).removed, 0, 'a second retry has nothing to do');
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('PASS job delete: bytes removed at once, typed deleted refusal on get, artifact and inbox, non-owner refused');
  passed = true;
} finally { if (passed) h.beginPassedTeardown(); await h.close(); }
