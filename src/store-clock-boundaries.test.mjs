import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {EXPIRED_ARTIFACT_CONDITION,expiredArtifactParams} from './artifact-expiry.mjs';

// Exercise exact source at the writer boundaries without importing the service,
// starting a check, contacting a callback, or retiring/unlinking an artifact.
const source=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const workspace=source('./workspace.mjs'),server=source('./server.mjs'),storeSource=source('./store.mjs');
function between(text,before,after) {
  const start=text.indexOf(before),end=text.indexOf(after,start+before.length);
  assert.ok(start>=0&&end>start,'missing source boundary: '+before);
  return text.slice(start,end);
}
const fixed=Date.parse('2026-12-19T10:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
function clock(skew) {
  let logical=fixed;
  return {
    Date:class extends Date {
      constructor(...args){super(...(args.length?args:[fixed+skew]));}
      static now(){return fixed+skew;}
    },
    store:{nowMs:()=>logical,stamp:()=>iso(logical)}, advance:ms=>{logical+=ms;},
  };
}

for(const skew of [-120_000,120_000]) {
  test('subscription TTL uses Store time across wall skew '+skew,()=>{
    const c=clock(skew);
    const ttl=between(server,'const ttl=Math.min(Number.isFinite(p.ttlMs)','\n  const connection=');
    const expires=runInNewContext(ttl+'\nexpires',{...c,p:{ttlMs:60_000}});
    assert.equal(expires,iso(fixed+60_000));
  });

  test('retirement cutoff honors live holds and eligible rows across wall skew '+skew,()=>{
    const c=clock(skew),db=new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE artifacts(id TEXT,path TEXT,request_id TEXT,kind TEXT,sealed INTEGER,size INTEGER,claim_id TEXT,retention_until TEXT,created_at TEXT);
        CREATE TABLE decisions(request_id TEXT,at TEXT,decision TEXT,via TEXT);CREATE TABLE consumption_receipts(request_id TEXT);CREATE TABLE lifecycle_events(request_id TEXT,type TEXT,reason TEXT);
        CREATE TABLE workspace_upload_stage_owners(artifact_id TEXT,principal TEXT);
        CREATE TABLE claims(request_id TEXT,claim_id TEXT,subject TEXT,state TEXT);
        CREATE TABLE assignments(request_id TEXT,status TEXT,target_worker TEXT,consumer TEXT);
        CREATE TABLE w2_return_terminal(artifact_id TEXT,expires_ms INTEGER);
        CREATE TABLE job_input_bindings(input_id TEXT,hold_until_ms INTEGER);`);
      for(const id of ['free','input','return','active','future'])
        db.prepare("INSERT INTO artifacts VALUES(?,'inert',?,'upload',1,0,'fixture',?,NULL)").run(id,id,iso(fixed+(id==='future'?60_000:-60_000)));
      db.prepare("INSERT INTO w2_return_terminal VALUES('return',?)").run(fixed+60_000);
      db.prepare("INSERT INTO job_input_bindings VALUES('input',?)").run(fixed+60_000);
      db.exec("INSERT INTO assignments(request_id,status,target_worker) VALUES('active','claimed','dot');INSERT INTO claims VALUES('active','fixture','none','active')");
      const projection=between(workspace,'const expiredArtifact=db.prepare(', '    const indexed=');
      const get=between(workspace,'this.store.transaction(()=>{\n          const ', '\n          // A historical').replace('this.store.transaction(()=>{','');
      const onset=between(workspace,'  async sweepExpired(log) {','    const failed=').replace('  async sweepExpired(log) {','');
      const select=new Function('Date','id','EXPIRED_ARTIFACT_CONDITION','expiredArtifactParams',onset+projection+get+'\nreturn {row,artifactIds};');
      for(const id of ['free','input','return','active','future']){
        const {row,artifactIds}=select.call({store:{...c.store,db}},c.Date,id,EXPIRED_ARTIFACT_CONDITION,expiredArtifactParams);
        assert.equal(Boolean(row),id==='free',id);
        assert.ok(artifactIds.includes('free')&&!artifactIds.includes('future'),'index candidates must use the same Store time');
      }
    } finally {db.close();}
  });

  for(const queuedCheckRunId of [null,'fixture'])test('supervised window uses a stored Store-clock start, preserving host start '+skew+' '+queuedCheckRunId,()=>{
    const c=clock(skew),bound={request_id:'job',claim_id:'claim',state:'active'};
    let values;
    c.store.db={prepare:()=>({run:(...args)=>{values=args;return {changes:1};}})};
    const chunk=between(workspace,'      if(queuedCheckRunId) {\n        const started=', '      this.store.lifecycle(requestId,\'check_started\'');
    const writer=new Function('Date','queuedCheckRunId','checkRunId','requestId','claimId','checkId','diffSha','spec','CHECKER_QUEUE_LIMITS',chunk);
    writer.call({store:c.store},c.Date,queuedCheckRunId,'fixture','job','claim','check','digest',{timeout_ms:60_000},{waitMs:30_000});
    const started_at=values[queuedCheckRunId?1:6];
    assert.equal(started_at,iso(fixed+skew),'filesystem-side wall timestamp is deliberately untouched');
    const evidence=JSON.parse(values[queuedCheckRunId?2:7]);
    const run=between(storeSource,'  hasSupervisedCheck(claim) {','  hasWorkingLentClaim(claim) {');
    const reader=runInNewContext('({'+run+'}).hasSupervisedCheck');
    const fake={...c.store,db:{prepare:()=>({all:()=>[{started_at,stop_evidence:JSON.stringify(evidence)}]})},
      handoffAwaitingStart:()=>false,isProtocolJob:()=>false,stopUnprovedHold:()=>null};
    assert.equal(evidence.queue_wait_ms,60_000,'the setup and the check may each wait once');
    assert.equal(reader.call(fake,bound),true,'a check that waits for its place holds the job');
    delete evidence.queue_wait_ms; assert.equal(reader.call(fake,bound),false,'pending host admission without a stated wait never supervises');
    evidence.admitted_at=iso(fixed+100); evidence.host.reason='admitted';
    c.advance(119_999); assert.equal(reader.call(fake,bound),true,'admitted check inside its window: the limit and a minute to stop and save');
    c.advance(2); assert.equal(reader.call(fake,bound),false,'admitted check cannot supervise beyond original window');
  });
}

for(const skew of [-120_000,120_000]) {
  test('same-note completion uses Store evidence, not host finished_at '+skew,()=>{
    const c=clock(skew), since=fixed+30_000, admitted_at=iso(fixed);
    const db=new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE claims(request_id TEXT,claim_id TEXT,subject TEXT,worker TEXT,connection_id TEXT,last_substantive_progress_at TEXT,last_successful_work_at TEXT);
        CREATE TABLE check_jobs(id TEXT,status TEXT,request_id TEXT,claim_id TEXT,error TEXT,output_preview TEXT,finished_at TEXT,delegated_finish_facts TEXT,stop_evidence TEXT);
        CREATE TABLE check_runs(id,request_id,claim_id,check_id,exit_code,timed_out,output_artifact_id,output_sha256,duration_ms,created_at,diff_sha256,phase,evidence);`);
      db.prepare("INSERT INTO claims VALUES('work','claim','subject','worker',NULL,?,NULL)").run(iso(since));
      const legacy={admitted_at,host:{reason:'admitted'}};
      const hostFinish=iso(fixed+skew);
      db.prepare("INSERT INTO check_jobs VALUES('check','completed','work','claim',NULL,NULL,?,NULL,?)").run(hostFinish,JSON.stringify(legacy));
      const reader=runInNewContext('({'+between(storeSource,'  workSinceSubstantiveProgress(', '  recordSuccessfulClaimWork(')+'}).workSinceSubstantiveProgress');
      const check=()=>reader.call({db},'work','claim');
      assert.equal(check(),false,'legacy wall finish is not new work evidence');

      // Execute the real result writer with an inert claim and no physical check
      // or note-level work receipt; only the persisted completion can prove time.
      const writer=runInNewContext('({'+between(workspace,'  recordCheckResult(', '  // A check looks dependencies')+'}).recordCheckResult',{
        Date:c.Date, isNamedCheck:()=>true, redactOutput:x=>x, withCheckCoverage:x=>x,
        checkRunOutcome:()=>null, checkOutcome:()=>['check_failed','fixture'],
      });
      db.exec("UPDATE check_jobs SET status='running'");
      c.advance(60_000);
      writer.call({store:{...c.store,db,transaction:fn=>fn(),assertClaim(){},get:()=>({status:'claimed'}),assignmentMetadata:()=>({status:'claimed'}),recordSuccessfulClaimWork(){},lifecycle(){}}},
        {id:'check',request_id:'work',claim_id:'claim',check_id:'fixture',status:'failed',
          exit_code:1,timed_out:false,output_artifact_id:'inert',output_sha256:'digest',duration_ms:1,phase:'check',
          evidence:{},output_preview:'fixture',blocker:'fixture'},Buffer.from(''),null,undefined,{host_invoked:true});
      const saved=db.prepare('SELECT finished_at,stop_evidence FROM check_jobs').get();
      assert.equal(saved.finished_at,hostFinish,'host audit timestamp stays in its original clock domain');
      const observed=JSON.parse(saved.stop_evidence);
      assert.deepEqual(observed,{...legacy,progress_finished_ms:fixed+60_000});
      assert.equal(check(),true,'Store completion after the note is substantive work');
      db.prepare('UPDATE claims SET last_substantive_progress_at=?').run(iso(fixed+60_000));
      assert.equal(check(),false,'the same completion cannot be counted twice');
      db.prepare('UPDATE claims SET last_substantive_progress_at=?').run(iso(since));
      const put=(status,evidence)=>db.prepare('UPDATE check_jobs SET status=?,stop_evidence=?').run(status,JSON.stringify(evidence));
      put('interrupted',observed);
      assert.equal(check(),false,'interruption is not new completion evidence');
      put('busy',observed);
      assert.equal(check(),false,'busy is not work');
      put('failed',{...observed,host:{reason:'durable_host_admission_pending'}});
      assert.equal(check(),false,'pending admission is not work');
      put('completed',{...observed,progress_finished_ms:String(fixed+60_000)});
      assert.equal(check(),false,'invalid Store completion never falls back to host finish');
      put('completed',{...observed,progress_finished_ms:fixed-1});
      assert.equal(check(),false,'completion cannot precede admission');
      put('running',{...legacy,admitted_at:iso(fixed+60_000)});
      assert.equal(check(),true,'legacy Store-clock admission still proves new work');
    } finally {db.close();}
  });
}

test('host-stop reconciliation retains proven Store completion but never on a not-started seal',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE check_jobs(id TEXT,status TEXT,request_id TEXT,stop_verified INTEGER,stop_evidence TEXT)');
    const timings={admitted_at:iso(fixed),progress_finished_ms:fixed+100};
    const old={...timings,host:{verified:false,receipt_protocol:1},check:{verified:false}};
    const fix=between(workspace,'  reconcileHostStops(', '  // Scratch directories');
    for(const notStarted of [false,true]) {
      const id=notStarted?'not-started':'ran';
      db.prepare("INSERT INTO check_jobs VALUES(?,'completed',?,0,?)").run(id,id,JSON.stringify(old));
      const run=runInNewContext('({'+fix+'}).reconcileHostStops',{
        path:{join:()=>'/inert'},root:'/inert',
        readVerifiedHostStop:()=>notStarted?null:{invocationId:'fixture'},
        reverifyHostStop:()=>null,sealHostNotStarted:()=>({notStarted:true}),
      });
      run.call({store:{db,transaction:fn=>fn()}},id);
      const row=db.prepare('SELECT stop_verified,stop_evidence FROM check_jobs WHERE id=?').get(id);
      assert.equal(row.stop_verified,1);
      const proof=JSON.parse(row.stop_evidence);
      assert.equal(proof.host.verified,true);
      assert.equal(proof.check,undefined,'partial stop proof is replaced');
      for(const [key,value] of Object.entries(timings)) assert.equal(proof[key],notStarted?undefined:value);
    }
  } finally {db.close();}
});
