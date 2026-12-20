import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as operations from '../src/publication-operations.mjs';
import { publicationLedgerOver } from '../src/publication-operations-client.mjs';

const job='fixture_job';
const repo='fixture/example';
const sha='a'.repeat(64), head='c'.repeat(40), alternate='d'.repeat(40);
const pr='https://github.com/'+repo+'/pull/8';
const wall=Date.parse('2030-01-02T00:00:00.000Z');
const fields=(gen=1,oid=head)=>['fixture','github.com','fixture','example','fixture','example','refs/heads/main','b'.repeat(40),job,gen,oid];

function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT,payload TEXT);
    CREATE TABLE reports(request_id TEXT PRIMARY KEY,outcome TEXT,workspace_evidence TEXT,claim_id TEXT,late INTEGER);
    CREATE TABLE artifacts(id TEXT PRIMARY KEY,request_id TEXT,claim_id TEXT,kind TEXT,sealed INTEGER,size INTEGER,sha256 TEXT)`);
  db.prepare('INSERT INTO assignments VALUES(?,?,?)').run(job,'finished',JSON.stringify({inputs:[{github_repo:repo}]}));
  db.prepare('INSERT INTO reports VALUES(?,?,?,?,?)').run(job,'completed',
    JSON.stringify({patch_artifact:{artifact_id:'fixture-artifact',size:10,sha256:sha}}),'fixture-claim',0);
  db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?,?)').run('fixture-artifact',job,'fixture-claim','patch',1,10,sha);
  operations.migratePublicationOperations(db);operations.migratePublicationBinding(db);
  operations.migratePublicationBinding(db);
  const transact=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  const pub=operations.createPublicationOperations({db,clock:()=>wall,transaction:transact,
    readSealedPatch:id=>operations.readPublicationSealedPatch?.(db,id),
    verifyOwner:(requestId,capability)=>{
      assert.equal(db.isTransaction,true,'owner check must share the writer transaction');
      if(requestId!==job||capability!=='fixture-owner') throw new Error('owner_access_unavailable');
    }});
  // This line carries the 0.9.91 rule: a draft read-back is attributable only after the send was settled as sent.
  const unsentDraftClaims=new Map();
  const reserve=(stage='branch',body={})=>{const r=pub.reserve({request_id:job,repo,fields:fields(),stage,...body});
    if(r.ok&&stage==='draft')unsentDraftClaims.set(r.op.op_id,r.claim);return r;};
  const observe=(op,details)=>{
    if(details.kind==='draft'&&unsentDraftClaims.has(op.op_id)){
      assert.equal(pub.settle({op_id:op.op_id,claim:unsentDraftClaims.get(op.op_id),outcome:'sent'}).ok,true);
      unsentDraftClaims.delete(op.op_id);
    }
    return pub.observe({op_id:op.op_id,...details});
  };
  const binding=()=>pub.currentForgeBinding?.(job);
  function draft({linked=true,headEvidence=head,branchAfter=true,url=pr}={}) {
    const patch = linked?{sealed_patch_sha256:sha}:{};
    const initial=reserve('branch',patch);
    assert.equal(initial.ok,true);
    observe(initial.op,{kind:'branch_head',head});
    const drafted=reserve('draft',patch);
    assert.equal(drafted.ok,true);
    observe(drafted.op,{kind:'draft',state:'open',exact:true,pr_url:url,...(headEvidence?{head:headEvidence}:{})});
    if(branchAfter)observe(drafted.op,{kind:'branch_head',head});
    assert.equal(pub.complete({op_id:drafted.op.op_id}).ok,true);
    return drafted.op;
  }
  return {db,pub,reserve,observe,binding,draft};
}

test('owner reserve checks the seal against the current exact job and accepted artifact',t=>{
  const f=fixture(t);
  assert.equal(f.reserve('branch',{sealed_patch_sha256:'f'.repeat(64)}).code,'publication_sealed_patch_mismatch');
  for(const edit of [
    "UPDATE reports SET late=1","UPDATE reports SET claim_id='another'", "UPDATE artifacts SET sealed=0",
    "UPDATE assignments SET status='claimed'","UPDATE artifacts SET size=11",
  ]){
    const caseFixture=fixture(t);
    caseFixture.db.exec(edit);
    assert.equal(caseFixture.reserve('branch',{sealed_patch_sha256:sha}).code,'publication_sealed_patch_mismatch');
    assert.equal(caseFixture.pub.forRequest(job).length,0);
  }
  assert.equal(f.reserve('branch',{sealed_patch_sha256:'bad'}).code,'publication_sealed_patch_invalid');
});

test('exact draft and later exact branch yield the full tuple and cannot be rebound',t=>{
  const f=fixture(t);const op=f.draft();
  assert.deepEqual(f.binding(),{job_status:'finished',request_id:job,patch_sha256:sha,repo,head_sha:head,
    pr_url:pr,branch:op.branch_ref.slice(11),generation:1,published_at:new Date(wall).toISOString()});
  assert.throws(()=>f.db.prepare('UPDATE forge_publication_links SET patch_sha256=?').run('z'.repeat(64)),/immutable/);
  f.db.prepare('UPDATE artifacts SET sealed=0').run();
  assert.equal(f.binding(),null,'revoked/missing report evidence cannot be read as a binding');
});

test('new generation supersedes older binding and cannot silently adopt it',t=>{
  const f=fixture(t), op=f.draft();
  const next=f.reserve('branch',{fields:fields(2,alternate),sealed_patch_sha256:sha,
    link:{from:op.op_id,reason:'owner_new_target',declared:'draft',selected:'draft'}});
  assert.equal(next.ok,true);
  assert.equal(f.binding(),null);
});

test('old clients can finish but cannot upgrade an existing unlinked intent',t=>{
  const f=fixture(t);
  const initial=f.reserve(), onBranch=f.observe(initial.op,{kind:'branch_head',head});
  assert.equal(onBranch.ok,true);
  const drafted=f.reserve('draft',{sealed_patch_sha256:sha});
  assert.equal(drafted.ok,true);
  f.observe(drafted.op,{kind:'draft',state:'open',exact:true,head,pr_url:pr});
  f.observe(drafted.op,{kind:'branch_head',head});
  assert.equal(f.pub.complete({op_id:drafted.op.op_id}).ok,true);
  assert.equal(f.binding(),null);
});

test('wrong/missing explicit draft head, wrong repo or missing final branch do not qualify',t=>{
  for(const args of [{headEvidence:null},{headEvidence:alternate},{url:'https://github.com/another/example/pull/8'},{branchAfter:false}]){
    const f=fixture(t), op=f.draft(args);
    // This late exact branch observation happens at the same wall instant. A
    // clock-only observer would incorrectly let it repair a missing cut.
    f.observe(op,{kind:'branch_head',head});
    assert.equal(f.binding(),null);
  }
});

test('a changed digest cannot resume an already linked intent',t=>{
  const f=fixture(t), initial=f.reserve('branch',{sealed_patch_sha256:sha});
  f.observe(initial.op,{kind:'branch_head',head});
  assert.equal(f.reserve('draft',{sealed_patch_sha256:'f'.repeat(64)}).code,'publication_sealed_patch_mismatch');
  assert.equal(f.reserve('draft',{sealed_patch_sha256:sha}).ok,true);
});

test('client forwards patch linkage only when explicitly opted in',async()=>{
  const seen=[];const post=async(route,body)=>{seen.push({route,body});};
  const args={request_id:job,repo,fields:fields(),stage:'branch',sealed_patch_sha256:sha};
  await publicationLedgerOver(post).reserve(args);
  await publicationLedgerOver(post,{sealedPatchBinding:true}).reserve(args);
  assert.equal(seen[0].body.sealed_patch_sha256,undefined);
  assert.equal(seen[1].body.sealed_patch_sha256,sha);
});

const ownerToken='fixture-owner';
// The owner echoes the fence of the qualified read it saw.
const fence=f=>{const b=f.binding();return b&&{branch:b.branch,generation:b.generation};};
const payload=(extra={})=>({contract_version:1,request_id:job,patch_sha256:sha,repo,head_sha:head,
  pr_url:pr,state:'passed',reason:null,observed_at:new Date(wall).toISOString(),
  checks:[{name:'build',kind:'check_run',conclusion:'success',url:null,state:'passed'}],...extra});
const rows=db=>db.prepare('SELECT count(*) AS n FROM forge_observations').get().n;

test('exact owner observation appends once, projects in owner evidence only, and replays read-only',t=>{
  const f=fixture(t),op=f.draft();
  const before=f.pub.show(op.op_id);
  assert.deepEqual(f.pub.ownerForgeEvidence(job,ownerToken),{binding:f.binding(),generation_fence:1,current:null,last_attempt:null});
  const recorded=f.pub.recordOwnerForgeObservation(job,ownerToken,payload(),fence(f));
  const replay=f.pub.recordOwnerForgeObservation(job,ownerToken,payload(),fence(f));
  assert.equal(recorded.duplicate,false);
  assert.deepEqual(replay,{...recorded,duplicate:true});
  assert.equal(rows(f.db),1);
  const evidence=f.pub.ownerForgeEvidence(job,ownerToken);
  assert.equal(evidence.current.state,'passed');
  assert.deepEqual(evidence.current,evidence.last_attempt);
  assert.equal(evidence.current.observer_id,undefined);
  assert.equal(evidence.current.observation_digest,undefined);
  assert.equal(f.db.prepare('SELECT observer_id FROM forge_observations').get().observer_id,'job-owner');
  assert.deepEqual(f.pub.show(op.op_id),before,'the existing publication view and terminal remain unchanged');
});

test('unverified owners and owner bodies presenting any authority or different binding do not append',t=>{
  const f=fixture(t);f.draft();
  assert.throws(()=>f.pub.recordOwnerForgeObservation(job,'worker-bearer',payload(),fence(f)),/owner_access_unavailable/);
  assert.throws(()=>f.pub.ownerForgeEvidence(job,undefined),/owner_access_unavailable/);
  assert.throws(()=>f.pub.ownerForgeEvidence('another_job',ownerToken),/owner_access_unavailable/);
  for(const override of [
    {head_sha:alternate},{request_id:'another_job'},{patch_sha256:'e'.repeat(64)},
    {observer:{kind:'owner',subject:'claimed'}},{binding:f.binding()},{branch:'other'},{generation:9},
  ]) assert.throws(()=>f.pub.recordOwnerForgeObservation(job,ownerToken,payload(override),fence(f)),/forge_observation_(binding_mismatch|invalid_state)/);
  assert.equal(rows(f.db),0);
});

test('missing or changed qualified publication hides old evidence and rejects new or exact replay writes',t=>{
  const f=fixture(t);
  assert.throws(()=>f.pub.recordOwnerForgeObservation(job,ownerToken,payload(),fence(f)),/forge_observation_unqualified/);
  const op=f.draft();
  f.pub.recordOwnerForgeObservation(job,ownerToken,payload(),fence(f));
  const next=f.reserve('branch',{fields:fields(2,alternate),sealed_patch_sha256:sha,
    link:{from:op.op_id,reason:'owner_new_target',declared:'draft',selected:'draft'}});
  assert.equal(next.ok,true);
  assert.deepEqual(f.pub.ownerForgeEvidence(job,ownerToken),{binding:null,generation_fence:1,current:null,last_attempt:null});
  assert.throws(()=>f.pub.recordOwnerForgeObservation(job,ownerToken,payload(),fence(f)),/forge_observation_unqualified/);
  assert.equal(rows(f.db),1);
});

test('lost underlying seal prevents fresh results and projection in this owner route',t=>{
  const f=fixture(t);f.draft();
  f.pub.recordOwnerForgeObservation(job,ownerToken,payload(),fence(f));
  f.db.exec('UPDATE artifacts SET sealed=0');
  assert.equal(f.pub.ownerForgeEvidence(job,ownerToken).current,null);
  assert.throws(()=>f.pub.recordOwnerForgeObservation(job,ownerToken,payload(),fence(f)),/forge_observation_unqualified/);
  assert.equal(rows(f.db),1);
});
