import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { recordSubmitAdmission } from '../src/admission-accuracy.mjs';
import { ownerReceiptFile } from '../src/paths.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

test('correction admission keeps retries and refusals tied to the earlier job', async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-correction-admission-'));
  const data=path.join(home,'.local/share/dot-bridge');
  fs.mkdirSync(data,{recursive:true,mode:0o700});
  const token='fixture-owner', prior='fixture-original', id='fixture-correction';
  const inputs=[{github_repo:'example/fixture',base_sha:'a'.repeat(40)}];
  const assignment={request_id:id,schema_version:1,objective:'Edit the guide',stop_rule:'The guide is updated',
    expected_output:'A patch',execution_scope:'implementation',inputs};
  const store=new Store(path.join(data,'bridge.db'));
  const first={...assignment,request_id:prior,brief:'Read the guide',execution_scope:'read-only',scope_paths:['docs']};
  store.submit(first,{mode:'none'},null,token);
  const saved={...assignment,brief:'Edit the guide',scope_paths:['docs']};
  store.submit(saved,{mode:'none'},null,token,false,null,'normal',null,saved,null,'dot',null,'none');
  recordSubmitAdmission(store.db,id,null,{verdict:'admissible',scope_diff:{requested:{scope_paths:['docs']},omitted:{requested:0}}});
  const legacy={request_id:'fixture-legacy-correction',schema_version:1,brief:'Update the readme',expected_output:'A patch',
    execution_scope:'implementation',inputs,scope_paths:['.']};
  store.submit(legacy,{mode:'none'},null,token,false,null,'normal',null,legacy,null,'dot','none','none',
    ...Array(8).fill(null),{prior_id:prior,prior_token:token});
  store.settlement.drain();
  store.db.close();
  const receipts=path.join(data,'receipts');
  fs.mkdirSync(receipts,{mode:0o700});
  for(const job of [{request_id:prior,token},{request_id:legacy.request_id,token,delivery:'none',body:JSON.stringify(legacy),revises:prior}])
    fs.writeFileSync(ownerReceiptFile(receipts,job.request_id),JSON.stringify(job),{mode:0o600});
  const config=path.join(home,'.config/dot-bridge');
  fs.mkdirSync(config,{recursive:true});
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{dot:{
    connections:[{issuer:'https://fixture.invalid',subject:'fixture',client_id:'fixture'}],repos:['example/fixture']}}}),{mode:0o600});
  fs.writeFileSync(path.join(config,'submission-policy.json'),JSON.stringify({version:1,sensitive_paths:['docs']}),{mode:0o600});
  const child=spawn(process.execPath,['-e',
    "process.on('disconnect',()=>process.exit(0)); import('./src/server.mjs').then(({main})=>main({loopbackOnly:true}));"],{
    cwd:path.resolve(import.meta.dirname,'..'),
    env:{...process.env,HOME:home,DALAN_HOME:home,DALAN_PORT:'0',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1'},
    stdio:['ignore','pipe','pipe','ipc'],
  });
  const exited=once(child,'exit');
  t.after(async()=>{if(child.connected) child.disconnect();await exited;fs.rmSync(home,{recursive:true,force:true});});
  let output='';
  await new Promise((resolve,reject)=>{
    const collect=chunk=>{output+=chunk;if(output.includes('MCP listening'))resolve();};
    child.stdout.on('data',collect);child.stderr.on('data',collect);
    exited.then(()=>reject(new Error(output)));
  });
  const submit=(job,prior_token)=>new Promise((resolve,reject)=>{
    const body=withConsumer('/submit',{assignment:job,owner_token:token,execution:'none',
      revises:{prior_id:prior,prior_token}});
    const req=http.request({socketPath:path.join(data,'admin.sock'),path:'/submit',method:'POST',headers:{'content-type':'application/json'}},res=>{
      let raw='';res.on('data',chunk=>raw+=chunk);res.on('end',()=>resolve({status:res.statusCode,...JSON.parse(raw)}));
    });
    req.on('error',reject);req.end(JSON.stringify(body));
  });
  const stored=await submit(assignment,'fixture-wrong-token');
  const fresh=await submit({...assignment,request_id:'fixture-free-id'},'fixture-wrong-token');
  assert.equal(fresh.status,400);
  assert.equal(stored.status,400);
  assert.equal(stored.error,fresh.error);

  const {scope_paths:originalScope,...readCorrection}=first;
  const rejected=await submit({...readCorrection,request_id:'fixture-protected-correction'},token);
  assert.equal(rejected.status,400,JSON.stringify({error:rejected.error,reason:rejected.reason,detail:rejected.detail,keys:Object.keys(rejected)}));
  assert.match(rejected.error,/earlier job/);
  assert.equal(rejected.reasons[0].code,'sensitive_path');
  assert.match(rejected.reasons[0].fix,/name the files or directories the correction should read/i);
  assert.doesNotMatch(rejected.error+' '+rejected.reasons[0].fix,/scope_paths/);

  const {scope_paths,...omitted}=legacy;
  const retry=async body=>{
    const cli=spawn(process.execPath,['bin/dalan.mjs','submit','--stdin','--json','--revises',prior,'--worker','dot',
      '--execution','none','--deliver','none','--consumer','owner-digest'],{cwd:path.resolve(import.meta.dirname,'..'),
      env:{...process.env,HOME:home,DALAN_HOME:home},stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='';
    cli.stdout.on('data',chunk=>stdout+=chunk);cli.stderr.on('data',chunk=>stderr+=chunk);
    cli.stdin.end(JSON.stringify(body));
    const [code]=await once(cli,'close');
    return {code,stdout,stderr};
  };
  const repeated=await retry(omitted);
  assert.equal(repeated.code,0,repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).request_id,legacy.request_id);
  assert.equal(JSON.parse(repeated.stdout).duplicate,true);
  assert.match((await retry({...omitted,brief:'Different work'})).stderr,/request_id conflict with local receipt/);
});
