import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import {withConsumer} from '../src/test-support/fixture-consumer.mjs';

const world = t => {
  const dir=mkdtempSync(join(tmpdir(),'note-ack-fixture-'));
  const file=join(dir,'store.db'), id='example-note-job', worker='dot', subject='fixture-worker';
  const store=new Store(file);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  store.submit(...withConsumer(Store,[{schema_version:1,request_id:id,brief:'inert acknowledgment fixture',inputs:[],execution_scope:'read-only'}, {mode:'none'},null,'fixture-owner',false],'owner-digest'));
  const note=store.note(id,'Use the current fixture'), claim=store.claim(id,'fixture',subject,10,null,worker,'fixture-acquisition',60_000);
  const revision=claim.owner_notes.find(x=>x.id===note.id).revision_seq;
  const ack=(disposition) => [{note_id:note.id,revision_seq:revision,disposition}];
  const progress=(acks)=>store.progress(id,claim.claim_id,'Read the fixture.',subject,false,worker,null,null,null,acks);
  const finish=()=>store.finish(id,claim.claim_id,'completed','Done','Fixture result',subject,null,worker,null,null,null,[],ack('applied'));
  return {claim,store,id,note,ack,progress,finish};
};

test('own note is seen, applied atomically at finish, and idempotent on finish replay', t=>{
  const f=world(t);
  assert.equal(f.store.ownerNoteReceipts(f.id)[0].receipt.state,'delivered');
  assert.equal(f.progress(f.ack('seen')).ack_results[0].outcome,'recorded');
  assert.equal(f.progress(f.ack('seen')).ack_results[0].outcome,'duplicate');
  assert.equal(f.store.ownerNoteReceipts(f.id)[0].receipt.state,'seen');
  const receipt=f.finish();
  assert.equal(receipt.ack_results[0].outcome,'recorded');
  const read=f.store.ownerNoteReceipts(f.id)[0].receipt;
  assert.equal(read.state,'applied');assert.equal(read.ack.contract_version,1);
  assert.equal(f.finish().receipt_id,receipt.receipt_id);
  assert.deepEqual(f.finish().ack_results,receipt.ack_results);
});

test('report failure rolls back and invalid revision leaves ordinary progress intact', t=>{
  const f=world(t);
  const acks=f.ack('seen');acks[0].revision_seq++;
  assert.equal(f.progress(acks).ack_results[0].reason_code,'note_ack_revision_mismatch');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM progress WHERE request_id=?').get(f.id).n,1);
  f.store.db.exec(`CREATE TRIGGER fixture_finish_abort BEFORE UPDATE OF status ON assignments
    WHEN NEW.status='finished' BEGIN SELECT RAISE(ABORT,'injected report failure'); END`);
  assert.throws(f.finish,/injected report failure/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(f.id).n,0);
  assert.equal(f.store.ownerNoteReceipts(f.id)[0].receipt.state,'delivered');
});

test('deferred finish requires exact get before trying to acknowledge the uncarried note',t=>{
  const f=world(t), newNote=f.store.note(f.id,'New fixture direction');
  const deferred=f.finish();
  assert.equal(deferred.deferred,true);
  assert.match(deferred.guidance,/Call get with this exact claim_id/);
  assert.match(deferred.guidance,/revision_seq and kind/);
  assert.equal(f.store.ownerNoteReceipts(f.id).find(row=>row.id===newNote.id).receipt.state,'queued');
});
