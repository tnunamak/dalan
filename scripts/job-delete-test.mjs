#!/usr/bin/env node
// W2a-61 (v3 Amendment 5 item 2): the owner deletes a job. Its result and artifact bytes go at once, inside the 30 day floor too;
// a later get, artifact fetch or inbox read says `deleted`, never an empty success; a caller that is not the owner is refused.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { harness } from './fault-cancel-finish-e2e.mjs';

const h = await harness('job-delete');
try {
  await h.start();
  const auth = f => ({ 'x-owner-capability': f.owner });
  const row = (sql, ...args) => h.inspect(s => s.db.prepare(sql).get(...args));
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'job-delete-'));
  const f = h.fixture(); await h.submit(f);
  const claim = h.inspect(s => s.claim(f.id, 'dot'));
  h.inspect(s => s.finish(f.id, claim.claim_id, 'completed', 'the summary', 'the result text'));
  const bytes = Buffer.from('artifact bytes');
  const file = path.join(dir, 'art_deletefixture01');
  fs.writeFileSync(file, bytes);
  h.inspect(s => s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,retention_until) VALUES(?,?,?,?,?,?,?,1,?,?)")
    .run('art_deletefixture01', f.id, claim.claim_id, 'check-output', file, bytes.length, createHash('sha256').update(bytes).digest('hex'), new Date().toISOString(), new Date(Date.now() + 30 * 86400000).toISOString()));

  // A queued job is not deletable: cancel it first.
  const queued = h.fixture(); await h.submit(queued);
  const notYet = await h.admin('/delete', { id: queued.id }, auth(queued));
  assert.equal(notYet.status, 400, JSON.stringify(notYet)); assert.match(notYet.body.error, /cancel it first/);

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
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('PASS job delete: bytes removed at once, typed deleted refusal on get, artifact and inbox, non-owner refused');
} finally { await h.close(); }
