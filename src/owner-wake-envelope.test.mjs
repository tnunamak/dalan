import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import {signature} from './webhooks.mjs';
import {ownerWakeEnvelope,serializeOwnerWake,cloudEventWakeProfile} from './owner-wake-envelope.mjs';

const bridge_scope='fixture_installation',time='2026-12-05T10:20:30.000Z';
const row={seq:37,job_id:'fixture_job_a',kind:'completed',at:time};
const render=event=>serializeOwnerWake({profile:cloudEventWakeProfile,bridge_scope,event});
const docs=JSON.parse(readFileSync(new URL('../docs/api/owner-wake-v1.asyncapi.json',import.meta.url)));
const ajv=new Ajv({strict:false});addFormats(ajv);
const validate=ajv.compile(docs.components.messages.Wake.payload);
test('structured wire validates against AsyncAPI; same authorized event on different pages is byte-identical',()=>{
  const first=render({...row,title:'secret-inert-title',prompt:'secret-inert-prompt',artifact:{bytes:'inert-sensitive'}});
  const repaged=render({kind:row.kind,at:time,job_id:row.job_id,seq:37,owner_token:'never expose',attempt_id:'internal ref'});
  assert.deepEqual(first,repaged);
  const parsed=JSON.parse(first.body);
  assert(validate(parsed),JSON.stringify(validate.errors));
  assert.equal(first.contentType,'application/cloudevents+json');
  assert.equal(first.deliveryId,parsed.id);
  const fixture='whsec_'+Buffer.alloc(32,8).toString('base64'), sent=1700000000;
  assert.equal(signature(fixture,first.deliveryId,sent,first.body),signature(fixture,repaged.deliveryId,sent,repaged.body));
  assert.notEqual(signature(fixture,first.deliveryId,sent,first.body),signature(fixture,first.deliveryId,sent,first.body+'\n'));
  assert.deepEqual(parsed.data,{job_id:'fixture_job_a',sequence:37});
  assert.doesNotMatch(first.body,/secret-inert|never expose|internal ref|artifact|prompt/);
  assert.notEqual(render({...row,seq:38}).deliveryId,first.deliveryId);
  assert.notEqual(ownerWakeEnvelope({bridge_scope:'different_scope',event:row}).id,parsed.id);
});
test('all event kinds admitted by schema are explicit and unsupported inputs fail closed',()=>{
  const kinds=['queued','reserved','accepted','started','progress','blocked','completed','abandoned','cancelled','question_open','question_answered','question_declined','question_consumed'];
  for(const kind of kinds)assert(validate(JSON.parse(render({...row,kind}).body)));
  assert.throws(()=>render({...row,seq:0}),/invalid_authorized_event_identity/);
  assert.throws(()=>render({...row,kind:'arbitrary_event'}),/invalid_authorized_event_identity/);
  assert.throws(()=>render({...row,at:'local time'}),/invalid_authorized_event_time/);
  assert.throws(()=>ownerWakeEnvelope({bridge_scope:'https://hidden.invalid/',event:row}),/invalid_event_bridge_scope/);
});
test('stored legacy bytes are returned as-is, not transformed or re-signed here',()=>{
  const legacyBody='{ "diagnostic": "Café" }\r\n';
  const item=serializeOwnerWake({profile:'legacy',legacyBody,event:row});
  assert.deepEqual(item,{contentType:'application/json',body:legacyBody});
  assert.throws(()=>serializeOwnerWake({profile:'other',legacyBody,event:row}),/unsupported_owner_wake_profile/);
});

test('fixed wire vector and distinct type/time produce distinct delivery identities',()=>{
  const first=render(row);
  assert.equal(first.body,'{"specversion":"1.0","id":"evt_6f2a36769a2eaee23891ab5bd288ec27b4ee473bfccce9d70d3c2a3d3c562695","source":"urn:dalan:bridge:fixture_installation","type":"dev.dalan.owner.job.completed","time":"2026-12-05T10:20:30.000Z","datacontenttype":"application/json","data":{"job_id":"fixture_job_a","sequence":37}}');
  for(const changed of [{...row,kind:'accepted'},{...row,kind:'result_accepted'},{...row,at:'2026-12-05T10:20:31.000Z'}])
    assert.notEqual(render(changed).deliveryId,first.deliveryId);
  assert.notEqual(render({...row,kind:'accepted'}).deliveryId,render({...row,kind:'result_accepted'}).deliveryId);
});
test('synthetic signing uses exact profile bytes and replay keeps the deduplication identity',()=>{
  const args={profile:'legacy',legacyBody:'{ "fixture":  "Café" }\n'};
  const key='whsec_'+Buffer.alloc(32,7).toString('base64');
  const seen=new Set(), exact=(id,wire,ts)=>({id,body:wire.body,tag:signature(key,id,ts,wire.body)});
  const old=exact('fixture-legacy-wake',serializeOwnerWake(args),1700000000);
  assert.equal(old.body,args.legacyBody);
  const event=render(row), replay=render(row);
  const first=exact(event.deliveryId,event,1700000000), second=exact(replay.deliveryId,replay,1700000001);
  for(const delivery of [old,first,second])seen.add(delivery.id);
  assert.equal(seen.size,2);
  assert.equal(first.body,second.body);
  assert.notEqual(first.tag,second.tag);
});
