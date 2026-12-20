import assert from 'node:assert/strict';
import test from 'node:test';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import {request} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {defaultPath} from '../src/paths.mjs';
import {policyDigest} from '../src/submission-policy.mjs';

test('HTTP submit records rejected attempts separately and atomically preserves the admitted policy',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-admission-http-'));
  const config=defaultPath(home,'.config/dot-bridge');
  const data=defaultPath(home,'.local/share/dot-bridge');
  fs.mkdirSync(config,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{local:{connections:[{issuer:'https://fixture.invalid',subject:'local',client_id:'fixture'}],repos:[]}}}),{mode:0o600});
  const fixturePolicy={version:1,sensitive_paths:['fixture-private'],exceptions:[],sandbox_source_exemptions:[]};
  fs.writeFileSync(path.join(config,'submission-policy.json'),JSON.stringify(fixturePolicy),{mode:0o600});
  const child=spawn(process.execPath,['--input-type=module','-e',"import {main} from './src/server.mjs'; await main({loopbackOnly:true});"],{
    env:{...process.env,HOME:home,DALAN_HOME:home,DALAN_PORT:'0',DALAN_BIND_HOST:'127.0.0.1',
      DALAN_LOOPBACK_PROBE_MS:'0',DALAN_DEV_ALLOW_UNAUTHENTICATED:'1',DALAN_TRUST_PROXY:''},stdio:['ignore','pipe','pipe']});
  const closed=once(child,'close');
  let output='',diagnostics='';
  child.stderr.on('data',b=>diagnostics=(diagnostics+b).slice(-2400));
  try {
    const socketPath=await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(new Error('fixture admin socket unavailable: '+diagnostics)),6000);
      child.once('close',()=>{clearTimeout(timeout);reject(new Error('fixture exited before admin listen: '+diagnostics));});
      child.once('error',error=>{clearTimeout(timeout);reject(error);});
      child.stdout.on('data',b=>{
        output=(output+b).slice(-4000);const m=/^admin socket (.+)\r?$/m.exec(output);
        if(m){clearTimeout(timeout);resolve(m[1]);}
      });
    });
    const operator=fs.readFileSync(path.join(config,'operator.key'),'utf8').trim();
    const owner='fixture-owner-proof';
    const call=(route,body,authorized=true)=>new Promise((resolve,reject)=>{
      const req=request({socketPath,path:route,method:body?'POST':'GET',headers:body?
        {'content-type':'application/json',...(authorized?{'x-operator-key':operator}:{})}:
        {'x-owner-capability':owner}},res=>{
        const chunks=[];res.on('data',b=>chunks.push(b));res.on('error',reject);
        res.on('end',()=>{try{resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())});}catch(error){reject(error);}});
      });
      req.on('error',reject);req.setTimeout(4000,()=>req.destroy(new Error('fixture request timeout')));
      req.end(body?JSON.stringify(body):undefined);
    });
    const id='admission-http-fixture';
    const good={worker:'local',execution:'none',consumer:'owner-digest',delivery:'none',owner_token:owner,
      assignment:{schema_version:1,request_id:id,brief:'Summarize the fixture.',inputs:[],execution_scope:'read-only',expected_output:'brief report'}};
    const clarify={...good,assignment:{...good.assignment,scope_paths:['fixture.md']}};
    const reject={...good,assignment:{...good.assignment,brief:'word '.repeat(30000)}};
    const preview=await call('/submit-preview',clarify);assert.equal(preview.body.verdict,'clarify');
    await call('/submit',clarify,false);
    const declined=await call('/submit',clarify);assert.equal(declined.body.verdict,'clarify');
    const rejected=await call('/submit',reject);assert.equal(rejected.body.verdict,'reject');
    const accepted=await call('/submit',good);assert.equal(accepted.status,200,JSON.stringify(accepted.body));

    const changed={...fixturePolicy,sensitive_paths:['different-fixture']};
    fs.writeFileSync(path.join(config,'submission-policy.json'),JSON.stringify(changed),{mode:0o600});
    const replay=await call('/submit',good);assert.equal(replay.status,200,JSON.stringify(replay.body));
    assert.equal(replay.body.duplicate,true);
    const read=await call('/get?id='+id);assert.equal(read.status,200,JSON.stringify(read.body));
    assert.equal(read.body.admission_record.verdict,'admissible');
    assert.equal(read.body.admission_record.disposition,'stored');
    assert.equal(read.body.admission_record.policy_digest,policyDigest(fixturePolicy));
    const db=new DatabaseSync(path.join(data,'bridge.db'),{readOnly:true});
    try {
      const attempts=db.prepare('SELECT verdict,reason_codes FROM submit_admission_attempts WHERE request_id=? ORDER BY rowid').all(id);
      assert.deepEqual(attempts.map(r=>r.verdict),['clarify','reject'],'dry and non-owner calls leave no audit rows');
      assert.ok(attempts.every(row=>JSON.parse(row.reason_codes).length));
      assert.equal(db.prepare('SELECT count(*) n FROM submit_admission_evidence WHERE request_id=?').get(id).n,1);
    } finally{db.close();}
  }finally{child.kill();await closed;fs.rmSync(home,{recursive:true,force:true});}
});
