// Node24, real Store: progress, revision and receipt share one transaction.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../src/store.mjs';
import {migrateClaimCommands,createClaimCommands} from '../src/claim-command-ledger.mjs';
const dir=mkdtempSync(join(tmpdir(),'claim-native-'));
const file=join(dir,'store.sqlite'),base=Date.UTC(2026,0,1);
let now=base,store;
try {
  const open=()=>new Store(file,{now:()=>now});
  store=open();
  const payload={schema_version:1,request_id:'native-command',brief:'Offline regression',
    inputs:[],execution_scope:'read-only',expected_output:'fixture'};
  store.submit(payload,{mode:'none'},null,'offline-owner',false,null,'normal',null,payload,null,'dot','worker');
  const grant=store.claim(payload.request_id,'fixture','native-subject',10,null,'dot','native-acquisition',100);
  const schema=store.db.prepare('PRAGMA user_version').get().user_version;
  store.transaction(()=>migrateClaimCommands(store.db));
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,schema);
  const native=()=>store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(payload.request_id);
  const create=()=>createClaimCommands({db:store.db,clock:()=>now,maxLeaseMs:100,
    authorize:c=>{
      const row=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(c.job);
      if(!row)return null;
      return {job:row.request_id,subject:row.subject,worker:row.worker,claim:row.claim_id,
        epoch:row.epoch,active:row.state==='active'&&store.get(c.job).status==='claimed',
        leaseUntil:Date.parse(store.leaseExpiresAt(row))};
    }});
  let api=create();
  // Local component revision begins after a REAL native claim. No first-claim CAS claim.
  store.transaction(()=>api.initialize(payload.request_id,2));
  const c={job:payload.request_id,subject:native().subject,worker:native().worker,
    claim:grant.claim_id,epoch:grant.epoch,operation:'renew',key:'renew-once',expectedRevision:2,args:{leaseMs:100}};
  let calls=0;
  const renew=({command,leaseUntil})=>{
    // Existing in-transaction native touch uses this claim's fixed 100ms lease.
    // Variable lease changes need a distinct native hook, not SQL fabrication here.
    store.assertClaim(command.job,command.claim,command.subject,command.worker);
    assert.equal(native().lease_ms,command.args.leaseMs);
    store.touchClaim(command.job,command.claim,command.subject,command.worker);
    assert.equal(Date.parse(store.leaseExpiresAt(native())),leaseUntil);
    calls++;return {claim:command.claim,leaseUntil};
  };
  const snapshot=()=>JSON.stringify({
    claim:native(),receipts:store.db.prepare('SELECT * FROM claim_command_receipts ORDER BY job,command_key').all(),
    revisions:store.db.prepare('SELECT * FROM claim_command_revisions ORDER BY job').all(),
    progress:store.db.prepare('SELECT * FROM progress ORDER BY id').all(),
    events:store.db.prepare('SELECT * FROM lifecycle_events ORDER BY rowid').all(),
    reports:store.db.prepare('SELECT * FROM reports ORDER BY request_id').all()
  });
  assert.equal(Date.parse(store.leaseExpiresAt(native())),base+100);
  now=base+20;
  const first=store.transaction(()=>api.execute(c,renew));
  assert.equal(first.leaseUntil,base+120);assert.equal(first.revision,3);
  now=base+50;const beforeReplay=snapshot();
  assert.deepEqual(store.transaction(()=>api.execute({...c},renew)),first);
  assert.equal(snapshot(),beforeReplay);assert.equal(calls,1);
  for(const wrong of [{...c,worker:'other-worker'},{...c,epoch:c.epoch+1},
      {...c,subject:'other-subject'},{...c,claim:'other-claim'}]) {
    const before=snapshot();
    assert.throws(()=>store.transaction(()=>api.execute(wrong,renew)),/stale_authority/);
    assert.equal(snapshot(),before);
  }
  assert.throws(()=>store.transaction(()=>api.execute({...c,args:{leaseMs:99}},renew)),/command_conflict/);
  assert.throws(()=>store.transaction(()=>api.execute({...c,key:'stale-revision'},renew)),/revision_conflict/);
  let before=snapshot();
  assert.throws(()=>store.transaction(()=>{
    api.execute({...c,key:'rolled-back',expectedRevision:3},renew);throw Error('rollback-native');
  }),/rollback-native/);
  assert.equal(snapshot(),before);
  assert.equal(Date.parse(store.leaseExpiresAt(native())),base+120);
  store.db.close();store=open();api=create();
  assert.deepEqual(store.transaction(()=>api.execute(c,renew)),first);
  assert.equal(api.revision(c.job),3);
  now=base+120;before=snapshot();
  assert.throws(()=>store.transaction(()=>api.execute(c,renew)),/lease_expired/);
  assert.equal(snapshot(),before);
  // New independent job, so time stays monotone and no expired grant is revived.
  const other={...payload,request_id:'native-progress'};
  store.submit(other,{mode:'none'},null,'offline-owner',false,null,'normal',null,other,null,'dot','worker');
  const next=store.claim(other.request_id,'fixture','native-subject',10,null,'dot','progress-acquisition',100);
  store.transaction(()=>api.initialize(other.request_id,2));
  const progress={job:other.request_id,subject:'native-subject',worker:'dot',
    claim:next.claim_id,epoch:next.epoch,operation:'progress',key:'progress-once',expectedRevision:2,args:{note:'fixture progress'}};
  const beforeEvents=store.db.prepare('SELECT * FROM lifecycle_events ORDER BY rowid').all();
  assert.equal(typeof store.progressInTransaction,'function','native progress must support a caller-owned transaction');
  const mutateProgress=({command})=>store.progressInTransaction(command.job,command.claim,command.args.note,command.subject,false,command.worker);
  assert.throws(()=>mutateProgress({command:progress}),/caller-owned transaction/);
  const progressed=store.transaction(()=>api.execute(progress,mutateProgress));
  assert.equal(progressed.revision,3);
  assert.equal(api.revision(other.request_id),3);
  assert.equal(store.db.prepare('SELECT count(*) n FROM claim_command_receipts WHERE job=?').get(other.request_id).n,1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM progress WHERE request_id=?').get(other.request_id).n,1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM lifecycle_events').get().n,beforeEvents.length+1);
  const committed=snapshot();
  assert.deepEqual(store.transaction(()=>api.execute(progress,mutateProgress)),progressed);
  assert.equal(snapshot(),committed,'exact receipt retry cannot append progress or lifecycle facts');
  assert.throws(()=>store.transaction(()=>api.execute({...progress,key:'rollback-progress',expectedRevision:3},context=>{
    mutateProgress(context);throw Error('rollback-progress');
  })),/rollback-progress/);
  assert.equal(snapshot(),committed,'native mutation, event, revision and receipt roll back together');
  {
    const build=(id)=>{
      const p={...payload,request_id:id,execution_scope:'implementation'};
      store.submit(p,{mode:'none'},null,'offline-owner',false,null,'normal',null,p,null,'dot','host');
      return store.claim(id,'fixture','native-subject',20,null,'dot','patch-'+id,1000);
    };
    const finishBuild=(id,grant,outcome='completed',summary='Work summary')=>
      store.finish(id,grant.claim_id,outcome,summary,'Work detail','native-subject',null,'dot');
    const report=id=>store.db.prepare('SELECT outcome,summary FROM reports WHERE request_id=?').get(id);
    const a=build('patch-all-rejected');
    const attempt=(id,c,kind,reason='')=>store.recordPatchAttempt(id,c.claim_id,kind,reason,'native-subject','dot');
    attempt('patch-all-rejected',a,'rejected','old rejection');
    attempt('patch-all-rejected',a,'rejected','last rejection');
    assert.throws(()=>attempt('patch-all-rejected',{claim_id:'stale'},'applied'));
    store.db.close();store=open();
    assert.equal(store.patchAttemptSummary('patch-all-rejected',a.claim_id).rejected,2);
    const failed=finishBuild('patch-all-rejected',a);
    assert.equal(report('patch-all-rejected').outcome,'failed');
    assert.match(report('patch-all-rejected').summary,/every apply_patch was rejected; last: last rejection/);
    assert.equal(finishBuild('patch-all-rejected',a).receipt_id,failed.receipt_id);
    assert.throws(()=>finishBuild('patch-all-rejected',a,'completed','Different summary'),/contradictory/);
    const mixed=build('patch-mixed');
    attempt('patch-mixed',mixed,'rejected');attempt('patch-mixed',mixed,'applied');
    finishBuild('patch-mixed',mixed);
    assert.equal(report('patch-mixed').outcome,'completed');
    const none=build('patch-none');
    finishBuild('patch-none',none);
    assert.equal(report('patch-none').outcome,'completed');
    const cancelled=build('patch-cancelled');
    attempt('patch-cancelled',cancelled,'rejected');
    store.cancel('patch-cancelled','fixture');
    assert.throws(()=>finishBuild('patch-cancelled',cancelled),/assignment_cancelled/);
    assert.equal(report('patch-cancelled'),undefined);
  }
  {
    const batchPath=join(dir,'batch-overlap.sqlite');
    let batchStore=new Store(batchPath,{now:()=>now});
    try {
      const id='batch-overlap';
      const job={...payload,request_id:id};
      batchStore.submit(job,{mode:'none'},null,'offline-owner',false,null,'normal',null,job,null,'dot','worker');
      const args={next:1,available:1,worker:'dot',subject:'same-subject',
        connectionId:null,claimant:'same-run',acquisitionId:'same-batch',leaseMs:100};
      const gate=()=>Promise.withResolvers();
      const entered=[gate(),gate()],release=[gate(),gate()];
      const modes=[[],[]];
      const admit=c=>async (jobId,perJob,mode)=>{
        assert.equal(jobId,id);
        modes[c].push(mode);
        if(mode==='queued') {
          entered[c].resolve();
          await release[c].promise;
        }
        return batchStore.claim(jobId,args.claimant,args.subject,1,null,args.worker,perJob,args.leaseMs,null,args.connectionId,mode);
      };
      const held=()=>batchStore.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
      const original=batchStore.claimBatch(args,admit(0));
      await entered[0].promise;
      const overlap=batchStore.claimBatch(args,admit(1));
      await entered[1].promise;
      assert.equal(held(),undefined,'both callers selected the saved plan before admission');
      release[0].resolve();
      const first=await original;
      assert.equal(first.claims.length,1);
      const committed=held(), deadline=batchStore.leaseExpiresAt(committed);
      release[1].resolve();
      const recovered=await overlap;
      assert.equal(recovered.retry,true);
      assert.equal(recovered.claims.length,1,'overlapping replay must recover the committed grant');
      assert.deepEqual(modes,[['queued'],['queued','retry']]);
      assert.equal(recovered.claims[0].claim_id,first.claims[0].claim_id);
      assert.equal(recovered.claims[0].epoch,first.claims[0].epoch);
      assert.equal(batchStore.leaseExpiresAt(held()),deadline);
      assert.equal(batchStore.db.prepare('SELECT count(*) n FROM claims').get().n,1);
      const unexpected=()=>assert.fail('changed or ended authority must not enter grant');
      for(const wrong of [{...args,next:2},{...args,connectionId:'another-connection'}]) {
        await assert.rejects(batchStore.claimBatch(wrong,unexpected),/parameters changed/);
      }
      const zeroArgs={...args,available:0,acquisitionId:'zero-grant-batch'};
      const zero=await batchStore.claimBatch(zeroArgs,unexpected);
      assert.deepEqual(zero.sealed_outcomes,[]);
      assert.deepEqual(first.sealed_outcomes,[{slot:0,request_id:id,outcome:'granted',
        claim_id:committed.claim_id,epoch:committed.epoch,lease_expires_at:deadline}]);
      now=Date.parse(deadline);
      batchStore.db.close();batchStore=new Store(batchPath,{now:()=>now});
      const exhausted=await batchStore.claimBatch(args,unexpected);
      assert.equal(exhausted.retry,true);
      assert.deepEqual(exhausted.claims,[],'original receipt is not current authority');
      assert.deepEqual(exhausted.sealed_outcomes,first.sealed_outcomes);
      assert.equal(held().claim_id,committed.claim_id);
      const replayZero=await batchStore.claimBatch({...zeroArgs,available:1},unexpected);
      assert.deepEqual(replayZero,{claims:[],retry:true,sealed_outcomes:[]});
      const late={...payload,request_id:'batch-late-slot'};
      batchStore.submit(late,{mode:'none'},null,'offline-owner',false,null,'normal',null,late,null,'dot','worker');
      const lateArgs={...args,acquisitionId:'sealed-before-admission'}, seen=gate(), resume=gate();
      const waiting=batchStore.claimBatch(lateArgs,async(jobId,perJob,mode)=>{
        seen.resolve();await resume.promise;
        return batchStore.claim(jobId,args.claimant,args.subject,1,null,args.worker,perJob,args.leaseMs,null,args.connectionId,mode);
      });
      await seen.promise;
      const settled=await batchStore.claimBatch(lateArgs,()=>null);
      assert.deepEqual(settled.sealed_outcomes,[{slot:0,request_id:late.request_id,outcome:'not_granted'}]);
      resume.resolve();
      const lateReply=await waiting;
      assert.deepEqual(lateReply.claims,[]);
      assert.deepEqual(lateReply.sealed_outcomes,settled.sealed_outcomes);
      assert.equal(batchStore.db.prepare('SELECT * FROM claims WHERE request_id=?').get(late.request_id),undefined);
      console.log('overlapping same-batch replay recovered one original live grant');
    } finally {batchStore.db.close();}
  }
  console.log('native claim-command integration passed');
} finally {store?.db.close();rmSync(dir,{recursive:true,force:true});}
