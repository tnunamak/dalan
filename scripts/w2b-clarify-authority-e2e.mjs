#!/usr/bin/env node
// Node24. Real server, real HTTP/SQLite Store (protocol-v0 profile). W2b-19: the requester tool's model answer to a clarification needs the
// owner's opt-in (operator key route), exact authority and a budget; an owner answer without the marker is unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

const adapter=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'protocol-v0'}});
const ok=r=>{assert.equal(r.error,undefined,JSON.stringify(r));assert.ok(r.value);return r.value;};
const send=(method,route,body,{owner,operator})=>new Promise((resolve,reject)=>{
  const text=body?JSON.stringify(body):'';
  const req=http.request({socketPath:adapter.socket,method,path:route,headers:{'content-type':'application/json','content-length':Buffer.byteLength(text),
    ...(owner?{'x-owner-capability':owner}:{}),...(operator?{'x-operator-key':operator}:{})}},res=>{
    let out='';res.setEncoding('utf8');res.on('data',c=>out+=c);
    res.on('end',()=>{let j;try{j=JSON.parse(out);}catch{j={raw:out};}resolve(res.statusCode>=400?{error:j.error??out,errorCode:j.code}:{value:j});});
  });
  req.on('error',reject);req.end(text);
});
const sha=text=>createHash('sha256').update(text).digest('hex');
try {
  await adapter.init();await adapter.reset();
  const operator=fs.readFileSync(path.join(adapter.home,'.config/dot-bridge/operator.key'),'utf8').trim();
  async function protocolJob(name) {
    const id=adapter.requestId(name),token=adapter.ownerToken(name);
    const assignment={schema_version:1,request_id:id,brief:`clarify authority fixture ${name}`,inputs:[],execution_scope:'read-only',expected_output:'fixture',
      protocol:{profile:'job-v0',source:'git:BASE',scope:'read:fixture',policy:'P0',destination:'owner-inbox',retain_until_ms:adapter.baseMs+100000}};
    ok(await adapter.admin('POST','/submit',{consumer:'owner-digest',assignment,delivery:'none',owner_token:token,command_key:'submit',assignment}));
    const revision=()=>adapter.q1('SELECT revision FROM claim_command_revisions WHERE job=?',id).revision;
    const grant=ok(await adapter.mcp('W1','claim',{request_id:id,claimant:'W1',acquisition_id:`acq-${name}`,lease_ms:60000,command_key:'claim',expected_revision:revision()}));
    ok(await adapter.mcp('W1','ask_question',{request_id:id,claim_id:grant.claim_id,question_id:'C1',text:'Which branch?',command_key:'ask-C1',expected_revision:revision(),epoch:grant.epoch}));
    return {id,token,grant,revision};
  }
  const j=await protocolJob('model');
  const body=(text,key,extra={})=>({id:j.id,question_id:'C1',text,command_key:key,expected_revision:j.revision(),answered_by:'model',
    authority:{request_id:j.id,question_id:'C1',epoch:j.grant.epoch,answer_digest:sha(text)},...extra});
  // default off: refused, nothing stored
  let r=await send('POST','/answer',body('main','m1'),{owner:j.token});
  assert.match(r.error??'',/model_answer_not_opted_in/,JSON.stringify(r));
  assert.equal(adapter.q1('SELECT answered_at FROM job_questions WHERE request_id=? AND question_id=?',j.id,'C1').answered_at,null);
  // the opt-in route needs the operator key; the owner capability alone is refused
  assert.ok((await send('POST','/clarification-optin',{enabled:true},{owner:j.token})).error);
  assert.equal(ok(await send('GET','/clarification-optin',null,{operator})).model_may_answer_clarifications,false);
  assert.equal(ok(await send('POST','/clarification-optin',{enabled:true},{operator})).model_may_answer_clarifications,true);
  // wrong authority refused, exact authority accepted
  r=await send('POST','/answer',body('main','m2',{authority:{request_id:j.id,question_id:'C1',epoch:j.grant.epoch,answer_digest:sha('other')}}),{owner:j.token});
  assert.match(r.error??'',/model_answer_authority_mismatch/);
  assert.equal(ok(await send('POST','/answer',body('main','m3'),{owner:j.token})).answered,true);
  assert.equal(adapter.q1('SELECT count(*) n FROM w2_clarify_answers WHERE request_id=?',j.id).n,1);
  console.log('w2b-clarify-authority-e2e: ok');
} finally { await adapter.close?.(); }
