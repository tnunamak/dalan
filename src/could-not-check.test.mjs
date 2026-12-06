import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {projectAdmission} from './mcp-stdio.mjs';

test('build check history uses one result per work and retains evidence provenance',()=>{
  const store=new Store(':memory:',{now:()=>Date.parse('2030-01-02T00:00:00Z')});
  try {
    function build(id,{worker='dot',scope='implementation',runs=[],limit=null,events=[],stale=false}={}) {
      store.submit({schema_version:1,request_id:id,execution_scope:scope,brief:'Synthetic',inputs:[],expected_output:'Result'}, {mode:'none'},null,worker);
      const c=store.claim(id,'fixture',undefined,worker);
      for (const [type,reason] of events) store.lifecycle(id,type,'system',reason,{claim_id:c.claim_id});
      if(stale) store.lifecycle(id,'check_passed','system',null,{claim_id:'old-claim'});
      store.recordWorkerRuns(id,c.claim_id,{runs:runs.map(exit_code=>({command:'fixture check',exit_code,output_tail:'private output'})),run_limit:limit});
      store.finish(id,c.claim_id,'completed','fixture','private report','local-principal',null,worker);
      return c.claim_id;
    }
    build('worker_pass',{runs:[1,0,0],events:[['check_failed','check_id=default;phase=check;exit=1']]});
    build('bridge_pass',{runs:[1],events:[['check_passed','check_id=default'],['check_passed','check_id=default']]});
    build('both_pass',{runs:[0],events:[['check_passed','check_id=default']]});
    build('failed',{runs:[1],limit:'partial runner limits',events:[['check_failed','check_id=default;blocker=dependencies_unprepared']]});
    build('unavailable',{events:[['check_failed','check_id=default;phase=install;exit=1']],stale:true});
    build('legacy_no_evidence');
    build('legacy_failed',{events:[['check_failed',null]]});
    build('worker_limit',{limit:'no runner'});
    build('worker_skip',{runs:[77]});
    build('not_a_build',{scope:'read-only',runs:[0]});
    const record=store.trackRecord('dot','implementation');
    const report=record.could_not_check;
    assert.deepEqual(report,{
      n:9, window_days:7, count:6,
      outcomes:{no_check_run:1,check_failed:2,check_unavailable:3},
      passing:{bridge_verified_only:1,worker_attested_only:1,both:1},
      evidence:{bridge_verified:6,worker_attested:6},
    });
    assert.deepEqual(projectAdmission({track_record:record}).track_record.could_not_check,report);
    assert.doesNotMatch(JSON.stringify(report),/private|fixture check/);
  } finally {store.db.close();}
});
