#!/usr/bin/env node
// A-26 (v3 P2 "Explicit commitments"): pacing requires independent attributable samples and an improvement on the
// preregistered workload. The shipped server therefore never changes a worker's pull width at runtime. This test pins
// that behaviourally (capacity_feedback, retry-after and repeated outcomes leave the advice identical) and structurally
// (no module reachable from the entry points imports createPullPacing).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const WIRED='runtime pacing adaptation is wired; v3 P2 requires a refusal path without independent attributable samples and a preregistered improvement (A-26)';

// Structural half. Static imports are walked from both entry points. server.mjs legitimately imports the pure helpers
// of pull-pacing.mjs (constants, ownerBoundPullWorker, describePullOffer), so the module itself may be reachable; the
// stateful adapter createPullPacing, which learns width from samples, may not be imported by anything reachable.
function staticImports(file) {
  const source=fs.readFileSync(file,'utf8').replace(/\/\*[\s\S]*?\*\/|(^|[^:'"`])\/\/.*$/gm,'$1');
  const found=[];
  for(const m of source.matchAll(/\b(?:import|export)\s*(?:([\w$*{}\s,]+?)\s*from\s*)?['"]([^'"]+)['"]/g)) found.push({spec:m[2],clause:m[1]??''});
  return found;
}
function reachable(entries) {
  const seen=new Map(),stack=[...entries];
  while(stack.length) {
    const file=stack.pop();
    if(seen.has(file)) continue;
    const imports=staticImports(file);
    seen.set(file,imports);
    for(const {spec} of imports) if(spec.startsWith('.')) {
      const target=path.resolve(path.dirname(file),spec);
      if(fs.existsSync(target)&&fs.statSync(target).isFile()) stack.push(target);
    }
  }
  return seen;
}
const flagged=clause=>/createPullPacing/.test(clause)||/^\*|^[\w$]+\s*(,|$)/.test(clause.trim());
function pacingAdapterImporters(entries) {
  const pacing=path.join(repo,'src/pull-pacing.mjs'),bad=[];
  for(const [file,imports] of reachable(entries)) for(const {spec,clause} of imports) {
    if(!spec.startsWith('.')||path.resolve(path.dirname(file),spec)!==pacing) continue;
    // A namespace, default or re-export-all import can reach createPullPacing without naming it.
    if(flagged(clause)||clause==='') bad.push(path.relative(repo,file));
  }
  return bad;
}
{
  const entries=['bin/dalan.mjs','src/server.mjs'].map(file=>path.join(repo,file));
  const graph=reachable(entries);
  assert.ok(graph.has(entries[0])&&graph.has(entries[1])&&graph.size>5,'import walk found the entry modules');
  assert.deepEqual(pacingAdapterImporters(entries),[],WIRED);
  // The walker must be able to see a violation: a named, namespace or default import of the adapter is flagged.
  assert.ok(flagged('{ createPullPacing, maxBatchPull }')&&flagged('* as pacing')&&flagged('pacing')&&!flagged('{ describePullOffer, maxBatchPull, ownerBoundPullWorker }'));
  console.log('PASS no module reachable from bin/dalan.mjs or src/server.mjs imports createPullPacing');
}

// Behavioural half: a real server on an isolated temp bridge.
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'pull-width-unchanged-'));
const env={...fixtureEnv(home),HOME:home,DALAN_CATALOG_PROFILE:'batch-claim-v1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'300000'};
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify({max_claimed_outer_assignments:8,worker_lane_capacity:8}),{mode:0o600});
const server=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});
let output='',errors='',exited=false,port,secret,call=0;
const closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
server.stderr.on('data',b=>errors+=b);
function admin(route,body,headers={}) {
  return new Promise((resolve,reject)=>{
    const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method:'POST',headers:{'content-type':'application/json',...headers}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(b)}));});q.on('error',reject);q.end(JSON.stringify(withConsumer(route,body)));
  });
}
async function rpc(name,args={}) {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name,arguments:args}})});
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
const submit=id=>admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)});
// Everything a pull reply says about how much to take or whether to wait. Counters of ready work are held constant by the
// driver, so any difference is the server changing its advice.
const advice=reply=>{
  const {evidence,...rest}=reply;
  return {
    width:{next_action:reply.next_action,recommended_claims:reply.recommended_claims,demand_source:reply.demand_source,free_lanes:reply.free_lanes,ready_queued:reply.ready_queued,evidence},
    holds:Object.fromEntries(Object.entries(rest).filter(([key])=>/hold|retry|backoff|wait|pause|defer|until|delay/i.test(key))),
  };
};
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const op={'x-operator-key':fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim()};
  assert.equal((await admin('/pool',{op:'set_width',pool:'dot',width:8,evidence:'fixture: eight jobs start from one poll',generation:0},op)).status,200);
  for(let i=0;i<8;i++) assert.equal((await submit('req_width_base_'+i)).status,200);
  // Two pulls shapes: demand declared by the worker, and absent demand (where the server's own advice applies).
  const pulls=async()=>({undeclared:advice(parse(await rpc('list_pending'))),declared:advice(parse(await rpc('list_pending',{free_slots:4})))});
  const baseline=await pulls();
  assert.ok(baseline.undeclared.width.recommended_claims>=1,'baseline offers work: '+JSON.stringify(baseline));
  assert.equal(baseline.declared.width.recommended_claims,4);
  assert.deepEqual(baseline.undeclared.holds,{},'baseline carries no hold');
  assert.deepEqual(baseline.declared.holds,{},'baseline carries no hold');
  console.log('baseline',JSON.stringify(baseline));

  // Each cycle takes one job and returns it with the capacity signal, then adds one so ready work is unchanged.
  const signals=[['capacity_rate_limited',30000],['capacity_rate_limited',900000],['capacity_rate_limited',0],['capacity_rate_limited',60000],
    ['capacity_unavailable'],['capacity_rate_limited',120000],['capacity_unavailable'],['capacity_rate_limited',300000]];
  let n=0;
  for(const [capacity_feedback,retry_after_ms] of signals) {
    const grant=parse(await rpc('claim',{next:1,claimant:'fixture-width',acquisition_id:'width-cycle-'+n})).claims[0];
    assert.ok(grant,'cycle '+n+' claimed a job');
    parse(await rpc('finish',{request_id:grant.request_id,claim_id:grant.claim_id,outcome:'completed',result:'done',capacity_feedback,...(retry_after_ms===undefined?{}:{retry_after_ms})}));
    assert.equal((await submit('req_width_refill_'+n)).status,200);
    assert.deepEqual(await pulls(),baseline,`pull advice changed after ${capacity_feedback}${retry_after_ms===undefined?'':' retry_after_ms='+retry_after_ms} (cycle ${n}); ${WIRED}`);
    n++;
  }
  // A rate-limit signal without a completed outcome is also inert.
  const grant=parse(await rpc('claim',{next:1,claimant:'fixture-width',acquisition_id:'width-cycle-failed'})).claims[0];
  parse(await rpc('finish',{request_id:grant.request_id,claim_id:grant.claim_id,outcome:'failed',result:'rate limited',capacity_feedback:'capacity_rate_limited',retry_after_ms:900000}));
  assert.equal((await submit('req_width_refill_failed')).status,200);
  assert.deepEqual(await pulls(),baseline,`pull advice changed after a failed finish with capacity_rate_limited; ${WIRED}`);
  console.log(`PASS ${n+1} capacity signals leave pull width, batch size and holds identical to the baseline`);
} finally {
  if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
  fs.rmSync(home,{recursive:true,force:true});
}
