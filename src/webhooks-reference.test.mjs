import './webhook-uncertainty.test.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Webhook} from 'standardwebhooks';
import {signature} from './webhooks.mjs';
test('reference verifies exact Dalan UTF-8 body, including replay ID, not changed bytes',()=>{
  const secret='whsec_'+Buffer.alloc(32,7).toString('base64');
  const reference=new Webhook(secret);
  const id='evt_synthetic_body', seconds=Math.floor(Date.now()/1000);
  const wire='{ "name": "café ☕", "line": "\\n", "combining":"e\u0301" }\r\n';
  const bytes=Buffer.from(wire,'utf8');
  assert.notEqual(bytes.length,wire.length);
  const headers={'webhook-id':id,'webhook-timestamp':String(seconds),'webhook-signature':signature(secret,id,seconds,wire)};
  assert.equal(reference.sign(id,new Date(seconds*1000),bytes),headers['webhook-signature']);
  assert.deepEqual(reference.verify(bytes,headers),JSON.parse(wire));
  assert.throws(()=>reference.verify(Buffer.from(wire.normalize('NFC')),headers));
  assert.throws(()=>reference.verify(bytes,{...headers,'webhook-id':'evt_wrong'}));
  // A correctly signed retry authenticates the same immutable ID. The
  // verifier proves authenticity, not exactly-once handling by receivers.
  const later=seconds+1,retry={...headers,'webhook-timestamp':String(later),'webhook-signature':signature(secret,id,later,wire)};
  const handled=new Set();
  for(const message of [headers,retry]){
    assert.deepEqual(reference.verify(bytes,message),JSON.parse(wire));
    handled.add(message['webhook-id']);
  }
  assert.deepEqual([...handled],[id]);
});
