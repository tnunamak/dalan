#!/usr/bin/env node
// v3:41 adopts no per-worker inferred capacity as an authority. adaptive_lanes, which learned a lane count from expiries and
// finishes and used it as the claim cap, is retired: true is refused at load, false loads, and expiries never change the cap.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,loadRedeliveryLimits,ADAPTIVE_LANES_RETIRED} from '../src/store.mjs';
import {parseWorkers} from '../src/workers.mjs';

const dir=mkdtempSync(join(tmpdir(),'dalan-adaptive-retired-'));
const MIN=60000, START=Date.parse('2026-12-14T00:00:00.000Z');
const W='dot', SUBJECT='dot-subject';
const write=(name,value)=>{const file=join(dir,name);writeFileSync(file,JSON.stringify(value));chmodSync(file,0o600);return file;};
let s;
try {
  assert.throws(()=>loadRedeliveryLimits(write('on.json',{adaptive_lanes:{[W]:true}})),error=>error.message===ADAPTIVE_LANES_RETIRED,'true is refused with the retirement reason');
  assert.throws(()=>loadRedeliveryLimits(write('mixed.json',{adaptive_lanes:{[W]:false,muse:true}})),error=>error.message===ADAPTIVE_LANES_RETIRED,'any worker set to true is refused');
  const off=loadRedeliveryLimits(write('off.json',{adaptive_lanes:{[W]:false},worker_max_claims:{[W]:4}}));
  assert.equal('adaptiveLanes' in off,false,'false loads and adds nothing');
  assert.equal(existsSync(new URL('../src/adaptive-lanes.mjs',import.meta.url)),false,'the learning module is gone');

  let now=START;
  const workers=parseWorkers({workers:{[W]:{unmediated_effects:false,connections:[{issuer:'https://fixture.invalid',subject:SUBJECT,client_id:'fixture-client'}]}}});
  s=new Store(join(dir,'cap.db'),{now:()=>now,capacity:4,resumeIdleMs:0,workers,limits:{leaseMs:10*MIN,laneCapacity:4,workerMaxClaims:{[W]:4}}});
  const payload=id=>({schema_version:1,request_id:id,brief:`retired ${id}`,inputs:[],expected_output:'one result',execution_scope:'read-only'});
  // One job claimed and left to expire three times: the fair queue order grants only the job that is next.
  s.submit(payload('e0'),{mode:'none'},'','owner',false,null,'normal',null,payload('e0'),null,W);
  for(let n=0;n<3;n++){
    s.claim('e0','holder-'+n,SUBJECT,4,null,W,null,10*MIN,null,null,null,null,null);
    now+=11*MIN;s.sweepStaleLeases();
  }
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE type='abandoned'").get().n>=3,true,'three claims expired');
  assert.equal(s.workerMaxClaims(W),4,'the claim cap is the configured cap after expiries');
  assert.equal(s.freeLanes(SUBJECT,W,4,4),4,'free lanes follow the configured cap, not a learned count');
  const evidence=s.workerCapacityEvidence(W,[],s.limits,4);
  for(const key of ['effective_lanes','ceiling','last_adjustment']) assert.equal(key in evidence,false,`capacity evidence has no learned ${key}`);
  console.log('PASS adaptive_lanes retired: true refused, false loads, expiries leave the configured cap unchanged');
} finally {
  try { s?.close?.(); } catch {}
  rmSync(dir,{recursive:true,force:true});
}
