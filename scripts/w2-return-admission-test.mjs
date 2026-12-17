// R-071 / R-072 (v3:62, v3:64): the return record sealed at admission carries the request's own relationship, and an exact retry of a
// request admitted before the identity carried server defaults still replays its original receipt instead of a request_id conflict.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {Store,submitIntentDigest} from '../src/store.mjs';
import {w2ReturnLegacyIntent} from '../src/w2-return-journal.mjs';

const owner='fixture owner', DAY=86400;
const assignment=id=>({schema_version:1,request_id:id,brief:'Fixture work.',inputs:[],expected_output:'One result',execution_scope:'read-only'});
const sha=text=>createHash('sha256').update(text).digest('hex');
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
// Positional admission arguments, as scripts/w2-inbox-default-test.mjs names them: command key at 15, relationship at 20, horizon at 25.
function fixture(t) {
  const store=new Store(':memory:',{now:()=>Date.parse('2026-12-15T09:00:00Z')});
  t.after(()=>store.db.close());
  store.db.prepare('INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,?,?,?,?,?,?)')
    .run('fixture relation','requester','dot','outbound_only','unknown','none',store.stamp());
  const admit=(id,{key=null,relationship=null,w2=null}={})=>store.submit(assignment(id),{mode:'none'},null,owner,false,null,'normal',null,assignment(id),
    null,'dot','worker','worker',null,null,key,null,null,null,null,relationship,null,null,undefined,undefined,false,undefined,w2,'owner-digest','Read the fixture result.',null,null);
  return {store,admit};
}
const binding=(store,id)=>({...store.db.prepare('SELECT relationship FROM w2_return_binding WHERE request_id=?').get(id)});

test('R-072: the return record keeps the relationship the request was admitted under; the inbox route is a separate field',t=>{
  const f=fixture(t);
  const bound=f.admit('req_rel_bound_01',{relationship:'fixture relation'});
  assert.deepEqual(binding(f.store,'req_rel_bound_01'),{relationship:'fixture relation'});
  assert.equal(bound.return_record.relationship,'fixture relation');
  assert.equal(bound.return_record.inbox,'owner_inbox','inbox routing is its own field');
  const horizon={kind:'owner-report',seconds:3*DAY,minimum_seconds:3*DAY};
  f.admit('req_rel_horizon_1',{key:'rel-horizon-key',relationship:'fixture relation',w2:horizon});
  assert.deepEqual(binding(f.store,'req_rel_horizon_1'),{relationship:'fixture relation'},'the opt-in W2 submit seals it too');
  f.admit('req_rel_unbound_1',{});
  // A worker with a paired relationship is chosen when no id is named, so the unbound value is the one a relationship-less job gets.
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM w2_return_binding').get().n,3);
});

test('R-071: an exact retry of a request admitted under the earlier return identity replays its receipt',t=>{
  const f=fixture(t), id='req_legacy_retry_1', key='legacy-retry-key';
  const horizon={kind:'owner-report',seconds:3*DAY,minimum_seconds:3*DAY};
  const first=f.admit(id,{key,w2:horizon});
  assert.equal(first.duplicate,false);
  // Rewrite the stored identity to what the earlier build wrote: `{assignment,w2_return:horizon}` with no server defaults.
  const legacy=w2ReturnLegacyIntent(assignment(id),horizon);
  const row=f.store.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id);
  const intentNow=f.store.db.prepare('SELECT intent_digest FROM owner_submit_commands WHERE request_id=?').get(id).intent_digest;
  const intentOf=identity=>submitIntentDigest(identity,'none','',false,'normal',null,'dot','worker',null,null,f.store.legacyFixNames);
  assert.equal(row.payload_hash!==sha(JSON.stringify(canonical(legacy))),true,'the new identity differs from the legacy one');
  assert.equal(intentOf({assignment:assignment(id),w2_return:{metadata_seconds:30*DAY,relationship:'owner_inbox',...horizon}}),intentNow,'the fixture rebuilds the intent digest the store wrote');
  f.store.db.prepare('UPDATE assignments SET payload_hash=? WHERE request_id=?').run(sha(JSON.stringify(canonical(legacy))),id);
  f.store.db.prepare('UPDATE owner_submit_commands SET intent_digest=? WHERE request_id=?').run(intentOf(legacy),id);
  const keyed=f.admit(id,{key,w2:horizon});
  assert.equal(keyed.duplicate,true,'the keyed retry replays the original receipt');
  assert.deepEqual(keyed.w2_return,first.w2_return);
  // A different horizon is still a conflict under either encoding.
  assert.throws(()=>f.admit(id,{key,w2:{...horizon,seconds:2*DAY,minimum_seconds:2*DAY}}),/KEY_CONFLICT/);
});
