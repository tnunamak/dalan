// This test only creates synthetic workloads. It never opens an operator DB.
import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Store as Candidate} from '../src/store.mjs';
const [baselineRoot]=process.argv.slice(2);
assert.equal(process.argv.length,3,'usage: node scripts/store-release-copy-oracle.mjs VERIFIED_DALAN_0_9_12_TREE');
const root=realpathSync(baselineRoot);
assert.equal(JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version,'0.9.12');
const {Store:Baseline}=await import(pathToFileURL(join(root,'src/store.mjs')).href);
const base=mkdtempSync(join(tmpdir(),'release-copy-oracle-'));
const baseline=join(base,'baseline.db'),candidate=join(base,'candidate.db'),bad=join(base,'bad-control.db');
const now=()=>1800000000000, token='synthetic-oracle-owner', worker='synthetic-fixture-actor';
const [queued,claimed,finished]=['oracle_release_queued','oracle_release_claimed','oracle_release_finished'];
const project=db=>{
  const schema=db.prepare('PRAGMA user_version').get().user_version;
  return {schema,evidence:{
    assignments:db.prepare('SELECT request_id,status,target_worker,owner_hash,payload_hash FROM assignments ORDER BY request_id').all(),
    claims:db.prepare('SELECT request_id,claim_id,epoch,state,subject FROM claims ORDER BY request_id').all(),
    reports:db.prepare('SELECT request_id,receipt_id,outcome,result FROM reports ORDER BY request_id').all(),
    delivery:db.prepare('SELECT id,kind,request_id,state FROM notifications ORDER BY id').all(),
    commands:db.prepare('SELECT request_id,key_digest,intent_digest FROM owner_submit_commands ORDER BY request_id').all(),
  }};
};
function verify(store,before){
  const seen=project(store.db);
  assert.ok(seen.schema>=before.schema);
  assert.deepEqual(seen.evidence,before.evidence,'migration/reopen changed original requester evidence or created new effects');
  assert.equal(store.db.prepare('PRAGMA quick_check').get().quick_check,'ok');
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
  for(const [id,status] of [[queued,'queued'],[claimed,'claimed'],[finished,'finished']]){
    store.owner(id,token);assert.equal(store.get(id).status,status);
    assert.throws(()=>store.owner(id,'foreign-fixture-token'));
  }
  return seen.schema;
}
try {
  let store=new Baseline(baseline,{now});
  let before;
  try{
    for(const request_id of [queued,claimed,finished]){
      store.submit({schema_version:1,request_id,title:'Synthetic replay check',brief:'Return fixed evidence.',
        inputs:[],expected_output:'fixture text',execution_scope:'read-only'},
        {mode:'none'},null,token,false,null,'normal',{},undefined,null,'dot','worker','worker',null,null,request_id);
    }
    const grant=store.claim(claimed,'fixture-active',worker,4);
    assert.ok(grant.claim_id);
    const end=store.claim(finished,'fixture-finish',worker,4);
    const receipt=store.finish(finished,end.claim_id,'completed','fixture exact','proof\r\n',worker);
    assert.ok(receipt.receipt_id);
    before=project(store.db);
    assert.equal(before.evidence.assignments.length,3);
    assert.equal(before.evidence.claims.length,2);
    assert.equal(before.evidence.reports.length,1);
    assert.equal(before.evidence.commands.length,3);
    // Closed, checkpointed source; no active/private service DB is accepted.
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }finally{store.db.close();}
  copyFileSync(baseline,candidate);
  assert.throws(()=>new Candidate(candidate,{now}),/subscription storage key is missing/);
  const copySyntheticSidecar=(from,to)=>{
    mkdirSync(to+'.secrets',{mode:0o700,recursive:true});
    copyFileSync(join(from+'.secrets','storage.key'),join(to+'.secrets','storage.key'));
  };
  copySyntheticSidecar(baseline,candidate);
  let schema;
  for(let i=0;i<2;i++){
    store=new Candidate(candidate,{now});
    try{schema=verify(store,before)}finally{store.db.close();}
  }
  const source=new DatabaseSync(baseline,{readOnly:true});
  try{assert.deepEqual(project(source),before);}finally{source.close();}
  copyFileSync(candidate,bad);
  copySyntheticSidecar(candidate,bad);
  const corrupt=new DatabaseSync(bad);
  try{corrupt.prepare('UPDATE claims SET epoch=epoch+1 WHERE request_id=?').run(claimed);}finally{corrupt.close();}
  store=new Candidate(bad,{now});
  try{assert.throws(()=>verify(store,before),/changed original requester evidence/);}finally{store.db.close();}
  console.log(JSON.stringify({baseline_schema:before.schema,candidate_schema:schema,queued:1,claimed:1,finished:1,owner_commands:3,corruption_detected:true,production_data:false}));
}finally{rmSync(base,{recursive:true,force:true});}
