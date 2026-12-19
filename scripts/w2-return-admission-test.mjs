// R-071 / R-072 (v3:62, v3:64): the return record sealed at admission carries the request's own relationship, and an exact retry of a
// request admitted before the identity carried server defaults still replays its original receipt instead of a request_id conflict.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {Store,submitIntentDigest} from '../src/store.mjs';
import {migrateW2ReturnJournal,w2ReturnLegacyIntent} from '../src/w2-return-journal.mjs';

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
  const admit=(id,{key=null,relationship=null,w2=null,ret=null,revision=null}={})=>store[store.db.isTransaction?'submitInTransaction':'submit'](assignment(id),{mode:'none'},null,owner,false,null,'normal',revision===null?null:{revision},assignment(id),
    null,'dot','worker','worker',null,null,key,null,null,null,null,relationship,null,null,undefined,undefined,false,undefined,w2,'owner-digest','Read the fixture result.',null,ret);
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

test('the return seal names the exact admitted owner, operation, consumer, revision, mode and byte policy',t=>{
  const {store,admit}=fixture(t),id='req_seal_exact_01',revision='a'.repeat(40),key='fixture-seal-key';
  const ret={mode:'native_followed',route:'mcp-tasks'};
  admit(id,{key,revision,ret,relationship:'fixture relation'});
  const row=store.db.prepare('SELECT admission_seal FROM w2_return_binding WHERE request_id=?').get(id);
  const original=JSON.parse(row.admission_seal);
  assert.equal(original.version,1);
  assert.equal(original.work,id);
  assert.equal(original.revision,revision);
  assert.equal(original.owner_hash,sha(owner));
  assert.equal(original.relationship,'fixture relation');
  assert.equal(original.consumer,'owner-digest');
  assert.equal(original.command_key_digest,sha(key));
  const cmd=store.db.prepare('SELECT intent_digest FROM owner_submit_commands WHERE request_id=?').get(id);
  assert.equal(original.intent_digest,cmd.intent_digest);
  assert.deepEqual(original.delivery,{mode:'native_followed',native_route:'mcp-tasks',receiver:null});
  assert.deepEqual(original.result,{audience:'original_owner',recovery:'owner_inbox',metadata_seconds:30*DAY,
    guaranteed_bytes:null});
  assert.throws(()=>store.db.prepare("UPDATE w2_return_binding SET admission_seal='{}' WHERE request_id=?").run(id),/w2_return_binding_immutable/);
  assert.equal(admit(id,{key,revision}).duplicate,true);
  assert.equal(store.db.prepare('SELECT admission_seal FROM w2_return_binding WHERE request_id=?').get(id).admission_seal,row.admission_seal);
});

test('an explicit native retry cannot silently switch the admitted following route without creating another job or effect',t=>{
  const {store,admit}=fixture(t),id='req_seal_native_01';
  admit(id,{ret:{mode:'native_followed',route:'mcp-tasks'}});
  assert.equal(admit(id,{}).duplicate,true);
  assert.throws(()=>admit(id,{ret:{mode:'native_followed',route:'claude-transcript'}}),{code:'return_mode_conflict'});
  assert.equal(store.db.prepare('SELECT count(*) n FROM assignments').get().n,1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
});

test('migration cannot promote a historical native return or manufacture admission evidence',t=>{
  const {store,admit}=fixture(t), id='req_legacy_native_02';
  const accepted=admit(id,{ret:{mode:'native_followed',route:'mcp-tasks'},key:'fixture-legacy-native'});
  // Roll the scratch schema view back to the exact previous column set. Legacy receipt and row stay untouched.
  store.db.exec('DROP TRIGGER w2_return_binding_no_update; ALTER TABLE w2_return_binding DROP COLUMN admission_seal;');
  const oldColumns='request_id,seconds,minimum_seconds,mode,explicit,metadata_seconds,owner_hash,relationship';
  const read=()=>JSON.stringify(store.db.prepare(`SELECT ${oldColumns} FROM w2_return_binding WHERE request_id=?`).get(id));
  const before=read();
  store.transaction(()=>migrateW2ReturnJournal(store.db));
  store.transaction(()=>migrateW2ReturnJournal(store.db));
  assert.equal(read(),before);
  assert.deepEqual({...store.db.prepare('SELECT admission_seal FROM w2_return_binding WHERE request_id=?').get(id)},{admission_seal:null});
  const replay=admit(id,{key:'fixture-legacy-native'});
  assert.deepEqual(replay.return_record,accepted.return_record);
  assert.equal(replay.duplicate,true);
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
});

test('a pre-admission receiver mode refusal or post-seal transaction fault leaves no job, binding, command, event or effect',t=>{
  const {store,admit}=fixture(t), refused='req_receiver_rejected', cut='req_admission_cut';
  const ret={mode:'receiver_actuated',route:'claude-transcript',receiver:{installation:'synthetic-id',session:'synthetic-session'}};
  assert.throws(()=>admit(refused,{ret,key:'fixture-receiver-key'}),{code:'return_mode_unsupported'});
  assert.throws(()=>store.transaction(()=>{
    admit(cut,{key:'fixture-cut-key'});
    assert.equal(store.db.prepare('SELECT json_extract(admission_seal,\'$.version\') AS v FROM w2_return_binding WHERE request_id=?').get(cut).v,1);
    throw new Error('inert commit cut');
  }),/inert commit cut/);
  for(const name of ['assignments','w2_return_binding','w2_return_terminal','owner_submit_commands','continuing_events','notifications','w2_effects'])
    assert.equal(store.db.prepare(`SELECT count(*) n FROM ${name} WHERE request_id IN (?,?)`).get(refused,cut).n,0,name);
  assert.equal(admit(cut,{key:'fixture-cut-key'}).duplicate,false);
  const w2={kind:'owner-report',seconds:3*DAY,minimum_seconds:3*DAY};
  const explicit='req_seal_with_bytes';
  admit(explicit,{key:'fixture-promise-key',w2});
  const seal=JSON.parse(store.db.prepare('SELECT admission_seal FROM w2_return_binding WHERE request_id=?').get(explicit).admission_seal);
  assert.deepEqual(seal.result.guaranteed_bytes,w2);
  assert.equal(seal.result.metadata_seconds,30*DAY);
  assert.equal(seal.delivery.receiver,null);
});
