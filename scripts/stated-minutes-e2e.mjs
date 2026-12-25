#!/usr/bin/env node
// A job whose sender states more minutes than a worker is given never goes to that worker, through the real server, command and agent tools:
//   1. The worker was named: refused at once, nothing stored, the reply names the workers that can take it.
//   2. Several workers were allowed, or none was named: the short-job worker is left out and never sees the job.
//   3. A job without a stated time, or within it, goes there as before. A job that is already stored is not judged again.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID,sign} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {observeHostChecks,unfinishedLook} from '../src/check-readiness.mjs';

const a=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'stable'}});
try {
  await a.init();await a.reset();await a.killServer();
  const issuer=`http://127.0.0.1:${a.jwksPort}/realms/fake`,config=path.join(a.home,'.config/dot-bridge');
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:Object.fromEntries([['brief','W1',[]],['steady','W2',['fixture/steady-only']]].map(([name,subject,repos])=>
    [name,{connections:[{issuer,subject,client_id:'pull-test'}],repos}]))}),{mode:0o600});
  const limits=path.join(config,'limits.json'),kept=fs.existsSync(limits)?JSON.parse(fs.readFileSync(limits,'utf8')):{};
  fs.writeFileSync(limits,JSON.stringify({...kept,worker_longest_stated_minutes:{brief:5}}),{mode:0o600});
  a.token=subject=>{const head=Buffer.from(JSON.stringify({alg:'RS256',kid:'conf',typ:'JWT'})).toString('base64url'),
    body=Buffer.from(JSON.stringify({iss:issuer,aud:'https://dot-bridge.example.test',exp:Math.floor(Date.now()/1000)+3600,sub:subject,azp:'pull-test',scope:'dalan.work'})).toString('base64url');
    return `${head}.${body}.${sign('RSA-SHA256',Buffer.from(`${head}.${body}`),a.privateKey).toString('base64url')}`;};
  await a.startServer();
  const id=()=>`req_${randomUUID()}`;
  const job=(more={},request_id=id())=>({assignment:{schema_version:1,request_id,brief:'say one word',inputs:[],expected_output:'answer',execution_scope:'read-only'},
    execution:'worker',delivery:'none',consumer:'owner-digest',action:'Read the fixture result.',owner_token:'a'.repeat(64),...more});
  const stored=request_id=>a.q('SELECT (SELECT count(*) FROM assignments WHERE request_id=?)+(SELECT count(*) FROM policy_work_orders WHERE request_id=?) n',request_id,request_id)[0].n;

  // 1. Named.
  const long=job({worker:'brief',minutes:12}),refused=await a.admin('POST','/submit',long);
  assert.match(refused.error,/brief takes jobs of up to 5 minutes here, and this job is stated as 12 minutes\. Nothing was queued\. Name another worker \(steady\)/);
  assert.equal(stored(long.assignment.request_id),0);
  const preview=await a.admin('POST','/submit-preview',long);
  assert.equal(preview.value.verdict,'reject');assert.equal(preview.value.reasons[0].code,'stated_minutes_too_long');
  assert.match((await a.admin('POST','/submit',job({worker:'BRIEF',minutes:12}))).error,/takes jobs of up to 5 minutes/,'capitals do not get round it');
  const steady=await a.admin('POST','/submit',{...long,worker:'steady'});
  assert(steady.value,JSON.stringify(steady));
  assert.equal(a.q('SELECT target_worker FROM assignments WHERE request_id=?',long.assignment.request_id)[0].target_worker,'steady');
  assert.equal(JSON.stringify(a.q('SELECT * FROM assignments WHERE request_id=?',long.assignment.request_id)[0]).includes('minutes'),false,'the stated time is not stored and no worker sees it');
  for(const bad of [0,-1,1.5,'12',1441,null]) assert.match((await a.admin('POST','/submit',job({worker:'steady',minutes:bad}))).error,/minutes: must be a whole number/,String(bad));

  // 2. Several allowed.
  const both={version:1,allowed_workers:['brief','steady'],deadline_at:new Date(a.baseMs+3600000).toISOString()};
  const wide=job({routing:both,minutes:12}),sent=await a.admin('POST','/submit',wide);
  assert.deepEqual(sent.value?.excluded_workers,['brief'],JSON.stringify(sent));
  assert.equal(JSON.stringify(await a.mcp('W1','list_pending',{})).includes(wide.assignment.request_id),false,'the short-job worker is not offered it');
  assert((await a.mcp('W1','claim',{request_id:wide.assignment.request_id,claimant:'W1',acquisition_id:'left-out'})).error,'and cannot take it');
  assert.equal((await a.admin('POST','/submit',{...wide,minutes:3})).value.duplicate,true,'sent again with another time: the same job');
  const alone=job({routing:{...both,allowed_workers:['brief']},minutes:12});
  assert.match((await a.admin('POST','/submit',alone)).error,/takes jobs of up to 5 minutes/);assert.equal(stored(alone.assignment.request_id),0);

  // A worker that is left out does not get a say: here it may not see the repository. (The repository does not exist, so the job stops later.)
  const other=job({routing:both,minutes:12});other.assignment.inputs=[{github_repo:'fixture/steady-only',base_sha:'0'.repeat(40)}];
  assert.match((await a.admin('POST','/submit',{...other,minutes:3})).error,/not allowed for worker "brief"/);
  assert.doesNotMatch((await a.admin('POST','/submit',other)).error??'',/"brief"/);

  // 3. As before.
  for(const more of [{},{minutes:5}]) {
    const short=job({worker:'brief',...more});assert((await a.admin('POST','/submit',short)).value);
    assert.equal((await a.admin('POST','/submit',{...short,minutes:30})).value.duplicate,true,'a stored job is not judged again');
    const shared=job({routing:both,...more});assert.deepEqual((await a.admin('POST','/submit',shared)).value.excluded_workers,[]);
  }
  // A job held for an earlier one is refused when it is sent, not when the earlier one ends.
  const held=job({worker:'brief',minutes:12,after:{prior_id:long.assignment.request_id,prior_token:'a'.repeat(64)}});
  assert.match((await a.admin('POST','/submit',held)).error,/takes jobs of up to 5 minutes/);

  // The command and the agent tools.
  const env={...process.env,HOME:a.home,DALAN_HOME:a.home};for(const name of ['CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','T3CODE_THREAD_ID'])delete env[name];
  const run=args=>new Promise(done=>{const child=spawn(process.execPath,['bin/dalan.mjs',...args],{env,stdio:['ignore','pipe','pipe']});
    let out='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>out+=b);child.on('close',code=>done({code,out}));});
  const line=['submit','--execution','none','--consumer','owner-digest','--action','Read it.','--deliver','none','--brief','say one word','--json'];
  // As an agent's own program does it: the pipe stays open until the answer is there.
  const agent=(name,args)=>new Promise((done,fail)=>{const child=spawn(process.execPath,['bin/dalan.mjs','mcp'],{env,stdio:['pipe','pipe','pipe']});let out='',err='';
    child.stderr.on('data',b=>err+=b);child.once('exit',()=>fail(new Error(`dalan mcp ended: ${err}`)));
    child.stdout.on('data',b=>{out+=b;for(const text of out.split('\n').slice(0,-1)){const m=JSON.parse(text);if(m.id===2){done({failed:m.result.isError===true,out:JSON.stringify(m.result.structuredContent)});child.kill('SIGTERM');}}});
    for(const m of [{id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}}},{method:'notifications/initialized'},{id:2,method:'tools/call',params:{name,arguments:args}}])child.stdin.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n');});
  const plain={brief:'say one word',consumer:'owner-digest',action:'Read it.',return_to:'none'};
  const [no,yes,bad,toolNo,toolYes,offerNo,offerYes]=await Promise.all([run([...line,'--worker','brief','--minutes','12']),run([...line,'--worker','steady','--minutes','12']),run([...line,'--worker','steady','--minutes','soon']),
    agent('dalan_submit',{...plain,worker:'brief',minutes:12}),agent('dalan_submit',{...plain,worker:'steady',minutes:12}),
    agent('dalan_work_offer',{assignment:job().assignment,action:'Read it.',return_to:'none',worker:'brief',minutes:12}),agent('dalan_work_offer',{assignment:job().assignment,action:'Read it.',return_to:'none',worker:'steady',minutes:12})]);
  assert.notEqual(no.code,0);assert.match(no.out,/takes jobs of up to 5 minutes/);assert.match(no.out,/steady/);
  assert.equal(yes.code,0,yes.out);assert.notEqual(bad.code,0);assert.match(bad.out,/minutes: must be a whole number/);
  assert(toolNo.failed);assert.match(toolNo.out,/takes jobs of up to 5 minutes/);assert.match(toolNo.out,/steady/);assert.equal(toolYes.failed,false,toolYes.out);
  assert(offerNo.failed);assert.match(offerNo.out,/stated_minutes_too_long/);assert.match(offerNo.out,/"other_workers":\["steady"\]/,'the agent hears who can take it');assert.doesNotMatch(offerYes.out,/stated_minutes/); // nobody is connected here, so the offer stops later, for that reason

  // The look at a check gets no answer (a busy computer, a slow git): the sender hears why the job is untested. A clear no is not that.
  const input={github_repo:'fixture/repo',base_sha:'0'.repeat(40)};
  const look=kind=>observeHostChecks({inputs:[input],scope_paths:['.'],execution_scope:'implementation'},{input,mirror:process.cwd(),refuse:()=>null,readPinned:()=>kind,
    specs:{default:{id:'default',argv:['true'],prerequisites:{lockfile:'package-lock.json'}}}});
  assert.match(unfinishedLook({observation:look('unknown')}),/could not be read/);assert.equal(unfinishedLook({observation:look('regular')}),null);assert.equal(unfinishedLook({observation:look('absent')}),null);
  // All reads together get five seconds: a later one gets only what is left, and time between the reads does not count.
  let clock=0;const given=[];observeHostChecks({inputs:[input],scope_paths:['.'],execution_scope:'implementation'},{input,mirror:process.cwd(),refuse:()=>{clock+=9000;return null;},now:()=>clock,
    readPinned:(mirror,sha,file,ms)=>{given.push(ms);clock+=Math.min(ms,2400);return 'unknown';},specs:Object.fromEntries(['a','b','c','d'].map(id=>[id,{id,argv:['true'],prerequisites:{lockfile:`${id}.lock`}}]))});
  assert.deepEqual(given,[5000,2600,200]);
  assert.match(unfinishedLook({error:Object.assign(new Error('x'),{code:'ETIMEDOUT'})}),/in time/);assert.equal(unfinishedLook({error:new Error('BLOCKED: no lockfile')}),null);

  // A worker removed while the bridge is still running is not recommended by a stale roster.
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{brief:{connections:[{issuer,subject:'W1',client_id:'pull-test'}],repos:[]}}}),{mode:0o600});
  const afterRemoval=job({worker:'brief',minutes:12}),removedRefusal=await a.admin('POST','/submit',afterRemoval);
  assert.match(removedRefusal.error,/Nothing was queued\. No other worker that may take this job accepts that length\. Cut the job/);
  assert.doesNotMatch(removedRefusal.error,/\(steady\)/);assert.equal(stored(afterRemoval.assignment.request_id),0);

  // Muse, and a job without a time: the reply says that a longer one belongs elsewhere, and names only who was here today and may take it.
  await a.killServer();
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:Object.fromEntries([['muse','W1'],['steady','W2'],['away','W3']].map(([name,subject])=>[name,{connections:[{issuer,subject,client_id:'pull-test'}],repos:[]}]))}),{mode:0o600});
  await a.startServer();await a.mcp('W2','list_pending',{});
  const lengthNote=async more=>{const answer=await a.admin('POST','/submit',job(more));assert(answer.value,JSON.stringify(answer));return answer.value.job_length_note;};
  assert.match(await lengthNote({worker:'muse'}),/^Muse hands a long job back .* give it to another worker \(steady\) or split it\.$/);
  assert.deepEqual([await lengthNote({worker:'muse',minutes:5}),await lengthNote({worker:'steady'})],[undefined,undefined]);
  const offered=await agent('dalan_submit',{...plain,worker:'muse'});
  assert.match(offered.out,/Muse hands a long job back/,offered.out);

  // One worker, and the job names none: also a job that is held for an earlier one.
  await a.killServer();
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{brief:{connections:[{issuer,subject:'W1',client_id:'pull-test'}],repos:[]}}}),{mode:0o600});
  await a.startServer();
  for(const more of [{},{after:{prior_id:long.assignment.request_id,prior_token:'a'.repeat(64)}}]) {
    const sent=job({minutes:12,...more}),answer=await a.admin('POST','/submit',sent);
    assert.match(answer.error,/takes jobs of up to 5 minutes here, and this job is stated as 12 minutes\. Nothing was queued\. No other worker that may take this job accepts that length\. Cut the job/);assert.equal(stored(sent.assignment.request_id),0);
  }
  console.log('PASS a job stated as longer than a worker is given never goes to that worker; everything else is as before');
} finally {await a.close();}
