import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {projectWorkerStatus} from './worker-status-read.mjs';
import {requesterLocalContextMarker} from './requester-local-context.mjs';

const id='fixture_worker_response',subject='local-principal',worker='dot';
const sentinel='SYNTHETIC_PRIVATE_STATUS_FACET';
function fixture(t) {
  let time=Date.parse('2026-12-19T00:00:00.000Z');
  const store=new Store(':memory:',{now:()=>time});
  t.after(()=>store.db.close());
  store.submit({schema_version:1,request_id:id,brief:'Inert response fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const claim=store.claim(id,'fixture-holder',subject,8);
  const live=new Set(['pair-original','pair-other']);
  store.db.prepare('UPDATE claims SET connection_id=? WHERE request_id=?').run('pair-original',id);
  store.connectionIsLive=connection=>live.has(connection);
  store.destinationProfile=()=>({legacy:true});
  const authority={claimId:claim.claim_id,subject,worker,connectionId:'pair-original'};
  const row={...store.get(id),owner_notes:[{id:'note',text:sentinel,receipt:'OWNER_RECEIPT'}],
    lifecycle_events:[{reason:sentinel}],apply:{detail:sentinel},futureRecoveryFacet:{secret:sentinel}};
  store.db.prepare('INSERT INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)').run('fixture-note',id,store.stamp(),sentinel);
  let questionReads=0;
  store.questions=()=>{questionReads++;return [{text:sentinel,answer:sentinel,claim_id:claim.claim_id,subject}];};
  const delivered=()=>store.db.prepare('SELECT count(*) n FROM note_deliveries WHERE request_id=?').get(id).n;
  return {store,row,authority,live,delivered,questionReads:()=>questionReads,advance:()=>{time+=3_600_000;}};
}
test('before exact holder disclosure, replacement, mismatch, closed, expired and revoked views are status-only',t=>{
  const f=fixture(t);
  const read=(row,auth)=>{
    const output=projectWorkerStatus(f.store,row,auth,()=>assert.fail('status-only caller cannot read private facets'));
    assert.doesNotMatch(JSON.stringify(output),new RegExp(sentinel));
    assert.equal(output.report,null);
    assert.equal(output.checks_pending,undefined);
  };
  for(const auth of [{connectionId:'pair-other'},{subject:'other-subject'},{claimId:'older-grant'},{worker:'other-worker'}])
    read(f.row,{...f.authority,...auth});
  for(const row of [{status:'finished',report:{receipt_id:sentinel}},{status:'cancelled'},{cancellation_requested:true},{target_worker:'other-worker'}])
    read({...f.row,...row},f.authority);
  f.live.delete('pair-original');
  read(f.row,f.authority);
  f.live.add('pair-original');
  f.advance();
  read(f.row,f.authority);
  assert.equal(f.delivered(),0);
  assert.equal(f.questionReads(),0);
});
test('authorized holder retains notes and answers, but not claim or owner delivery receipts',t=>{
  const f=fixture(t);
  const reply=projectWorkerStatus(f.store,f.row,{...f.authority,claimId:undefined},grant=>{
    assert.equal(grant.claim_id,f.authority.claimId);
    return {...f.row,other:{origin_claim_id:'PRIVATE_CAPABILITY',safe:'existing metadata'}};
  });
  assert.equal(reply.owner_notes[0].text,sentinel);
  assert.equal(reply.questions[0].answer,sentinel);
  assert.equal(reply.questions[0].subject,undefined);
  assert.equal(reply.owner_notes[0].receipt,undefined);
  assert.equal(reply.other.origin_claim_id,undefined);
  assert.equal(reply.other.safe,'existing metadata');
  assert.equal(f.delivered(),1);
  assert.equal(f.questionReads(),1);
  const next='fixture-next-grant';
  f.store.db.prepare('UPDATE claims SET claim_id=?,epoch=2 WHERE request_id=?').run(next,id);
  const epochTwo=f.store.workerStatusRow(id);
  projectWorkerStatus(f.store,epochTwo,{...f.authority,claimId:undefined},()=>assert.fail('request id cannot recover rotated grant'));
  assert.equal(f.questionReads(),1);
  projectWorkerStatus(f.store,epochTwo,f.authority,()=>assert.fail('old claim ID is not current'));
  projectWorkerStatus(f.store,epochTwo,{...f.authority,claimId:next},()=>f.row);
  assert.equal(f.questionReads(),2);
});
test('queued status keeps assignment compatibility but withholds requester context and historical facets',t=>{
  const f=fixture(t);
  const queued={...f.row,status:'queued',assignment:{...f.row.assignment,brief:'public intent'+requesterLocalContextMarker+sentinel}};
  assert.equal(f.store.workerStatusRow(id).assignment,undefined);
  assert.equal(f.store.workerStatusRow(id).owner_notes,undefined);
  const output=projectWorkerStatus(f.store,queued,f.authority,()=>assert.fail('queued status is not a grant'));
  assert.equal(output.assignment.brief,'public intent');
  assert.doesNotMatch(JSON.stringify(output),new RegExp(sentinel));
});
