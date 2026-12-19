import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {executorReadinessRefusal as readiness,canPrepareWorkspaceReclaim as reclaim} from '../src/executor-readiness-boundary.mjs';

const binding={worker:'fake',connection:'fixture',generation:'g2'};
const observation={...binding,sequence:3,observedAt:10,validThrough:19,state:'ready'};
const facts={enabled:true,binding,observation,now:11,failureSequence:2,duration:3,returnReserve:2,providerEnd:20,runEnd:20,leaseEnd:21,jobEnd:22};
test('legacy default off; fresh exact binding qualifies; stale, failed or inconclusive fails',()=>{
  assert.equal(readiness(),null);
  assert.equal(readiness(facts),null);
  for(const row of [
    {...facts,now:20},
    {...facts,failureSequence:3},
    {...facts,observation:{...observation,generation:'g1'}},
    {...facts,observation:{...observation,state:'unknown'}},
    {...facts,observation:{...observation,state:'draining'}},
    {...facts,observation:{...observation,observedAt:12}},
  ]) assert.equal(readiness(row),'workspace_unavailable');
  assert.equal(readiness({...facts,observation:{...observation,state:'disk_full'}}),'worker_disk_full');
  assert.equal(readiness({...facts,observation:{...observation,earlierRunEnd:15}}),'no_compatible_run_window');
  assert.equal(readiness({...facts,providerEnd:undefined}),'no_compatible_run_window');
});
test('synthetic same-observation last-seat sequence rechecks persisted allocation; exact replay is read-only',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE fixture_grants(id TEXT PRIMARY KEY, receipt TEXT, open INTEGER)');
  const write=(id,current)=>{
    db.exec('BEGIN IMMEDIATE');
    try {
      const replay=db.prepare('SELECT receipt FROM fixture_grants WHERE id=?').get(id);
      if(replay)return replay.receipt;
      const refusal=readiness(current);
      if(refusal)return refusal;
      if(db.prepare('SELECT count(*) AS n FROM fixture_grants WHERE open=1').get().n>=1)return 'capacity_full';
      const receipt='fixture-'+id;
      db.prepare('INSERT INTO fixture_grants VALUES(?,?,1)').run(id,receipt);
      return receipt;
    } finally {db.exec('COMMIT');}
  };
  assert.equal(write('exact',facts),'fixture-exact');
  assert.equal(write('batch',facts),'capacity_full');
  db.exec('UPDATE fixture_grants SET open=0');
  assert.equal(write('exact',{...facts,now:99}),'fixture-exact');
  assert.equal(db.prepare('SELECT open FROM fixture_grants').get().open,0);
  assert.equal(write('batch',facts),'fixture-batch');
  db.close();
});
const exact={bridge:'bridge',worker:'fake',root:'fixture-root',request:'request',claim:'claim',epoch:'1',directoryGeneration:'d2'};
const proof={enabled:true,exact,receipt:{...exact,localProof:'verified_stop'},observedIdentity:exact,
  allocationReleased:true,durableCustody:true,noPendingUse:true,noRetentionHold:true,noVerifiedReader:true};
test('workspace predicate has no effects and fails closed on missing proof or replaced identity',()=>{
  assert.equal(reclaim(proof),true);
  assert.equal(reclaim({...proof,enabled:false}),false);
  for(const field of ['allocationReleased','durableCustody','noPendingUse','noRetentionHold','noVerifiedReader','observedIdentity'])
    assert.equal(reclaim({...proof,[field]:undefined}),false);
  assert.equal(reclaim({...proof,receipt:{...exact,localProof:'release_only'}}),false);
  assert.equal(reclaim({...proof,observedIdentity:{...exact,directoryGeneration:'d3'}}),false);
  assert.equal(reclaim({...proof,receipt:{...proof.receipt,epoch:'2'}}),false);
});
