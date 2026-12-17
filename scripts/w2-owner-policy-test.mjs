import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {PRESENCE_TTL_MS,canonicalTimeZone,continuationPolicyGate,currentOwnerPolicy,isQuietAt,migrateW2OwnerPolicy,recordPresence,
  sealOwnerPolicy} from '../src/w2-owner-policy.mjs';

function store(t) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2OwnerPolicy(db);
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  return {db,tx};
}
const at=iso=>Date.parse(iso);
const policy=(timeZone,quiet)=>({timeZone,quiet});

test('both folds of a repeated fall-back hour are quiet', () => {
  const p=policy('America/Chicago',[{start:'01:00',end:'02:00'}]);
  assert.equal(isQuietAt(p,at('2026-11-01T06:30:00Z')),true,'01:30 CDT');
  assert.equal(isQuietAt(p,at('2026-11-01T07:30:00Z')),true,'01:30 CST');
  assert.equal(isQuietAt(p,at('2026-11-01T08:30:00Z')),false,'02:30 CST');
});

test('a skipped spring-forward interval matches no instant', () => {
  const p=policy('America/Chicago',[{start:'02:00',end:'03:00'}]);
  assert.equal(isQuietAt(p,at('2026-03-08T07:59:00Z')),false,'01:59 CST');
  assert.equal(isQuietAt(p,at('2026-03-08T08:00:00Z')),false,'03:00 CDT');
});

test('an overnight interval wraps midnight, half-open at its end', () => {
  const p=policy('Europe/Berlin',[{start:'22:00',end:'07:00'}]);
  assert.equal(isQuietAt(p,at('2026-12-14T22:30:00Z')),true,'23:30 CET');
  assert.equal(isQuietAt(p,at('2026-12-15T05:59:00Z')),true,'06:59 CET');
  assert.equal(isQuietAt(p,at('2026-12-15T06:00:00Z')),false,'07:00 CET');
  assert.equal(isQuietAt(policy('Europe/Berlin',[]),at('2026-12-14T22:30:00Z')),false,'no intervals: never quiet');
});

test('sealing refuses invalid zones and intervals and writes nothing', t => {
  const {db,tx}=store(t);
  for(const timeZone of ['Mars/Base','EST5EDT ','',undefined,'+05:30','-0600'])
    assert.equal(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone,quiet:[],now:1})).reason,'invalid_time_zone',String(timeZone));
  const nine=Array.from({length:9},(_,i)=>({start:`0${i}:00`,end:`0${i}:30`}));
  for(const quiet of [[{start:'03:00',end:'03:00'}],[{start:'24:00',end:'01:00'}],nine,[{start:'01:00'}],'22:00-07:00'])
    assert.equal(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',quiet,now:1})).reason,'invalid_quiet_interval');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_owner_policy').get().n,0);
});

test('generations increase by one and old rows are immutable', t => {
  const {db,tx}=store(t);
  assert.deepEqual(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'America/Chicago',now:1})),{ok:true,generation:1});
  assert.deepEqual(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',quiet:[{start:'22:00',end:'07:00'}],now:2})),{ok:true,generation:2});
  assert.equal(currentOwnerPolicy(db,'o').timeZone,'UTC');
  assert.equal(db.prepare('SELECT time_zone FROM w2_owner_policy WHERE generation=1').get().time_zone,'America/Chicago');
});

test('the gate fails closed on missing or corrupted policy', t => {
  const {db,tx}=store(t);
  assert.equal(tx(()=>continuationPolicyGate(db,{owner:'o',now:1})).reason,'inbox_only:policy_missing');
  tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',now:1}));
  assert.equal(tx(()=>continuationPolicyGate(db,{owner:'o',now:1})).ok,true);
  db.prepare("UPDATE w2_owner_policy SET time_zone='Bad/Zone'").run();
  assert.equal(tx(()=>continuationPolicyGate(db,{owner:'o',now:1})).reason,'inbox_only:policy_invalid');
  db.prepare("UPDATE w2_owner_policy SET time_zone='UTC', quiet_json='not json'").run();
  assert.equal(tx(()=>continuationPolicyGate(db,{owner:'o',now:1})).reason,'inbox_only:policy_invalid');
});

test('quiet hours refuse a start with a typed inbox reason', t => {
  const {db,tx}=store(t);
  tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',quiet:[{start:'22:00',end:'07:00'}],now:1}));
  assert.equal(tx(()=>continuationPolicyGate(db,{owner:'o',now:at('2026-12-14T23:00:00Z')})).reason,'inbox_only:quiet_hours');
  assert.deepEqual(tx(()=>continuationPolicyGate(db,{owner:'o',now:at('2026-12-14T12:00:00Z')})),{ok:true,policyGeneration:1});
});

test('the session hook records presence scoped to generation, but presence_required refuses as unqualified', t => {
  const {db,tx}=store(t);
  tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',presenceRequired:true,now:1}));
  const noon=at('2026-12-14T12:00:00Z');
  assert.equal(tx(()=>continuationPolicyGate(db,{owner:'o',now:noon})).reason,'inbox_only:presence_source_unqualified');
  assert.equal(tx(()=>recordPresence(db,{owner:'o',policyGeneration:1,surface:'model',now:noon})).reason,'presence_surface_unqualified');
  assert.equal(tx(()=>recordPresence(db,{owner:'o',policyGeneration:7,surface:'user-prompt-hook',now:noon})).reason,'presence_policy_stale');
  assert.deepEqual(tx(()=>recordPresence(db,{owner:'o',policyGeneration:1,surface:'user-prompt-hook',now:noon})),{ok:true,expiresAt:noon+PRESENCE_TTL_MS});
  // v3:61, :64: the hook is session presence, not human presence, so a fresh hook row never satisfies presence_required.
  assert.equal(tx(()=>continuationPolicyGate(db,{owner:'o',now:noon+1})).reason,'inbox_only:presence_source_unqualified');
  tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',presenceRequired:false,now:2}));
  assert.equal(tx(()=>continuationPolicyGate(db,{owner:'o',now:noon+1})).ok,true,'presence off: the hook is not needed');
});

test('current IANA names are accepted and stored as typed', t => {
  const {db,tx}=store(t);
  for(const timeZone of ['Asia/Kolkata','Europe/Kyiv','Etc/UTC','UTC','America/Chicago']) {
    assert.equal(canonicalTimeZone(timeZone),timeZone,timeZone);
    assert.equal(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone,now:1})).ok,true,timeZone);
    assert.equal(currentOwnerPolicy(db,'o').timeZone,timeZone);
    assert.equal(tx(()=>continuationPolicyGate(db,{owner:'o',now:1})).ok,true,timeZone);
  }
  assert.equal(isQuietAt(policy('Asia/Kolkata',[{start:'17:00',end:'18:00'}]),at('2026-12-14T12:00:00Z')),true,'17:30 IST');
});

test('the gate and seal require a transaction', t => {
  const {db}=store(t);
  assert.throws(()=>continuationPolicyGate(db,{owner:'o',now:1}),/w2_transaction_required/);
  assert.throws(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',now:1}),/w2_transaction_required/);
});

// M-016 (v3:476): the owner's continuation caps are policy fields. Adding them is idempotent, and a policy sealed before they
// existed names no cap, so it keeps the v3 defaults.
test('the cap fields are added once to an older policy table, whose sealed rows name no cap', t => {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  db.exec(`CREATE TABLE w2_owner_policy(owner_ref TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>=1), time_zone TEXT NOT NULL,
    quiet_json TEXT NOT NULL, presence_required INTEGER NOT NULL CHECK(presence_required IN (0,1)), sealed_at_ms INTEGER NOT NULL, PRIMARY KEY(owner_ref,generation))`);
  db.prepare("INSERT INTO w2_owner_policy VALUES('o',1,'UTC','[]',0,1)").run();
  migrateW2OwnerPolicy(db); migrateW2OwnerPolicy(db);
  const columns=db.prepare("SELECT name FROM pragma_table_info('w2_owner_policy')").all().map(c=>c.name);
  assert.deepEqual(columns.filter(c=>c.startsWith('cap_')),['cap_chain','cap_binding_24h','cap_owner_24h']);
  assert.deepEqual(currentOwnerPolicy(db,'o').caps,{chain:null,binding24h:null,owner24h:null});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  assert.deepEqual(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',caps:{chain:3,owner24h:20},now:2})),{ok:true,generation:2});
  assert.deepEqual(currentOwnerPolicy(db,'o').caps,{chain:3,binding24h:null,owner24h:20});
  for(const caps of [{chain:0},{binding24h:2.5},{owner24h:'8'},{unknown:1},null])
    assert.equal(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',caps,now:3})).reason,'invalid_cap',JSON.stringify(caps));
  assert.equal(currentOwnerPolicy(db,'o').generation,2,'a refused seal writes nothing');
  assert.throws(()=>db.prepare("INSERT INTO w2_owner_policy(owner_ref,generation,time_zone,quiet_json,presence_required,sealed_at_ms,cap_chain) VALUES('o',9,'UTC','[]',0,1,0)").run(),/CHECK/);
});

test('R-039: resealing without a cap the last seal named says that cap went back to its default',t=>{
  const {db,tx}=store(t);
  assert.deepEqual(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',caps:{chain:1,owner24h:20},now:1})),{ok:true,generation:1});
  const again=tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',quiet:[{start:'22:00',end:'07:00'}],now:2}));
  assert.deepEqual([again.ok,again.generation,again.reset_caps],[true,2,{chain:1,owner24h:20}]);
  assert.match(again.note,/back at its v3 default/);
  assert.equal(currentOwnerPolicy(db,'o').caps.chain,null,'the semantics are unchanged: the unnamed cap reads its default');
  // Naming it again keeps it, and nothing is reported as reset.
  const kept=tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',caps:{chain:1,owner24h:20},now:3}));
  assert.deepEqual(kept,{ok:true,generation:3});
  assert.deepEqual(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',caps:{chain:2,owner24h:20},now:4})),{ok:true,generation:4});
});
