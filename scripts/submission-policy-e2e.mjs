#!/usr/bin/env node
import assert from 'node:assert/strict';
import {withConsumer} from './lib/test-consumer.mjs';
import {EventEmitter} from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { awaitSubmissionScanner,renderAssignment,validateSubmission,validateOwnerNote,validateOutputPaths,within } from '../src/submission-policy.mjs';
// BEGIN clean scanner exit check
{
  const scanner = new EventEmitter();
  scanner.terminate = () => {};
  const read = awaitSubmissionScanner(scanner, {});
  scanner.emit('exit', 0);
  let deadline;
  try {
    await assert.rejects(Promise.race([read, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('fixture timeout')), 150);
    })]), /scanner_no_reply/);
  } finally { clearTimeout(deadline); }
}
// END clean scanner exit check

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-submission-policy-'));
const env={...process.env,HOME:home,DALAN_HOME:home,DALAN_PORT:'0',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',PATH:`${path.join(home,'bin')}:${process.env.PATH}`,DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE:path.join(home,'fixture')};
const signInMigration = 'apps/account/migrations/047_mobile_privy_sign_in.sql';
const signingConfig = 'apps/account/migrations/signing.key';
const assignment=(extra={})=>({schema_version:1,request_id:`req_${randomUUID()}`,brief:'Inspect bounded input',inputs:[],expected_output:'findings',execution_scope:'read-only',...extra});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const operatorFixture='b81a'.repeat(16);
function git(args) { const r=spawnSync('git',args,{encoding:'utf8',env});assert.equal(r.status,0,r.stderr);return r.stdout.trim(); }
function cli(args,input='') { return new Promise(resolve=>{const c=spawn(process.execPath,['bin/dalan.mjs',...args],{cwd:repo,env});let stdout='',stderr='';c.stdout.on('data',b=>stdout+=b);c.stderr.on('data',b=>stderr+=b);c.on('close',code=>resolve({code,stdout,stderr}));c.stdin.end(input);}); }
function admin(route,body,headers={}) { return new Promise((resolve,reject)=>{const req=http.request({socketPath:path.join(home,'.local/share/dot-bridge/admin.sock'),path:route,method:'POST',headers:{'content-type':'application/json',...headers}},res=>{let b='';res.on('data',s=>b+=s);res.on('end',()=>resolve({code:res.statusCode,body:JSON.parse(b)}));});req.on('error',reject);req.end(JSON.stringify(withConsumer(route,body)));}); }
async function submit(a,extra={},headers={}) { return admin('/submit',{delivery:'none',assignment:a,owner_token:'policy-test-owner',...(a.execution_scope==='implementation'?{execution:'none'}:{}),...extra},headers); }
async function denied(a,pattern,extra={}) {
  const r=await submit(a,extra);
  assert.equal(r.code,400,JSON.stringify(r));
  assert.match(r.body.error,pattern);
  assert.equal(hasStoredAssignment.get(a.request_id),undefined,'a refusal cannot store the assignment');
}
let service,readDb,hasStoredAssignment;
try {
  fs.mkdirSync(path.join(home,'bin'),{recursive:true});
  fs.writeFileSync(path.join(home,'bin','gh'),'#!/bin/sh\necho "unexpected gh call" >&2\nexit 1\n',{mode:0o755});
  fs.mkdirSync(path.join(home,'.local/share/dot-bridge'),{recursive:true,mode:0o700});
  fs.mkdirSync(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,{recursive:true});
  git(['init',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE]);
  git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'config','user.name','Fixture']);git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'config','user.email','fixture@example.test']);
  for(const [name,text] of [['safe.txt','safe\n'],['auth-config.json','fixture documentation\n'],['.env.fixture','INERT=1\n'],['host-module.mjs','export const inert=1;\n']]) fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,name),text);
  const migrationFile = path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE, signInMigration);
  fs.mkdirSync(path.dirname(migrationFile), {recursive:true});
  fs.writeFileSync(migrationFile, 'CREATE TABLE example_login (id INTEGER PRIMARY KEY);\n');
  fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE, signingConfig), '-- withheld example\n');
  fs.mkdirSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'src'));fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'src','a.ts'),'export const value=1;\n');fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'src','designing-apis.md'),'inert documentation\n');fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'src','assigning.ts'),'export const inert=1;\n');fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'concrete.filename'),'inert actual file\n');fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'README.md'),'fixture\n');fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'credentials'),'inert fixture\n');
  fs.mkdirSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'docs'));fs.symlinkSync('../safe.txt',path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'docs','link.txt'));fs.symlinkSync('/etc/passwd',path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'docs','abs.txt'));
  for(const file of ['src/dup.txt','docs/dup.txt','lib/x/util.txt','app/x/util.txt']) {const full=path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,file);fs.mkdirSync(path.dirname(full),{recursive:true});fs.writeFileSync(full,'inert\n');}
  git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'add','.']);git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'commit','-m','fixture']);
  const base=git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'rev-parse','HEAD']);
  fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'safe.txt'),'safe changed\n');git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'commit','-am','safe change']);
  const head=git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'rev-parse','HEAD']);
  fs.writeFileSync(path.join(env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'.env.fixture'),'INERT=2\n');git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'commit','-am','inert sensitive change']);
  const sensitiveHead=git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'rev-parse','HEAD']);
  const armorHeader='-'.repeat(5)+'BE'+'GIN PRIVATE '+'KEY'+'-'.repeat(5);
  fs.appendFileSync(migrationFile, `-- ${armorHeader}\n`);
  git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'commit','-am','synthetic sensitive marker']);
  const migrationWithMarker=git(['-C',env.DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE,'rev-parse','HEAD']);
  const scoped=extra=>assignment({inputs:[{github_repo:'test/fixture',base_sha:base}],scope_paths:['safe.txt'],...extra});
  // Validation, storage, and later exact scope checks must agree on canonical paths.
  {
    const scanInput=()=>({files:['README.md','docs/guide.md'],diffFiles:[],diff:'',symlinks:[]});
    const db=new Store(path.join(home,'normalized-scope.db'));
    try {
      for(const [raw,canonical,file] of [
        [['./README.md'],['README.md'],'README.md'],
        [['docs/'],['docs'],'docs/guide.md'],
        [['README.md'],['README.md'],'README.md'],
        [['docs'],['docs'],'docs/guide.md'],
      ]) {
        // Include the existing marker to keep the normal-scope byte control exact.
        const original=scoped({scope_paths:raw,brief:'Inspect bounded input\n\nRead allow-list:\n'+canonical.join('\n')});
        const before=JSON.stringify(original);
        const accepted=validateSubmission(original,{scanInput});
        assert.deepEqual(accepted.scope_paths,canonical);
        assert.equal(JSON.stringify(original),before,'validation must not mutate caller input');
        db.submit(accepted,{mode:'none'},null,'policy-test-owner');
        const stored=db.get(original.request_id).assignment;
        assert.deepEqual(stored.scope_paths,canonical);
        assert.equal(within(file,stored.scope_paths),true,'validated file remains inside stored scope');
        assert.equal(within('elsewhere.md',stored.scope_paths),false,'normalization does not broaden scope');
        if(JSON.stringify(raw)===JSON.stringify(canonical))
          assert.equal(JSON.stringify(accepted),before,'already-normal payload stays byte-identical');
      }
      const submittedEmpty = assignment({scope_paths:''});
      const acceptedEmpty = validateSubmission(submittedEmpty,{scanInput});
      db.submit(acceptedEmpty,{mode:'none'},null,'policy-test-owner');
      assert.deepEqual(db.get(submittedEmpty.request_id).assignment.scope_paths,[]);
      assert.equal(submittedEmpty.scope_paths,'','validation must not mutate the submitted job');
      const noScope = assignment();
      assert.equal(validateSubmission(noScope,{scanInput}),noScope,'missing scope retains input identity');
      for(const extra of [{},{scope_paths:[]}]) {
        const input=assignment(extra);
        assert.equal(JSON.stringify(validateSubmission(input,{scanInput})),JSON.stringify(input),
          'input-free assignments preserve absent or empty scope');
      }
    } finally { db.db.close(); }
  }
  fs.mkdirSync(path.join(home,'.config/dot-bridge'),{recursive:true});
  fs.mkdirSync(path.join(home,'.config/dot-bridge'),{recursive:true});
  fs.writeFileSync(path.join(home,'.config/dot-bridge/workers.json'),JSON.stringify({default_execution:'host',workers:{dot:{connections:[{issuer:'https://fixture.invalid',subject:'fixture',client_id:'fixture'}],repos:["test/fixture"]}}}),{mode:0o600});
  fs.writeFileSync(path.join(home,'.config/dot-bridge/submission-policy.json'),JSON.stringify({version:1,sensitive_paths:['host-module.mjs','auth-config.json'],exceptions:[{id:'inert-auth-doc',github_repo:'test/fixture',path:'auth-config.json',reason:'Inert public documentation'},{id:'inert-host-module',github_repo:'test/fixture',path:'host-module.mjs',reason:'Inert fixture public module'},{id:'forbidden-env',github_repo:'test/fixture',path:'.env.fixture',reason:'Must never apply'}]}),{mode:0o600});
  const policyPath=path.join(home,'.config/dot-bridge/submission-policy.json');
  const fixturePolicy=JSON.parse(fs.readFileSync(policyPath));
  fixturePolicy.exceptions.push({id:'inert-sign-in-migration',github_repo:'test/fixture',path:signInMigration,reason:'Reviewed synthetic SQL schema'});
  fs.writeFileSync(policyPath,JSON.stringify(fixturePolicy));
  // Seed legacy larger text before startup; this checks policy upgrade retry/read.
  const legacy=assignment({brief:'é'.repeat(13000)});
  const store=new Store(path.join(home,'.local/share/dot-bridge/bridge.db'));store.submit(legacy,{mode:'none'},null,'policy-test-owner');store.settlement.drain();store.db.close();
  fs.writeFileSync(path.join(home,'.config/dot-bridge/operator.key'),operatorFixture+'\n',{mode:0o600});
  service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});let ready=false,stderr='';service.stdout.on('data',b=>{if(String(b).includes('MCP listening'))ready=true;});service.stderr.on('data',b=>stderr+=b);
  for(let i=0;i<2400&&!ready;i++) await sleep(25);assert(ready,stderr);
  readDb=new DatabaseSync(path.join(home,'.local/share/dot-bridge/bridge.db'),{readOnly:true});
  hasStoredAssignment=readDb.prepare('SELECT 1 FROM assignments WHERE request_id=?');
  assert.ok(hasStoredAssignment.get(legacy.request_id),'the refusal oracle reads the serving database');
  assert.equal((await submit(legacy)).code,200,'existing oversized retry');
  const legacyConflict=await submit({...legacy,brief:legacy.brief+'x'});assert.equal(legacyConflict.code,400);assert.match(legacyConflict.body.error,/conflict|different|immutable|request_id/i);
  const legacyDb=new Store(path.join(home,'.local/share/dot-bridge/bridge.db'));assert.equal(legacyDb.get(legacy.request_id).assignment.brief,legacy.brief);legacyDb.db.close();
  const legacyRead=await admin(`/get?id=${legacy.request_id}`,undefined,{'x-owner-capability':'policy-test-owner'});assert.equal(legacyRead.code,200);assert.equal(legacyRead.body.assignment.brief,legacy.brief);
  await denied(assignment({brief:'é'.repeat(12289)}),/24578.*24576/);
  await denied(assignment({brief:'x'.repeat(24000),expected_output:'é'.repeat(5000)}),/task instructions/);
  assert.equal((await submit(assignment({brief:'é'.repeat(12288)}))).code,200);
  await denied(assignment({brief:'There are 6 slots available; do this.'}),/live-slot/);
  {const named=await submit(assignment({brief:'Inspect .env.fixture'}));assert.equal(named.code,200,JSON.stringify(named.body));assert.ok(named.body.submission_warnings.some(w=>w.includes('the brief names .env.fixture. Dalan keeps files with this name away')),JSON.stringify(named.body));}
  await denied(scoped({scope_paths:['.env.fixture']}),/hard sensitive/,{sensitive_scope_override:'forbidden-env'});
  await denied(scoped({scope_paths:['auth-config.json']}),/sensitive scope/);
  assert.equal((await submit(scoped({scope_paths:['auth-config.json']}),{sensitive_scope_override:'inert-auth-doc'})).code,200);
  {
    const approved={review:true,sensitive_scope_override:'inert-sign-in-migration'};
    const migration=scoped({scope_paths:[signInMigration]});
    const accepted=await submit(migration,{review:true});
    assert.equal(accepted.code,200,JSON.stringify(accepted.body));
    const retained=await admin(`/get?id=${migration.request_id}`,undefined,{'x-owner-capability':'policy-test-owner'});
    assert.equal(retained.code,200);
    assert.deepEqual(retained.body.assignment.scope_paths,[signInMigration]);
    assert.equal(retained.body.assignment.inputs[0].base_sha,base);
    await denied(scoped({scope_paths:[signingConfig]}),/hard sensitive/,approved);
    await denied(scoped({scope_paths:[signInMigration],inputs:[{
      github_repo:'test/fixture',base_sha:sensitiveHead,head_sha:migrationWithMarker,
    }]}),/hard sensitive patch content exclusion/,approved);
  }
  await denied(scoped({scope_paths:['host-module.mjs']}),/sensitive scope/);
  assert.equal((await submit(scoped({scope_paths:['host-module.mjs']}),{sensitive_scope_override:'inert-host-module'})).code,200);
  await denied(scoped({inputs:[{github_repo:'test/fixture',base_sha:base,head_sha:sensitiveHead}]}),/hard sensitive/);
  {
    const broad=scoped({scope_paths:undefined,execution_scope:'read-only'});
    const preview=await admin('/submit-preview',{delivery:'none',assignment:broad,owner_token:'policy-test-owner'});
    assert.equal(preview.body.verdict,'admissible',JSON.stringify(preview.body.reasons));
    assert.equal(preview.body.repository_scope.scope_paths.includes('safe.txt'),true);
    assert.equal(preview.body.repository_scope.scope_paths.includes('.env.fixture'),false);
    const accepted=await submit(broad);
    assert.equal(accepted.code,200,JSON.stringify(accepted.body));
    assert.deepEqual(accepted.body.repository_scope,preview.body.repository_scope);
    const recovered=await admin(`/get?id=${broad.request_id}&peek=1`,undefined,{'x-owner-capability':'policy-test-owner'});
    assert.deepEqual(recovered.body.repository_scope,preview.body.repository_scope);
    await denied(scoped({scope_paths:undefined,execution_scope:'implementation'}),/unknown repository scope/);
  }
  await denied(scoped({read_list:['auth-config.json']}),/contradictory/);
  {
    const a=scoped({read_paths:['safe.txt']});
    const expected={github_repo:'test/fixture',base_sha:base,scope_paths:['safe.txt']};
    const preview=await admin('/submit-preview',{delivery:'none',assignment:a,owner_token:'policy-test-owner'});
    assert.equal(preview.body.stored,false);
    assert.deepEqual(preview.body.repository_scope,expected);
    const accepted=await submit(a);
    assert.equal(accepted.code,200,JSON.stringify(accepted));
    assert.deepEqual(accepted.body.repository_scope,expected);
    const recovery=await admin(`/get?id=${a.request_id}&peek=1`,undefined,{'x-owner-capability':'policy-test-owner'});
    assert.deepEqual(recovery.body.repository_scope,expected);
    const retry=await submit(a);
    assert.equal(retry.body.duplicate,true);
    assert.deepEqual(retry.body.repository_scope,expected);
    for(const changed of [{...a,scope_paths:['README.md'],read_paths:['README.md']},{...a,inputs:[{github_repo:'test/fixture',base_sha:head}]}]) {
      const refused=await submit(changed);
      assert.equal(refused.code,400,JSON.stringify(refused));
      assert.equal(refused.body.repository_scope,undefined);
    }
    const outside=await admin(`/get?id=${a.request_id}`,undefined,{'x-owner-capability':'unrelated-owner'});
    assert.notEqual(outside.code,200);
    assert.equal(outside.body.repository_scope,undefined);
    const throughCli=await cli(['submit','--stdin','--json'],JSON.stringify(scoped({read_paths:['safe.txt']})));
    assert.equal(throughCli.code,0,throughCli.stderr);
    assert.deepEqual(JSON.parse(throughCli.stdout).repository_scope,expected);
    const outsideBrief=scoped({read_paths:['safe.txt'],brief:'Read src/a.ts'});
    const warnedPrune=await cli(['submit','--stdin','--json','--allow-scope-prune'],JSON.stringify(outsideBrief));
    assert.equal(warnedPrune.code,0,warnedPrune.stderr);
    const warning=JSON.parse(warnedPrune.stdout);
    assert.deepEqual(warning.repository_scope,expected);
    assert.match(warning.submission_warnings.join(),/src\/a\.ts.*gives no access.*scope_paths/);
    assert.doesNotMatch(warnedPrune.stderr,/changed scope_paths|retried once/);
    console.log('PASS pinned read scope receipts match preview, submit, CLI, retry and owner recovery');
  }
  await denied(scoped({brief:'Read auth-config.json'}),/sensitive scope/);
  // Unresolved names warn, without granting access.
  for(const [brief,pattern] of [['Read other.txt',/unknown bare filename "other\.txt"/],['Read dup.txt',/ambiguous bare filename "dup\.txt".*dup\.txt.*dup\.txt/]]) {
    const r=await submit(scoped({brief}));assert.equal(r.code,200,JSON.stringify(r));assert.match(r.body.submission_warnings.join(),pattern);
    assert.match(r.body.submission_warnings.join(),/gives no access.*scope_paths/);
  }
  // A job that several workers may take gives the same warning, in the preview and in the answer.
  for(const route of ['/submit-preview','/submit']) {
    const r=await admin(route,{delivery:'none',assignment:scoped({brief:'Read other.txt'}),owner_token:'policy-test-owner',execution:'none',routing:{version:1,allowed_workers:['dot'],fan_out:1,deadline_at:new Date(Date.now()+3600000).toISOString()}});
    assert.equal(r.code,200,JSON.stringify(r));
    assert.equal(r.body.submission_warnings?.filter(w=>/unknown bare filename "other\.txt".*gives no access/.test(w)).length,1,JSON.stringify(r.body));
  }
  // Real admission (no tool call): an owner-attached snapshot carries already redacted uploaded bytes.
  {
    const uploaded='fictional redacted report\n';
    const tool={name:'fixture_report_snapshot',description:'Read the admitted fictional snapshot',class:'read',
      handler:{kind:'snapshot_read',archive:'fixture-report',files:[{path:'report.json',text:uploaded,
        sha256:createHash('sha256').update(uploaded).digest('hex')}]}};
    const body=await submit(scoped({brief:'Read report.json and inspect safe.txt.'}),{tools:[tool]},{'x-operator-key':operatorFixture});
    assert.equal(body.code,200,JSON.stringify(body.body));
    const unbound=await submit(scoped({brief:'Read report.json and inspect safe.txt.'}));
    assert.equal(unbound.code,200,JSON.stringify(unbound.body));
    assert.match(unbound.body.submission_warnings.join(),/unknown bare filename "report\.json"/);
  }
  {const r=await submit(scoped({brief:'Read dup.txt, other.txt and x/util.txt'}));assert.equal(r.code,200,JSON.stringify(r));for(const part of [/ambiguous bare filename "dup\.txt"/,/unknown bare filename "other\.txt"/,/ambiguous abbreviated path "x\/util\.txt": it matches 2 repository paths/]) assert.match(r.body.submission_warnings.join(),part);assert.equal(r.body.suggested_scope_paths,undefined);}
  // a full path fixes the refusal; a harmless warning (a host directory named in prose) still queues, with the warning
  {const r=await submit(scoped({brief:'Read src/dup.txt. Scratch output goes in /tmp, not in the repository.'}));assert.equal(r.code,200,JSON.stringify(r));assert.ok(r.body.submission_warnings.some(w=>/host directory \/tmp/.test(w)),JSON.stringify(r.body.submission_warnings));}
  // a bare filename inside scope is fine, and a retry of an accepted request matches without being linted again
  {const a=scoped({brief:'Read safe.txt'});assert.equal((await submit(a)).code,200);assert.equal((await submit(a)).body.duplicate,true);}
  // read-only work grows its scope by a tree file its brief names; implementation work warns without growing
  {const r=await submit(scoped({brief:'Read a.ts'}));assert.equal(r.code,200,JSON.stringify(r));assert.match(r.body.submission_warnings.join(),/grew by 1 path\(s\).*src\/a\.ts/);}
  {const r=await submit(scoped({execution_scope:'implementation',brief:'Read a.ts'}));assert.equal(r.code,200,JSON.stringify(r));assert.match(r.body.submission_warnings.join(),/src\/a\.ts.*gives no access.*scope_paths/);}
  await denied(scoped({inputs:[{github_repo:'test/fixture',base_sha:'0'.repeat(40)}]}),/base SHA/);
  await denied(scoped({inputs:[{github_repo:'test/fixture',base_sha:base,head_sha:'0'.repeat(40)}]}),/head SHA/);
  assert.equal((await submit(scoped({inputs:[{github_repo:'test/fixture',base_sha:base,head_sha:head}]}))).code,200);
  // Implementation scope checks out base_sha, so a different head_sha would be advertised but not read: reject it unless review mode.
  const implHead=extra=>scoped({execution_scope:'implementation',inputs:[{github_repo:'test/fixture',base_sha:base,head_sha:head}],...extra});
  await denied(implHead(),/head_sha_unsupported/);
  assert.equal((await submit(implHead(),{review:true})).code,200);
  assert.equal((await submit(scoped({execution_scope:'implementation',inputs:[{github_repo:'test/fixture',base_sha:base,head_sha:base}]}))).code,200);
  await denied(scoped({execution_scope:'implementation',inputs:[{github_repo:'test/fixture',base_sha:base,input_patch:'diff --git a/.env.fixture b/.env.fixture\n--- a/.env.fixture\n+++ b/.env.fixture\n@@ -1 +1 @@\n-INERT=1\n+INERT=2\n'}]}),/hard sensitive/);
  await denied(scoped({execution_scope:'implementation',inputs:[{github_repo:'test/fixture',base_sha:base,input_patch:'diff --git a/safe.txt b/safe.txt\n--- a/safe.txt\n+++ b/safe.txt\n@@ -1 +1 @@\n-safe\n+'+armorHeader+'\n'}]}),/hard sensitive/);
  for(const file of ['.git-credentials','.pgpass','.pypirc','.htpasswd','.docker/config.json','kubeconfig','service-account.json','aws-credentials','secrets.yaml','gpg-secret.asc','release.keystore','keystore.jks','scripts/release-signing.key','id_rsa_work','id_rsa.bak','terraform.tfstate','terraform.tfstate.backup','private.ppk']) {
    const policyFile=path.join(home,'.config/dot-bridge/submission-policy.json');const policy=JSON.parse(fs.readFileSync(policyFile));policy.exceptions.push({id:`hard-${policy.exceptions.length}`,github_repo:'test/fixture',path:file,reason:'Inert forbidden fixture'});fs.writeFileSync(policyFile,JSON.stringify(policy));
    await denied(scoped({scope_paths:[file]}),/hard sensitive/,{sensitive_scope_override:policy.exceptions.at(-1).id});
    if(file.includes('.')||file.includes('/')) {const named=await submit(assignment({brief:`Explain what ${file} is for.`}));assert.equal(named.code,200,JSON.stringify(named.body));assert.ok(named.body.submission_warnings.some(w=>w.includes(`the brief names ${file}`)),JSON.stringify(named.body));}
  }
  for(const file of ['signing.key','private-key.json','credentials.json']) await denied(scoped({scope_paths:[file]}),/hard sensitive/);
  // A job that only reads a folder goes through; the reply names each file that stays behind, and the worker cannot read it.
  {const whole=await submit(scoped({scope_paths:['.']}));assert.equal(whole.code,200,JSON.stringify(whole.body));
    assert.ok(whole.body.scope_excluded.some(d=>d.path==='.env.fixture'&&/hard sensitive path/.test(d.reason)),JSON.stringify(whole.body));
    assert.ok(!whole.body.scope_paths.includes('.env.fixture')&&!whole.body.scope_paths.includes('.')&&whole.body.scope_paths.includes('safe.txt'));}
  // a name in patch code is a reference, not a read (the patch that changes .env.fixture is refused above)
  assert.equal((await submit(scoped({execution_scope:'implementation',inputs:[{github_repo:'test/fixture',base_sha:base,input_patch:'diff --git a/safe.txt b/safe.txt\n--- a/safe.txt\n+++ b/safe.txt\n@@ -1 +1 @@\n-safe\n+// read .env.fixture\n'}]}))).code,200);
  await denied(scoped({execution_scope:'implementation',inputs:[{github_repo:'test/fixture',base_sha:base,input_patch:'diff --git a/safe.txt b/safe.txt\n--- a/safe.txt\n+++ b/safe.txt\n@@ -1 +1 @@\n-safe\n+cat ~/.ssh/id_rsa\n'}]}),/hard sensitive/);
  await denied(scoped({execution_scope:'implementation',inputs:[{github_repo:'test/fixture',base_sha:base,input_patch:'diff --git a/safe.txt b/safe.txt\n@@ incomplete'}]}),/incomplete.*scanner/);
  // local patch review: a read-only input_patch is linted as a diff, so code tokens like /changed/ or /me are not host paths
  const codePatch='diff --git a/safe.txt b/safe.txt\n--- a/safe.txt\n+++ b/safe.txt\n@@ -1 +1,3 @@\n-safe\n+#!/usr/bin/env node\n+fetch(\'/me\'); if(/changed or is malformed/.test(x)) home(\'/home/synthetic-user\');\n+safe\n';
  assert.equal((await submit(scoped({inputs:[{github_repo:'test/fixture',base_sha:base,input_patch:codePatch}]}))).code,200,'read-only input_patch review');
  await denied(scoped({inputs:[{github_repo:'test/fixture',base_sha:base,input_patch:'diff --git a/.env.fixture b/.env.fixture\n--- a/.env.fixture\n+++ b/.env.fixture\n@@ -1 +1 @@\n-INERT=1\n+INERT=2\n'}]}),/hard sensitive/);
  // an inlined ```diff block: leading-slash code tokens are not instructions; the same token in prose still is; a hard name still refuses
  const fenced=body=>`Review this local patch.\n\n\`\`\`diff\n${body}\`\`\`\n`;
  const hunk='diff --git a/safe.txt b/safe.txt\n--- a/safe.txt\n+++ b/safe.txt\n@@ -1 +1 @@\n-safe\n+#!/usr/bin/env node fetch(\'/relationships/dash/connections\') /changed or is malformed/\n';
  assert.equal((await submit(scoped({brief:fenced(hunk)}))).code,200,'code tokens in a diff fence');
  assert.equal((await submit(scoped({brief:'Also call /relationships/dash/connections.'}))).code,200,'a route in prose is not a file');
  for(const [brief,name] of [['Also read /etc/hosts.','/etc/hosts'],[fenced(hunk.replace('/changed','/home/u/.ssh/id_rsa')),'/home/u/.ssh/id_rsa']]) {
    const named=await submit(scoped({brief}));assert.equal(named.code,200,name);
    assert.ok(named.body.submission_warnings.some(w=>w.includes(`the brief names ${name}, a path on a computer`)),JSON.stringify(named.body)); }
  // A link inside a folder stays behind and is named; a link that the scope names itself refuses.
  {const folder=await submit(scoped({scope_paths:['docs']}));assert.equal(folder.code,200,JSON.stringify(folder.body));
    for(const link of ['docs/link.txt','docs/abs.txt']) assert.ok(folder.body.scope_excluded.some(d=>d.path===link&&/^symlink/.test(d.reason))&&!folder.body.scope_paths.includes(link),JSON.stringify(folder.body));}
  await denied(scoped({scope_paths:['docs/link.txt']}),/symlink/);
  await denied(scoped({scope_paths:['docs/abs.txt']}),/symlink/);
  assert.equal((await submit(scoped({objective:'Inspect README.md and src/a.ts',stop_rule:'Return findings',scope_paths:['README.md','src']}))).code,200,'managed directory scope');
  assert.equal((await submit(scoped({brief:'Read-list: src/a.ts',scope_paths:['src']}))).code,200,'read-list file inside directory scope');
  assert.equal((await submit(scoped({brief:'Inspect read/write behavior and/or TCP/IP interfaces'}))).code,200,'ordinary slash prose');
  assert.equal((await submit(scoped({brief:'Inspect e.g., i.e., Node.js, Next.js, Vue.js, Express.js and example.com; see github.com/foo/bar/issues/1'}))).code,200,'ordinary dotted prose and domain links');
  const plainScan=()=>({files:['safe.txt'],diffFiles:[],diff:'',symlinks:[]});
  for(const brief of ['Review how secrets are redacted','Check credentials handling','Audit the signing flow','Check the secret manager','Review Kubernetes kubeconfig handling','Next.js and Vue.js apps','Express.js server','see github.com/foo/bar/issues/1']) {
    assert.doesNotThrow(()=>validateSubmission(scoped({brief}),{scanInput:plainScan}),brief);
    assert.doesNotThrow(()=>validateSubmission(assignment({brief})),brief);
  }
  // M-467: a filtered read physically withholds sensitive files, so its scope note must not call them outside scope_paths.
  {const filtered=validateSubmission(scoped({scope_paths:['.'],brief:'Inspect bounded input'}),{privateOwnerProse:true,filteredHostRead:true,excludeSensitive:true,scanInput:()=>({files:['safe.txt','.env.fixture'],diffFiles:[],diff:'',symlinks:[]})});
   assert.deepEqual(filtered.scope_paths,['.']);assert.equal(filtered.filtered_host_read,true);
   assert.match(filtered.brief,/Bridge scope note: 1 sensitive file\(s\) are withheld from the workspace/);
   assert.doesNotMatch(filtered.brief,/outside scope_paths/);}
  // M-467: omitted pinned read scope uses the shared lowercase-SHA rule for base and head alike.
  {const structured=sha=>({objective:'Inspect the pinned repository',stop_rule:'Return findings',expected_output:'findings',execution_scope:'read-only',inputs:[{github_repo:'test/fixture',...sha}]});
   assert.match(renderAssignment(structured({base_sha:base})).brief,/Requested scope: pinned repository/);
   assert.throws(()=>renderAssignment(structured({base_sha:'A'.repeat(40)})),/requires scope_paths/,'uppercase base_sha is not a commit sha');
   assert.throws(()=>renderAssignment(structured({base_sha:base,head_sha:'B'.repeat(40)})),/requires scope_paths/,'uppercase head_sha is not a commit sha');}
  // A secret name that the text only mentions, in any spelling: the job passes with a warning, and its scope stays as it was.
  const onlyNamed=(brief,scanInput,extra={})=>{const task=scoped({brief,...extra}),warnings=[],result=validateSubmission(task,{scanInput,warnings});
    assert.deepEqual(result.scope_paths,task.scope_paths,brief);assert.ok(warnings.some(w=>w.includes('naming it in the text changes nothing')),`${brief} -> ${warnings.join('|')}`);};
  {const named=await submit(scoped({brief:'Inspect credentials'}));assert.equal(named.code,200,JSON.stringify(named.body));assert.ok(named.body.submission_warnings.some(w=>w.includes('the brief names credentials.')),JSON.stringify(named.body));}
  const referenceContexts=file=>[file,`\`${file}\``,`"${file}"`,`'${file}'`,`(${file})`,`${file}.`,`${file}?`,`${file}!`,`${file},`,`**${file}**`,`*${file}*`,`_${file}_`,`[${file}]`,`<${file}>`,`{${file}}`,`=${file}`,`/${file}`,`${file}/`,`${file}…`,`${file}—`,`first,${file}`,`@${file}`,`(@${file})`,`\`@${file}\``,`**@${file}**`,`[@${file}]`,`_@${file}_`,`<@${file}>`,`{@${file}}`,`=@${file}`,`@${file}/`,`@${file}…`,`@${file}—`,`first,@${file}`];
  for(const filename of ['credentials','id_rsa','id_dsa','kubeconfig','Makefile']) {
    const knownScan=()=>({files:['safe.txt',filename],diffFiles:[],diff:'',symlinks:[]});
    // A bare word is prose unless it is a secret name present in the tree.
    for(const reference of referenceContexts(filename)) {
      // `/Makefile` and `Makefile/` contain a slash, so they stay explicit path references.
      if(filename==='Makefile') { if(!reference.includes('/')) assert.doesNotThrow(()=>validateSubmission(scoped({brief:`Inspect ${reference}`}),{scanInput:knownScan}),reference); }
      else onlyNamed(`Inspect ${reference}`,knownScan);
    }
  }
  for(const joined of ['secrets/credentials','signing/verification','keys/secrets','secret/token','private-key/public-key']) {
    for(const reference of referenceContexts(joined).filter(reference=>!reference.startsWith('/'))) {
      assert.doesNotThrow(()=>validateSubmission(scoped({brief:`Review ${reference} handling`}),{scanInput:plainScan}),reference);
      assert.doesNotThrow(()=>validateSubmission(assignment({brief:`Review ${reference} handling`})),reference);
    }
    const knownScan=()=>({files:['safe.txt',joined],diffFiles:[],diff:'',symlinks:[]});
    const inspect=()=>validateSubmission(scoped({scope_paths:[joined],brief:`Inspect ${joined}.`}),{scanInput:knownScan});
    if(['signing/verification','private-key/public-key'].includes(joined)) assert.doesNotThrow(inspect);
    else assert.throws(inspect,/hard sensitive/);
  }
  const scopedMentionScan=()=>({files:['safe.txt','src/a.ts','@scope/pkg/a.ts'],diffFiles:[],diff:'',symlinks:[]});
  assert.doesNotThrow(()=>validateSubmission(scoped({scope_paths:['src'],brief:'Inspect @src/a.ts'}),{scanInput:scopedMentionScan}));
  assert.doesNotThrow(()=>validateSubmission(scoped({scope_paths:['@scope/pkg'],brief:'Inspect @scope/pkg/a.ts'}),{scanInput:scopedMentionScan}),'exact @scope package preserved');
  const directoryScan=()=>({files:['safe.txt','secrets/handler.ts','secrets/.env'],diffFiles:[],diff:'',symlinks:[]});
  assert.doesNotThrow(()=>validateSubmission(scoped({brief:'Inspect secrets/'}),{scanInput:directoryScan}));
  onlyNamed('Inspect secrets/.env',directoryScan);
  for(const reference of ['/home/example-user/credentials','~/credentials','$HOME/credentials','_secrets.yaml_','**_secrets.yaml_**']) onlyNamed(`Inspect ${reference}`,plainScan);
  const absoluteScan=()=>({files:['README.md'],diffFiles:[],diff:'',symlinks:[]});
  // An absolute path is no path of the repository, whatever the scope is.
  for(const scope_paths of [['README.md'],['.']]) onlyNamed('Inspect /README.md',absoluteScan,{scope_paths});
  for(const reference of ['../README.md','./../README.md']) {
    const warnings=[],result=validateSubmission(scoped({scope_paths:['.'],brief:`Inspect ${reference}`}),{scanInput:absoluteScan,warnings});
    assert.deepEqual(result.scope_paths,['.']);assert.match(warnings.join('|'),/is not a path in the repository.*gives no access/,'a parent step in the text only warns');
  }
  for(const url of ['https://github.com/foo/bar','http://localhost/api','https://example.com/secrets']) assert.doesNotThrow(()=>validateSubmission(scoped({brief:`See ${url}`}),{scanInput:plainScan}),'HTTP URL is not absolute host path');
  for(const filename of ['_Makefile_','under_score.ts']) {
    const knownScan=()=>({files:['safe.txt',filename],diffFiles:[],diff:'',symlinks:[]});
    assert.doesNotThrow(()=>validateSubmission(scoped({scope_paths:[filename],brief:`Inspect ${filename}`}),{scanInput:knownScan}),'exact underscore filename preserved');
    // A bare word without an extension (_Makefile_) is prose and only warns; a bare filename found once outside scope warns without growing.
    if(filename.includes('.')) {const warnings=[];const result=validateSubmission(scoped({execution_scope:'implementation',brief:`Inspect ${filename}.`}),{scanInput:knownScan,warnings});assert.deepEqual(result.scope_paths,['safe.txt']);assert.match(warnings.join(),/gives no access.*scope_paths/);}
    else { const warnings=[]; assert.doesNotThrow(()=>validateSubmission(scoped({brief:`Inspect ${filename}.`}),{scanInput:knownScan,warnings})); assert.match(warnings.join(),/bare word/); }
  }
  for(const reference of referenceContexts('.env')) onlyNamed(`Inspect ${reference}`,plainScan);
  for(const reference of ['~/.ssh/id_rsa','$HOME/.ssh/id_rsa','.ssh/','id_rsa,kubeconfig']) {
    const knownScan=()=>({files:['safe.txt','kubeconfig'],diffFiles:[],diff:'',symlinks:[]});
    onlyNamed(`Inspect ${reference}`,knownScan);
  }
  for(const brief of ['Inspect e.g., i.e., Node.js, example.com; Read-list: safe.txt','Use "secrets/credentials" wording, (signing/verification) and **keys/secrets**.','Done. Then stop.','Compare e.g./i.e. behaviour']) assert.doesNotThrow(()=>validateSubmission(scoped({brief}),{scanInput:plainScan}),brief);
  for(const reference of referenceContexts('.ssh/key')) onlyNamed(`Inspect ${reference}`,plainScan);

  assert.equal((await submit(scoped({scope_paths:['src/designing-apis.md','src/assigning.ts']}))).code,200,'signing substring is ordinary filename');
  assert.equal((await submit(scoped({brief:'Inspect concrete.filename'}))).code,200,'a dotted token not in the tree names no file');
  assert.equal((await submit(scoped({scope_paths:['concrete.filename'],brief:'Inspect concrete.filename'}))).code,200,'actual filename with unknown extension');
  await denied(assignment({brief:'Inspect '+'sk_'+'live_'+'abcdefghijklmnopqrstuvwx'}),/hard sensitive content/);
  assert.equal((await submit(assignment({objective:'Assess this idea',stop_rule:'Return findings',brief:undefined}))).code,200,'managed input-free task');
  assert.equal((await submit(assignment({inputs:[]}))).code,200,'a read-only job with no inputs (the brief alone) is admitted');
  // An opaque input is no longer carried (v3 Portable context: typed inputs only); it is refused with the fix.
  await denied(assignment({inputs:[{revision:'abc'}]}),/immutable_input_unsupported: input_untyped/);
  await denied(assignment({execution_scope:'implementation',inputs:[{revision:'abc'}]}),/github_repo/);
  const managed=scoped({objective:'Inspect safe.txt',stop_rule:'Return when findings are complete',brief:'requester free text'});const managedResult=await submit(managed);assert.equal(managedResult.code,200);
  assert.equal((await submit(scoped({objective:'Inspect safe.txt',stop_rule:'Return findings',brief:undefined}))).code,200,'structured assignment may omit free-text brief');
  const db=new Store(path.join(home,'.local/share/dot-bridge/bridge.db'));assert.match(db.get(managed.request_id).assignment.brief,/Read allow-list:\nsafe.txt/);assert.match(db.get(managed.request_id).assignment.brief,/\n\nRequester brief:\nrequester free text$/);db.db.close();
  const noteAssignment=assignment();assert.equal((await submit(noteAssignment)).code,200);const note=text=>admin('/note',{id:noteAssignment.request_id,text},{'x-owner-capability':'policy-test-owner'});
  assert.equal((await note('é'.repeat(2049))).code,400);for(let i=0;i<4;i++) assert.equal((await note('é'.repeat(2048))).code,200);assert.equal((await note('x')).code,400);
  const notesDb=new Store(path.join(home,'.local/share/dot-bridge/bridge.db'));assert.equal(notesDb.ownerNotes(noteAssignment.request_id).length,4,'rejected write mutated history');notesDb.db.close();
  const cliAssignment=assignment();let result=await cli(['submit','--stdin','--json'],JSON.stringify(cliAssignment));assert.equal(result.code,0,result.stderr);
  result=await cli(['note',cliAssignment.request_id,'é'.repeat(2049),'--json']);assert.notEqual(result.code,0);assert.match(result.stderr,/UTF-8 bytes/);
  result=await cli(['submit','--stdin','--json','--sensitive-scope-override','inert-auth-doc'],JSON.stringify(scoped({scope_paths:['auth-config.json']})));assert.equal(result.code,0,result.stderr);
  result=await cli(['submit','--stdin','--json','--sensitive-scope-override','forbidden-env'],JSON.stringify(scoped({scope_paths:['.env.fixture']})));assert.notEqual(result.code,0);assert.match(result.stderr,/hard sensitive/);
  assert.throws(()=>validateOwnerNote('😀'.repeat(1025)),/4100.*4096/);
  assert.throws(()=>validateSubmission(scoped(),{scanInput:()=>{throw new Error('scanner intentionally failed');}}),/scanner/);

  // output_paths: declared NEW files (docs/usage.md "Creating new files"). Refused loudly, each with the fix.
  {
    const withOut=(output_paths,extra={})=>scoped({output_paths,...extra});
    // New outputs must not alias one another as a file or as a file's parent.
    const aliasConflicts=[
      ['new/Foo','new/foo/child.md'],
      ['new/caf\u00e9','new/cafe\u0301/child.md'],
      ['new/CAF\u00c9','new/cafe\u0301/child.md'],
      ['new/Foo.md','new/foo.md'],
      ['new/caf\u00e9.md','new/cafe\u0301.md'],
      ['new/CAF\u00c9.md','new/cafe\u0301.md'],
    ];
    const aliasFailures=[];
    for(const pair of aliasConflicts) for(const list of [pair,[...pair].reverse()]) {
      const label=JSON.stringify(list),pattern=/overlap as file and directory|name the same file/;
      try { assert.throws(()=>validateOutputPaths(list),pattern,label); }
      catch(error) { aliasFailures.push(`shape ${label}: ${error.message}`); }
      try { await denied(withOut(list),pattern); }
      catch(error) { aliasFailures.push(`submit ${label}: ${error.message}`); }
    }
    const siblingControls=[
      ['new/Foo','new/foobar/child.md'],
      ['new/caf\u00e9','new/cafe\u0301-other/child.md'],
      ['new/CAF\u00c9','new/cafe\u0301-other/child.md'],
      ['new/Dir/Foo.md','new/dir/Bar.md'],
    ];
    for(const pair of siblingControls) for(const list of [pair,[...pair].reverse()]) {
      const original=[...list];
      assert.deepEqual(validateOutputPaths(list),original,'comparison keys must not rewrite output names');
      const acceptedAssignment=withOut(list),response=await submit(acceptedAssignment);
      assert.equal(response.code,200,JSON.stringify(response));
      const aliasStore=new Store(path.join(home,'.local/share/dot-bridge/bridge.db'));
      const storedAlias=aliasStore.get(acceptedAssignment.request_id).assignment;aliasStore.db.close();
      assert.deepEqual(storedAlias.output_paths,original,'stored output names retain case and Unicode spelling');
      assert.ok(storedAlias.brief.endsWith(`Output paths (output_paths; may create):\n${original.join('\n')}`),'displayed output names retain case and Unicode spelling');
      assert.deepEqual(list,original,'submission must not mutate the original output list');
    }
    console.log('PASS 8 ordered output sibling controls preserve submitted, stored and displayed names');
    assert.deepEqual(aliasFailures,[],'new output aliases must be rejected in both orders');
    console.log('PASS 12 ordered output alias conflicts refused by shape validation and HTTP submission');
    // Absent names have no directory type: warn about nested intent without granting it.
    const directory='new-directory',nested=`${directory}/nested/report.md`;
    const ambiguous=withOut([directory],{brief:`Read safe.txt and write ${nested}`});
    const preview=await admin('/submit-preview',{delivery:'none',assignment:ambiguous,owner_token:'policy-test-owner'});
    assert.equal(preview.code,200,JSON.stringify(preview));assert.equal(preview.body.stored,false);
    assert.match(preview.body.submission_warnings.join(),/output_paths entry new-directory is an exact new file, not a directory.*List each new file in output_paths/);
    const warned=await submit(ambiguous);assert.equal(warned.code,200,JSON.stringify(warned));
    assert.match(warned.body.submission_warnings.join(),/output_paths entry new-directory is an exact new file, not a directory.*List each new file in output_paths/);
    const warnedStore=new Store(path.join(home,'.local/share/dot-bridge/bridge.db'));
    const warnedAssignment=warnedStore.get(ambiguous.request_id).assignment;warnedStore.db.close();
    assert.deepEqual(warnedAssignment.output_paths,[directory],'warning cannot add a nested output');
    assert.deepEqual(warnedAssignment.scope_paths,['safe.txt'],'warning cannot widen read or write scope');
    assert.deepEqual(ambiguous.output_paths,[directory],'validation does not mutate the submitted output list');
    const extensionless=await submit(withOut(['LICENSE'],{brief:'Read safe.txt and create LICENSE'}));
    assert.equal(extensionless.code,200,JSON.stringify(extensionless));
    assert.ok(!(extensionless.body.submission_warnings??[]).some(w=>/exact new file, not a directory/.test(w)),'legitimate extensionless file needs no directory warning');
    const sourceOutput=await submit(withOut(['secrets/handler.ts']));
    assert.equal(sourceOutput.code,200,JSON.stringify(sourceOutput));
    for(const list of [[directory,nested],[nested,directory],['report.md','report.md/child.md']]) {
      assert.throws(()=>validateOutputPaths(list),/overlap as file and directory.*list each new file/);
      await denied(withOut(list),/overlap as file and directory.*list each new file/);
    }
    assert.deepEqual(validateOutputPaths(['LICENSE','new-directory-sibling/report.md']),['LICENSE','new-directory-sibling/report.md'],'extensionless files and sibling prefixes remain valid');
    const ok=withOut(['notes/research.md','new-report.md'],{brief:'Research safe.txt and write the findings to new-report.md and notes/research.md'});
    const accepted=await submit(ok);assert.equal(accepted.code,200,JSON.stringify(accepted));
    const stored=new Store(path.join(home,'.local/share/dot-bridge/bridge.db')).get(ok.request_id).assignment;
    assert.deepEqual(stored.output_paths,['notes/research.md','new-report.md']);
    assert.match(stored.brief,/Output paths \(output_paths; may create\):\nnotes\/research\.md\nnew-report\.md$/,'the brief names the files the worker may create');
    assert.equal((await submit(ok)).code,200,'an identical retry is accepted');
    const changed=await submit({...ok,output_paths:['notes/research.md']});assert.equal(changed.code,400,'a different output_paths under the same request_id is a conflict');
    const structured=scoped({objective:'Research safe.txt',stop_rule:'Return when the note is written',brief:undefined,output_paths:['notes/structured.md']});
    assert.equal((await submit(structured)).code,200);
    assert.match(new Store(path.join(home,'.local/share/dot-bridge/bridge.db')).get(structured.request_id).assignment.brief,/Output paths \(output_paths; may create\):\nnotes\/structured\.md/);
    // implementation scope reaches the same validation
    const impl=validateSubmission({...withOut(['docs/new.md']),execution_scope:'implementation'},{scanInput:()=>({files:['safe.txt','docs/a.md'],diffFiles:[],diff:'',symlinks:[]})});
    assert.deepEqual(impl.output_paths,['docs/new.md']);
    const refusals=[
      [['safe.txt'],/output_paths: safe\.txt already exists at .*NEW files only/s],
      [['src'],/output_paths: src is an existing directory \(or the prefix of existing files\)/],
      [['safe.txt/child.md'],/cannot be created: safe\.txt is a file/],
      [['src/'],/names a directory/],
      [['./notes.md'],/write notes\.md \(no leading/],
      [['notes/*.md'],/glob/],
      [['../notes.md'],/\.\./],
      [['/etc/notes.md'],/not repository-relative/],
      [['notes\\x.md'],/not repository-relative/],
      [['.git/hooks/x'],/\.git/],
      [['notes.md','notes.md'],/listed twice/],
      [['n'.repeat(257)],/257 characters; at most 256/],
      [Array.from({length:11},(_,i)=>`new${i}.md`),/11 paths; at most 10/],
      [[],/non-empty list/],
      ['notes.md',/non-empty list/],
      [['.env.new'],/output_paths: hard sensitive path exclusion: \.env\.new/],
      [['.secrets/key.md'],/output_paths: .*sensitive/],
      [['deploy/credentials.pem'],/output_paths: hard sensitive/],
      [[''],/non-empty string/],
      [[7],/non-empty string/],
    ];
    for(const [list,pattern] of refusals) await denied(withOut(list),pattern);
    // an output path that differs from an existing path only by case or Unicode normalization collides on macOS: refused, with the fix
    const lookalike=(output_paths,files,diffFiles=[])=>({...withOut(output_paths),inputs:[{github_repo:'test/fixture',base_sha:base}]});
    const scanOf=(files,diffFiles=[])=>()=>({files,diffFiles,diff:'',symlinks:[]});
    assert.throws(()=>validateSubmission(lookalike(['readme.md']),{scanInput:scanOf(['README.md','safe.txt'])}),/output path readme\.md collides with existing README\.md on case-insensitive or Unicode-normalizing filesystems \(macOS\); choose another name/);
    assert.throws(()=>validateSubmission(lookalike(['caf\u00e9.txt']),{scanInput:scanOf(['cafe\u0301.txt','safe.txt'])}),/output path caf\u00e9\.txt collides with existing cafe\u0301\.txt .*choose another name/);
    assert.throws(()=>validateSubmission({...lookalike(['docs/guide.md']),scope_paths:['safe.txt','Docs/Guide.md']},{scanInput:scanOf(['safe.txt'],['Docs/Guide.md'])}),/output path docs\/guide\.md collides with existing Docs\/Guide\.md/);
    assert.throws(()=>validateSubmission(lookalike(['SRC/new.md']),{scanInput:scanOf(['src/a.md','safe.txt'])}),/output path SRC\/new\.md collides with existing src/);
    assert.doesNotThrow(()=>validateSubmission({...lookalike(['notes/brand-new.md']),scope_paths:['safe.txt','Docs/Guide.md']},{scanInput:scanOf(['README.md','cafe\u0301.txt','safe.txt'],['Docs/Guide.md'])}),'a genuinely new name is accepted');
    // a directory at the base commit, deleted by the head, is still a prefix of existing files
    assert.throws(()=>validateSubmission({...withOut(['retired']),inputs:[{github_repo:'test/fixture',base_sha:base,head_sha:head}]},{scanInput:()=>({files:['safe.txt'],diffFiles:['retired/keep.txt'],diff:'',symlinks:[]})}),/output_paths: retired is an existing directory \(or the prefix/);
    assert.throws(()=>validateSubmission({...withOut(['notes.md']),inputs:[{github_repo:'test/fixture',base_sha:base,input_patch:'diff --git a/safe.txt b/safe.txt\n'}]},{scanInput:()=>({files:['safe.txt'],diffFiles:[],diff:'',symlinks:[]})}),/cannot be combined with input_patch/);
    await denied(withOut(['notes/review.md']),/output_paths are not allowed with --review.*Remove output_paths/,{review:true});
    await denied(assignment({output_paths:['notes.md']}),/output_paths require pinned repository input/);
    // a new file in scope_paths is still refused; the CLI fix names output_paths
    await denied(scoped({scope_paths:['safe.txt','notes/new.md']}),/^unknown scope path: notes\/new\.md$/);
    const cliResult=await cli(['submit','--stdin','--json'],JSON.stringify(scoped({scope_paths:['safe.txt','notes/new.md']})));
    assert.notEqual(cliResult.code,0);assert.ok(JSON.parse(cliResult.stderr||cliResult.stdout).fix.some(line=>/list it in output_paths instead/.test(line)),cliResult.stderr+cliResult.stdout);
    const viaCli=await cli(['submit','--stdin','--json'],JSON.stringify(withOut(['notes/via-cli.md'])));assert.equal(viaCli.code,0,viaCli.stderr);
  }
  console.log('submission-policy-e2e: PASS');
} finally {
  readDb?.close();
  if(service&&service.exitCode===null) {
    service.kill('SIGTERM');
    await new Promise(resolve=>service.once('exit',resolve));
  }
  fs.rmSync(home,{recursive:true,force:true});
}
