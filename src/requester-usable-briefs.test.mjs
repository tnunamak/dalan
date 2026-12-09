import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {captureRequesterLocalContext,decodeRequesterLocalContext,withRequesterLocalContext} from './requester-local-context.mjs';
import {validateSubmission} from './submission-policy.mjs';
import {Store} from './store.mjs';
import {redactOutput} from './redaction.mjs';
import {createRequesterWorkRoute} from './mcp-stdio.mjs';
import {accountBytes} from './work-order.mjs';

const base={schema_version:1,request_id:'fixture-long-context',brief:'The note mentions /home/example/paper.md and .env as prose.',inputs:[],
  execution_scope:'read-only',expected_output:'one finding'};
test('256 KiB exact selection and inert filename references preserve authorized owner work',async()=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-inert-brief-'));
  const make=(selection,maxBytes)=>captureRequesterLocalContext({root,selection,maxBytes,localRequester:true,
    policy:{excludedPaths:[],credentialPathTerms:[]}});
  try{
    const seed='This is a note about /home/example/example.md and .env, not files to open.\r\n';
    const text=seed+'é'.repeat(1024)+'z'.repeat(262144-Buffer.byteLength(seed)-2048);
    writeFileSync(join(root,'example.md'),text);writeFileSync(join(root,'secrets.txt'),'benign fixture');
    mkdirSync(join(root,'vendor.secrets'));writeFileSync(join(root,'vendor.secrets','token-store.md'),'benign fixture');
    writeFileSync(join(root,'too-large.md'),text+'z');
    const snap=make('example.md');
    assert.equal(snap.text,text);
    assert.throws(()=>make('secrets.txt'),x=>x.code==='context_path_withheld');
    assert.throws(()=>make('vendor.secrets/token-store.md'),x=>x.code==='context_path_withheld');
    assert.throws(()=>make('too-large.md'),x=>x.code==='context_too_large');
    const wire=withRequesterLocalContext(base,snap);
    assert.throws(()=>validateSubmission(wire),/brief|sensitive/);
    const validated=validateSubmission(wire,{privateOwnerProse:true});
    const structured={...wire,objective:'Read the note.',stop_rule:'Stop after one finding.'};
    assert.throws(()=>validateSubmission(structured,{privateOwnerProse:true}),x=>x.code==='context_requires_literal_brief');
    assert.deepEqual(decodeRequesterLocalContext(validated.brief),snap);
    assert.equal(accountBytes(wire,validated,{privateOwnerProse:true}).selected_context_bytes,262144);
    assert.equal(accountBytes(wire,validated,{privateOwnerProse:true}).over_by.brief,0);
    assert(accountBytes(wire,validated).over_by.brief>0);
    assert.throws(()=>validateSubmission({...wire,brief:wire.brief+'bad'},{privateOwnerProse:true}),x=>x.code==='context_too_large');
    assert.deepEqual(validated.inputs,[]);
    assert.equal(validated.scope_paths,undefined);
    const db=join(root,'bridge.sqlite');
    const first=new Store(db);
    first.submit(validated,{mode:'none'},null,'synthetic owner',false);
    first.db.close();
    const restarted=new Store(db);
    try{
      const grant=restarted.claim(validated.request_id,'worker-fixture','fixture subject',2);
      const reply=JSON.parse(JSON.stringify(redactOutput(grant)));
      assert.deepEqual(decodeRequesterLocalContext(reply.assignment.brief),snap);
      assert.deepEqual(decodeRequesterLocalContext(restarted.get(validated.request_id).assignment.brief),snap);
    }finally{restarted.db.close();}
    const requester=createRequesterWorkRoute({
      call:route=>{assert.equal(route,'/requester-capabilities');return {selected_context_max_bytes:262144};},
      credential:()=>{throw Error('owner should not resolve');},
      capture:make,
    });
    const refusal=await requester('dalan_work_offer',{assignment:base,local_context_file:'too-large.md',require_local_context:true});
    assert.equal(refusal.structuredContent.code,'context_too_large');
    assert.match(refusal.structuredContent.error,/262,144/);
  }finally{rmSync(root,{recursive:true,force:true});}
});


test('owner prose cannot grow repository permissions; explicit sensitive scope is still refused',()=>{
  const selected={...base,brief:'Discuss handbook.md and /home/example/.env as documentation only.',
    inputs:[{github_repo:'example/project',base_sha:'ab'.repeat(20)}],scope_paths:['docs/scoped.md']};
  const scanInput=()=>({files:['docs/scoped.md','other/handbook.md','.env'],diff:'',diffFiles:[],regularFiles:['docs/scoped.md','other/handbook.md','.env']});
  const validated=validateSubmission(selected,{privateOwnerProse:true,scanInput});
  assert.deepEqual(validated.scope_paths,['docs/scoped.md']);
  assert.throws(()=>validateSubmission({...selected,scope_paths:['.env']},{privateOwnerProse:true,scanInput}),/sensitive/);
});

test('local context rejects credential values and honours configured path refusals',()=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-context-policy-'));
  try{
    const secret='ghp_'+'A'.repeat(36);
    writeFileSync(join(root,'notes.md'),'fixture token '+secret);
    writeFileSync(join(root,'planning.md'),'benign fixture');
    const capture=(selection,policy)=>captureRequesterLocalContext({root,selection,localRequester:true,policy});
    const policy={excludedPaths:[],credentialPathTerms:[]};
    assert.throws(()=>capture('notes.md',policy),{code:'context_sensitive_content_withheld'});
    assert.throws(()=>capture('planning.md',{...policy,credentialPathTerms:['planning']}),{code:'context_path_withheld'});
    assert.throws(()=>capture('planning.md',{...policy,excludedPaths:['planning.md']}),{code:'context_path_withheld'});
    assert.equal(capture('planning.md',policy).text,'benign fixture');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('private owner prose cannot disguise a credential as exact-scoped source',()=>{
  const secret='ghp_'+'A'.repeat(36);
  const scanInput=()=>({files:['src/app.js','src/other.js'],diff:'',diffFiles:[],regularFiles:['src/app.js','src/other.js']});
  const assignment={schema_version:1,request_id:'fixture-exact-source',brief:'Update src/app.js',
    expected_output:'A patch',execution_scope:'implementation',
    inputs:[{github_repo:'example/project',base_sha:'a'.repeat(40)}],scope_paths:['src/app.js']};
  const options={privateOwnerProse:true,worker:'muse',scanInput};
  const diffFor=(file,value)=>'diff --git a/'+file+' b/'+file+'\n--- a/'+file+'\n+++ b/'+file+
    '\n@@ -1 +1 @@\n-old\n+const fixture = "'+value+'";\n';
  const benign=diffFor('src/app.js','ordinary fixture');
  assert.doesNotThrow(()=>validateSubmission({...assignment,brief:assignment.brief+'\n'+benign},options));
  for(const attempt of [
    {...assignment,brief:assignment.brief+' '+secret},
    {...assignment,expected_output:'A patch '+secret},
    {...assignment,brief:assignment.brief+'\n'+diffFor('src/app.js',secret)},
    {...assignment,brief:assignment.brief+'\n'+diffFor('src/other.js',secret)},
    {...assignment,inputs:[{...assignment.inputs[0],input_patch:diffFor('src/app.js',secret)}]},
  ])assert.throws(()=>validateSubmission(attempt,options),/hard sensitive content exclusion/);
});
