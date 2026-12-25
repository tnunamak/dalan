import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {checkAlerts} from './alerts.mjs';

test('a deleted finished job waiting notices do not block a newer notice',()=>{
  const db=new Store(':memory:');
  try{
    const job=db.db.prepare("INSERT INTO assignments(request_id,status,payload,payload_hash,thread_id,environment_id,created_at,target_worker) VALUES(?,?,'{}','fixture','','','2026-01-01','fixture-worker')");
    job.run('deleted-job','finished');job.run('newer-job','finished');
    const insert=db.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state,body) VALUES(?,?,?,'2026-01-01',?,?)");
    // Enough waiting notices to fill both caps (due: 10, uncertainBatch: 25).
    for(let i=0;i<12;i++)insert.run('old-pending-'+i,'blocker','deleted-job','pending','resume: fixture');
    for(let i=0;i<30;i++)insert.run('old-uncertain-'+i,'blocker','deleted-job','uncertain','resume: fixture');
    insert.run('newer-pending','blocker','newer-job','pending','newer notice');
    insert.run('newer-uncertain','blocker','newer-job','uncertain','newer notice');
    db.db.prepare("INSERT INTO job_deletions(request_id,deleted_at,status_before) VALUES('deleted-job','2026-01-02','finished')").run();
    assert.deepEqual(db.due().map(n=>n.id),['newer-pending']);
    assert.deepEqual(db.uncertainBatch().map(n=>n.id),['newer-uncertain']);
  }finally{db.db.close();}
});

test('after one uncertain recovered message, a new occurrence alerts again',async()=>{
  process.env.DALAN_ALERTS_FILE='/nonexistent-dalan-fixture/alerts.env';
  let now=Date.parse('2026-10-27T12:00:00Z'),skipped=1,recovery='uncertain';
  const store=new Store(':memory:',{now:()=>now});
  try{
    store.status=()=>({counts:[],queue_classes:{pause_suspected:0,transport_failing:0},
      skipped_by_worker:{count:skipped,request_ids:skipped?['fixture-job']:[]},
      claimed_outer_count:0,max_claimed_outer_assignments:2,subscription:{expires_at:null,auth_failures:0},
      subscriptions_active:1,stale_claims:{count:0,max_idle_ms:0},claim_denied:{count:0,request_ids:[]},
      unclaimed_after_reannounce:{count:0,oldest_age_ms:0},worker_silence_ms:0,by_worker:{}});
    store.overEstimate=()=>[];store.denialNotes=()=>({matches:[]});store.ackDenialNotes=()=>{};
    const sent=[];
    const alertResult=async(title,message,key)=>{
      sent.push({title,message,key});
      if(title==='Dalan recovered'&&recovery==='uncertain')return {ok:false,disposition:'uncertain'};
      if(title==='Dalan recovered'&&recovery==='retry')return {ok:false,disposition:'rejected_before_accept'};
      return {ok:true,disposition:'host_accepted'};
    };
    const attention={alert:async(...a)=>(await alertResult(...a)).ok,alertResult};
    const tick=()=>checkAlerts(store,()=>{},attention);
    const attentionCount=()=>sent.filter(n=>n.title==='Dalan attention'&&n.message.startsWith('skipped_by_worker')).length;
    await tick();now+=31*60_000;await tick();
    assert.equal(attentionCount(),1);
    skipped=0;await tick(); // recovered message is uncertain: may have gone out
    const row=store.db.prepare("SELECT active,attention_sent_at FROM alert_episodes WHERE condition='skipped_by_worker'").get();
    assert.deepEqual([row.active,row.attention_sent_at],[0,null],'episode closes after an uncertain recovered message');
    skipped=1;await tick();now+=31*60_000;await tick();
    assert.equal(attentionCount(),2,'a new occurrence alerts again');
    // A recovered message that certainly did not go out keeps the episode open for a retry.
    recovery='retry';skipped=0;await tick();
    assert.equal(store.db.prepare("SELECT active FROM alert_episodes WHERE condition='skipped_by_worker'").get().active,1);
    recovery='ok';await tick();
    assert.equal(store.db.prepare("SELECT active FROM alert_episodes WHERE condition='skipped_by_worker'").get().active,0);
  }finally{store.db.close();}
});
