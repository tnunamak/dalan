// v3 Amendment 3 item 4: no route receives a pending verification promise. While a finished job's owner check is open,
// the requester's status reads (/owner-states, /get) say checking, and the continuing feed stops before the completion.
// Real Store and real bridge process.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { continuingPage, readContinuingW2Rows } from '../src/continuing-events.mjs';
import { freezeRequirements, recordFrozenRequirements } from '../src/delegated-frozen-requirements.mjs';
import { FIXTURE_CONSUMER, withConsumer } from '../src/test-support/fixture-consumer.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-w5-checking-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const id = 'w5-checking-1', owner = 'fixture-owner', repoName = 'fixture/repo';

function finishedCheckedJob(store) {
  const payload = { schema_version: 1, request_id: id, brief: 'checked fixture', inputs: [{ github_repo: repoName, base_sha: 'a'.repeat(40) }],
    execution_scope: 'implementation', expected_output: 'fixture', scope_paths: ['src'] };
  store.submit(...withConsumer(Store, [payload, { mode: 'none' }, null, owner, false, null, 'normal', null, payload, null, 'dot', 'worker'], FIXTURE_CONSUMER));
  store.transaction(() => recordFrozenRequirements(store.db, id, freezeRequirements(payload, { [repoName]: {
    verification_plan: { id: 'plan', version: 1, checks: ['unit'] }, checks: { unit: { argv: ['node', '--test', 'x.mjs'] } } } })));
  const claim = store.claim(id, 'fixture', 'fixture-subject', 10, null, 'dot', 'first', 10000);
  const call = () => store.finish(id, claim.claim_id, 'blocked', 'reason: tests_not_runnable, diagnostic fixture', 'exact result', 'fixture-subject', null, 'dot');
  if (call()?.reason === 'sealed_patch_is_completed') call();
}
const setCheck = (file, state) => { const s = new Store(file); try {
  s.db.prepare("UPDATE delegated_result_obligations SET state=? WHERE request_id=? AND kind='verification'").run(state, id);
} finally { s.db.close(); } };

test('a finished job reads as checking, and its completion is held, until its owner check settles', async () => {
  const home = path.join(tmp, 'home'), dir = path.join(home, '.local/share/dalan'), file = path.join(dir, 'bridge.db');
  fs.mkdirSync(dir, { recursive: true });
  const prepared = new Store(file); finishedCheckedJob(prepared); prepared.db.close();
  const env = { ...process.env, HOME: home, NO_COLOR: '1', DALAN_LEGACY_PROFILE: '1', DALAN_PORT: '0', DALAN_ALLOW_INSECURE_PUBLIC: '1',
    DALAN_BIND_HOST: '127.0.0.1', DALAN_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
  for (const k of ['DALAN_HOME', 'DALAN_WORKERS_FILE']) delete env[k];
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  await new Promise((resolve, reject) => {
    service.stdout.on('data', b => { output += b; if (output.includes('admin socket')) resolve(); });
    service.stderr.on('data', b => { errors += b; });
    service.on('exit', () => reject(new Error(`server exited early: ${errors}`)));
  });
  const call = (route, method = 'GET', payload, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, 'admin.sock'), path: route, method, headers: { 'content-type': 'application/json', ...headers } }, res => {
      let text = ''; res.on('data', b => { text += b; }); res.on('end', () => {
        const isJson = /(?:\/|\+)json(?:;|$)/i.test(String(res.headers['content-type'] ?? ''));
        resolve({ status: res.statusCode, body: isJson && text ? JSON.parse(text) : text });
      });
    });
    req.on('error', reject); req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
  try {
    const statuses = async () => [
      (await call('/owner-states', 'POST', { items: [{ id, capability: owner }] })).body.states[0].status,
      (await call(`/get?id=${id}&peek=1`, 'GET', undefined, { 'x-owner-capability': owner })).body.status,
    ];
    const readStore = fn => { const s = new Store(file); try { return fn(s); } finally { s.db.close(); } };
    const completion = (after = 0) => readStore(s => continuingPage(s.db, id, { after }));
    const get = () => call(`/get?id=${id}`, 'GET', undefined, { 'x-owner-capability': owner });
    const handle = 'sg_' + 'w'.repeat(26), artifactId = 'art_w5_checking_fixture';
    const content = 'inert fixture result', artifactPath = path.join(dir, 'fixture-result.txt');
    const hash = value => createHash('sha256').update(value).digest('hex');
    fs.writeFileSync(artifactPath, content);
    readStore(s => s.transaction(() => {
      s.db.prepare('INSERT INTO continuing_subagents(subagent_id,owner_hash,target_worker) VALUES (?,?,?)').run(handle,hash(owner),'dot');
      s.db.prepare('INSERT INTO continuing_subagent_jobs(subagent_id,request_id) VALUES (?,?)').run(handle,id);
      const claim = s.get(id).report.claim_id, at = s.stamp();
      s.db.prepare('INSERT INTO workspaces(request_id,claim_id,base_sha,path,created_at) VALUES (?,?,?,?,?)').run(id,claim,'a'.repeat(40),path.join(dir,'fixture-workspace'),at);
      s.db.prepare('INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(artifactId,id,claim,'report',artifactPath,Buffer.byteLength(content),hash(content),1,at);
    }));
    const ownerHeaders = { 'x-owner-capability': owner };
    const history = () => call(`/subagent?id=${handle}`, 'GET', undefined, ownerHeaders);
    const artifact = () => call(`/artifact?id=${artifactId}`, 'GET', undefined, ownerHeaders);
    // Startup recovery settles a check it finds open; reopen it as a check still in flight.
    setCheck(file, 'open');
    assert.deepEqual(await statuses(), ['checking', 'checking']);
    const before = readStore(s => s.consumptionFor(id));
    const checking = (await get()).body;
    assert.equal(checking.status, 'checking');
    assert.equal(checking.report ?? null, null, 'status alone while verification is open');
    assert.deepEqual(readStore(s => s.consumptionFor(id)), before, 'a checking status read cannot consume the result');
    const pendingHistory = (await history()).body.work[0];
    assert.equal(pendingHistory.status, 'checking');
    assert.equal(pendingHistory.report, null);
    const pendingArtifact = await artifact();
    assert.equal(pendingArtifact.status, 409);
    assert.equal(pendingArtifact.body.code, 'checking');
    assert.equal(readStore(s => s.db.prepare('SELECT fetched_at FROM workspaces WHERE request_id=?').get(id).fetched_at), null);
    const mark = await call('/owner-mark-read', 'POST', { items: [{ id, capability: owner }] });
    assert.equal(mark.body.results[0].marked, false);
    const held = completion();
    assert.equal(held.events.some(e => e.kind === 'completed'), false, 'completion not readable while the check is open');
    assert.deepEqual(held.held, { reason: 'verification_pending' });
    const w2Page = after => readStore(s => readContinuingW2Rows(s.db, id, { after, limit: 100 }));
    const w2Held = w2Page(held.next_cursor).find(e => e.kind === 'completed');
    assert.equal(w2Held?.held, 'verification_pending', 'the W2 reader exposes only the held disposition');
    assert.equal(w2Held.visible, false);
    setCheck(file, 'failed');
    assert.deepEqual(await statuses(), ['finished', 'finished']);
    assert.ok((await get()).body.report, 'terminal result is available after settlement');
    const settledHistory = (await history()).body.work[0];
    assert.equal(settledHistory.status, 'finished');
    assert.equal(settledHistory.report.result, 'exact result');
    assert.deepEqual(await artifact(), { status: 200, body: content });
    assert.ok(readStore(s => s.db.prepare('SELECT fetched_at FROM workspaces WHERE request_id=?').get(id).fetched_at));
    const w2Settled = w2Page(w2Held.sequence - 1)[0];
    assert.deepEqual([w2Settled.eventId, w2Settled.visible, w2Settled.held], [w2Held.eventId, true, undefined]);
    const settled = completion(held.next_cursor);
    assert.equal(settled.events.some(e => e.kind === 'completed'), true, 'the held completion is read once the check settles');
    assert.equal(settled.held, undefined);
  } finally {
    await new Promise(resolve => { service.once('exit', resolve); service.kill('SIGTERM'); setTimeout(() => service.kill('SIGKILL'), 3000).unref(); });
  }
});
