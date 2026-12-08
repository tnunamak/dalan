import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequesterWorkRoute, handleFrame } from '../src/mcp-stdio.mjs';
test('continuing requester advertises an explicit selection on offer and follow-up',async()=>{
  const list=await handleFrame({jsonrpc:'2.0',id:1,method:'tools/list'});
  for(const name of ['dalan_work_offer','dalan_work_follow']){
    const schema=list.result.tools.find(t=>t.name===name)?.inputSchema;
    assert.equal(schema?.properties?.local_context_file?.type,'string');
    assert.equal(schema?.properties?.require_local_context?.type,'boolean');
  }
});

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { harness } from './fault-cancel-finish-e2e.mjs';
import { defaultPath, ownerReceiptFile } from '../src/paths.mjs';
import { ownerToken } from '../src/owner-capability.mjs';
import { decodeRequesterLocalContext } from '../src/requester-local-context.mjs';

test('selected local text through actual stdio and owner socket survives replay and follow-up', { timeout: 55_000 }, async()=>{
  const h=await harness('continuing-text',{legacyHome:true,isolatedServiceHome:true});
  const root=join(h.home,'context');
  const privateRoot=join(h.home,'outside');
  const ownerFile=join(h.home,'owner-fixture');
  const env={PATH:process.env.PATH,HOME:h.home,DALAN_HOME:h.home,
    DOT_ACP_SECRET_FILE:ownerFile,DALAN_REQUESTER_CONTEXT_ROOT:root};
  const cli=async(...args)=>JSON.parse((await promisify(execFile)(process.execPath,['bin/dalan.mjs',...args,'--json'],{env,timeout:12_000})).stdout);
  const first='fixture_continuing_initial',follow='fixture_continuing_follow';
  const choice='Plan.md',opening='\ufeffCafé ☕\r\n\n  preserve exact whitespace\t\n';
  const intro=opening+'Discuss /home/operator/review.md and .env only as prose.\r\n';
  const text=intro+'x'.repeat(262144-Buffer.byteLength(intro));
  const options={assignment:{request_id:first,schema_version:1,brief:'Summarize these notes.',
    inputs:[],execution_scope:'read-only',expected_output:'One result'},require_local_context:true};
  async function rpc(name,args) {
    // Every call opens a new requester process. Actual production JSON-RPC, not an injected backend.
    const cp=spawn(process.execPath,['bin/dalan.mjs','mcp'],{env,stdio:['pipe','pipe','pipe']});
    const timer=setTimeout(()=>cp.kill('SIGKILL'),12_000);
    try {
      let stdout='',stderr='';
      cp.stdout.setEncoding('utf8').on('data',v=>stdout+=v);
      cp.stderr.setEncoding('utf8').on('data',v=>stderr+=v);
      cp.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n');
      const [status]=await once(cp,'close');
      assert.equal(status,0,'requester fixture exited unexpectedly');
      assert.ok(!stdout.includes(root)&&!stdout.includes(privateRoot)&&!stderr.includes(root),'requester output disclosed a local path');
      const reply=JSON.parse(stdout);
      assert.equal(reply.error,undefined);
      return reply.result;
    } finally { clearTimeout(timer); }
  }
  try {
    await mkdir(join(root,'excluded'),{recursive:true});
    await mkdir(privateRoot);
    await writeFile(join(root,choice),text);
    await writeFile(join(root,'Too large.md'),text+'x');
    await writeFile(join(root,'excluded','Denied.md'),'blocked fixture');
    await writeFile(join(privateRoot,'Other.md'),'not inside the approved root');
    const config=defaultPath(h.home,'.config/dot-bridge/submission-policy.json');
    await writeFile(config,JSON.stringify({version:1,sensitive_paths:['excluded']}),{mode:0o600});
    await h.start();
    for(const [file,code] of [[undefined,'context_selection_required'],['missing.md','context_selection_unavailable'],
      ['Too large.md','context_too_large'],['excluded/Denied.md','context_path_withheld'],['../outside/Other.md','context_invalid_selection']]){
      const r=await rpc('dalan_work_offer',{...options,...(file===undefined?{}:{local_context_file:file})});
      assert.equal(r.structuredContent.code,code);
    }
    assert.equal(h.inspect(s=>s.hasAssignment(first)),false);
    const selected={...options,local_context_file:choice};
    const offered=await rpc('dalan_work_offer',selected);
    assert.equal(offered.isError,undefined);
    const handle=offered.structuredContent.subagent_id;
    assert.ok(/^sg_/.test(handle));
    assert.equal(offered.structuredContent.request_id,first);
    assert.equal(offered.structuredContent.selected_worker,h.inspect(s=>s.get(first).target_worker));
    const localCredential=ownerToken((await readFile(ownerFile,'utf8')).trim(),'ordinary-stdio-work:'+handle);
    const owner=await h.admin('/get?id='+first+'&peek=1',null,{'x-owner-capability':localCredential});
    assert.equal(owner.status,200);
    assert.equal(owner.body.selected_worker,h.inspect(s=>s.get(first).target_worker));
    const foreign=await h.admin('/get?id='+first+'&peek=1',null,{'x-owner-capability':'inert incorrect owner'});
    assert.notEqual(foreign.status,200);assert.equal(foreign.body.selected_worker,undefined);
    const captured=decodeRequesterLocalContext(owner.body.assignment.brief);
    assert.equal(captured.text,text);
    assert.equal(captured.manifest.byte_length,Buffer.byteLength(text));
    assert.equal(captured.manifest.display_name,choice);
    assert.equal(owner.body.publication_authority.publish_restriction,'attachment_standing_publication_forbidden');
    assert.equal((await rpc('dalan_work_offer',selected)).structuredContent.duplicate,true);
    const artifactId='art_fixture_document';
    const artifactBytes=Buffer.from('A complete example deliverable.\n');
    const artifactDigest=createHash('sha256').update(artifactBytes).digest('hex');
    const artifactFile=join(h.home,'sealed-fixture.txt');
    await writeFile(artifactFile,artifactBytes);
    const claim=await h.tool('claim',{request_id:first,claimant:'fixture runner'});
    assert.ok(claim.claim_id,claim.error);
    const worker=await h.get(first);
    assert.ok(worker.assignment,worker.error);
    assert.deepEqual(decodeRequesterLocalContext(worker.assignment.brief),captured);
    h.inspect(s=>{
      s.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at)
        VALUES(?,?,?,?,?,?,?,1,?)`).run(artifactId,first,claim.claim_id,'upload',artifactFile,artifactBytes.length,artifactDigest,s.stamp());
      s.finish(first,claim.claim_id,'completed','Initial result','Fixture result.','local-principal',{artifacts:[{id:artifactId}]});
    });
    const recovered=await rpc('dalan_work_recover',{subagent_id:handle,request_id:first});
    assert.equal(recovered.structuredContent.report.result,'Fixture result.');
    assert.equal(recovered.structuredContent.selected_worker,h.inspect(s=>s.get(first).target_worker));
    assert.ok(!JSON.stringify(recovered).includes(localCredential));
    const cliResult=await cli('get',first,'--peek');
    assert.equal(cliResult.report.receipt_id,recovered.structuredContent.report.receipt_id);
    const output=join(h.home,'downloaded-fixture.txt');
    assert.equal((await cli('artifact',artifactId,'--output',output)).sha256,artifactDigest);
    assert.deepEqual(await readFile(output),artifactBytes);
    const receiptDirectory=defaultPath(h.home,'.local/share/dot-bridge/receipts');
    const receiptFile=ownerReceiptFile(receiptDirectory,first);
    const unrelatedReceipt=JSON.stringify({request_id:first,token:'fixture unrelated owner'});
    await writeFile(receiptFile,unrelatedReceipt);
    const stillRecoverable=await rpc('dalan_work_recover',{subagent_id:handle,request_id:first});
    assert.equal(stillRecoverable.structuredContent.cli_receipt,'unavailable');
    assert.equal(stillRecoverable.structuredContent.report.receipt_id,cliResult.report.receipt_id);
    assert.equal(await readFile(receiptFile,'utf8'),unrelatedReceipt);
    const nextOptions={...selected,subagent_id:handle,prior_request_id:first,assignment:{...options.assignment,request_id:follow}};
    const noNewAttachment={subagent_id:handle,prior_request_id:first,assignment:{...options.assignment,request_id:'fixture_follow_from_private'}};
    const next=await rpc('dalan_work_follow',nextOptions);
    assert.equal(next.isError,undefined);
    assert.equal(next.structuredContent.subagent_id,handle);
    assert.equal(next.structuredContent.request_id,follow);
    assert.equal(next.structuredContent.selected_worker,h.inspect(s=>s.get(first).target_worker));
    const exactFollow=await h.admin('/get?id='+follow+'&peek=1',null,{'x-owner-capability':localCredential});
    assert.equal(exactFollow.status,200);
    assert.equal(exactFollow.body.follows.request_id,first);
    assert.equal(decodeRequesterLocalContext(exactFollow.body.assignment.brief).text,text);
    assert.equal((await rpc('dalan_work_follow',nextOptions)).structuredContent.duplicate,true);
    await writeFile(join(root,choice),'changed before replay');
    assert.equal((await rpc('dalan_work_follow',nextOptions)).isError,true);
    const inherited=await rpc('dalan_work_follow',noNewAttachment);
    assert.equal(inherited.isError,undefined);
    const inheritedAuthority=h.inspect(s=>s.publicationAuthority(noNewAttachment.assignment.request_id));
    assert.equal(inheritedAuthority.publish_restriction,'attachment_standing_publication_forbidden');
    assert.deepEqual(h.inspect(s=>s.subagentHistory(handle,localCredential).work.map(row=>row.request_id)),[first,follow,noNewAttachment.assignment.request_id]);
  } finally { await h.close(); }
});

test('evidence implementation follow validates before capture and leaves scope decisions to the owner',async()=>{
  const handle='sg_'+'a'.repeat(43), prior='fixture_prior', next='fixture_impl_follow';
  const assignment={request_id:next,schema_version:1,brief:'Implement the scoped change.',
    inputs:[{github_repo:'fixture/project',base_sha:'a'.repeat(40)}],scope_paths:['src/allowed'],
    execution_scope:'implementation',expected_output:'one patch'};
  const args={assignment,subagent_id:handle,prior_request_id:prior,execution:'worker',local_context_file:'Chosen.md'};
  const submitted=[], calls=[];
  let deny=false;
  const selectedText='This selected text may not change the assigned scope.';
  const run=createRequesterWorkRoute({
    credential:()=> 'fixture owner',
    capture:()=>({text:selectedText,manifest:{version:1,kind:'requester_text',display_name:'Chosen.md',
      encoding:'utf-8',byte_length:Buffer.byteLength(selectedText),sha256:createHash('sha256').update(selectedText).digest('hex')}}),
    call:async(route,{payload}={})=>{
      calls.push(route);
      if(route==='/requester-capabilities')return {selected_context_max_bytes:262144};
      if(route.startsWith('/subagent?'))return {subagent_id:handle,work:[]};
      assert.equal(route,'/submit');
      submitted.push(payload);
      if(deny)throw Object.assign(new Error('owner declined scope'),{status:403,code:'owner_access_unavailable'});
      return {request_id:payload.assignment.request_id,subagent_id:handle,status:'queued',selected_worker:'muse',
        duplicate:submitted.length===2};
    },
  });
  for(const [patch,code] of [
    [{inputs:[]},'implementation_source_required'],
    [{inputs:[{...assignment.inputs[0],head_sha:'b'.repeat(40)}]},'implementation_source_required'],
    [{scope_paths:[]},'implementation_writable_scope_required'],
    [{scope_paths:['../outside']},'implementation_writable_scope_required'],
  ]){
    const r=await run('dalan_work_follow',{...args,assignment:{...assignment,...patch}});
    assert.equal(r.structuredContent.code,code);
    assert.equal(r.structuredContent.request_certainty,'not_sent');
  }
  assert.deepEqual(calls,[],'invalid inputs must not capture or contact the owner');
  assert.equal((await run('dalan_work_follow',args)).structuredContent.selected_worker,'muse');
  assert.equal((await run('dalan_work_follow',args)).structuredContent.duplicate,true);
  assert.deepEqual(submitted[0],submitted[1]);
  assert.equal(submitted[0].worker,undefined);
  assert.equal(submitted[0].execution,'worker');
  assert.equal(submitted[0].follows.prior_id,prior);
  assert.deepEqual(submitted[0].assignment.scope_paths,assignment.scope_paths);
  assert.equal(decodeRequesterLocalContext(submitted[0].assignment.brief).text,selectedText);
  deny=true;
  const refused=await run('dalan_work_follow',{...args,assignment:{...assignment,request_id:'fixture_owner_denied',scope_paths:['src/other']}});
  assert.equal(refused.isError,true);
  assert.equal(refused.structuredContent.selected_worker,null);
  assert.equal(submitted.length,3,'owner refusal does not try another worker or a wider scope');
});

// One requester factory stays alive while the owner advertisement changes.
test('selected text fetches the current owner capability before each capture or submission', async()=>{
  const assignment={request_id:'negotiated_evidence_1206',schema_version:1,brief:'Review fixture.',inputs:[],execution_scope:'read-only',expected_output:'report'};
  const selected={assignment,local_context_file:'Selected.md'};
  const selectedText='x'.repeat(200000);
  const manifest={version:1,kind:'requester_text',display_name:'Selected.md',encoding:'utf-8',
    byte_length:Buffer.byteLength(selectedText),sha256:createHash('sha256').update(selectedText).digest('hex')};
  let cap=65536,capReads=0,captures=0,submissions=0,received,offline=false;
  const calls=[];
  const run=createRequesterWorkRoute({
    credential:()=> 'fixture owner',
    capture:(_name,maxBytes)=>{
      calls.push('capture');
      captures++;
      assert.equal(maxBytes,cap);
      if(manifest.byte_length>maxBytes)throw Object.assign(new Error('too large'),{code:'context_too_large'});
      return {manifest,text:selectedText};
    },
    call:async(route,{payload}={})=>{
      calls.push(route);
      if(route==='/requester-capabilities'){
        capReads++;
        if(offline)throw new Error('capability unavailable');
        return {selected_context_max_bytes:cap};
      }
      if(route.startsWith('/subagent?'))return {subagent_id:new URL(route,'http://fixture.invalid').searchParams.get('id'),work:[]};
      assert.equal(route,'/submit');
      submissions++;
      received=payload;
      return {request_id:payload.assignment.request_id,subagent_id:payload.subagent_id,status:'queued',duplicate:submissions===2};
    },
  });
  const offer=()=>run('dalan_work_offer',selected);
  let outcome=await offer();
  assert.equal(outcome.structuredContent.code,'context_too_large');
  assert.match(outcome.structuredContent.error,/65,536 UTF-8 bytes/);
  assert.deepEqual(calls,['/requester-capabilities','capture']);
  assert.equal(submissions,0);
  cap=262144;
  outcome=await offer();
  assert.equal(outcome.structuredContent.request_id,assignment.request_id);
  assert.equal(decodeRequesterLocalContext(received.assignment.brief).text,selectedText);
  assert.equal((await offer()).structuredContent.duplicate,true);
  cap=199999;
  assert.equal((await offer()).structuredContent.code,'context_too_large');
  assert.equal(submissions,2);
  cap='262144';
  assert.equal((await offer()).structuredContent.code,'context_limit_unavailable');
  offline=true;
  assert.equal((await offer()).structuredContent.code,'context_limit_unavailable');
  assert.equal(captures,4);
  assert.equal(submissions,2);
  offline=false;
  cap=262144;
  await run('dalan_work_follow',{...selected,subagent_id:outcome.structuredContent.subagent_id,prior_request_id:'fixture_prior'});
  assert.equal(capReads,7,'follow also rereads the cap');
  await run('dalan_work_offer',{assignment:{...assignment,request_id:'non_evidence_1206'}});
  assert.equal(capReads,7,'no-file calls never request capabilities');
});
