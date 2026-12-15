#!/usr/bin/env node
// W2b-52 (v3:422, 427): "Confirm artifact durability before Store seal; bounded orphan cleanup protects staged/committed
// references." Already enforced: src/artifact-durable-write.mjs (file fsync, readback of length and digest, link, directory
// fsync before any Store row cites the bytes) and src/workspace.mjs sweepExpired (orphan branch ~1395-1420). The sibling tests
// (artifact-durability-test, w5-finish-intake SealGcPowerCut) pin ordering, fsync failure and the byte/count pool. This file pins the
// clauses they leave open: a digest-mismatching readback, committed (indexed) bytes, bytes a W2 terminal row still promises
// when no index row exists, and the per-pass bound on how many orphans one sweep may take.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-w2b-seal-'));
process.env.HOME=home;
process.env.DOT_BRIDGE_MIN_FREE_BYTES='0';
const {Store}=await import('../src/store.mjs');
const {Workspace}=await import('../src/workspace.mjs');
const {writeArtifactDurably,ARTIFACT_STAGING_PREFIX}=await import('../src/artifact-durable-write.mjs');
const MIN=60000,HOUR=60*MIN,DAY=24*HOUR;
const now=Date.now();
const store=new Store(path.join(home,'bridge.db'),{now:()=>now,capacity:10,limits:{intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR}});
const ws=new Workspace(store,false);
let n=0;
const job=()=>{
  const id=`req_seal_${++n}`;
  store.submit({schema_version:1,request_id:id,brief:'seal',inputs:[],expected_output:'one',execution_scope:'read-only'},{mode:'none'},'','owner');
  return {id,claim:store.claim(id,'worker-a','sub-a',10)};
};
process.on('exit',()=>fs.rmSync(home,{recursive:true,force:true}));
const age=(file,ms)=>{const t=new Date(Date.now()-ms);fs.utimesSync(file,t,t);};
const dirOf=id=>path.dirname(store.db.prepare('SELECT path FROM artifacts WHERE id=?').get(id).path);

test('a readback that differs in digest or length is never published: no final name, no staging name, typed error',()=>{
  const dir=fs.mkdtempSync(path.join(home,'d-'));
  for(const [label,corrupt] of [['digest',b=>Buffer.from(b).fill(0x41)],['length',b=>b.subarray(0,b.length-1)]]) {
    const file=path.join(dir,`art_mismatch_${label}`);
    const io={...fs,readFileSync:(p,...a)=>{const b=fs.readFileSync(p,...a);return String(p).includes(ARTIFACT_STAGING_PREFIX)?corrupt(b):b;}};
    assert.throws(()=>writeArtifactDurably({file,bytes:Buffer.from('exact authorized bytes'),io}),{code:'artifact_not_durable'},label);
    assert.equal(fs.existsSync(file),false,label+': nothing is published');
    assert.deepEqual(fs.readdirSync(dir),[],label+': no staging name left');
  }
});

test('the orphan sweep never takes committed bytes (an index row) or bytes a live W2 terminal promise names, however old',async()=>{
  const {id,claim}=job();
  const committed=ws.saveArtifact(id,claim.claim_id,'check-output',Buffer.from('committed bytes'));
  const promised=ws.saveArtifact(id,claim.claim_id,'check-output',Buffer.from('promised bytes, index row lost'));
  const plain=ws.saveArtifact(id,claim.claim_id,'check-output',Buffer.from('nobody references these'));
  const dir=dirOf(committed.artifact_id);
  store.db.prepare('UPDATE artifacts SET retention_until=NULL WHERE id=?').run(committed.artifact_id);
  for(const x of [promised,plain]) store.db.prepare('DELETE FROM artifacts WHERE id=?').run(x.artifact_id);
  store.finish(id,claim.claim_id,'completed','done','ok','sub-a',{artifacts:[]},'dot');
  store.db.exec('DROP TRIGGER IF EXISTS w2_return_terminal_no_direct_delete;DROP TRIGGER IF EXISTS w2_return_terminal_no_update;DROP TRIGGER IF EXISTS w2_return_binding_no_direct_delete');
  store.db.prepare('DELETE FROM w2_return_terminal WHERE request_id=?').run(id);store.db.prepare('DELETE FROM w2_return_binding WHERE request_id=?').run(id);
  store.db.prepare('INSERT INTO w2_return_binding(request_id,seconds,minimum_seconds) VALUES(?,?,?)').run(id,3600,3600);
  store.db.prepare('INSERT INTO w2_return_terminal VALUES(?,?,?,?,?,?,?,?)').run(id,'rcpt','completed',1,promised.artifact_id,promised.size,promised.sha256,Date.now()+HOUR);
  for(const x of [committed,promised,plain]) age(path.join(dir,x.artifact_id),3*DAY);
  const summary=await ws.sweepExpired(()=>{});
  assert.equal(summary.errors,0);
  assert.ok(fs.existsSync(path.join(dir,committed.artifact_id)),'committed (indexed) bytes survive');
  assert.ok(store.db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(committed.artifact_id));
  assert.ok(fs.existsSync(path.join(dir,promised.artifact_id)),'bytes a live W2 terminal row promises survive without an index row');
  assert.ok(!fs.existsSync(path.join(dir,plain.artifact_id)),'control: an aged unreferenced file is collected');
});

test('one sweep retires at most the orphan pool count (64); the rest wait for a later pass',async()=>{
  const {id,claim}=job();
  const seed=ws.saveArtifact(id,claim.claim_id,'check-output',Buffer.from('seed'));
  const dir=dirOf(seed.artifact_id);
  const names=[];
  for(let i=0;i<70;i++) {
    const name=`art_bulk_orphan_${String(i).padStart(3,'0')}`,file=path.join(dir,name);
    fs.writeFileSync(file,`orphan ${i}`);age(file,3*DAY);names.push(name);
  }
  const first=await ws.sweepExpired(()=>{});
  assert.equal(first.errors,0);
  const left=names.filter(name=>fs.existsSync(path.join(dir,name))).length;
  assert.equal(left,6,'64 of 70 aged orphans are taken in one pass');
  await ws.sweepExpired(()=>{});
  assert.equal(names.filter(name=>fs.existsSync(path.join(dir,name))).length,0,'the next pass finishes the rest');
});
