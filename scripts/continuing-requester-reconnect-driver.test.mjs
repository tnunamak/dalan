import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';

test('dry-run spawns nothing; three fresh clients preserve original and follow-up identities',t=>{
  const dir=realpathSync(mkdtempSync(path.join(tmpdir(),'continuing-driver-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const bytes=Buffer.from('\ufeffCafé ☕\r\n\n  preserve exact whitespace\t\n');
  const sel=path.join(dir,'selected.txt'),plan=path.join(dir,'plan.json'),binary=path.join(dir,'fake-dalan'),log=path.join(dir,'calls.jsonl');
  writeFileSync(sel,bytes);
  writeFileSync(binary,`#!${process.execPath}
const fs=require('node:fs');
const rl=require('node:readline');
if(process.argv[2]==='--version') { console.log('0.9.11'); process.exit(0); }
const root=process.env.DALAN_REQUESTER_CONTEXT_ROOT;
let initialized=false;
rl.createInterface({input:process.stdin}).on('line',line=>{
  const x=JSON.parse(line);
  if(x.method==='notifications/initialized') {initialized=true; return;}
  if(x.method==='initialize') {console.log(JSON.stringify({jsonrpc:'2.0',id:x.id,result:{protocolVersion:'2025-11-25'}}));return;}
  if(!initialized||x.method!=='tools/call')process.exit(2);
  const a=x.params.arguments;
  const id=a.assignment?.request_id??a.request_id;
  const exact=a.local_context_file?fs.readFileSync(root+'/'+a.local_context_file).toString('base64'):null;
  fs.appendFileSync(root+'/calls.jsonl',JSON.stringify({pid:process.pid,name:x.params.name,a,exact})+'\\n');
  console.log(JSON.stringify({jsonrpc:'2.0',id:x.id,result:{structuredContent:{status:'claimed',request_id:id==='fixture_wrong_id'?'different_id':id,subagent_id:a.subagent_id}}}));
});`,{mode:0o700});
  const r='fixture_original',h='sg_'+'B'.repeat(26);
  const defaults={mode:'offer',request_id:r,subagent_id:h,version:'0.9.11',context_root:dir,binary,
    assignment:{schema_version:1,request_id:r,execution_scope:'read-only',inputs:[],brief:'Review the selected sample.',expected_output:'One bounded observation.'},
    selection:'selected.txt',selection_sha256:createHash('sha256').update(bytes).digest('hex')};
  const call=(opts={},live=true)=>{
    writeFileSync(plan,JSON.stringify({...defaults,...opts}),{mode:0o600});
    return spawnSync(process.execPath,[path.join(import.meta.dirname,'continuing-requester-reconnect-driver.mjs'),plan,...(live?['--execute']:[])],{encoding:'utf8',timeout:5000});
  };
  assert.equal(call({},false).status,0);assert.ok(!existsSync(log));
  assert.match(call({version:'0.9.12'}).stderr,/version probe did not match/);assert.ok(!existsSync(log));
  assert.match(call({mode:'follow',prior_request_id:r}).stderr,/distinct predecessor/);assert.ok(!existsSync(log));
  assert.match(call({selection_sha256:'0'.repeat(64)}).stderr,/digest mismatch/);assert.ok(!existsSync(log));
  assert.equal(call().status,0);
  assert.equal(call({mode:'recover',require_open:true}).status,0);
  const next='fixture_followup';
  assert.equal(call({mode:'follow',request_id:next,prior_request_id:r,assignment:{...defaults.assignment,request_id:next}}).status,0);
  const rows=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(x=>x.name),['dalan_work_offer','dalan_work_recover','dalan_work_follow']);
  assert.equal(new Set(rows.map(x=>x.pid)).size,3);
  assert.equal(rows[0].a.require_local_context,true);
  assert.equal(rows[0].exact,bytes.toString('base64'));
  assert.equal(rows[1].a.request_id,r);
  assert.equal(rows[2].a.prior_request_id,r);
  assert.ok(rows.every(x=>x.a.subagent_id===h));
  assert.match(call({mode:'recover',request_id:'fixture_wrong_id'}).stderr,/identity mismatch/);
});
