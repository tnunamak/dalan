#!/usr/bin/env node
// An agent session with thousands of jobs reads its inbox in requests of up to 500 jobs. The bridge answered such a request in
// one piece, about 1 ms for each job, and every other call waited behind it. Real bridge with the statement spy: another
// request's statements must appear between the first and the last statement of the inbox request.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildStatusCostFixture, LIVE_SHAPE } from './lib/status-cost-fixture.mjs';
import { dataDir, diskHome, prepareHome, startStatusBridge, timedGet } from './lib/status-server.mjs';

const JOBS=300, home=diskHome('dalan-states-give-way-');
prepareHome(home);
const file=join(dataDir(home),'bridge.db');
buildStatusCostFixture(file,{shape:{...LIVE_SHAPE,finished:JOBS,cancelled:0,queued:0,claimed:0,wakes:0,payloadBytes:200,resultBytes:100}});
const db=new DatabaseSync(file);
db.function('w1_store_witness',()=>1);
db.prepare('UPDATE assignments SET owner_hash=?').run(createHash('sha256').update('fixture-owner').digest('hex'));
db.close();
const items=Array.from({length:JOBS},(_,i)=>({id:`req_fixture_${String(i).padStart(6,'0')}`,capability:'fixture-owner'}));

const bridge=await startStatusBridge(home);
const post=(path,body)=>new Promise((resolve,reject)=>{
  const req=http.request({socketPath:bridge.socket,path,method:'POST',headers:{'content-type':'application/json'}},res=>{
    let text=''; res.on('data',part=>{text+=part;}).on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}));
  });
  req.on('error',reject).end(JSON.stringify(body));
});
let log,reply;
try {
  let done=false;
  const states=post('/owner-states',{items}).finally(()=>{done=true;});
  while(!done) await timedGet(bridge.socket,'/get?id=req_fixture_000001&peek=1');
  reply=await states;
} finally { log=await bridge.stop(); }

assert.equal(reply.status,200,JSON.stringify(reply.body).slice(0,300));
assert.deepEqual(reply.body.states.map(row=>[row.request_id,row.status]),items.map(({id})=>[id,'finished']),'every job is answered, in the order asked');
const paths=log.map(row=>row.path), first=paths.indexOf('/owner-states'), last=paths.lastIndexOf('/owner-states');
const between=new Set(log.slice(first,last).filter(row=>row.path!=='/owner-states').map(row=>row.request));
assert.ok(between.size>=3,`${between.size} other requests were served while the inbox request ran`);
console.log(`PASS ${between.size} other requests were served while the states of ${JOBS} jobs were read`);
