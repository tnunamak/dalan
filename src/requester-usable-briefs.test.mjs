import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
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
test('64 KiB exact selection and inert filename references preserve authorized owner work',()=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-inert-brief-'));
  const make=selection=>captureRequesterLocalContext({root,selection,localRequester:true,
    policy:{excludedPaths:[],credentialPathTerms:[]}});
  try{
    const seed='This is a note about /home/example/example.md and .env, not files to open.\r\n';
    const text=seed+'z'.repeat(65536-Buffer.byteLength(seed));
    writeFileSync(join(root,'example.md'),text);writeFileSync(join(root,'secrets.txt'),'benign fixture');
    writeFileSync(join(root,'too-large.md'),text+'z');
    const snap=make('example.md');
    assert.equal(snap.text,text);
    assert.throws(()=>make('secrets.txt'),x=>x.code==='context_path_withheld');
    assert.throws(()=>make('too-large.md'),x=>x.code==='context_too_large');
    const wire=withRequesterLocalContext(base,snap);
    assert.throws(()=>validateSubmission(wire),/brief|sensitive/);
    const validated=validateSubmission(wire,{privateOwnerProse:true});
    assert.deepEqual(decodeRequesterLocalContext(validated.brief),snap);
    assert.equal(accountBytes(wire,validated,{privateOwnerProse:true}).selected_context_bytes,65536);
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
    let calls=0;
    const requester=createRequesterWorkRoute({call:()=>{calls++;throw Error('wire should not open');},credential:()=>{throw Error('owner should not resolve');},capture:make});
    return requester('dalan_work_offer',{assignment:base,local_context_file:'too-large.md',require_local_context:true})
      .then(r=>{assert.equal(r.structuredContent.code,'context_too_large');assert.match(r.structuredContent.error,/65,536/);assert.equal(calls,0);});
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

test('missing context configuration gives the exact MCP environment action without a submission or local path',async()=>{
  let io=0;
  const route=createRequesterWorkRoute({
    capture:()=>{throw Object.assign(Error('not for display /private/owner/fixture'),{code:'context_root_unavailable'});},
    credential:()=>{io++;throw Error('credential should not be read');},
    call:()=>{io++;throw Error('bridge should not be called');}
  });
  const r=(await route('dalan_work_offer',{assignment:base,require_local_context:true,local_context_file:'fixture.md'})).structuredContent;
  assert.equal(r.code,'context_root_unavailable');
  assert.equal(r.request_certainty,'not_sent');
  assert.match(r.error,/DALAN_REQUESTER_CONTEXT_ROOT in the Dalan MCP server environment/);
  assert.match(r.error,/explicitly approved absolute directory/);
  assert.match(r.error,/No request was submitted/);
  assert(!JSON.stringify(r).includes('/private/owner/fixture'));
  assert.equal(io,0);
});
