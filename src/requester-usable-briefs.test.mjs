import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {captureRequesterLocalContext,decodeRequesterLocalContext,withRequesterLocalContext} from './requester-local-context.mjs';
import {validateSubmission} from './submission-policy.mjs';
import {Store} from './store.mjs';
import {redactOutput} from './redaction.mjs';
import {createRequesterWorkRoute} from './mcp-stdio.mjs';
import {accountBytes} from './work-order.mjs';

// The local capture requires the selected root to be canonical, even when
// the runner exposes its temporary directory through a symlink.
const fixtureRoot=prefix=>realpathSync(mkdtempSync(join(tmpdir(),prefix)));
const base={schema_version:1,request_id:'fixture-long-context',brief:'The note mentions /home/example/paper.md and .env as prose.',inputs:[],
  execution_scope:'read-only',expected_output:'one finding'};
test('256 KiB exact selection and inert filename references preserve authorized owner work',async()=>{
  const root=fixtureRoot('dalan-inert-brief-');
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
    first.settlement.drain();first.db.close();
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
  const root=fixtureRoot('dalan-context-policy-');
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

test('explicit 64 KiB route sends exact selected text and refuses plus one without submitting',async()=>{
  const root=fixtureRoot('dalan-context-64k-');
  const store=new Store(':memory:');
  const calls=[];
  const first='Prose about /home/fixture/missing.txt has no selection authority.\r\n';
  const text=first+'é'+'q'.repeat(65536-Buffer.byteLength(first)-2);
  const capture=(selection,maxBytes)=>captureRequesterLocalContext({root,selection,maxBytes,localRequester:true,
    policy:{excludedPaths:[],credentialPathTerms:[]}});
  const route=createRequesterWorkRoute({capture,complete:async args=>({args,filled:[]}),credential:()=>'fixture-owner',
    call(path,opts){
      calls.push(path);
      if(path==='/requester-capabilities')return {selected_context_max_bytes:65536};
      if(path.startsWith('/subagent'))throw Object.assign(Error('subagent_unavailable'),{owner_access_unavailable:true});
      assert.equal(path,'/submit');
      const {assignment,subagent_id}=opts.payload;
      assert(!Object.hasOwn(opts.payload,'local_context_file'));
      const validated=validateSubmission(assignment,{privateOwnerProse:true});
      assert.equal(accountBytes(assignment,validated,{privateOwnerProse:true}).selected_context_bytes,65536);
      assert.equal(accountBytes(assignment,validated,{privateOwnerProse:true}).over_by.brief,0);
      assert.equal(validated.scope_paths,undefined);
      assert.deepEqual(validated.inputs,[]);
      store.submit(validated,{mode:'none'},null,'fixture-owner',false);
      return {request_id:assignment.request_id,subagent_id};
    }});
  try {
    mkdirSync(join(root,'selection'));
    writeFileSync(join(root,'selection','notes.md'),text);
    writeFileSync(join(root,'selection','large.md'),text+'x');
    const payload={...base,request_id:'fixture_64k_boundary'};
    const args={assignment:payload,local_context_file:'selection/notes.md',require_local_context:true};
    const accepted=await route('dalan_work_offer',args);
    assert.equal(accepted.isError,undefined,JSON.stringify(accepted.structuredContent));
    const selected=decodeRequesterLocalContext(store.get(payload.request_id).assignment.brief);
    assert.equal(selected.manifest.display_name,'notes.md');
    assert.equal(selected.manifest.byte_length,65536);
    assert.equal(selected.manifest.sha256,createHash('sha256').update(text).digest('hex'));
    assert.deepEqual(Buffer.from(selected.text),Buffer.from(text));
    calls.length=0;
    const plus={...payload,request_id:'fixture_64k_plus_one'};
    const denied=await route('dalan_work_offer',{...args,assignment:plus,local_context_file:'selection/large.md'});
    assert.equal(denied.structuredContent.code,'context_too_large');
    assert.equal(denied.structuredContent.request_certainty,'not_sent');
    assert.match(denied.structuredContent.error,/65,536/);
    assert.deepEqual(calls,['/requester-capabilities']);
    assert.equal(store.hasAssignment(plus.request_id),false);
  }finally{store.db.close();rmSync(root,{recursive:true,force:true});}
});

test('requester refuses protected input or absolute metadata before submit and never mirrors it',async t=>{
  const root=fixtureRoot('dalan-context-preflight-');
  const synthetic='ghp_'+'Q'.repeat(36);
  const file='/home/fixture/private-source.md';
  const calls=[];
  const capture=(selection,maxBytes,credentialPathTerms=[])=>captureRequesterLocalContext({root,selection,maxBytes,localRequester:true,
    policy:{excludedPaths:[],credentialPathTerms}});
  const route=createRequesterWorkRoute({capture,complete:async args=>({args,filled:[]}),credential:()=>'fixture-owner',
    call(path){
      calls.push(path);
      if(path==='/requester-capabilities')return {selected_context_max_bytes:65536};
      if(path.startsWith('/subagent'))throw Object.assign(Error('subagent_unavailable'),{owner_access_unavailable:true});
      return {}; // Capture an attempted submission, never accept it.
    }});
  try {
    writeFileSync(join(root,'safe.md'),'ordinary fixture');
    writeFileSync(join(root,'blocked.md'),'Fixture text '+synthetic);
    const args={assignment:base,local_context_file:'safe.md',require_local_context:true};
    for(const [label,change,code,policyRead] of [
      ['known secret in original brief',{assignment:{...base,brief:'Fixture '+synthetic}},'context_sensitive_content_withheld',false],
      ['POSIX source metadata',{assignment:{...base,inputs:[{source_path:file,name:'ordinary'}]}},'context_absolute_metadata',false],
      ['Windows source metadata',{assignment:{...base,inputs:[{source_path:'C:/Fixture/private-source.md'}]}},'context_absolute_metadata',false],
      ['absolute scope selector',{assignment:{...base,scope_paths:[file]}},'context_absolute_metadata',false],
      ['absolute local selector',{local_context_file:file},'context_invalid_selection',false],
      ['sensitive selected text',{local_context_file:'blocked.md'},'context_sensitive_content_withheld',true],
      ['owner-denied selected name',{worker:'dot',assignment:{...base,execution_scope:'implementation',
        inputs:[{github_repo:'example/fixture',base_sha:'f'.repeat(40)}],scope_paths:['src'],deny_path_terms:['safe']}},
        'context_path_withheld',true],
    ]) await t.test(label,async()=>{
      calls.length=0;
      const denied=await route('dalan_work_offer',{...args,...change});
      assert.equal(denied.structuredContent.code,code);
      assert.equal(denied.structuredContent.request_certainty,'not_sent');
      assert.deepEqual(calls,policyRead?['/requester-capabilities']:[]);
      assert(!JSON.stringify(denied).includes(synthetic));
      assert(!JSON.stringify(denied).includes(file));
    });
    assert.throws(()=>validateSubmission({...base,inputs:[{source_path:file}]},{privateOwnerProse:true}),
      {code:'context_absolute_metadata'});
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('selected bytes are visible only to the exact live worker claim, independently of their digest',()=>{
  let now=Date.parse('2026-12-19T00:00:00Z');
  const store=new Store(':memory:',{now:()=>now});
  try {
    const text='UNIQUE SELECTED TEXT /home/example/missing.md';
    const data={manifest:{version:1,kind:'requester_text',display_name:'fixture.md',encoding:'utf-8',
      byte_length:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')},text};
    const a=withRequesterLocalContext(base,data);
    store.submit(a,{mode:'none'},null,'fixture-owner',false);
    const projection=(subject,claim_id,connection=null,worker='dot')=>{
      const row=store.get(a.request_id);
      // The unpatched worker get passes the whole assignment through.
      return store.requesterTextForWorker?.(row,{claim_id,worker,subject,connection})??row;
    };
    assert.equal(projection('holder').assignment.brief,base.brief);
    assert.equal(store.listPending().find(r=>r.request_id===a.request_id).title,base.brief);
    const grant=store.claim(a.request_id,'fixture','holder',2);
    assert.equal(grant.assignment.brief,a.brief);
    assert.equal(projection('holder',grant.claim_id).assignment.brief,a.brief);
    assert.equal(projection('holder','claim_old').assignment.brief,base.brief);
    assert.equal(projection('wrong-holder',grant.claim_id).assignment.brief,base.brief);
    assert.equal(projection('holder',grant.claim_id,null,'unrelated-worker').assignment.brief,base.brief);
    assert.equal(projection('holder',grant.claim_id,'unrelated-connection').assignment.brief,base.brief);
    now+=24*60*60*1000;
    assert.equal(projection('holder',grant.claim_id).assignment.brief,base.brief);
    assert.equal(decodeRequesterLocalContext(store.get(a.request_id).assignment.brief).manifest.sha256,data.manifest.sha256);
  }finally{store.db.close();}
});
