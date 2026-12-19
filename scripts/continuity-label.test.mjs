// V2-81/V2-82/V2-92 (v2 section 14, carried by v3:378): the requester can tell whether resumed work started from a saved
// checkpoint or from scratch. The label is derived from recorded facts; native_resume is never emitted (no host proves it).
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import * as recovery from '../src/work-recovery.mjs';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';

const assignment=id=>({schema_version:1,request_id:id,brief:'Fixture work.',inputs:[],expected_output:'One result',execution_scope:'read-only'});
const note=(key,summary)=>'CHECKPOINT v1: '+JSON.stringify({key,summary,artifact_ids:[]});
const owner='fixture owner', handle='sg_'+'c'.repeat(43);
function fixture(t) {
  let now=Date.parse('2026-12-15T09:00:00Z');
  const store=new Store(':memory:',{now:()=>now,resumeIdleMs:0});
  t.after(()=>store.db.close());
  store.db.prepare('INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,?,?,?,?,?,?)')
    .run('fixture relation','requester','dot','outbound_only','checkpoint_replay','none',store.stamp());
  const submit=(id,follows=null)=>{
    const a=assignment(id);
    return store.submit(a,{mode:'none'},null,owner,false,null,'normal',null,a,null,'dot',null,'none',
      null,null,null,null,null,null,null,'fixture relation',null,follows,undefined,{id:handle});
  };
  const lapse=id=>{ now=Date.parse(store.get(id).claim.lease_expires_at)+1; store.sweepStaleLeases(); };
  const worker=(id,grant)=>store.workerRecovery(id,grant.claim_id,'local-principal','dot');
  return {store,submit,lapse,worker};
}

test('first run with no checkpoint is fresh on the worker and requester views',t=>{
  const f=fixture(t);
  f.submit('fixture_fresh');
  const grant=f.store.claim('fixture_fresh','run a');
  assert.equal(f.worker('fixture_fresh',grant).continuity,'fresh');
  assert.equal(recovery.workContinuity(f.store,'fixture_fresh'),'fresh');
});

test('a new epoch that was handed a saved checkpoint is checkpoint_replay, also after it finishes',t=>{
  const f=fixture(t),id='fixture_replay';
  f.submit(id);
  const first=f.store.claim(id,'run a');
  f.store.progress(id,first.claim_id,note('step-1','Read the inputs.'));
  f.lapse(id);
  const second=f.store.claim(id,'run b');
  assert.ok(second.epoch>first.epoch);
  assert.equal(recovery.workContinuity(f.store,id),'fresh','an older checkpoint alone is not proof of a new projection');
  const view=f.worker(id,second);
  assert.equal(view.checkpoint.epoch,first.epoch);
  assert.equal(view.continuity,'checkpoint_replay');
  assert.equal(recovery.workContinuity(f.store,id),'checkpoint_replay');
  f.store.finish(id,second.claim_id,'completed','Done.','Result.');
  assert.equal(recovery.workContinuity(f.store,id),'checkpoint_replay');
});

test('a new epoch with no checkpoint is fresh; a checkpoint saved in the current epoch is not a replay',t=>{
  const f=fixture(t),id='fixture_cold';
  f.submit(id);
  const first=f.store.claim(id,'run a');
  f.lapse(id);
  const second=f.store.claim(id,'run b');
  assert.ok(second.epoch>first.epoch);
  assert.equal(f.worker(id,second).continuity,'fresh');
  f.store.progress(id,second.claim_id,note('step-1','Own progress.'));
  assert.equal(f.worker(id,second).checkpoint.epoch,second.epoch);
  assert.equal(f.worker(id,second).continuity,'fresh','work did not start from that checkpoint');
  assert.equal(recovery.workContinuity(f.store,id),'fresh');
});

test('saving a new checkpoint does not claim an earlier one was projected',t=>{
  const f=fixture(t),id='fixture_unprojected_431';
  f.submit(id);
  const first=f.store.claim(id,'run a');
  f.store.progress(id,first.claim_id,note('before','Saved old fixture work.'));
  f.lapse(id);
  const current=f.store.claim(id,'run b');
  f.store.progress(id,current.claim_id,note('current','Saved new fixture work.'));
  const view=f.worker(id,current);
  assert.equal(view.checkpoint.epoch,current.epoch);
  assert.equal(view.continuity,'fresh');
  assert.equal(recovery.workContinuity(f.store,id),'fresh');
});

test('P7 falsifier: native_resume is never emitted, and a cold replay labeled native_resume is refused',t=>{
  assert.throws(()=>recovery.emitContinuity('native_resume'),/native_resume_unproven/);
  assert.throws(()=>recovery.emitContinuity('resumed'),/invalid_continuity/);
  for(const label of ['checkpoint_replay','fresh'])assert.equal(recovery.emitContinuity(label),label);
  // Every derivation, whatever the facts, lands in the two honest labels.
  for(const checkpointEpoch of [null,0,1,2])for(const epoch of [null,1,2,3])
    assert.ok(['checkpoint_replay','fresh'].includes(recovery.continuityLabel({checkpointEpoch,epoch})));
  // No input can ask for it: a host-proof claim is ignored, not honored.
  assert.equal(recovery.continuityLabel({checkpointEpoch:null,epoch:2,nativeResume:true,proof:'host'}),'fresh');
  const f=fixture(t),id='fixture_cold_p7';
  f.submit(id);
  f.store.claim(id,'run a');f.lapse(id);
  const second=f.store.claim(id,'run b');
  assert.notEqual(f.worker(id,second).continuity,'native_resume');
  assert.notEqual(recovery.workContinuity(f.store,id),'native_resume');
});

test('a follow-up is a new request: fresh unless its own recovery delivered a checkpoint',t=>{
  const f=fixture(t),prior='fixture_prior',next='fixture_next';
  f.submit(prior);
  const a=f.store.claim(prior,'run a');
  f.store.progress(prior,a.claim_id,note('p1','Prior progress.'));
  f.lapse(prior);
  const b=f.store.claim(prior,'run b');
  assert.equal(recovery.workContinuity(f.store,prior),'fresh');
  assert.equal(f.worker(prior,b).continuity,'checkpoint_replay');
  assert.equal(recovery.workContinuity(f.store,prior),'checkpoint_replay');
  f.store.finish(prior,b.claim_id,'completed','Prior done.','Prior result.');
  f.submit(next,{prior_id:prior,prior_token:owner});
  assert.equal(recovery.workContinuity(f.store,next),'fresh','the predecessor result is not a checkpoint');
  const n1=f.store.claim(next,'follow run a');
  assert.match(f.worker(next,n1).predecessor.kind,/^prior_result_/,'a predecessor is present but is not a checkpoint');
  assert.equal(f.worker(next,n1).continuity,'fresh');
  f.store.progress(next,n1.claim_id,note('n1','Follow-up progress.'));
  f.lapse(next);
  const n2=f.store.claim(next,'follow run b');
  assert.equal(f.worker(next,n2).continuity,'checkpoint_replay');
  assert.equal(recovery.workContinuity(f.store,next),'checkpoint_replay');
});

test('dalan_work_follow reports fresh at submit; dalan_work_recover passes the bridge label through',async t=>{
  const f=fixture(t);
  const sent=[];
  const route=createRequesterWorkRoute({credential:()=>owner,call:async(path,o)=>{
    if(path==='/status')return {owner_features:{continuing_subagents:1}};
    if(path.startsWith('/subagent?'))return f.store.subagentHistory(handle,o.token,0);
    if(path==='/submit'){
      sent.push(o.payload);
      const p=o.payload,scope={id:p.subagent_id};
      const grant=f.store.checkSubagentSubmission(p.assignment.request_id,p.owner_token,scope,p.follows?[p.follows.prior_id]:[]);
      return f.store.submit(p.assignment,{mode:'none'},null,p.owner_token,false,null,'normal',null,p.assignment,null,
        grant.binding.target_worker,null,'none',null,null,p.command_key,null,null,null,null,null,undefined,p.follows,undefined,scope);
    }
    assert.match(path,/^\/get\?id=fixture_recover_read/);
    return {request_id:'fixture_recover_read',subagent_id:handle,status:'claimed',continuity:'checkpoint_replay'};
  }});
  const call=(name,args)=>handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},{requesterWork:route});
  f.submit('fixture_follow_prior');
  const claim=f.store.claim('fixture_follow_prior','run');
  f.store.finish('fixture_follow_prior',claim.claim_id,'completed','Done.','Result.');
  const followed=(await call('dalan_work_follow',{subagent_id:handle,prior_request_id:'fixture_follow_prior',assignment:assignment('fixture_follow_next')})).result;
  assert.equal(followed.isError,undefined,JSON.stringify(followed));
  assert.equal(followed.structuredContent.continuity,'fresh');
  const recovered=(await call('dalan_work_recover',{subagent_id:handle,request_id:'fixture_recover_read'})).result;
  assert.equal(recovered.structuredContent.continuity,'checkpoint_replay');
});
