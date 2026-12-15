#!/usr/bin/env node
// v3:476 "result fetched / decision used, independently; fetch/read is not use". A woken turn's continuation effect becomes
// `used` only from the owner use receipt (Store.integrated, the fact use_states.used counts), never from a read: not a get,
// a wait, the consumer's own receipt, or a workspace fetch. Real Store with a fake clock; the effect row stands in for a turn
// the host receipt already moved to turn_started (w2-host-receipt-test covers how it gets there).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';

const MIN=60000, HOUR=60*MIN, dir=mkdtempSync(join(tmpdir(),'dalan-continuation-used-'));
let now=Date.parse('2026-12-15T00:00:00.000Z');
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR,laneCapacity:2};
const s=new Store(join(dir,'used.db'),{now:()=>now,random:()=>0.5,capacity:2,limits});
const CONSUMER='session:claude:s1', ROUTE=`resume:claude:s1`;
const SHA='1234567890abcdef1234567890abcdef12345678', PR='https://github.com/example-owner/fixture/pull/7';
const pass=message=>console.log(`PASS ${message}`);
let n=0;
const finished=()=>{
  const id=`req_cont_used_${++n}`;
  s.submit({schema_version:1,request_id:id,brief:`used ${id}`,inputs:[],expected_output:'one result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  s.db.prepare('UPDATE assignments SET consumer=? WHERE request_id=?').run(CONSUMER,id);
  const claim=s.claim(id,'dot','subject_a',6);
  s.finish(id,claim.claim_id,'completed','done','result','subject_a');
  return id;
};
s.db.prepare("INSERT INTO w2_bindings VALUES('bind_1','owner','continue',?,1,1,1,?,?)").run(ROUTE,now,now);
const effect=(id,event,state)=>{
  const key=`eff_${id}_${event}`;
  s.db.prepare(`INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,
      session_id,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms) VALUES(?,'owner',?,1,?,'continue','bind_1',1,'digest',?,'native','s1',1,?,NULL,?,?,?,?)`)
    .run(key,id,event,id,state,now,now+HOUR,now,now);
  return key;
};
const state=key=>s.db.prepare('SELECT state,reason FROM w2_effects WHERE effect_key=?').get(key);

try {
  const a=finished(), started=effect(a,'evt1','turn_started');
  // Every read path, including the named consumer's own receipt, leaves the turn started and not used.
  s.get(a);
  assert.equal(s.recordConsumed(a,'get',[CONSUMER]),true);
  assert.equal(s.consumptionFor(a).length,1,'the consumer receipt was recorded');
  s.receiveResult(a,[CONSUMER],'recover');
  s.recordConsumed(a,'wait',[CONSUMER]);
  s.recordFetched(a);
  assert.equal(s.get(a).use_states.used.value,false);
  assert.deepEqual({...state(started)},{state:'turn_started',reason:null});
  pass('a get, a wait, the consumer receipt and a workspace fetch leave the continuation turn_started');

  // The owner use receipt is the use: the same transaction moves the started turn to used.
  now+=MIN;
  const charged=()=>s.w2Effects.status('owner',now).continue.owner_24h.used;
  const chargedBefore=charged();
  const first=s.integrated(a,null,{revision:SHA,receipt:PR});
  assert.equal(first.duplicate,false);
  assert.equal(s.get(a).use_states.used.value,true);
  assert.equal(state(started).state,'used');
  // A used turn still counts against the continuation caps (v3:358): moving it to used frees no credit.
  assert.equal(charged(),chargedBefore);
  pass('the first owner use receipt moves the started continuation to used, and it stays charged');

  // Only the first use marks: the duplicate branch records nothing, so a turn started after it stays as it is.
  const later=effect(a,'evt2','turn_started');
  assert.equal(s.integrated(a,null,{revision:SHA,receipt:PR}).duplicate,true);
  assert.equal(state(later).state,'turn_started');
  pass('a repeated use receipt changes no effect');

  // Only a started turn becomes used; an accepted turn that has not started, and a job with no effect, are left alone.
  const b=finished(), accepted=effect(b,'evt1','host_accepted');
  s.integrated(b,null,{revision:SHA,receipt:PR});
  assert.equal(state(accepted).state,'host_accepted');
  const c=finished();
  assert.equal(s.integrated(c,null,{revision:SHA,receipt:PR}).duplicate,false);
  pass('a turn that has not started, and a job with no continuation, are not marked');

  // A refused use receipt (no valid revision) records no use, so it marks nothing either.
  const d=finished(), rolled=effect(d,'evt1','turn_started');
  assert.throws(()=>s.integrated(d,null,{revision:'not-a-sha',receipt:PR}),/revision/);
  assert.equal(state(rolled).state,'turn_started');
  pass('a refused use receipt marks nothing');
} finally {
  s.close?.();
  rmSync(dir,{recursive:true,force:true});
}
