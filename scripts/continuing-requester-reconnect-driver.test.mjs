import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';

test('named bridge and worker only; lost reply recovers across a fresh process without duplicate work',t=>{
  const dir=realpathSync(mkdtempSync(path.join(tmpdir(),'continuing-driver-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const home=path.join(dir,'home'),other=path.join(dir,'other');
  for(const root of [home,other])mkdirSync(root);
  const bytes=Buffer.from('\ufeffCafé ☕\r\n\n  preserve exact whitespace\t\n');
  const sel=path.join(dir,'selected.txt'),plan=path.join(dir,'plan.json'),binary=path.join(dir,'fake-dalan'),log=path.join(home,'calls.jsonl');
  writeFileSync(sel,bytes);
  writeFileSync(path.join(home,'bridge-version'),'0.9.11');
  writeFileSync(path.join(other,'bridge-version'),'0.9.10');
  writeFileSync(binary,`#!${process.execPath}
const assert=require('node:assert/strict');
const fs=require('node:fs');
const rl=require('node:readline');
const env=process.env;
for(const key of ['DOT_ACP_SOCKET','DOT_ACP_SECRET_FILE','DALAN_WORKERS_FILE','DALAN_FOLLOWED','NODE_OPTIONS','XDG_CONFIG_HOME'])assert.equal(env[key],undefined);
assert.equal(env.HOME,env.DALAN_HOME);
assert.equal(env.DALAN_NO_FOLLOW,'1');
if(process.argv[2]==='--version') { console.log('0.9.11'); process.exit(0); }
const root=env.DALAN_REQUESTER_CONTEXT_ROOT,home=env.DALAN_HOME;
assert.equal(process.cwd(),home);
let initialized=false,current=false;
const jobsFile=home+'/jobs.json';
rl.createInterface({input:process.stdin}).on('line',line=>{
  const x=JSON.parse(line);
  const reply=structuredContent=>console.log(JSON.stringify({jsonrpc:'2.0',id:x.id,result:{structuredContent}}));
  if(x.method==='notifications/initialized') {initialized=true; return;}
  if(x.method==='initialize') {console.log(JSON.stringify({jsonrpc:'2.0',id:x.id,result:{protocolVersion:'2025-11-25'}}));return;}
  if(!initialized||x.method!=='tools/call')process.exit(2);
  const {name,arguments:a}=x.params;
  if(name==='dalan_status'){
    current=true;reply({version:fs.readFileSync(home+'/bridge-version','utf8'),by_worker:{qualified:{}}});return;
  }
  assert.ok(current);
  const id=a.assignment?.request_id??a.request_id;
  const exact=a.local_context_file?fs.readFileSync(root+'/'+a.local_context_file).toString('base64'):null;
  fs.appendFileSync(home+'/calls.jsonl',JSON.stringify({pid:process.pid,name,a,exact})+'\\n');
  const jobs=fs.existsSync(jobsFile)?JSON.parse(fs.readFileSync(jobsFile,'utf8')):{};
  if(['dalan_work_offer','dalan_work_follow'].includes(name)){
    assert.equal(a.worker,'qualified');assert.equal(a.execution,'none');assert.equal(a.require_local_context,true);
    assert.ok(!jobs[id],'driver must not resubmit');
    if(a.prior_request_id)assert.equal(jobs[a.prior_request_id],a.subagent_id);
    jobs[id]=a.subagent_id;fs.writeFileSync(jobsFile,JSON.stringify(jobs));
    if(id==='fixture_original')process.exit(0); // committed, but reply is lost
  }else if(id!=='fixture_wrong_id')assert.equal(jobs[id],a.subagent_id);
  if(name==='dalan_work_questions')return reply({request_id:id,questions:[{question_id:'q.fixture:1',prompt:'not printed'},{question_id:'private',purpose:'human_decision'}]});
  if(name==='dalan_work_answer')return reply({request_id:id,question_id:a.question_id,answered:true,answer:'not printed'});
  reply({status:'claimed',request_id:id==='fixture_wrong_id'?'different_id':id,subagent_id:a.subagent_id,cli_receipt:'saved',report:{result:'private synthetic result'}});
});`,{mode:0o700});
  const r='fixture_original',h='sg_'+'B'.repeat(26);
  const defaults={mode:'offer',request_id:r,subagent_id:h,version:'0.9.11',worker:'qualified',context_root:dir,dalan_home:home,binary,
    assignment:{schema_version:1,request_id:r,execution_scope:'read-only',inputs:[],brief:'Review the selected sample.',expected_output:'One bounded observation.'},
    selection:'selected.txt',selection_sha256:createHash('sha256').update(bytes).digest('hex')};
  const call=(opts={},live=true)=>{
    writeFileSync(plan,JSON.stringify({...defaults,...opts}),{mode:0o600});
    const env={...process.env,HOME:other,DALAN_HOME:other,DALAN_FOLLOWED:'1',DOT_ACP_SOCKET:'/fake-override',DOT_ACP_SECRET_FILE:'/fake-override',DALAN_WORKERS_FILE:'/fake-override',XDG_CONFIG_HOME:other,NODE_OPTIONS:'--no-warnings'};
    return spawnSync(process.execPath,[path.join(import.meta.dirname,'continuing-requester-reconnect-driver.mjs'),plan,...(live?['--execute']:[])],{env,encoding:'utf8',timeout:5000});
  };
  assert.equal(call({},false).status,0);
  assert.match(call({version:'0.9.12'}).stderr,/version probe did not match/);
  assert.match(call({dalan_home:other}).stderr,/serving bridge version did not match/);
  assert.match(call({worker:'wrong_profile'}).stderr,/not in the serving bridge profile/);
  assert.match(call({mode:'follow',prior_request_id:r}).stderr,/distinct predecessor/);
  assert.match(call({selection_sha256:'0'.repeat(64)}).stderr,/digest mismatch/);
  assert.ok(!existsSync(log));assert.ok(!existsSync(path.join(other,'calls.jsonl')));
  assert.match(call().stderr,/recover exact IDs/);
  const recovery=call({mode:'recover',require_open:true});
  assert.equal(recovery.status,0);assert.ok(!recovery.stdout.includes('private synthetic result'));
  assert.equal(JSON.parse(recovery.stdout).result_sha256,createHash('sha256').update('private synthetic result').digest('hex'));
  const qs=call({mode:'questions'});
  assert.deepEqual(JSON.parse(qs.stdout).questions,[{question_id:'q.fixture:1',answered:false}]);
  assert.match(call({mode:'answer',question_id:'private',text:'No'}).stderr,/ordinary open question not confirmed/);
  const answer=call({mode:'answer',question_id:'q.fixture:1',text:'Synthetic answer'});
  assert.equal(JSON.parse(answer.stdout).answered,true);assert.ok(!answer.stdout.includes('not printed'));
  const next='fixture_followup';
  assert.equal(call({mode:'follow',request_id:next,prior_request_id:r,assignment:{...defaults.assignment,request_id:next}}).status,0);
  const rows=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(x=>x.name),['dalan_work_offer','dalan_work_recover','dalan_work_questions','dalan_work_questions','dalan_work_questions','dalan_work_answer','dalan_work_follow']);
  assert.equal(new Set(rows.map(x=>x.pid)).size,6);
  assert.equal(rows[0].exact,bytes.toString('base64'));
  assert.equal(rows[1].a.request_id,r);
  assert.equal(rows.at(-1).a.prior_request_id,r);
  assert.ok(rows.every(x=>x.a.subagent_id===h));
  assert.deepEqual(JSON.parse(readFileSync(path.join(home,'jobs.json'),'utf8')),{[r]:h,[next]:h});
  assert.match(call({mode:'recover',request_id:'fixture_wrong_id'}).stderr,/identity mismatch/);
});
