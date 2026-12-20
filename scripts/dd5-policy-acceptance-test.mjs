// DD5: a read-only answer its named consumer took in is accepted by rule (actor kind policy). That is taking in, not use:
// no person-or-agent count includes it and no display shows it as the decided stage. Real Store, real bridge and read path.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { ACCEPTED_BY_POLICY } from '../src/consumer.mjs';
import { readPage } from '../src/read-api.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-dd5-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const fresh = name => { const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
const sha = text => createHash('sha256').update(text).digest('hex');
const ME = 'session:claude:s1';
const job = id => ({ schema_version: 1, request_id: id, brief: 'dd5 fixture', inputs: [], expected_output: 'one result', execution_scope: 'read-only' });
const NOW = '2026-12-14T00:00:00.000Z';

function seed(store, id, { patch = false, outcome = 'completed', scope, review=false, taskKind, payloadKind, result='r' } = {}) {
  store.submit({ ...job(id), ...(scope ? { execution_scope: scope } : {}), ...(payloadKind ? {task_kind:payloadKind} : {}) }, 'none', null, 'owner-x', review, null, 'normal', taskKind ? {task_kind:taskKind} : null, undefined, null, 'dot', null, 'none', null, null, null, null, null, null, null, null, null, null, undefined, undefined, false, undefined, null, ME);
  store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
  store.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(id, 'dot', `claim_${id}`, NOW);
  store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,?,'s',?,?,?)").run(id, `claim_${id}`, outcome, result, `report_${id}`, new Date().toISOString());
  if (patch) store.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,'patch','/x',1,?,1,?)").run(`art_${id}`, id, `claim_${id}`, sha('p' + id), NOW);
  return id;
}
const rowsOf = (store, id) => store.db.prepare('SELECT decision,actor,actor_kind FROM decisions WHERE request_id=? ORDER BY id').all(id).map(r => ({ ...r }));
const card = (store, kind='review') => store.trackRecord('dot', kind);
const shows = (store, id) => store.ownerInbox(id).decision;

test('(a) a read-only answer read by its consumer is accepted by rule, counted as policy and never as a person or agent decision', () => {
  const store = new Store(path.join(fresh('a'), 'bridge.db'));
  const id = seed(store, 'req_dd5_a_00000001', {taskKind:'answer',result:'I reviewed the source. Here is the plain answer.'});
  store.receiveResult(id, [ME], 'get');
  assert.deepEqual(rowsOf(store, id), [{ decision: 'accepted', actor: 'system', actor_kind: 'policy' }]);
  const record = card(store, 'answer');
  assert.equal(record.accepted, 0, 'the headline accepted count is person and agent decisions only');
  assert.deepEqual(record.accepted_by_actor_kind, { person: 0, agent: 0, policy: 0, unknown: 0 });
  assert.equal(record.decisions_by_actor_kind.policy.accepted, 1, 'policy stays visible as its own bucket');
  assert.equal(shows(store, id), ACCEPTED_BY_POLICY, 'the decision stage shows accepted by rule, not accepted');
  assert.notEqual(shows(store, id), 'accepted');
  assert.equal(store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type IN ('integrated','accepted')").get(id).n, 0, 'no use and no owner acceptance event');
});

test('(b) a later person decision replaces it: counted once as a person decision and shown as decided', () => {
  const store = new Store(path.join(fresh('b'), 'bridge.db'));
  const id = seed(store, 'req_dd5_b_00000001', {taskKind:'answer',result:'{\"verdict\":\"pass\",\"findings\":[]}' });
  store.receiveResult(id, [ME], 'get');
  store.decide(id, 'accepted', { actor_kind: 'person' });
  const record = card(store, 'answer');
  assert.equal(record.accepted, 1);
  assert.deepEqual(record.accepted_by_actor_kind, { person: 1, agent: 0, policy: 0, unknown: 0 });
  assert.equal(record.decisions_by_actor_kind.person.accepted, 1);
  assert.equal(record.decisions_by_actor_kind.policy.accepted ?? 0, 0, 'the replaced rule decision is no longer the latest');
  assert.equal(shows(store, id), 'accepted');
});

test('a decision sent with actor kind policy through the owner path is not a person or agent acceptance either', () => {
  const store = new Store(path.join(fresh('a2'), 'bridge.db'));
  const id = seed(store, 'req_dd5_a2_0000001'); store.db.prepare("UPDATE assignments SET task_kind='review' WHERE request_id=?").run(id);
  store.decide(id, 'accepted', { actor_kind: 'policy' });
  const record = card(store);
  assert.equal(record.accepted, 0);
  assert.equal(record.accepted_by_actor_kind.policy, 0);
  assert.equal(record.decisions_by_actor_kind.policy.accepted, 1);
});

test('(c) a patch-producing job read by its consumer: receipt, no decision', () => {
  const store = new Store(path.join(fresh('c'), 'bridge.db'));
  const id = seed(store, 'req_dd5_c_00000001', { patch: true });
  store.receiveResult(id, [ME], 'get');
  assert.equal(store.consumptionFor(id).length, 1);
  assert.deepEqual(rowsOf(store, id), []);
  assert.equal(shows(store, id), null);
});

test('(d) a read by a different reader name records no receipt and no decision', () => {
  const store = new Store(path.join(fresh('d'), 'bridge.db'));
  const id = seed(store, 'req_dd5_d_00000001');
  store.recordConsumed(id, 'get', ['session:claude:someone-else']);
  assert.equal(store.consumptionFor(id).length, 0);
  assert.deepEqual(rowsOf(store, id), []);
});

test('(e) a blocked or failed read-only job read by its consumer: receipt, no decision', () => {
  const store = new Store(path.join(fresh('e'), 'bridge.db'));
  for (const outcome of ['blocked', 'failed']) {
    const id = seed(store, `req_dd5_e_${outcome}_001`, { outcome });
    store.receiveResult(id, [ME], 'get');
    assert.equal(store.consumptionFor(id).length, 1, outcome);
    assert.deepEqual(rowsOf(store, id), [], outcome);
  }
});

test('review reads record a receipt without deciding the result', async t => {
  const store = new Store(path.join(fresh('review-reads'), 'bridge.db'));
  t.after(() => store.db.close());
  const cases = {
    flag: {review:true},
    task: {taskKind:'review'},
    payload: {payloadKind:'review'},
    typed: {result:JSON.stringify({kind:'review',summary:'The change is ready.'})},
    structured: {result:JSON.stringify({verdict:'request_changes',findings:[{severity:'P2',message:'Clarify this heading.'}]})},
  };
  for(const [name,opts] of Object.entries(cases)) await t.test(name,()=>{
    const id = seed(store, `req_dd5_review_${name}`, opts);
    store.recordConsumed(id, 'get', [ME]);
    assert.equal(store.ownerInbox(id).consumed, true, name);
    assert.equal(store.consumptionFor(id).length, 1, name);
    assert.deepEqual(rowsOf(store,id), [], name);
    assert.equal(shows(store,id), null, name);
    store.receiveResult(id,[ME],'wait');
    assert.equal(store.consumptionFor(id).length,1,name);
    assert.equal(store.latestDecision(id), null, name);
    store.decide(id,'accepted',{actor_kind:'person'});
    assert.equal(store.latestDecision(id).actor_kind,'person',name);
  });
});

test('non-answer reads keep their receipt without accepting the result by policy', async t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const cases = {
    check_task: {taskKind:'check'},
    check_payload: {payloadKind:'check'},
    conflicting_kinds: {taskKind:'answer',payloadKind:'check'},
    typed_check: {result:JSON.stringify({kind:'check',summary:'The check passed.'})},
    audit_task: {taskKind:'audit-review'},
  };
  for (const [name, opts] of Object.entries(cases)) await t.test(name, () => {
    const id = seed(store, `req_dd5_non_answer_${name}`, opts);
    store.receiveResult(id,[ME],'get');
    store.receiveResult(id,[ME],'recover');
    assert.equal(store.consumptionFor(id).length,1);
    assert.deepEqual(rowsOf(store,id),[]);
    assert.equal(shows(store,id),null);
    store.decide(id,'accepted',{actor_kind:'person'});
    assert.equal(store.latestDecision(id).actor_kind,'person');
  });
});

test('an implementation read still leaves acceptance to an explicit decision', t => {
  const store = new Store(path.join(fresh('implementation'), 'bridge.db'));
  t.after(() => store.db.close());
  const id = seed(store, 'req_dd5_implementation_001', {scope:'implementation'});
  store.receiveResult(id, [ME], 'get');
  assert.equal(store.consumptionFor(id).length, 1);
  assert.deepEqual(rowsOf(store,id), []);
});

test('the HTTP get, a non-consumer get and the jobs listing show accepted by rule, and a non-consumer read records nothing', async () => {
  const ids = { mine: 'req_dd5_h_mine_0001', other: 'req_dd5_h_other_001' };
  const home = fresh('http');
  const dir = path.join(home, '.local/share/dalan'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'bridge.db');
  const prepared = new Store(file); for (const id of Object.values(ids)) seed(prepared, id); prepared.db.close();
  const env = { ...process.env, HOME: home, NO_COLOR: '1', DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
  for (const k of ['DALAN_HOME', 'DALAN_WORKERS_FILE', 'DALAN_CONSUMER']) delete env[k];
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  await new Promise((resolve, reject) => { service.stdout.on('data', b => { output += b; if (output.includes('admin socket')) resolve(); }); service.stderr.on('data', b => { errors += b; }); service.on('exit', () => reject(new Error(errors))); });
  const call = route => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, 'admin.sock'), path: route, method: 'GET', headers: { 'x-owner-capability': 'owner-x' } }, res => { let t = ''; res.on('data', b => { t += b; }); res.on('end', () => resolve(JSON.parse(t))); });
    req.on('error', reject); req.end();
  });
  try {
    const mine = await call(`/get?id=${ids.mine}&reader=${encodeURIComponent(ME)}`);
    assert.equal(mine.decision.decision, ACCEPTED_BY_POLICY);
    assert.equal(mine.decision.actor_kind, 'policy');
    const other = await call(`/get?id=${ids.other}&reader=${encodeURIComponent('session:claude:someone-else')}`);
    assert.equal(other.consumption.length, 0);
    assert.equal(other.decision ?? null, null);
  } finally { await new Promise(resolve => { service.once('exit', resolve); service.kill('SIGTERM'); setTimeout(() => service.kill('SIGKILL'), 3000).unref(); }); }
  const page = readPage(file, 'jobs', { limit: 10 });
  const byId = Object.fromEntries(page.jobs.map(j => [j.request_id, j.decision]));
  assert.equal(byId[ids.mine], ACCEPTED_BY_POLICY, 'the jobs listing shows accepted by rule');
  assert.equal(byId[ids.other] ?? null, null);
});
