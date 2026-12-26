// A protocol job's finish is turned back once for an owner note that its worker has not read, and never loses its keyed replay.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { cancelProtocolJob } from './protocol-owner-mutations.mjs';

const owner='note-owner', subject='note-subject', id='note-finish-job';
const body=JSON.stringify({source:'source',policy:'policy',deliverable:'result'});

function fixture(t) {
  const root=mkdtempSync(path.join(os.tmpdir(),'dalan-finish-note-')), file=path.join(root,'store.db');
  const f={now:1800000000000};
  const open=()=>new Store(file,{now:()=>f.now});
  f.store=open();
  t.after(()=>{ f.store.db.close(); rmSync(root,{recursive:true,force:true}); });
  f.submit=(name=id)=>{
    const p={schema_version:1,request_id:name,brief:'Finish note fixture',inputs:[],scope_paths:[],execution_scope:'read-only',expected_output:'evidence',
      protocol:{profile:'job-v0',source:'source',scope:'scope',policy:'policy',destination:'owner',retain_until_ms:f.now+86400000}};
    f.store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,'dot','worker');
  };
  f.command=(key,epoch)=>({key,revision:f.store.protocolRevision(id),epoch,args:{artifact_ids:[]}});
  f.claim=(name,epoch=0)=>f.store.claim(id,'note-claimant',subject,20,null,'dot',name,1000,f.command(name,epoch));
  f.finish=(claim,command)=>f.store.finish(id,claim.claim_id,'completed','Summary',body,subject,null,'dot',command);
  f.read=()=>f.store.markNotesSeenByHolder(id,subject,'dot');
  f.restart=()=>{ f.store.db.close(); f.store=open(); };
  f.count=(table,column='request_id')=>f.store.db.prepare(`SELECT count(*) n FROM ${table} WHERE ${column}=?`).get(id).n;
  // Everything that a keyed command changes.
  f.commands=()=>JSON.stringify([f.store.protocolRevision(id),f.store.protocolFacts(id),f.count('reports'),f.count('immutable_result_bindings','job'),
    f.store.db.prepare('SELECT * FROM claim_command_receipts WHERE job=? ORDER BY command_key').all(id),f.store.db.prepare('SELECT * FROM claims WHERE request_id=?').all(id)]);
  f.noteState=note=>f.store.ownerNoteReceipts(id).find(row=>row.id===note.id).receipt.state;
  f.submit();
  return f;
}
const turnedBack=(reply,...notes)=>{
  assert.equal(reply.deferred,true); assert.equal(reply.terminal,false); assert.equal(reply.receipt_id,undefined);
  assert.deepEqual(reply.owner_notes.map(note=>note.text),notes);
};

test('a note before the finish: turned back with the note, and the same command counts after the note was read',t=>{
  const f=fixture(t), claim=f.claim('first');
  const note=f.store.note(id,'Use the other fixture.'), command=f.command('finish',claim.epoch), before=f.commands();
  turnedBack(f.finish(claim,command),'Use the other fixture.');
  assert.equal(f.commands(),before,'no report, receipt, event, revision or claim change');
  assert.equal(f.noteState(note),'queued');
  assert.equal(f.read(),true);
  const receipt=f.finish(claim,command);
  assert.ok(receipt.receipt_id);
  assert.equal(receipt.revision,command.revision+1);
  assert.equal(f.noteState(note),'delivered');
  const after=f.commands();
  f.restart();
  assert.deepEqual(f.finish(claim,command),receipt,'the stored finish gives the same answer again');
  assert.equal(f.commands(),after);
});

test('a worker that never reads the note is held once, and the owner sees that the note was not read',t=>{
  const f=fixture(t), claim=f.claim('first'), note=f.store.note(id,'Never read.'), command=f.command('finish',claim.epoch);
  turnedBack(f.finish(claim,command),'Never read.');
  f.restart();
  assert.ok(f.finish(claim,command).receipt_id);
  assert.equal(f.noteState(note),'superseded');
  assert.ok(f.store.get(id).owner_notes.some(row=>/turned back once/.test(row.text)));
});

test('a note between a finish and its repeat',t=>{
  const f=fixture(t), claim=f.claim('first'), command=f.command('finish',claim.epoch);
  f.store.note(id,'First note.');
  turnedBack(f.finish(claim,command),'First note.');
  // A newer note is not covered by the first turn-back.
  f.store.note(id,'Second note.');
  turnedBack(f.finish(claim,command),'First note.','Second note.');
  const receipt=f.finish(claim,command);
  assert.ok(receipt.receipt_id);
  // After a stored finish the note is refused, so the repeat stays the same.
  assert.throws(()=>f.store.note(id,'Too late.'),/job_ended/);
  assert.deepEqual(f.finish(claim,command),receipt);
});

test('a note read before the finish, and a correction alone, turn nothing back',t=>{
  const f=fixture(t), claim=f.claim('first');
  f.store.note(id,'Read in time.');
  f.read();
  f.submit('note-finish-next');
  f.store.transaction(()=>f.store.announceRevisionInTransaction(id,'note-finish-next',null));
  assert.ok(f.finish(claim,f.command('finish',claim.epoch)).receipt_id);
});

test('a note and a correction together: only the note is given back',t=>{
  const f=fixture(t), claim=f.claim('first'), command=f.command('finish',claim.epoch);
  f.store.note(id,'Owner words.');
  f.submit('note-finish-next');
  f.store.transaction(()=>f.store.announceRevisionInTransaction(id,'note-finish-next',null));
  turnedBack(f.finish(claim,command),'Owner words.');
  assert.ok(f.finish(claim,command).receipt_id);
});

test('a job cancelled after the turn-back stays cancelled',t=>{
  const f=fixture(t), claim=f.claim('first'), command=f.command('finish',claim.epoch);
  f.store.note(id,'Before the cancel.');
  turnedBack(f.finish(claim,command),'Before the cancel.');
  cancelProtocolJob(f.store,id,'not needed',owner,{key:'cancel',revision:f.store.protocolRevision(id)});
  assert.throws(()=>f.finish(claim,command),/assignment_cancelled/);
  assert.equal(f.count('reports'),0);
  assert.equal(f.count('late_evidence'),1);
});

test('a lost worker: its late finish is turned back once, and the next claim carries the note',t=>{
  const f=fixture(t), first=f.claim('first');
  f.store.note(id,'Sent to the first worker.');
  f.now+=1001;
  assert.ok(f.store.sweepStaleLeases().held.includes(id));
  const late=f.command('late',first.epoch), before=f.commands();
  turnedBack(f.finish(first,late),'Sent to the first worker.');
  assert.equal(f.commands(),before,'the ended lease is not revived');
  assert.equal(f.read(),false,'past its deadline this worker has no get that records the reading');
  f.store.releaseWorkerClaim(id,first.claim_id,first.epoch,'stopped',{subject,worker:'dot'});
  const second=f.claim('second',first.epoch);
  assert.deepEqual(second.owner_notes.filter(note=>note.id.startsWith('note_owner_')).map(note=>note.text),['Sent to the first worker.']);
  // The claim carried the first note. A later one turns this finish back, also when nothing can record its reading.
  f.store.note(id,'Sent to the second worker.');
  const command=f.command('finish',second.epoch);
  turnedBack(f.finish(second,command),'Sent to the second worker.');
  assert.throws(()=>f.finish(first,late),/claim|authority|epoch/i);
  assert.ok(f.finish(second,command).receipt_id);
});

test('a finish past the deadline counts the second time',t=>{
  const f=fixture(t), claim=f.claim('first');
  f.store.note(id,'Late note.');
  f.now+=1001;
  f.store.sweepStaleLeases();
  const command=f.command('late',claim.epoch);
  turnedBack(f.finish(claim,command),'Late note.');
  assert.ok(f.finish(claim,command).receipt_id);
});
