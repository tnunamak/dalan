// Amendment 5 item 2 (v3:370): on the one-owner bridge the owner-event adapter is the existing resume route and its event
// source is `continuing_events`, the default and a named constant. owner-attention is not a sender (v3:486).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {OWNER_EVENT_SOURCE} from '../src/continuing-events.mjs';

const payload=id=>({schema_version:1,request_id:id,brief:'source '+id,inputs:[],expected_output:'test',execution_scope:'read-only'});

test('the event source is the named constant, and its default value is continuing_events',()=>{
  assert.equal(OWNER_EVENT_SOURCE,'continuing_events');
  const store=new Store(':memory:');
  assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(OWNER_EVENT_SOURCE));
  const stream=fs.readFileSync(new URL('../src/w2-owner-inbox-stream.mjs',import.meta.url),'utf8');
  assert.match(stream,/\$\{OWNER_EVENT_SOURCE\}/,'the stream reads the constant');
  assert.doesNotMatch(stream,/FROM continuing_events/,'no second spelling of the source in the stream');
});

test('the owner inbox stream reads events from that source only: an event row written there is listed, a job with no row is not',()=>{
  const store=new Store(':memory:');
  const submit=id=>store.submit(payload(id),{mode:'none'},'env','owner',false,null,'normal',{source:'agent'});
  submit('req_src_listed'); const c=store.claim('req_src_listed','dot'); store.finish('req_src_listed',c.claim_id,'completed','done','done');
  const before=store.readOwnerInboxPage().events.map(e=>e.requestId);
  assert.deepEqual(before,['req_src_listed']);
  // The same job's event row removed from the source: the stream has nothing for it, whatever else the bridge knows.
  store.db.exec(`DELETE FROM ${OWNER_EVENT_SOURCE}`);
  assert.deepEqual(store.readOwnerInboxPage().events,[]);
});

test('owner-attention is not a sender for the owner inbox stream',()=>{
  const stream=fs.readFileSync(new URL('../src/w2-owner-inbox-stream.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(stream,/owner-attention/);
  const resume=fs.readFileSync(new URL('../src/destinations/resume.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(resume,/owner-attention/);
});
