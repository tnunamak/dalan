import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Store,loadRedeliveryLimits} from './store.mjs';
import {projectWorkerClaim,runCapFields} from './worker-claim-projection.mjs';

const worker='dot', subject='local-principal', cap=600_000, silence=540_000;
const start=Date.parse('2026-12-12T22:00:00Z');
function fixture(t,{capMs=cap,persist=false}={}) {
  let now=start,mono=5000,store;
  const root=persist?fs.mkdtempSync(path.join(os.tmpdir(),'worker-cap-')):null;
  const file=root?path.join(root,'bridge.db'):':memory:';
  const open=()=>{
    store=new Store(file,{w1QualifiedReservationWidth:8,now:()=>now,elapsedNow:()=>mono,bootId:'fixture-boot'}); // a qualified route: native batch slots
    store.limits.workerRunCapMs=capMs===null?{}:{[worker]:capMs};
    store.limits.workerClaimSilenceMs={[worker]:silence};
    store.limits.maxClaimExpiriesPerJob=1;
    return store;
  };
  open();
  t.after(()=>{store.db.close();if(root)fs.rmSync(root,{recursive:true,force:true});});
  const submit=id=>store.submit({schema_version:1,request_id:id,brief:'A timing fixture.',inputs:[],expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const claim=(id,acq,runCap=null,mode=null,handoffMs=null,owner=subject)=>store.claim(id,'runner',owner,8,null,worker,acq,3_600_000,null,null,mode,null,handoffMs,runCap);
  const row=id=>store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
  return {get store(){return store;},submit,claim,row,tick(ms){now+=ms;mono+=ms;},wall(ms){now+=ms;},reopen(){store.db.close();return open();}};
}

test('limits accept a per-worker cap and reject an invalid value',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'worker-cap-config-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'limits.json');
  const write=value=>fs.writeFileSync(file,JSON.stringify({worker_run_cap_ms:value}),{mode:0o600});
  write({[worker]:cap}); assert.equal(loadRedeliveryLimits(file).workerRunCapMs[worker],cap);
  for(const value of [null,[],{[worker]:0},{'INVALID WORKER':cap}]) {
    write(value);assert.throws(()=>loadRedeliveryLimits(file),/invalid worker_run_cap_ms/);
  }
});

test('a run has one deadline across claims; it releases unfinished work and does not touch a result',t=>{
  const f=fixture(t);
  f.submit('done_job'); f.submit('open_job');
  const done=f.claim('done_job','run-a');
  f.store.finish('done_job',done.claim_id,'completed','Finished','Result',subject,null,worker);
  f.tick(300_000);
  const open=f.claim('open_job','run-a');
  assert.equal(f.store.leaseExpiresAt(f.row('open_job')),new Date(start+cap).toISOString());
  f.tick(299_999);
  f.store.progress('open_job',open.claim_id,'Last useful progress',subject,false,worker);
  assert.equal(f.store.get('open_job').claim.lease_expires_at,new Date(start+cap).toISOString());
  assert.deepEqual(f.store.sweepStaleLeases(),[]);
  f.tick(1);
  assert.throws(()=>f.store.assertClaim('open_job',open.claim_id,subject,worker),/lease_expired/);
  assert.deepEqual(f.store.sweepStaleLeases(),['open_job']);
  assert.equal(f.row('open_job').abandon_reason,'run_cap_ended');
  assert.equal(f.store.get('done_job').status,'finished');
  assert.equal(f.store.get('open_job').status,'queued');
  assert.throws(()=>f.claim('open_job','run-a'),/run_cap_ended/);
  const next=f.claim('open_job','run-b');
  assert.equal(next.epoch,open.epoch+1);
  assert.ok(f.store.db.prepare('SELECT 1 FROM progress WHERE request_id=? AND note=?').get('open_job','Last useful progress'));
});

test('native batch slots inherit the outer acquisition deadline, even with slow preflight',async t=>{
  const f=fixture(t);
  f.submit('batch_left'); f.submit('batch_right');
  const args={next:2,available:2,worker,subject,connectionId:null,claimant:'runner',acquisitionId:'run-batch',leaseMs:3_600_000};
  const batch=await f.store.claimBatch(args,(id,acq,mode,runCap)=>{
    f.tick(100_000);
    return f.claim(id,acq,runCap,mode);
  });
  assert.equal(batch.claims.length,2);
  assert(batch.acquisition_receipt.slots.every(slot=>slot.run_cap_deadline_at===new Date(start+cap).toISOString()));
  for(const id of ['batch_left','batch_right'])
    assert.equal(f.store.leaseExpiresAt(f.row(id)),new Date(start+cap).toISOString());
  f.tick(400_000);
  assert.deepEqual(f.store.sweepStaleLeases().sort(),['batch_left','batch_right']);
  assert.equal((await f.store.claimBatch(args,()=>assert.fail('settled acquisition granted again'))).claims.length,0);
});

test('finish handoff cannot start a new run window; restart grace does not extend it',t=>{
  const f=fixture(t,{persist:true}); f.submit('parent_job');f.submit('handoff_job');
  const parent=f.claim('parent_job','run-parent'); f.tick(500_000);
  f.store.progress('parent_job',parent.claim_id,'Still here',subject,false,worker); f.tick(90_000);
  f.store.finish('parent_job',parent.claim_id,'completed','Finished','Result',subject,null,worker);
  const next=f.claim('handoff_job','handoff-'+parent.claim_id,f.store.workerRunCap(f.row('parent_job')),null,90_000);
  assert.equal(f.store.leaseExpiresAt(f.row('handoff_job')),new Date(start+cap).toISOString());
  f.tick(9999);f.store.settlement.drain();f.reopen();f.wall(-120_000);f.tick(1);
  assert.throws(()=>f.store.assertClaim('handoff_job',next.claim_id,subject,worker),/lease_expired/);
  // A wall clock stepped away from the elapsed relation is not trusted, so nothing is released from it; once it is corrected
  // the same elapsed run cap releases the claim, and the restart grace did not extend it.
  assert.equal(f.store.settlement.readClock().status,'unverified');
  assert.deepEqual(f.store.sweepStaleLeases(20,{handoffsOnly:true,worker}),[]);
  f.wall(120_000);
  assert.equal(f.store.settlement.readClock().status,'verified');
  assert.deepEqual(f.store.sweepStaleLeases(20,{handoffsOnly:true,worker}),['handoff_job']);
  assert.equal(f.row('handoff_job').abandon_reason,'run_cap_ended');
});

test('poll handoff inherits the earliest live run deadline for this worker and subject',t=>{
  const f=fixture(t);
  for(const id of ['other_subject','first_run','second_run','poll_job'])f.submit(id);
  f.claim('other_subject','unrelated-run',null,null,null,'other-subject');
  f.tick(30_000);
  f.claim('first_run','first-run');
  f.tick(30_000);
  f.claim('second_run','second-run');
  f.tick(120_000);
  const inherited=f.store.pollHandoffRunCap(worker,subject);
  f.claim('poll_job','handoff-poll-run',inherited,null,90_000);
  assert.deepEqual(f.store.workerRunCap(f.row('poll_job')),f.store.workerRunCap(f.row('first_run')));
  assert.equal(f.row('poll_job').run_cap_deadline_at,new Date(start+30_000+cap).toISOString());
});

test('poll handoff starts a fresh capped run when this worker has no live capped claim',t=>{
  const f=fixture(t);
  for(const id of ['ended_run','uncapped_run','poll_job'])f.submit(id);
  f.claim('ended_run','ended-run');
  f.tick(cap);
  f.store.limits.workerRunCapMs={};
  f.claim('uncapped_run','uncapped-run');
  f.store.limits.workerRunCapMs={[worker]:cap};
  const inherited=f.store.pollHandoffRunCap(worker,subject);
  assert.equal(inherited,null);
  f.claim('poll_job','handoff-poll-fresh',inherited,null,90_000);
  assert.equal(f.row('poll_job').run_cap_deadline_at,new Date(start+2*cap).toISOString());
});

test('uncapped ordinary silence still uses the pre-existing limit',t=>{
  const f=fixture(t,{capMs:null});f.store.limits.maxClaimExpiriesPerJob=null;
  f.submit('quiet_job');f.claim('quiet_job','ordinary-run');
  f.tick(silence-1);assert.deepEqual(f.store.sweepStaleLeases(),[]);
  f.tick(1);assert.deepEqual(f.store.sweepStaleLeases(),['quiet_job']);
  assert.match(f.row('quiet_job').abandon_reason,/^silent:/);
});

test('the worker read preserves the stored deadline but not internal claim metadata',t=>{
  const f=fixture(t);
  f.submit('worker_projection');
  f.claim('worker_projection','worker-cap-projection');
  const raw=f.row('worker_projection');
  const expected=new Date(start+cap).toISOString();
  assert.equal(raw.run_cap_deadline_at,expected);
  const visible=projectWorkerClaim({...raw,...f.store.get('worker_projection').claim});
  assert.equal(visible.run_cap_deadline_at,expected);
  assert.equal(visible.lease_expires_at,expected);
  for(const key of ['claim_id','acquisition_id','run_cap_boot_id','run_cap_monotonic_ms'])
    assert.equal(Object.hasOwn(visible,key),false);
  assert.deepEqual(runCapFields(visible),{run_cap_deadline_at:expected});

  f.store.limits.workerRunCapMs={};
  f.submit('worker_projection_uncapped');
  f.claim('worker_projection_uncapped','uncapped-projection');
  const uncapped=projectWorkerClaim(f.store.get('worker_projection_uncapped').claim);
  assert.equal(Object.hasOwn(uncapped,'run_cap_deadline_at'),false);
  assert.deepEqual(runCapFields(uncapped),{});
});
