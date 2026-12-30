// v3 Amendment 3 item 4: no route receives a pending verification promise. While a finished job's owner check is open,
// the requester's status reads (/owner-states, /get) say checking, and the continuing feed stops before the completion.
// Real Store and real bridge process.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { continuingPage } from '../src/continuing-events.mjs';
import { freezeRequirements, recordFrozenRequirements } from '../src/delegated-frozen-requirements.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-w5-checking-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const id = 'w5-checking-1', owner = 'fixture-owner', repoName = 'fixture/repo';

function finishedCheckedJob(store) {
  const payload = { schema_version: 1, request_id: id, brief: 'checked fixture', inputs: [{ github_repo: repoName, base_sha: 'a'.repeat(40) }],
    execution_scope: 'implementation', expected_output: 'fixture', scope_paths: ['src'] };
  store.submit(payload, { mode: 'none' }, null, owner, false, null, 'normal', null, payload, null, 'dot', 'worker');
  store.transaction(() => recordFrozenRequirements(store.db, id, freezeRequirements(payload, { [repoName]: {
    verification_plan: { id: 'plan', version: 1, checks: ['unit'] }, checks: { unit: { argv: ['node', '--test', 'x.mjs'] } } } })));
  const claim = store.claim(id, 'fixture', 'fixture-subject', 10, null, 'dot', 'first', 10000);
  const call = () => store.finish(id, claim.claim_id, 'completed', 'Usable implementation', 'exact result', 'fixture-subject', null, 'dot');
  if (call()?.reason === 'sealed_patch_is_completed') call();
}
const setCheck = (file, state) => { const s = new Store(file); try {
  // The fixture changed no file, so its finish opened no check; give it one the first time.
  const at = s.stamp();
  s.db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
    SELECT report_id,request_id,'verification','open',report_id||':verification',NULL,?,? FROM delegated_results r WHERE request_id=?
      AND NOT EXISTS(SELECT 1 FROM delegated_result_obligations o WHERE o.report_id=r.report_id AND o.kind='verification')`).run(at, at, id);
  s.db.prepare("UPDATE delegated_result_obligations SET state=? WHERE request_id=? AND kind='verification'").run(state, id);
} finally { s.db.close(); } };

test('a finished job reads as checking, and its completion is held, until its owner check settles', async () => {
  const home = path.join(tmp, 'home'), dir = path.join(home, '.local/share/dalan'), file = path.join(dir, 'bridge.db');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  const prepared = new Store(file); finishedCheckedJob(prepared); prepared.db.close();
  const env = { ...process.env, HOME: home, DALAN_HOST_CHECK_UNIT_SUFFIX:'w5resultgatehttp', NO_COLOR: '1', DALAN_LEGACY_PROFILE: '1', DALAN_PORT: '0', DALAN_ALLOW_INSECURE_PUBLIC: '1',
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
      let text = ''; res.on('data', b => { text += b; }); res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject); req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
  try {
    const statuses = async () => [
      (await call('/owner-states', 'POST', { items: [{ id, capability: owner }] })).body.states[0].status,
      (await call(`/get?id=${id}&peek=1`, 'GET', undefined, { 'x-owner-capability': owner })).body.status,
    ];
    const completion = () => { const s = new Store(file); try { return continuingPage(s.db, id); } finally { s.db.close(); } };
    // Startup recovery settles a check it finds open; reopen it as a check still in flight.
    const credentials={'x-owner-capability':owner};
    const read=extra=>call(`/get?id=${id}&reader=owner-digest${extra}`,'GET',undefined,credentials);
    const consume=()=>{const s=new Store(file);try {return {
      marker:s.ownerInbox(id).consumed,receipts:s.consumptionFor(id),
    };} finally {s.db.close();}};
    setCheck(file, 'open');
    assert.deepEqual(await statuses(), ['checking', 'checking']);
    // Ordinary get (not peek) is still a status read here. The payload itself
    // and the diagnostic line must not escape under the checking status.
    const hidden=(await call(`/get?id=${id}`, 'GET', undefined, { 'x-owner-capability': owner })).body;
    assert.equal(hidden.report,null);
    assert.equal(Object.hasOwn(hidden,'test_summary'),false);
    const db=new Store(file);
    try { assert.deepEqual(db.consumptionFor(id),[]); } finally { db.db.close(); }

    for(const query of ['', '&peek=1', '&peek=1&receive=recover']){
      const next=await read(query);
      assert.equal(next.status,200);
      assert.equal(next.body.status,'checking');
      assert.equal(next.body.report,null);
      assert.equal(JSON.stringify(next.body).includes('exact result'),false);
      assert.equal(next.body.artifacts,undefined);
    }
    const waiting=await call(`/wait?id=${id}&timeout=1&reader=owner-digest`,'GET',undefined,credentials);
    assert.equal(waiting.status,200);
    assert.equal(waiting.body.status,'timeout');
    assert.equal(waiting.body.report_result,undefined);
    assert.deepEqual(consume(),{marker:false,receipts:[]});
    const held = completion();
    assert.equal(held.events.some(e => e.kind === 'completed'), false, 'completion not readable while the check is open');
    assert.deepEqual(held.held, { reason: 'verification_pending' });
    setCheck(file, 'failed');
    assert.deepEqual(await statuses(), ['finished', 'finished']);
    const returned=(await call(`/get?id=${id}&peek=1`, 'GET', undefined, { 'x-owner-capability': owner })).body;
    assert.equal(returned.report.result,'exact result');
    assert.equal(returned.report.outcome,'completed');
    assert.match(returned.test_summary,/^Tests: Dalan ran none of them on this computer \([a-z_]+\)\. /);

    const got=await read('&peek=1');
    const waited=await call(`/wait?id=${id}&timeout=1&peek=1`,'GET',undefined,credentials);
    assert.equal(got.body.report.result,'exact result');
    assert.equal(waited.body.report_result,got.body.report.result);
    assert.deepEqual(waited.body.delegated_result,got.body.report.delegated_result);
    assert.deepEqual(consume(),{marker:false,receipts:[]});
    assert.equal((await read('')).body.report.result,'exact result');
    assert.equal(consume().marker,true);
    assert.equal(consume().receipts.length,1);
    const settled = completion();
    assert.equal(settled.events.some(e => e.kind === 'completed'), true, 'the held completion is read once the check settles');
    assert.equal(settled.held, undefined);
  } finally {
    await new Promise(resolve => { service.once('exit', resolve); service.kill('SIGTERM'); setTimeout(() => service.kill('SIGKILL'), 3000).unref(); });
  }
});
