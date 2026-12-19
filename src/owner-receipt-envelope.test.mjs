import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ownerWakeEnvelope, serializeOwnerWake, cloudEventWakeProfile } from './owner-wake-envelope.mjs';
import { ownerReceiptCapability, signOwnerReceiptQuery, verifyOwnerReceiptQuery, signOwnerReceiptAnswer,
  verifyOwnerReceiptAnswer, verifyOwnerOccurrence } from './owner-receipt-envelope.mjs';

const now=Date.UTC(2026,11,18,19,50);
const event={seq:5,job_id:'fixture_job',kind:'completed',at:new Date(now-500).toISOString(),private:'fixture do not expose'};
const bridge_scope='fixture_bridge';
const occurrence=ownerWakeEnvelope({bridge_scope,event});
const key=(kid,usage,fill)=>({kid,usage,secret:'whsec_'+Buffer.alloc(32,fill).toString('base64')});
const route={capability:ownerReceiptCapability,active:true,audience:'fixture_tenant',route_id:'fixture_route',
  installation_id:'fixture_installation',incarnation:3,generation:2,expires_ms:now+180000,
  bridge_key:key('fixture_bridge','owner_bridge_signing',32),
  receiver_key:key('fixture_receiver','owner_receiver_receipt',96)};
const effect={audience:route.audience,event_id:occurrence.id,effect_key:'eff_fixture',generation:route.generation,route_id:route.route_id,
  incarnation:route.incarnation,installation_id:route.installation_id,body_digest:'a'.repeat(64),issued_ms:now-200,
  expires_ms:now+120000};
const query=()=>signOwnerReceiptQuery({route,effect,now,queryId:'fixture_query'});
const observation={audience:route.audience,route_id:route.route_id,installation_id:route.installation_id,incarnation:route.incarnation,
  generation:route.generation,effect_key:effect.effect_key,event_id:effect.event_id,body_digest:effect.body_digest,
  stage:'receiver_stored',receipt_id:'fixture_receipt',recorded_ms:now-1};

test('negotiated wire keeps the journal ID and omits every unrelated input',()=>{
  const args={profile:cloudEventWakeProfile,receiptCapability:ownerReceiptCapability,bridge_scope,event,route,effect};
  const first=serializeOwnerWake({...args,now}),again=serializeOwnerWake({...args,now:now+2000});
  assert.equal(first.deliveryId,occurrence.id);
  assert.equal(first.body,again.body);
  assert.notEqual(first.headers['webhook-signature'],again.headers['webhook-signature']);
  assert.doesNotMatch(first.body,/fixture_job|fixture do not expose|private|secret/);
  assert.deepEqual(verifyOwnerOccurrence({route,effect,occurrence,wire:first,now}),{
    event_id:effect.event_id,effect_key:effect.effect_key,transport_only:true});
  assert.throws(()=>serializeOwnerWake({...args,now,profile:'legacy'}),/unsupported_owner_receipt_capability/);
  assert.throws(()=>verifyOwnerOccurrence({route,effect,occurrence,wire:{...first,body:'x'.repeat(8193)},now}),/owner_receipt_body_invalid/);
  assert.throws(()=>verifyOwnerOccurrence({route,effect,occurrence,wire:{...first,body:first.body+' '},now}),/owner_receipt_signature_invalid/);
});
test('same-route signed query and answer are audience/incarnation/operation bound and short lived',()=>{
  const wire=query();
  assert.deepEqual(verifyOwnerReceiptQuery({route,effect,wire,now}),{query_id:'fixture_query',issued_ms:now,expires_ms:now+60000});
  const answer=signOwnerReceiptAnswer({route,effect,query:wire,observation,now:now+2000});
  assert.deepEqual(verifyOwnerReceiptAnswer({route,effect,query:wire,wire:answer,now:now+3000}),{
    stage:'receiver_stored',receipt_id:'fixture_receipt',host_start_proven:false,retry_authorized:false});
  assert.throws(()=>verifyOwnerReceiptQuery({route,effect,wire,now:now+60000}),/owner_receipt_query_mismatch/);
  assert.throws(()=>verifyOwnerReceiptQuery({route:{...route,active:false},effect,wire,now}),/owner_receipt_scope_unavailable/);
  assert.throws(()=>verifyOwnerReceiptQuery({route:{...route,audience:'other_tenant'},effect,wire,now}),/owner_receipt_scope_unavailable/);
  assert.throws(()=>verifyOwnerReceiptQuery({route:{...route,audience:'other_tenant'},effect:{...effect,audience:'other_tenant'},wire,now}),/owner_receipt_query_mismatch/);
  assert.throws(()=>verifyOwnerReceiptQuery({route:{...route,incarnation:4},effect,wire,now}),/owner_receipt_scope_unavailable/);
  assert.throws(()=>verifyOwnerReceiptQuery({route,effect,wire:answer,now}),/owner_receipt_signature_invalid/);
  assert.throws(()=>signOwnerReceiptQuery({route:{...route,receiver_key:{...route.receiver_key,secret:route.bridge_key.secret}},effect,now}),/owner_receipt_key_unavailable/);
});
test('an independently retained negative or later acceptance cannot promote or authorize a retry',()=>{
  const wire=query(),make=(proof,at)=>signOwnerReceiptAnswer({route,effect,query:wire,observation:proof,now:at});
  const after={...observation,recorded_ms:now+1};
  const initial=make(null,now),replay=make(after,now+1000);
  assert.equal(replay.body,initial.body);
  assert.equal(verifyOwnerReceiptAnswer({route,effect,query:wire,wire:replay,now:now+1000}).stage,'not_observed');
  for(const bad of [{...observation,stage:'turn_started'},{...observation,body_digest:'b'.repeat(64)}])
    assert.throws(()=>make(bad,now),/owner_receipt_stage_unavailable/);
});
