import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createWorkerInstructionRelease} from './worker-release-instructions.mjs';
import {verifyCanary} from '../scripts/verify-worker-instruction-canary.mjs';
const tools=[{name:'claim',inputSchema:{type:'object'}},{name:'finish',inputSchema:{type:'object'}}];
const dot={subject:'observed-dot',issuer:'fixture-issuer',worker:'dot',connection_id:'dot-original'},
  muse={subject:'observed-muse',issuer:'fixture-issuer',worker:'muse',connection_id:'muse-original'};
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
    assert.equal(old.status(['dot','muse']).workers[0].work_observed_at,null);
    db.close();db=new DatabaseSync(file);
    const restored=create(db);
    assert.deepEqual(restored.metadata,old.metadata);
    assert.equal(restored.observed(dot,restored.metadata,{worked:true}),true);
    assert.equal(verifyCanary({worker_instruction_release:restored.status(['dot','muse'])},restored.metadata.release_id).pass,false);
    restored.sent(muse);restored.observed(muse,restored.metadata);
    assert.equal(verifyCanary({worker_instruction_release:restored.status(['dot','muse'])},restored.metadata.release_id).pass,true);
    const fresh=create(db,{activation:'install-fixture-b'});
    assert.notEqual(fresh.metadata.release_id,restored.metadata.release_id);
    assert.equal(fresh.status(['dot','muse']).canary_pass,false);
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
    assert.equal(a.status(['dot','muse']).workers[0].acknowledged_at,null);
  }finally{db.close();}
});
