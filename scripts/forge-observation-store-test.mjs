import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {migrateForgeObservations, readForgeObservations, recordForgeObservationInTransaction} from '../src/forge-observation-store.mjs';

const base={request_id:'f_job',repo:'acme/example',patch_sha256:'c'.repeat(64),
  head_sha:'b'.repeat(40),pr_url:'https://github.com/acme/example/pull/19'};
const clock=Date.parse('2030-05-02T13:30:00Z');
const proof={...base,job_status:'finished',published_at:new Date(clock-60_000).toISOString(),branch:'fixture/pr',generation:1};
const owner={kind:'owner',subject:'fixture-owner'};
function setup(t){
  const db=new DatabaseSync(':memory:');
  migrateForgeObservations(db);migrateForgeObservations(db);
  t.after(()=>db.close());
  function record({state='passed',time=0,binding=proof,observer=owner,payload={}}={}){
    const checks=['passed','failed'].includes(state)?[{name:'unit',kind:'check_run',conclusion:state==='passed'?'success':'failure',url:null,state}]:[];
    const reason=state==='unreadable'?'forge_ci_unreadable':state==='none'?'forge_ci_none':null;
    db.exec('BEGIN IMMEDIATE');
    try{
      const out=recordForgeObservationInTransaction(db,{...base,head_sha:binding.head_sha,contract_version:1,
        state,checks,reason,observed_at:new Date(clock+time).toISOString(),...payload},{binding,observer,now:clock+2000});
      db.exec('COMMIT');return out;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  return {db,record,read:(binding=proof)=>readForgeObservations(db,binding)};
}

test('owner context and known version required before a finished, exact observation can be written',t=>{
  const f=setup(t);
  assert.throws(()=>f.record({observer:{kind:'worker',subject:'fixture-worker'}}),{code:'forge_observation_unauthorized'});
  assert.throws(()=>f.record({payload:{repo:'acme/other'}}),{code:'forge_observation_binding_mismatch'});
  assert.throws(()=>f.record({payload:{contract_version:2}}),{code:'forge_observation_version_unsupported'});
  assert.throws(()=>f.record({binding:{...proof,job_status:'claimed'}}),{code:'forge_observation_job_not_finished'});
  assert.equal(f.db.prepare('SELECT count(*) n FROM forge_observations').get().n,0);
});
test('receipt replay preserves the receipt and late results cannot change the currently observed state',t=>{
  const f=setup(t);
  const first=f.record({state:'pending'});
  assert.deepEqual(f.record({state:'pending'}),{...first,duplicate:true});
  const stale=f.record({state:'failed',time:-1});
  assert.equal(stale.reason,'forge_observation_stale_observation');
  assert.deepEqual(f.record({state:'failed',time:-1}),{...stale,duplicate:true});
  assert.equal(f.read().current.state,'pending');
  f.record({state:'passed',time:1});
  f.record({state:'unreadable',time:2});
  assert.equal(f.read().last_attempt.state,'unreadable');
  assert.equal(f.read().current.state,'passed');
  f.record({state:'passed',time:3});
  assert.equal(f.read().current.observed_at,new Date(clock+3).toISOString());
  assert.throws(()=>f.record({state:'failed',time:4}),{code:'forge_observation_conflict'});
});
test('a replaced head or generation gets a new chain and unknown versions are ignored',t=>{
  const f=setup(t);
  f.record();
  const replacement={...proof,head_sha:'d'.repeat(40),generation:2};
  assert.equal(f.read(replacement).current,null);
  f.record({state:'pending',binding:replacement});
  assert.equal(f.read(replacement).current.state,'pending');
  assert.equal(f.read().current.state,'passed');
  const sameHead={...proof,generation:3};
  assert.equal(f.record({binding:sameHead}).duplicate,false);
  assert.equal(f.read(sameHead).current.state,'passed');
  assert.throws(()=>f.db.prepare('UPDATE forge_observations SET contract_version=2 WHERE generation=3').run(),/append-only/);
  f.db.prepare(`INSERT INTO forge_observations (request_id,patch_sha256,head_sha,observation_digest,contract_version,repo,pr_url,branch,generation,
     state,checks_json,reason,observed_at,recorded_at,is_stale,observer_kind,observer_id,source)
     SELECT request_id,patch_sha256,head_sha,'future-digest',2,repo,pr_url,branch,4,
       state,'invalid future JSON',reason,observed_at,recorded_at,is_stale,observer_kind,observer_id,source
     FROM forge_observations WHERE generation=3`).run();
  assert.equal(f.read({...sameHead,generation:4}).current,null);
});

test('stored observations use the forge label, and bridge evidence remains decisive',async t=>{
  const {observationFromVerdict,verificationEvidence,forgeVerdict}=await import('../src/forge-verification.mjs');
  const f=setup(t);f.record();
  const view=f.read().current;
  const job={request_id:base.request_id,status:'finished',assignment:{inputs:[{github_repo:base.repo}]},
    report:{workspace_evidence:{patch_artifact:{sha256:base.patch_sha256}}}};
  assert.equal(verificationEvidence(job,{recordedForge:view}).label,'forge_ci');
  assert.equal(verificationEvidence({...job,status:'claimed'},{recordedForge:view}).label,'not_run');
  assert.equal(verificationEvidence(job,{recordedForge:{...view,patch_sha256:'a'.repeat(64)}}).label,'not_run');
  const bridge={...job,report:{...job.report,delegated_result:{verification:{state:'failed',checks:[]}}}};
  const evidence=verificationEvidence(bridge,{recordedForge:view});
  assert.equal(evidence.label,'bridge_verified');
  assert.deepEqual(evidence.evidence.map(entry=>entry.label),['bridge_verified','forge_ci']);
  const verdict=forgeVerdict({checkRuns:{check_runs:[{head_sha:base.head_sha,name:'unit',status:'completed',conclusion:'success'}]}},{publication:proof,now:clock});
  const obs=observationFromVerdict(proof,verdict,clock);
  assert.equal(obs.state,'passed');assert.equal(obs.head_sha,proof.head_sha);assert.equal(obs.label,undefined);
  assert.equal(observationFromVerdict({...proof,head_sha:'e'.repeat(40)},verdict,clock),null);
});
