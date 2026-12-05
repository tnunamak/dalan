import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createWorkerInstructionRelease,builtinReleaseTargets,compatibleReleaseReply} from './worker-release-instructions.mjs';
import {verifyCanary} from '../scripts/verify-worker-instruction-canary.mjs';
const tools=[{name:'claim',inputSchema:{type:'object'}},{name:'finish',inputSchema:{type:'object'}}];
const firstWorker={subject:'observed-first',client_id:'client-first',issuer:'fixture-issuer',worker:'dot',connection_id:'first-original'},
  secondWorker={subject:'observed-second',client_id:'client-second',issuer:'fixture-issuer',worker:'muse',connection_id:'second-original'};
const create=(db,extra={})=>createWorkerInstructionRelease(db,{version:'0.9.12',activation:'install-fixture-a',tools,...extra});
test('same release restarts; receipt and later work are different evidence',()=>{
  const root=mkdtempSync(join(tmpdir(),'worker-release-fixture-')),file=join(root,'status.db');
  let db=new DatabaseSync(file),old=create(db);
  try{
    assert(old.pending(firstWorker).instructions);
    assert.equal(old.observed(firstWorker,old.metadata),false);
    assert.equal(old.sent(firstWorker),true);
    assert.equal(old.observed({...firstWorker,connection_id:'other'},old.metadata),false);
    assert.equal(old.observed(firstWorker,old.metadata),true);
    assert.equal(old.status(['dot','muse'],{currentPrincipals:[firstWorker,secondWorker]}).workers[0].work_observed_at,null);
    db.close();db=new DatabaseSync(file);
    const restored=create(db);
    assert.deepEqual(restored.metadata,old.metadata);
    assert.equal(restored.observed(firstWorker,restored.metadata,{worked:true}),true);
    assert.equal(verifyCanary({worker_instruction_release:restored.status(['dot','muse'],{currentPrincipals:[firstWorker,secondWorker]})},restored.metadata.release_id).pass,false);
    restored.sent(secondWorker);restored.observed(secondWorker,restored.metadata);
    assert.equal(verifyCanary({worker_instruction_release:restored.status(['dot','muse'],{currentPrincipals:[firstWorker,secondWorker]})},restored.metadata.release_id).pass,true);
    const fresh=create(db,{activation:'install-fixture-b'});
    assert.notEqual(fresh.metadata.release_id,restored.metadata.release_id);
    assert.equal(fresh.status(['dot','muse'],{currentPrincipals:[firstWorker,secondWorker]}).canary_pass,false);
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
test('only a known incompatible exact schema is refused; absent/unknown legacy metadata still works',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const old=create(db);
    const next=create(db,{tools:[{name:'claim',inputSchema:{type:'object',required:['selection']}},tools[1]]});
    assert.equal(next.refusal(firstWorker,undefined,'claim'),null);
    assert.equal(next.refusal(firstWorker,{release_id:'0'.repeat(64)},'claim'),null);
    assert.equal(next.refusal(firstWorker,old.metadata,'finish'),null);
    assert.equal(next.refusal(firstWorker,old.metadata,'claim').code,'refresh_your_tools');
    assert.equal(next.refusal(firstWorker,old.metadata,'claim').accepted,false);
    assert.equal(next.pending({...firstWorker,local:true}),null);
  }finally{db.close();}
});
test('notification replay yields stable ID, is not receipt proof, and needs a live capable session',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const a=create(db),seen=[];
    const send=async frame=>{seen.push(frame);};
    assert.equal(await a.replayCatalogEvent(firstWorker,{sessionId:'session001'},send),false);
    await assert.rejects(a.replayCatalogEvent(firstWorker,{sessionId:'session001',toolsListChanged:true},async()=>{throw Error('closed');}));
    assert.equal(await a.replayCatalogEvent(firstWorker,{sessionId:'session001',toolsListChanged:true},send),true);
    assert.equal(await create(db).replayCatalogEvent(firstWorker,{sessionId:'session001',toolsListChanged:true},send),false);
    assert.equal(await a.replayCatalogEvent(firstWorker,{sessionId:'session002',toolsListChanged:true},send),true);
    assert.deepEqual(seen[0],seen[1]);
    assert.equal(seen[0].method,'notifications/tools/list_changed');
    assert.equal(a.status(['dot','muse'],{currentPrincipals:[firstWorker,secondWorker]}).workers[0].acknowledged_at,null);
  }finally{db.close();}
});

test('rotated/revoked connection loses credit; stale/wrong or ambiguous identities never pass',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const release=create(db);
    for(const p of [firstWorker,secondWorker]){release.sent(p);assert.equal(release.observed(p,release.metadata),true);}
    const status=targets=>release.status(['dot','muse'],{currentPrincipals:targets});
    assert.equal(status([firstWorker,secondWorker]).canary_pass,true);
    const rotated={...firstWorker,connection_id:'first-rotated'};
    assert.equal(status([rotated,secondWorker]).workers[0].identity_binding,'current');
    assert.equal(status([rotated,secondWorker]).workers[0].historical_receipt_count,1);
    assert.equal(status([rotated,secondWorker]).workers[0].acknowledged_at,null);
    assert.equal(status([rotated,secondWorker]).canary_pass,false);
    assert.equal(status([firstWorker,rotated,secondWorker]).workers[0].identity_binding,'unknown');
    assert.equal(status([{...firstWorker,connection_id:null},secondWorker]).canary_pass,false);
    assert.equal(release.observed(rotated,release.metadata),false);
    release.sent(rotated);
    assert.equal(release.observed({...rotated,client_id:'wrong'},release.metadata),false);
    assert.equal(release.observed(rotated,release.metadata),true);
    assert.equal(status([rotated,secondWorker]).canary_pass,true);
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
