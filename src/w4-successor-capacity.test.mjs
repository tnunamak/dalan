import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from './store.mjs';

const owner='prior-fixture-owner', successorOwner='successor-fixture-owner';
const prior='req_fixture_prior', child='req_fixture_child', full='req_fixture_filler';
function fixture(t,capacity=3) {
  const base=mkdtempSync(join(tmpdir(),'dalan-successor-')), file=join(base,'bridge.db');
  let store=new Store(file,{settlement:{capacity}});
  t.after(()=>{store.db.close();rmSync(base,{recursive:true,force:true});});
  const submit=(id,token,{revises=null,follows=null,key=null,brief='Fixture'}={})=>store.submit({
    schema_version:1,request_id:id,brief,inputs:[],expected_output:'One result',execution_scope:'read-only',
  },{mode:'none'},null,token,false,null,'normal',null,undefined,null,undefined,null,'host',null,null,key,null,null,null,null,null,revises,follows);
  const predecessor=()=>({assignment:store.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(prior),
    command:store.db.prepare('SELECT * FROM owner_submit_commands WHERE request_id=?').get(prior),
    report:store.db.prepare('SELECT * FROM reports WHERE request_id=?').get(prior),
    envelope:store.db.prepare("SELECT * FROM settlement_envelopes WHERE request_id=? AND kind='job'").get(prior)});
  return {get store(){return store;},submit,predecessor,
    reopen(){store.settlement.drain();store.db.close();store=new Store(file,{settlement:{capacity}});}};
}
function refusal(fn) {
  let error;
  try {fn();} catch(e){error=e;}
  assert.equal(error?.code,'successor_settlement_capacity_full');
  assert.equal(error.successor_refusal.code,error.code);
  assert.equal(error.successor_refusal.allocated,false);
  return error.successor_refusal;
}
test('full withdrawing revision cannot borrow the predecessor reservation',t=>{
  const f=fixture(t), opts={key:'revise-cmd',revises:{prior_id:prior,prior_token:owner,withdraw_prior:true}};
  f.submit(prior,owner,{key:'prior-cmd'});
  const before=f.predecessor();
  const first=refusal(()=>f.submit(child,successorOwner,opts));
  assert.equal(first.original.request_id,prior);
  assert.equal(first.original.result_receipt_id,null);
  assert.equal(first.original.admission_receipt.request_id,prior);
  assert.deepEqual(f.predecessor(),before);
  assert.equal(f.store.hasAssignment(child),false);
  assert.equal(f.store.db.prepare('SELECT * FROM settlement_envelopes WHERE request_id=?').get(child),undefined);
  assert.equal(f.store.db.prepare('SELECT * FROM job_revisions WHERE request_id=?').get(child),undefined);
  f.reopen();
  assert.deepEqual(refusal(()=>f.submit(child,successorOwner,opts)),first);
  assert.notEqual(refusal(()=>f.submit(child,successorOwner,{...opts,brief:'Different intent'})).receipt_id,first.receipt_id);
  assert.throws(()=>f.submit(child,successorOwner,{...opts,revises:{...opts.revises,prior_token:'wrong'}}),/invalid owner capability/);
  assert.doesNotMatch(JSON.stringify(first),/prior-fixture-owner|successor-fixture-owner/);
});

test('following a retained result is refused separately, then may retry after genuine capacity',t=>{
  const f=fixture(t), opts={key:'follow-cmd',follows:{prior_id:prior,prior_token:owner}};
  f.submit(prior,owner,{key:'prior-cmd'});
  const claim=f.store.claim(prior,'fixture');
  const result=f.store.finish(prior,claim.claim_id,'completed','Fixture done','Fixture result');
  f.submit(full,'filler-fixture-owner');
  const before=f.predecessor(), first=refusal(()=>f.submit(child,successorOwner,opts));
  assert.equal(first.original.result_receipt_id,result.receipt_id);
  assert.deepEqual(f.predecessor(),before);
  assert.equal(f.store.hasAssignment(child),false);
  assert.equal(f.store.db.prepare('SELECT * FROM job_follows WHERE request_id=?').get(child),undefined);
  f.store.cancel(full,'fixture freed capacity');
  assert.equal(f.submit(child,successorOwner,opts).status,'queued');
  assert.equal(f.submit(child,successorOwner,opts).duplicate,true);
  assert.deepEqual(f.predecessor(),before);
  assert.equal(f.store.db.prepare('SELECT receipt FROM successor_capacity_refusals').all().length,1);
});

test('the requester keeps the receipt and does not relay unexpected fields',async t=>{
  const {requesterErrorFields}=await import('./requester-advice.mjs');
  const f=fixture(t);
  f.submit(prior,owner,{key:'prior-cmd'});
  const receipt=refusal(()=>f.submit(child,successorOwner,{revises:{prior_id:prior,prior_token:owner}}));
  const result=requesterErrorFields({kind:'http',http_status:409,request_certainty:'declined',code:receipt.code,
    successor_refusal:{...receipt,extra:'do not echo',original:{...receipt.original,token:owner}}},{mutationSent:true});
  assert.equal(result.code,receipt.code);
  assert.equal(result.request_certainty,'declined');
  assert.deepEqual(result.successor_refusal,receipt);
  assert.doesNotMatch(JSON.stringify(result),/do not echo|prior-fixture-owner/);
});

test('a losing refusal receipt is immutable and cannot make a successor after revocation',t=>{
  const f=fixture(t), opts={key:'revise-cmd',revises:{prior_id:prior,prior_token:owner,withdraw_prior:true,require_active_prior:true}};
  f.submit(prior,owner,{key:'prior-cmd'});
  refusal(()=>f.submit(child,successorOwner,opts));
  assert.throws(()=>f.store.db.exec("UPDATE successor_capacity_refusals SET receipt='{}'"),/immutable/);
  f.store.cancel(prior,'fixture prior authority withdrawn');
  assert.throws(()=>f.submit(child,successorOwner,opts),/revises_prior_not_active/);
  assert.equal(f.store.hasAssignment(child),false);
});

test('a separately reserved withdrawing revision still works when admission has room',t=>{
  const f=fixture(t,6);
  f.submit(prior,owner,{key:'prior-cmd'});
  const opts={key:'revise-cmd',revises:{prior_id:prior,prior_token:owner,withdraw_prior:true}};
  assert.equal(f.submit(child,successorOwner,opts).status,'queued');
  assert.equal(f.predecessor().assignment.status,'cancelled');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM successor_capacity_refusals').get().n,0);
  assert.equal(f.submit(child,successorOwner,opts).duplicate,true);
});
