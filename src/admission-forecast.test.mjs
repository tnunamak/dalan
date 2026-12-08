import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';

const assignment=({request_id})=>({schema_version:1,request_id,brief:'Read the fixture',inputs:[],
  expected_output:'fixture result',execution_scope:'read-only'});

  // A forecast measures the same persisted, live attempt as a scoped read, not merely the first note.
test('forecast counts the first proven start without guessing from claims or heartbeat',()=>{
  let clock=Date.parse('2026-10-22T00:00:00Z');
  const history=new Store(':memory:',{now:()=>clock,capacity:50});
  const held=(suffix,wait=1000)=>{
    const requestId='admission_start_'+suffix;
    const order=assignment({request_id:requestId});
    history.submit(order,{mode:'none'},'','fixture-owner',false,null,'normal',{task_kind:'review'},order);
    clock+=wait;
    const claim=history.claim(requestId,'fixture','local-principal',50);
    return [requestId,claim];
  };
  const read=(id,claim,error=null)=>history.recordToolActivity(id,'local-principal','dot','read_file',{
    workspace:true,claimId:claim.claim_id,error,
  });
  const finish=(id,claim)=>history.finish(id,claim.claim_id,'completed','done','done');
  const forecast=()=>history.admissionAnswer('dot','review','normal').latency;
  try {
    for(const wait of [1000,2000,3000,4000,5000]) {
      const [id,claim]=held('read'+wait);
      clock+=wait;
      read(id,claim);
      clock+=1;
      read(id,claim); // retries under one epoch never increase n.
      finish(id,claim);
      if(wait===4000) assert.deepEqual(forecast().started,{n:4,p50_ms:null,p90_ms:null,insufficient_history:true});
    }
    const [pulse,h]=held('heartbeat');
    clock+=400;
    history.heartbeatForHeldClaim(pulse,h.claim_id,'dot');
    read(pulse,h,'fixture read did not succeed');
    finish(pulse,h);
    const [block,b]=held('question');
    clock+=500;
    history.progress(block,b.claim_id,'QUESTION: Which input?', 'local-principal',false,'dot');
    finish(block,b);
    const [note,n]=held('coordination-note');
    clock+=600;
    history.progress(note,n.claim_id,'I have the assignment; coordinating handoff.', 'local-principal',false,'dot');
    finish(note,n);
    const [job,old]=held('reclaim');
    clock+=200;
    history.abandon(job);
    const stale={claim_id:old.claim_id,epoch:old.epoch,worker:'dot'};
    history.lifecycle(job,'work_started','system',null,stale); // same-clock late event, after abandon in journal order
    clock+=history.limits.leaseMs+1;
    const current=history.claim(job,'fixture','local-principal',50);
    assert.equal(current.epoch,2);
    read(job,old); // stale credentials cannot contribute a new start.
    finish(job,current); // finishing also cannot invent start evidence.
    const [cancelled]=held('cancelled');
    history.cancel(cancelled,'owner stopped');
    const beforePreview=history.db.prepare('SELECT total_changes() AS n').get().n;
    const started=forecast();
    assert.equal(history.db.prepare('SELECT total_changes() AS n').get().n,beforePreview);
    assert.deepEqual(started.claimed,{n:10,p50_ms:1000,p90_ms:1000,insufficient_history:false});
    assert.deepEqual(started.started,{n:5,p50_ms:4000,p90_ms:6000,insufficient_history:false});
    assert.deepEqual(started.censored,{expired_unclaimed:0,cancelled_unclaimed:0,
      claimed_not_started:1,finished_unobserved_start:4});
    assert.equal(started.window_days,7);
  } finally { history.db.close(); }
});
