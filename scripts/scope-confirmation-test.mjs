#!/usr/bin/env node
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('fixture.invalid');
// v3 W6.2 fallback (ledger W6a-24): a requester's job inside the standing scope is admitted with no click; a job outside it is
// held as confirmation_required until the owner confirms that exact preview revision. Local-only; the gh binary is never run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { migrateScopeConfirmations, requireConfirmation, scopeSnapshot, scopeConfirmationProof, settleConfirmation, CONFIRMATION_TTL_MS } from '../src/scope-confirmation.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
import { markTestHuman, TEST_HUMAN_FLAG } from '../src/human-confirmation.mjs';

import { entryRouteHeader } from '../src/requester-route.mjs';
const ownerSecret='fixture independent home secret 123456789';
const proofFor=(preview,decision='confirm')=>({secret:ownerSecret,role:'owner',proof:scopeConfirmationProof(ownerSecret,preview,decision)});
const repo=path.resolve(new URL('..',import.meta.url).pathname);
const scratch=path.join(os.homedir(),'.tmp');fs.mkdirSync(scratch,{recursive:true});
const home=fs.mkdtempSync(path.join(scratch,'scope-confirmation-'));
const config=path.join(home,'.config/dalan'),data=path.join(home,'.local/share/dalan');
const workersFile=path.join(config,'workers.json'),fixture=path.join(home,'fixture'),bin=path.join(home,'bin');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// Expiry has no wall-clock wait: the module takes the time it is given.
{
  const db=new DatabaseSync(':memory:');migrateScopeConfirmations(db);
  const payload={request_id:'req_unit_expiry',brief:'b',inputs:[{github_repo:'acme/other',base_sha:'a'.repeat(40)}],expected_output:'e',execution_scope:'read-only'};
  const snap=scopeSnapshot({payload,worker:'alpha',delivery:'none',disclosure:null,execution:'none',exceeds:['repo']});
  const T=1_800_000_000_000,stamp=()=>new Date(T).toISOString(),owner='o'.repeat(64);
  const first=requireConfirmation(db,{snapshot:snap,ownerHash:owner,nowMs:T,stamp});
  assert.equal(first.admitted,false);assert.equal(first.error.code,'confirmation_required');
  assert.equal(requireConfirmation(db,{snapshot:snap,ownerHash:owner,nowMs:T+1000,stamp}).error.confirmation.expires_at,first.error.confirmation.expires_at,'same preview keeps one expiry');
  assert.throws(()=>settleConfirmation(db,{requestId:payload.request_id,revision:snap.revision,decision:'confirm',nowMs:T+CONFIRMATION_TTL_MS,stamp,evidence:proofFor(first.error.confirmation)}),
    error=>error.code==='confirmation_stale'&&/no job was created/.test(error.message),'a timed-out preview cannot be confirmed');
  const again=requireConfirmation(db,{snapshot:snap,ownerHash:owner,nowMs:T+CONFIRMATION_TTL_MS+1,stamp});
  assert.equal(again.error.code,'confirmation_required','after the timeout the same job is presented again, not admitted');
  assert.deepEqual(db.prepare('SELECT state FROM scope_confirmations ORDER BY id').all().map(row=>row.state),['expired','pending']);
  assert.throws(()=>db.prepare("UPDATE scope_confirmations SET revision='x'").run(),/immutable/);
  const confirmed=settleConfirmation(db,{requestId:payload.request_id,revision:snap.revision,decision:'confirm',nowMs:T+CONFIRMATION_TTL_MS+2,stamp,evidence:proofFor(again.error.confirmation)});
  assert.equal(confirmed.state,'confirmed');
  assert.equal(requireConfirmation(db,{snapshot:snap,ownerHash:'p'.repeat(64),nowMs:T+CONFIRMATION_TTL_MS+3,stamp}).admitted,false,'another owner token cannot use this confirmation');
  db.close();
}

const declaration={operator:'Fixture operator',provider:'Provider A',data_categories:['assignment','results'],retention:'30 days',training:'not used',terms:'Terms v1'};
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...publicKey.export({format:'jwk'}),kid:'scope-fixture',alg:'RS256',use:'sig'};
const jwks=http.createServer((_req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({keys:[jwk]}));});
await new Promise(resolve=>jwks.listen(0,'127.0.0.1',resolve));
const issuer='http://127.0.0.1:'+jwks.address().port+'/realm',audience='https://fixture.invalid/mcp';
function token(worker) {
  const h=Buffer.from(JSON.stringify({alg:'RS256',kid:jwk.kid})).toString('base64url');
  const c=Buffer.from(JSON.stringify({iss:issuer,aud:audience,exp:Math.floor(Date.now()/1000)+3600,
    sub:'owner',azp:worker,scope:'dot-bridge.read dot-bridge.work'})).toString('base64url');
  const message=h+'.'+c;return message+'.'+sign('RSA-SHA256',Buffer.from(message),privateKey).toString('base64url');
}
const env={...process.env};
for(const key of Object.keys(env))if(key.startsWith('DALAN_')||key.startsWith('DOT_BRIDGE_'))delete env[key];
Object.assign(env,{HOME:home,DALAN_HOME:home,NODE_ENV:'test',DALAN_PORT:'0',DALAN_BIND_HOST:'127.0.0.1',
  DALAN_AUTH_MODE:'oauth',DALAN_TEST_OAUTH:'1',DALAN_ENABLE_WORKSPACE:'0',DALAN_CATALOG_PROFILE:'stable',
  DALAN_GITHUB_URL_ACME_PROJECT:fixture,DOT_BRIDGE_GITHUB_URL_ACME_PROJECT:fixture,
  DALAN_GITHUB_URL_ACME_OTHER:fixture,DOT_BRIDGE_GITHUB_URL_ACME_OTHER:fixture,DALAN_ALLOW_PRIVATE_WEBHOOKS:'1',PATH:bin+path.delimiter+process.env.PATH});
// A person at a terminal: runs a command on one, answers its first question, prints exit code and screen.
const TERMINAL=`
import json,os,pty,re,select,subprocess,sys,time
ours,its=pty.openpty()
p=subprocess.Popen(json.loads(sys.argv[1]),stdin=its,stdout=its,stderr=its,start_new_session=True);os.close(its)
seen=b"";said=False;end=time.monotonic()+50
while time.monotonic()<end:
    if select.select([ours],[],[],.1)[0]:
        try:part=os.read(ours,65536)
        except OSError:break
        if not part:break
        seen+=part
        if not said and re.search(rb"type the first [^\\n]*: (\\x1b\\[[0-9;]*[A-Z])*$",seen):said=True;os.write(ours,(sys.argv[2]+"\\r").encode())
    elif p.poll() is not None:break
try:code=p.wait(timeout=5)
except subprocess.TimeoutExpired:p.kill();code=p.wait()
print(json.dumps({"code":code,"screen":seen.decode(errors="replace").replace("\\r","")}))
`;
let server,db,port,secret,operatorKey,stderr='',exited=false;
function git(args){const r=spawnSync('git',args,{env,encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();}
function admin(route,body,headers={},method='POST') {return new Promise((resolve,reject)=>{
  const req=http.request({socketPath:path.join(data,'admin.sock'),path:route,method,headers:{'content-type':'application/json',...headers}},res=>{
    let text='';res.on('data',x=>text+=x);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}));
  });req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(withConsumer(route,body)));
});}
async function rpc(name,args,worker='alpha') {
  const response=await fetch('http://127.0.0.1:'+port+'/'+secret+'/mcp',{method:'POST',
    headers:{authorization:'Bearer '+token(worker),'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}})});
  const body=await response.json();if(body.error)return {error:body.error.message};
  if(body.result?.isError)return {error:body.result.content[0].text};
  return JSON.parse(body.result.content[0].text);
}
let sha;
const job=(id,inputs=[],brief='CANARY inspect the fixture.')=>({schema_version:1,request_id:id,brief,
  inputs,expected_output:'Fixture findings.',execution_scope:'read-only',...(inputs.length?{scope_paths:['README.md']}:{}),
  prepared_at:new Date(Date.now()-1000).toISOString(),valid_until:new Date(Date.now()+3600000).toISOString()});
const repoJob=(id,name,brief)=>job(id,[{github_repo:name,base_sha:sha}],brief);
const submit=(a,extra={})=>admin('/submit',{assignment:a,owner_token:'owner-'+a.request_id,worker:'alpha',delivery:'none',...extra});
const count=(table,id)=>db.prepare('SELECT count(*) n FROM '+table+' WHERE request_id=?').get(id).n;
const states=id=>db.prepare('SELECT state FROM scope_confirmations WHERE request_id=? ORDER BY id').all(id).map(row=>row.state);
const operator=()=>({'x-operator-key':operatorKey});
const ownerHeaders=id=>({...operator(),...entryRouteHeader(ownerSecret,'cli',id)});
const readHeld=id=>admin('/confirmation?id='+id,undefined,ownerHeaders(id),'GET');
const confirm=async(id,revision,headers,decision='confirm')=>{
  const held=headers?null:(await readHeld(id)).body.confirmation;
  return admin('/confirmation',{id,revision,decision},headers??{...ownerHeaders(id),'x-dalan-scope-confirmation':scopeConfirmationProof(ownerSecret,held,decision)});
};
try {
  fs.mkdirSync(config,{recursive:true});fs.mkdirSync(bin);
  fs.writeFileSync(path.join(config,'acp-secret'),ownerSecret,{mode:0o600});
  fs.writeFileSync(workersFile,JSON.stringify({default_execution:'worker',workers:{
    alpha:{connections:[{issuer,subject:'owner',client_id:'alpha'}],repos:['acme/project']}}}),{mode:0o600});
  fs.writeFileSync(path.join(config,'oauth.env'),'OAUTH_ISSUER='+issuer+'\nOAUTH_AUDIENCE='+audience+
    '\nOAUTH_JWKS_URI=http://127.0.0.1:'+jwks.address().port+'/jwks\nOAUTH_ALLOWED_SUBJECTS=owner\n',{mode:0o600});
  git(['init','-q',fixture]);git(['-C',fixture,'config','user.name','Fixture']);
  git(['-C',fixture,'config','user.email','fixture@example.test']);
  fs.writeFileSync(path.join(fixture,'README.md'),'fixture\n');git(['-C',fixture,'add','README.md']);
  git(['-C',fixture,'commit','-qm','fixture']);sha=git(['-C',fixture,'rev-parse','HEAD']);
  server=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
  let stdout='';server.stdout.on('data',x=>{stdout+=x;const m=/MCP listening on (?:0\.0\.0\.0|127\.0\.0\.1):(\d+)/.exec(stdout);if(m)port=Number(m[1]);});
  server.stderr.on('data',x=>stderr+=x);server.once('exit',()=>{exited=true;});
  for(let i=0;i<800&&!port&&!exited;i++)await sleep(25);assert.ok(port,stderr);
  secret=fs.readFileSync(path.join(config,'env'),'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  operatorKey=fs.readFileSync(path.join(config,'operator.key'),'utf8').trim();
  db=new DatabaseSync(path.join(data,'bridge.db'),{readOnly:true});

  // v3:628 standing scope, no click: a text job and a job on the granted repository are admitted with no hold.
  for(const a of [job('req_scope_text'),repoJob('req_scope_granted','acme/project')]) {
    const s=await submit(a);assert.equal(s.status,200,JSON.stringify(s.body));
    assert.equal(count('assignments',a.request_id),1);assert.equal(count('scope_confirmations',a.request_id),0,'no preview is raised inside the scope');
  }

  // The owner is never asked about a job that is refused afterwards for its length.
  const long=await submit(repoJob('req_scope_long','acme/other','Read the notes. '.repeat(4097)));
  assert.ok(long.status>=400,JSON.stringify(long.body));assert.notEqual(long.body.code,'confirmation_required');
  assert.match(long.body.error,/brief: 65552 UTF-8 bytes exceeds 65536/);assert.deepEqual(states('req_scope_long'),[],'nothing is held');

  // v3:649 "show confirmation_required ... exact normalized task ... worker, recipients, scopes, cost ceiling, expiry, operation".
  const held=repoJob('req_scope_held','acme/other','CANARY ungranted repository.');
  const first=await submit(held);
  assert.equal(first.status,409,JSON.stringify(first.body));assert.equal(first.body.code,'confirmation_required');
  assert.equal(first.body.error,'The exact preview needs owner confirmation.');assert.equal(first.body.request_certainty,'declined');
  const preview=first.body.confirmation,snap=preview.snapshot;
  assert.equal(preview.state,'pending');assert.match(preview.revision,/^sha256:[a-f0-9]{64}$/);assert.equal(snap.revision,preview.revision);
  assert.equal(snap.operation,'submit');assert.equal(snap.operation_id,held.request_id);assert.equal(snap.worker,'alpha');
  assert.deepEqual(snap.recipients,{deliver:'none'});assert.deepEqual(snap.scopes.repositories,['acme/other']);
  assert.deepEqual(snap.exceeds,['repo']);assert.equal(snap.cost_ceiling,null);assert.equal(snap.valid_until,held.valid_until);
  assert.match(snap.task_digest,/^sha256:[a-f0-9]{64}$/);assert.ok(Date.parse(preview.expires_at)>Date.now());
  assert.ok(!JSON.stringify(first.body).includes('CANARY'),'the preview carries a digest of the task, not the text');
  assert.equal(count('assignments',held.request_id),0,'held means no job');assert.deepEqual(states(held.request_id),['pending']);
  const same=await submit(held);assert.equal(same.body.confirmation.revision,preview.revision,'the same request shows the same preview');
  assert.deepEqual(states(held.request_id),['pending'],'and raises no second hold');
  // The owner reads it with the operator key.
  const read=await readHeld(held.request_id);
  assert.equal(read.body.confirmation.revision,preview.revision);

  // The requester's own credential cannot confirm its own hold.
  for(const headers of [{},operator(),{'x-owner-capability':'owner-'+held.request_id}]) {
    const denied=await confirm(held.request_id,preview.revision,headers);
    assert.ok(denied.status>=400,JSON.stringify(denied.body));assert.deepEqual(states(held.request_id),['pending']);
    assert.equal((await admin('/confirmation?id='+held.request_id,undefined,headers,'GET')).status>=400,true);
  }
  assert.equal((await submit(held)).status,409,'a refused confirmation admits nothing');
  // And no requester path reaches the owner's approval at all: the public port refuses both owner routes for a valid requester
  // bearer, and the requester's MCP tools name neither a pairing approval nor a confirmation.
  for(const route of ['/confirmation','/connect/approve','/connect/approved']) {
    for(const url of ['http://127.0.0.1:'+port+route,'http://127.0.0.1:'+port+'/'+secret+route]) {
      const response=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token('alpha'),'content-type':'application/json'},body:JSON.stringify({id:held.request_id,revision:preview.revision,decision:'confirm',code:'x',worker:'alpha',plan_digest:'0'.repeat(64)})});
      assert.ok(response.status>=400,route+' on the public port gave '+response.status);
    }
  }
  assert.deepEqual(states(held.request_id),['pending'],'the public port confirmed nothing');
  const { advertisedToolNames } = await import('../src/mcp-stdio.mjs');
  assert.deepEqual(advertisedToolNames().filter(name=>/approve|confirm|pair|connect/i.test(name)),[],'no requester MCP tool approves or confirms');
  for(const file of ['mcp-stdio.mjs','mcp-sdk-http.mjs','mcp-tasks.mjs']) assert.doesNotMatch(fs.readFileSync(path.join(repo,'src',file),'utf8'),/\/connect\/approve|\/confirmation['"`?]/,file+' reaches an owner approval route');

  // A changed preview re-presents; confirming the old revision is stale.
  const changed=repoJob(held.request_id,'acme/other','CANARY a different task.');
  const second=await submit(changed);
  assert.equal(second.status,409);assert.notEqual(second.body.confirmation.revision,preview.revision);
  assert.deepEqual(states(held.request_id),['superseded','pending']);
  const stale=await confirm(held.request_id,preview.revision);
  assert.equal(stale.status,409);assert.equal(stale.body.code,'confirmation_stale');
  assert.equal(stale.body.confirmation.revision,second.body.confirmation.revision,'a stale commit gets the current preview back');
  assert.equal(count('assignments',held.request_id),0);

  // Only the exact current revision is applied, and it admits exactly one job.
  const ok=await confirm(held.request_id,second.body.confirmation.revision);
  assert.equal(ok.status,200,JSON.stringify(ok.body));assert.equal(ok.body.confirmation.state,'confirmed');
  assert.equal(count('assignments',held.request_id),0,'a confirmation alone creates no job');
  const admitted=await submit(changed);
  assert.equal(admitted.status,200,JSON.stringify(admitted.body));assert.equal(admitted.body.duplicate,false);
  assert.equal(states(held.request_id).at(-1),'consumed');
  const replay=await submit(changed);
  assert.equal(replay.status,200);assert.equal(replay.body.duplicate,true);assert.equal(count('assignments',held.request_id),1,'exactly one job');
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the two jobs admitted earlier are still queued ahead of the held job, so claim and finish them first.
  for(const id of ['req_scope_text','req_scope_granted']) {const r=await rpc('claim',{request_id:id,claimant:'scope'});assert.ok(r.claim_id,'earlier queued job claims first: '+JSON.stringify(r));
    await rpc('finish',{request_id:id,claim_id:r.claim_id,outcome:'completed',summary:'done',result:'fixture'});};
  const claim=await rpc('claim',{request_id:held.request_id,claimant:'scope'});
  assert.ok(claim.claim_id,'the worker can claim the confirmed job: '+JSON.stringify(claim));
  const rider=repoJob('req_scope_rider','acme/other','CANARY a different job on the same repository.');
  assert.equal((await submit(rider)).status,409,'a confirmation is for one job, not a grant of the repository');
  assert.equal(count('assignments',rider.request_id),0);

  // The owner's command: with an ID it shows the preview; with the revision it settles that exact preview.
  const cli=(...args)=>{const extra=typeof args.at(-1)==='object'?args.pop():{};return spawnSync(process.execPath,['bin/dot-worker.mjs',...args,'--json'],{cwd:repo,env:{...env,...extra},encoding:'utf8'});};
  const viaCli=repoJob('req_scope_cli','acme/other','CANARY confirm from the command line.'),cliHold=await submit(viaCli);
  const shown=cli('approve',viaCli.request_id);assert.equal(shown.status,0,shown.stderr);
  assert.equal(JSON.parse(shown.stdout).confirmation.revision,cliHold.body.confirmation.revision);
  assert.equal(JSON.parse(shown.stdout).confirmation.snapshot.task,undefined,'metadata output must not carry owner review prose');
  assert.equal(cliHold.body.confirmation.snapshot.task,undefined,'submit refusal must not carry owner review prose');
  const reviewUrl='/confirmation?review=1&id='+viaCli.request_id;
  assert.equal((await admin(reviewUrl,undefined,operator(),'GET')).status,403);
  const privateReview=await admin(reviewUrl,undefined,ownerHeaders(viaCli.request_id),'GET');
  assert.equal(privateReview.status,200);
  assert.match(privateReview.body.confirmation.snapshot.task.brief,/CANARY confirm from the command line/);
  const wrongRev=cli('approve',viaCli.request_id,'--revision','sha256:'+'0'.repeat(64));
  assert.notEqual(wrongRev.status,0,'a wrong revision is refused');assert.match(wrongRev.stderr+wrongRev.stdout,/confirmation_stale/,'a revision the bridge does not hold is refused before any prompt');
  // v3 W6.2 fallback: the confirmation is recorded only by a person at a terminal. A pipe (no terminal) is refused with the typed
  // refusal and the hold stays pending; the same command with a person stood in by the test flag file in the fixture home commits.
  // No environment variable can stand in: DALAN_HUMAN_SEAM=parent on the piped call below changes nothing.
  const piped=cli('approve',viaCli.request_id,'--revision',cliHold.body.confirmation.revision,{DALAN_HUMAN_SEAM:'parent'});
  assert.notEqual(piped.status,0,'a confirmation without a terminal is refused');
  assert.match(piped.stderr+piped.stdout,/human_confirmation_required/);assert.deepEqual(states(viaCli.request_id),['pending'],'nothing was confirmed');
  assert.equal((await submit(viaCli)).status,409,'the held job is still held');
  markTestHuman(home);const done=cli('approve',viaCli.request_id,'--revision',cliHold.body.confirmation.revision);fs.rmSync(path.join(home,TEST_HUMAN_FLAG),{force:true});
  assert.equal(done.status,0,done.stderr);assert.equal(JSON.parse(done.stdout).confirmation.state,'confirmed');
  // The person saw every fact the revision binds, not only the revision and worker.
  for(const fact of ['repos','acme/other','scope','deliver','disclosure','valid_until','task','CANARY confirm from the command line','cost ceiling','retention']) assert.ok(done.stderr.includes(fact),'the held-job preview does not show '+fact);
  assert.equal((await submit(viaCli)).status,200);assert.equal(count('assignments',viaCli.request_id),1);

  // On a real terminal the owner can also answer "always" for this worker and this repository.
  const onTerminal=(answer,...args)=>{const r=spawnSync('python3',['-c',TERMINAL,JSON.stringify([process.execPath,'bin/dot-worker.mjs',...args]),answer],{cwd:repo,env,encoding:'utf8',timeout:60000});
    assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
  const listed=()=>JSON.parse(cli('worker','list','alpha').stdout).workers[0].repos;
  const askAt=async(id,answer,...flags)=>{const a=repoJob(id,'acme/other'),h=await submit(a);assert.equal(h.status,409,id+' is held');
    return {a,...onTerminal(answer(h.body.confirmation.revision.slice(7,13)),'approve',id,'--revision',h.body.confirmation.revision,...flags)};};
  // Enter alone, or "always" without the characters, approves nothing at all.
  for(const [id,answer] of [['req_always_enter',''],['req_always_word','always']]) {
    const no=await askAt(id,()=>answer);assert.notEqual(no.code,0);assert.match(no.screen,/Nothing was approved/);
    assert.deepEqual(states(id),['pending']);assert.deepEqual(listed(),['acme/project']);
  }
  const once=await askAt('req_always_once',short=>short);
  assert.equal(once.code,0,once.screen);assert.deepEqual(states('req_always_once'),['confirmed']);
  assert.deepEqual(listed(),['acme/project'],'the usual answer is for this job only');
  // The question names the worker, the repository, what "always" means and the command that ends it.
  assert.match(once.screen,/for this job only/);assert.match(once.screen,/all later jobs of worker alpha may read acme\/other/);
  assert.match(once.screen,/To undo it: dalan worker deny alpha acme\/other/);
  // With --json it is neither offered nor taken.
  const asJson=await askAt('req_always_json',short=>'always '+short,'--json');
  assert.notEqual(asJson.code,0);assert.doesNotMatch(asJson.screen,/later jobs/);assert.deepEqual(states('req_always_json'),['pending']);assert.deepEqual(listed(),['acme/project']);
  const always=await askAt('req_always_yes',short=>'always '+short);
  assert.equal(always.code,0,always.screen);assert.match(always.screen,/From now on, alpha can read acme\/other/);
  assert.deepEqual(listed(),['acme/project','acme/other'],'dalan worker list shows it');
  assert.equal((await submit(always.a)).status,200,'the job itself is admitted');
  assert.equal((await submit(repoJob('req_always_next','acme/other'))).status,200,'and the next one with no question');
  const undone=cli('worker','deny','alpha','acme/other');assert.equal(undone.status,0,undone.stderr);assert.deepEqual(listed(),['acme/project']);
  assert.equal((await submit(repoJob('req_always_undone','acme/other'))).body.code,'confirmation_required','after the undo the next job is held again');
  // A decline never offers it.
  const no=await askAt('req_always_decline',short=>'always '+short,'--decline');
  assert.notEqual(no.code,0);assert.doesNotMatch(no.screen,/later jobs/);assert.deepEqual(listed(),['acme/project']);

  // A correction by --brief stays with the repository of the job it corrects, and never takes over the right to change files.
  const sent=(name,scope)=>{const file=path.join(home,name+'.json');fs.writeFileSync(file,JSON.stringify({...repoJob('req_correct_'+name,'acme/project'),execution_scope:scope}));
    const run=cli('submit','--file',file,'--worker','alpha','--consumer','owner-digest','--execution','none');assert.equal(run.status,0,run.stderr);return 'req_correct_'+name;};
  const correct=(id,...more)=>spawnSync(process.execPath,['bin/dalan.mjs','correct',id,'--brief','Same task, but look at the staging part only.','--worker','alpha','--consumer','owner-digest','--execution','none',...more,'--json'],{cwd:repo,env,encoding:'utf8'});
  const payload=run=>JSON.parse(db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(JSON.parse(run.stdout).request_id).payload);
  const readFirst=sent('read','read-only'), corrected=correct(readFirst);
  assert.equal(corrected.status,0,corrected.stderr);assert.match(corrected.stderr,/taken over from req_correct_read: acme\/project at [0-9a-f]{40}\n[^]*limited to README\.md/);
  assert.deepEqual([payload(corrected).inputs.map(i=>[i.github_repo,i.base_sha]),payload(corrected).scope_paths,payload(corrected).execution_scope],[[['acme/project',sha]],['README.md'],'read-only']);
  const changeFirst=sent('change','implementation'), jobs=()=>db.prepare('SELECT count(*) n FROM assignments').get().n, before=jobs(), refused=correct(changeFirst);
  assert.notEqual(refused.status,0);assert.match(refused.stderr+refused.stdout,/could change files in acme\/project.*nothing was sent/);assert.equal(jobs(),before,'nothing was sent');
  // The way that the refusal prints for reading only, and another commit alone, keep the limit to README.md too.
  const printed=refused.stderr.match(/--repo (\S+) --base ([0-9a-f]{40})/)??refused.stdout.match(/--repo (\S+) --base ([0-9a-f]{40})/);
  for(const [name,options] of [['named',['--repo',printed[1],'--base',printed[2]]],['commit',['--base',sha]]]) {
    const first=sent(name,name==='named'?'implementation':'read-only'), kept=correct(first,...options);
    assert.equal(kept.status,0,kept.stderr);assert.match(kept.stderr,/limited to README\.md/);
    assert.deepEqual([payload(kept).inputs.map(i=>[i.github_repo,i.base_sha]),payload(kept).scope_paths,payload(kept).execution_scope],[[['acme/project',sha]],['README.md'],'read-only'],name);
  }
  const again=correct(changeFirst,'--change');
  assert.equal(again.status,0,again.stderr);assert.equal(payload(again).execution_scope,'implementation');assert.equal(payload(again).inputs[0].base_sha,sha);
  // What was kept out of the first job stays out of its correction, also when the owner has shortened the list of sensitive paths since.
  // A correction with paths of its own is a new choice.
  const policyFile=path.join(config,'submission-policy.json'), sensitive=paths=>fs.writeFileSync(policyFile,JSON.stringify({version:1,sensitive_paths:paths}),{mode:0o600});
  for(const name of ['private','docs']){fs.mkdirSync(path.join(fixture,name));fs.writeFileSync(path.join(fixture,name,'page.md'),name+'\n');}
  git(['-C',fixture,'add','.']);git(['-C',fixture,'commit','-qm','two folders']);const wide=git(['-C',fixture,'rev-parse','HEAD']);
  sensitive(['private']);
  const wideJob=(id,more={})=>({...repoJob(id,'acme/project'),inputs:[{github_repo:'acme/project',base_sha:wide}],scope_paths:['.'],execution_scope:'implementation',...more});
  const wideFile=path.join(home,'wide.json');fs.writeFileSync(wideFile,JSON.stringify(wideJob('req_correct_wide')));
  const wideFirst=cli('submit','--file',wideFile,'--worker','alpha','--consumer','owner-digest','--execution','none','--json');assert.equal(wideFirst.status,0,wideFirst.stderr);
  const leftOut=run=>(payload(run).scope_excluded??[]).map(entry=>entry.path);
  assert.deepEqual(leftOut(wideFirst),['private/page.md']);
  sensitive(['docs']);
  // After the first job a file was pushed and another one is gone: the correction works on what is there now.
  fs.writeFileSync(path.join(fixture,'NEW.md'),'new\n');fs.rmSync(path.join(fixture,'docs','page.md'));fs.writeFileSync(path.join(fixture,'docs','next.md'),'next\n');
  git(['-C',fixture,'add','-A','.']);git(['-C',fixture,'commit','-qm','a push']);const pushed=git(['-C',fixture,'rev-parse','HEAD']);
  for(const options of [['--change'],['--repo','acme/project','--base',wide,'--change'],['--base',wide,'--change']]) {
    const kept=correct('req_correct_wide',...options);assert.equal(kept.status,0,kept.stderr);
    assert.deepEqual(leftOut(kept).sort(),['docs/page.md','private/page.md'],options.join(' '));
  }
  // Every way of sending has one rule: a job file, the agents' tool with inputs of its own, a reading job, and a correction of a correction.
  const dalan=(args,input)=>spawnSync(process.execPath,['bin/dalan.mjs',...args],{cwd:repo,env,encoding:'utf8',input,timeout:60000}), route=['--worker','alpha','--consumer','owner-digest','--execution','none','--json'];
  const byFile=(name,first,more)=>{const file=path.join(home,name+'.json');fs.writeFileSync(file,JSON.stringify({...wideJob('req_file_'+name),scope_paths:undefined,brief:'Again: '+name,...more}));return dalan(['correct',first,'--file',file,...route]);};
  const byTool=(first,args)=>{const run=dalan(['mcp'],[{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}}},{jsonrpc:'2.0',method:'notifications/initialized'},
    {jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'dalan_correct',arguments:{revises:first,worker:'alpha',execution:'none',consumer:'owner-digest',...args}}}].map(line=>JSON.stringify(line)+'\n').join(''));
    const line=run.stdout.split('\n').find(text=>text.includes('"id":2'));assert.ok(line,run.stderr+run.stdout);return {status:0,stderr:'',stdout:JSON.parse(line).result.content[0].text};};
  const at=(base_sha,github_repo='acme/project')=>[{github_repo,base_sha}];
  const readAll=path.join(home,'read-all.json');fs.writeFileSync(readAll,JSON.stringify({...wideJob('req_correct_read_all'),execution_scope:'read-only',scope_paths:undefined}));
  sensitive(['private']);
  const readFirstAll=cli('submit','--file',readAll,...route);assert.equal(readFirstAll.status,0,readFirstAll.stderr);
  assert.deepEqual([payload(readFirstAll).scope_paths.sort(),leftOut(readFirstAll)],[['README.md','docs'],['private/page.md']],'stored as what was left of the repository at that commit');
  const folder=path.join(home,'folder.json');fs.writeFileSync(folder,JSON.stringify(wideJob('req_correct_folder',{scope_paths:['docs']})));
  assert.equal(cli('submit','--file',folder,...route).status,0);
  sensitive([]);
  const readable=run=>{assert.equal(run.status,0,run.stderr);const {scope_paths}=payload(run),within=file=>scope_paths.some(entry=>entry==='.'||entry===file||file.startsWith(entry+'/'));
    return ['README.md','NEW.md','docs/page.md','docs/next.md','private/page.md'].filter(file=>within(file)&&!leftOut(run).includes(file));};
  const chain=byFile('chain-1','req_correct_wide',{inputs:at(pushed)});
  for(const [name,run] of Object.entries({
    'job file':byFile('all','req_correct_wide',{inputs:at(pushed)}), 'other spelling':byFile('spelling','req_correct_wide',{inputs:at(pushed,'Acme/Project')}),
    'tool, own inputs':byTool('req_correct_wide',{brief:'Look again.',assignment:{inputs:at(pushed),execution_scope:'implementation'}}),
    'reading job, new commit':correct('req_correct_read_all','--base',pushed), 'reading job, tool':byTool('req_correct_read_all',{brief:'Look once more.',assignment:{inputs:at(pushed)}}),
    'tool, structured change':byTool('req_correct_wide',{assignment:{inputs:at(pushed),execution_scope:'implementation',objective:'Change the readme.',stop_rule:'Stop after one pass.',scope_text:'Only the readme matters.'}}),
    'correction of a correction':byFile('chain-2',JSON.parse(chain.stdout).request_id,{inputs:at(pushed)}),
  })) assert.deepEqual(readable(run),['README.md','NEW.md','docs/page.md','docs/next.md'],name);
  for(const [name,run] of Object.entries({'job file':byFile('folder-all','req_correct_folder',{inputs:at(pushed)}),
    'tool, own inputs':byTool('req_correct_folder',{brief:'Only the folder.',assignment:{inputs:at(pushed),execution_scope:'implementation'}}), 'command, read only':correct('req_correct_folder','--repo','acme/project','--base',pushed)}))
    assert.deepEqual(readable(run),['docs/page.md','docs/next.md'],'one folder: '+name);
  // Sent twice, it is one job; with a wrong token it is refused, and the refusal tells no paths of the first job.
  const twice=dalan(['correct','req_correct_wide','--file',path.join(home,'all.json'),...route]);assert.equal(twice.status,0,twice.stderr);assert.equal(JSON.parse(twice.stdout).duplicate,true);
  // An older version stored the paths that its command had filled in. The same correction, sent again after the update, finds that job.
  const old={...wideJob('req_old_version'),brief:'As the older command sent it.',inputs:at(pushed)}, link={prior_id:'req_old_first',prior_token:'owner-req_old_first'};
  assert.equal((await submit(wideJob('req_old_first',{scope_paths:['docs']}))).status,200);
  const stored=await submit(old,{revises:link});assert.equal(stored.status,200,JSON.stringify(stored.body));
  const {scope_paths:_,...bare}=old, repeated=await submit(bare,{revises:link});
  assert.equal(repeated.status,200,JSON.stringify(repeated.body));assert.equal(repeated.body.duplicate,true);
  const foreign=await submit({...wideJob('req_foreign_token'),scope_paths:undefined},{revises:{prior_id:'req_correct_folder',prior_token:'owner-of-something-else'}});
  assert.notEqual(foreign.status,200);assert.doesNotMatch(JSON.stringify(foreign.body),/docs/);
  sensitive(['docs']);
  fs.writeFileSync(wideFile,JSON.stringify(wideJob('req_correct_own_paths',{scope_paths:['private'],brief:'Only the private folder.'})));
  const own=spawnSync(process.execPath,['bin/dalan.mjs','correct','req_correct_wide','--file',wideFile,'--worker','alpha','--consumer','owner-digest','--execution','none','--json'],{cwd:repo,env,encoding:'utf8'});
  assert.equal(own.status,0,own.stderr);assert.deepEqual([payload(own).scope_paths,leftOut(own)],[['private'],[]]);
  fs.rmSync(policyFile);

  // Decline settles with no job, and the same job is not offered again.
  const declined=repoJob('req_scope_declined','acme/other','CANARY decline me.');
  const dh=await submit(declined);assert.equal(dh.status,409);
  const operatorDecline=await confirm(declined.request_id,dh.body.confirmation.revision,operator(),'decline');
  assert.equal(operatorDecline.status,403,JSON.stringify(operatorDecline.body));
  assert.equal(operatorDecline.body.code,'human_confirmation_required');
  assert.deepEqual(states(declined.request_id),['pending']);
  const decline=await confirm(declined.request_id,dh.body.confirmation.revision,undefined,'decline');
  assert.equal(decline.status,200,JSON.stringify(decline.body));
  assert.equal(decline.body.confirmation.state,'declined');
  const after=await submit(declined);
  assert.equal(after.status,409);assert.equal(after.body.code,'confirmation_declined');
  assert.equal(count('assignments',declined.request_id),0);assert.deepEqual(states(declined.request_id),['declined']);
  assert.equal((await confirm(declined.request_id,dh.body.confirmation.revision)).status,409,'a declined preview cannot be confirmed later');

  // The requester allowance is a throttle with its own retry advice, so it stays a typed refusal: held jobs would let a loop of
  // requests fill the owner's queue of previews. The second live text job is refused and raises no hold.
  const continuing=(id,assignment=job(id))=>admin('/submit',{assignment,owner_token:'owner-'+id,delivery:'none',execution:'none',
    subagent_id:'sg_'+randomUUID().replaceAll('-',''),continuing_worker_selection:true},{'x-owner-capability':'owner-'+id});
  // The continuing route needs an eligible worker, which is one with a live connection.
  const receiver=http.createServer(async(req,res)=>{let text='';for await(const part of req)text+=part;
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({challenge:JSON.parse(text).challenge}));});
  await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve));
  try {
    const subscribed=await (await fetch('http://127.0.0.1:'+port+'/'+secret+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token('alpha'),'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'events/subscribe',params:{name:'assignment.available',arguments:{},
        delivery:{mode:'webhook',url:'http://127.0.0.1:'+receiver.address().port+'/hook',secret:'whsec_'+Buffer.alloc(32,7).toString('base64')}}})})).json();
    assert.ok(subscribed.result?.id,JSON.stringify(subscribed));
  } finally { receiver.close(); }
  assert.equal((await continuing('req_scope_live_one')).status,200);
  const throttled=await continuing('req_scope_live_two');
  assert.equal(throttled.status,400,JSON.stringify(throttled.body));assert.equal(throttled.body.reasons[0].code,'requester_live_text_job');
  assert.equal(count('scope_confirmations','req_scope_live_two'),0);assert.equal(count('assignments','req_scope_live_two'),0);

  // Hard refusals stay refusals: an unknown worker and invalid input are never held.
  const unknown=await submit(repoJob('req_scope_unknown','acme/other'),{worker:'nobody'});
  assert.equal(unknown.status,400);assert.equal(count('scope_confirmations','req_scope_unknown'),0);
  const broken=repoJob('req_scope_invalid','acme/other');delete broken.brief;
  const invalid=await submit(broken);
  assert.equal(invalid.status,400);assert.equal(count('scope_confirmations','req_scope_invalid'),0);

  // The owner's own key is not a requester: it keeps today's refusal and its own route (dalan worker allow).
    const ownerKey=await admin('/submit',{assignment:repoJob('req_scope_opkey','acme/other'),owner_token:'owner-req_scope_opkey',worker:'alpha',delivery:'none'},operator());
  assert.equal(ownerKey.status,400);assert.match(ownerKey.body.error,/not allowed for worker "alpha"/);
  assert.equal(count('scope_confirmations','req_scope_opkey'),0);

  console.log('PASS scope confirmation: in-scope admitted, out-of-scope held, exact revision admits one job');
} finally {
  db?.close();
  if(server&&!exited){server.kill('SIGTERM');await new Promise(resolve=>server.once('exit',resolve));}
  await new Promise(resolve=>jwks.close(resolve));fs.rmSync(home,{recursive:true,force:true});
}
