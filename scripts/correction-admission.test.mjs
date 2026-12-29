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
import { withConsumer } from './lib/test-consumer.mjs';

test('a correction with a bad prior token gets the same refusal for either request ID', async t => {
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
  store.settlement.drain();
  store.db.close();
  const config=path.join(home,'.config/dot-bridge');
  fs.mkdirSync(config,{recursive:true});
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{dot:{
    connections:[{issuer:'https://fixture.invalid',subject:'fixture',client_id:'fixture'}],repos:['example/fixture']}}}),{mode:0o600});
  const child=spawn(process.execPath,['--input-type=module','-e',
    "process.on('disconnect',()=>process.exit(0)); await (await import('./src/server.mjs')).main({loopbackOnly:true});"],{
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
  const submit=request_id=>new Promise((resolve,reject)=>{
    const body=withConsumer('/submit',{assignment:{...assignment,request_id},owner_token:token,execution:'none',
      revises:{prior_id:prior,prior_token:'fixture-wrong-token'}});
    const req=http.request({socketPath:path.join(data,'admin.sock'),path:'/submit',method:'POST',headers:{'content-type':'application/json'}},res=>{
      let raw='';res.on('data',chunk=>raw+=chunk);res.on('end',()=>resolve({status:res.statusCode,error:JSON.parse(raw).error}));
    });
    req.on('error',reject);req.end(JSON.stringify(body));
  });
  const stored=await submit(id), fresh=await submit('fixture-free-id');
  assert.equal(fresh.status,400);
  assert.deepEqual(stored,fresh);
});
