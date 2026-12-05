import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createWorkerInstructionRelease,builtinReleaseTargets,compatibleReleaseReply,configuredWorkerReleaseStatus} from './worker-release-instructions.mjs';
import {parseWorkers} from './workers.mjs';
import {verifyCanary} from '../scripts/verify-worker-instruction-canary.mjs';
const tools=[{name:'claim',inputSchema:{type:'object'}},{name:'finish',inputSchema:{type:'object'}}];
const dot={subject:'observed-dot',client_id:'client-dot',issuer:'fixture-issuer',worker:'dot',connection_id:'dot-original'},
  muse={subject:'observed-muse',client_id:'client-muse',issuer:'fixture-issuer',worker:'muse',connection_id:'muse-original'};
const create=(db,extra={})=>createWorkerInstructionRelease(db,{version:'0.9.12',activation:'install-fixture-a',tools,...extra});
test('same release restarts; receipt and later work are different evidence',()=>{
  const root=mkdtempSync(join(tmpdir(),'worker-release-fixture-')),file=join(root,'status.db');
  let db=new DatabaseSync(file),old=create(db);
  try{
    assert(old.pending(dot).instructions);
    assert.equal(old.observed(dot,old.metadata),false);
    assert.equal(old.sent(dot),true);
    assert.equal(old.observed({...dot,connection_id:'other'},old.metadata),false);
    assert.equal(old.observed(dot,old.metadata),true);
    assert.equal(old.status(['dot','muse'],{currentPrincipals:[dot,muse]}).workers[0].work_observed_at,null);
    db.close();db=new DatabaseSync(file);
    const restored=create(db);
    assert.deepEqual(restored.metadata,old.metadata);
    assert.equal(restored.observed(dot,restored.metadata,{worked:true}),true);
    assert.equal(verifyCanary({worker_instruction_release:restored.status(['dot','muse'],{currentPrincipals:[dot,muse]})},restored.metadata.release_id).pass,false);
    restored.sent(muse);restored.observed(muse,restored.metadata);
    assert.equal(verifyCanary({worker_instruction_release:restored.status(['dot','muse'],{currentPrincipals:[dot,muse]})},restored.metadata.release_id).pass,true);
    const fresh=create(db,{activation:'install-fixture-b'});
    assert.notEqual(fresh.metadata.release_id,restored.metadata.release_id);
    assert.equal(fresh.status(['dot','muse'],{currentPrincipals:[dot,muse]}).canary_pass,false);
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
test('only a known incompatible exact schema is refused; absent/unknown legacy metadata still works',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const old=create(db);
    const next=create(db,{tools:[{name:'claim',inputSchema:{type:'object',required:['selection']}},tools[1]]});
    assert.equal(next.refusal(dot,undefined,'claim'),null);
    assert.equal(next.refusal(dot,{release_id:'0'.repeat(64)},'claim'),null);
    assert.equal(next.refusal(dot,old.metadata,'finish'),null);
    assert.equal(next.refusal(dot,old.metadata,'claim').code,'refresh_your_tools');
    assert.equal(next.refusal(dot,old.metadata,'claim').accepted,false);
    assert.equal(next.pending({...dot,local:true}),null);
  }finally{db.close();}
});
test('notification replay yields stable ID, is not receipt proof, and needs a live capable session',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const a=create(db),seen=[];
    const send=async frame=>{seen.push(frame);};
    assert.equal(await a.replayCatalogEvent(dot,{sessionId:'session001'},send),false);
    await assert.rejects(a.replayCatalogEvent(dot,{sessionId:'session001',toolsListChanged:true},async()=>{throw Error('closed');}));
    assert.equal(await a.replayCatalogEvent(dot,{sessionId:'session001',toolsListChanged:true},send),true);
    assert.equal(await create(db).replayCatalogEvent(dot,{sessionId:'session001',toolsListChanged:true},send),false);
    assert.equal(await a.replayCatalogEvent(dot,{sessionId:'session002',toolsListChanged:true},send),true);
    assert.deepEqual(seen[0],seen[1]);
    assert.equal(seen[0].method,'notifications/tools/list_changed');
    assert.equal(a.status(['dot','muse'],{currentPrincipals:[dot,muse]}).workers[0].acknowledged_at,null);
  }finally{db.close();}
});

test('rotated/revoked connection loses credit; stale/wrong or ambiguous identities never pass',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const release=create(db);
    for(const p of [dot,muse]){release.sent(p);assert.equal(release.observed(p,release.metadata),true);}
    const status=targets=>release.status(['dot','muse'],{currentPrincipals:targets});
    assert.equal(status([dot,muse]).canary_pass,true);
    const rotated={...dot,connection_id:'dot-rotated'};
    assert.equal(status([rotated,muse]).workers[0].identity_binding,'current');
    assert.equal(status([rotated,muse]).workers[0].historical_receipt_count,1);
    assert.equal(status([rotated,muse]).workers[0].acknowledged_at,null);
    assert.equal(status([rotated,muse]).canary_pass,false);
    assert.equal(status([dot,rotated,muse]).workers[0].identity_binding,'unknown');
    assert.equal(status([{...dot,connection_id:null},muse]).canary_pass,false);
    assert.equal(release.observed(rotated,release.metadata),false);
    release.sent(rotated);
    assert.equal(release.observed({...rotated,client_id:'wrong'},release.metadata),false);
    assert.equal(release.observed(rotated,release.metadata),true);
    assert.equal(status([rotated,muse]).canary_pass,true);
  }finally{db.close();}
});
test('builtin binding source excludes revoked, expired and other-resource grants; tool refusal is not uptake',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`CREATE TABLE connections(worker,connection_id,client_id,resource,revoked_at,grant_id);
      CREATE TABLE oidc(model,id,expires_at);
      INSERT INTO connections VALUES('dot','a','1','fixture',NULL,'ga'),('dot','b','1','fixture',5,'gb'),
        ('dot','c','1','fixture',NULL,'gc'),('dot','d','1','different',NULL,'gd');
      INSERT INTO oidc VALUES('Grant','ga',100),('Grant','gb',100),('Grant','gc',5),('Grant','gd',100);`);
    const rows=builtinReleaseTargets(db,{issuer:'fixture',subject:'owner',resource:'fixture',now:10});
    assert.deepEqual(rows.map(row=>row.connection_id),['a']);
    assert.equal(compatibleReleaseReply({error:'denied'}),false);
    assert.equal(compatibleReleaseReply({accepted:false}),false);
    assert.equal(compatibleReleaseReply({ok:false}),false);
    assert.equal(compatibleReleaseReply({ok:true},true),false);
    assert.equal(compatibleReleaseReply({ok:true}),true);
  }finally{db.close();}
});

test('configured status is name-neutral and custom acknowledgments cannot qualify the built-in probe',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const release=create(db),profile=parseWorkers({workers:{sample:{}},default_execution:'none'},{builtin:true});
    const neutral={worker:'sample',subject:'fixture',issuer:'fixture',client_id:'sample-client',connection_id:'sample-binding'};
    const retired={...neutral,worker:'retired'};
    release.sent(neutral);release.sent(retired);
    assert.equal(release.observed(neutral,release.metadata),true);
    const status=configuredWorkerReleaseStatus(release,profile,[neutral,retired]);
    assert.deepEqual(status.workers.map(w=>w.worker),['sample']);
    assert.equal(status.canary_pass,true); // observation for the configured cohort only
    assert.equal(verifyCanary({worker_instruction_release:status},release.metadata.release_id).pass,false);

    const builtins=parseWorkers({workers:{dot:{},muse:{}},default_execution:'none'},{builtin:true});
    const first={...neutral,worker:'dot',connection_id:'first-binding'};
    const second={...neutral,worker:'muse',connection_id:'second-binding'};
    for(const actor of [first,second]){release.sent(actor);release.observed(actor,release.metadata);}
    const observed=configuredWorkerReleaseStatus(release,builtins,[neutral,first,second]);
    assert.deepEqual(observed.workers.map(w=>w.worker),['dot','muse']);
    assert.equal(verifyCanary({worker_instruction_release:observed},release.metadata.release_id).pass,true);
  }finally{db.close();}
});
