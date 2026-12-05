import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleFrame } from '../src/mcp-stdio.mjs';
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
  const choice='Plan.md',text='\ufeffCafé ☕\r\n\n  preserve exact whitespace\t\n';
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
    await writeFile(join(root,'excluded','Denied.md'),'blocked fixture');
    await writeFile(join(privateRoot,'Other.md'),'not inside the approved root');
    const config=defaultPath(h.home,'.config/dot-bridge/submission-policy.json');
    await writeFile(config,JSON.stringify({version:1,sensitive_paths:['excluded']}),{mode:0o600});
    for(const [file,code] of [[undefined,'context_selection_required'],['missing.md','context_selection_unavailable'],
      ['excluded/Denied.md','context_path_withheld'],['../outside/Other.md','context_invalid_selection']]){
      const r=await rpc('dalan_work_offer',{...options,...(file===undefined?{}:{local_context_file:file})});
      assert.equal(r.structuredContent.code,code);
    }
    await h.start();
    assert.equal(h.inspect(s=>s.hasAssignment(first)),false);
    const selected={...options,local_context_file:choice};
    const offered=await rpc('dalan_work_offer',selected);
    assert.equal(offered.isError,undefined);
    const handle=offered.structuredContent.subagent_id;
    assert.ok(/^sg_/.test(handle));
    assert.equal(offered.structuredContent.request_id,first);
    const localCredential=ownerToken((await readFile(ownerFile,'utf8')).trim(),'ordinary-stdio-work:'+handle);
    const owner=await h.admin('/get?id='+first+'&peek=1',null,{'x-owner-capability':localCredential});
    assert.equal(owner.status,200);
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
    h.inspect(s=>{
      const claim=s.claim(first,'fixture runner');
      s.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at)
        VALUES(?,?,?,?,?,?,?,1,?)`).run(artifactId,first,claim.claim_id,'upload',artifactFile,artifactBytes.length,artifactDigest,s.stamp());
      s.finish(first,claim.claim_id,'completed','Initial result','Fixture result.','local-principal',{artifacts:[{id:artifactId}]});
    });
    const recovered=await rpc('dalan_work_recover',{subagent_id:handle,request_id:first});
    assert.equal(recovered.structuredContent.report.result,'Fixture result.');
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

test('matching concurrent receipt writers durably recover after a killed first publisher', {timeout:10_000}, async()=>{
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const root=await mkdtemp(join(tmpdir(),'continuing-receipt-race-'));
  const request='fixture_caller_receipt';
  const library=new URL('../src/mcp-stdio.mjs',import.meta.url).href;
  const child=(mode)=>spawn(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs';
    import {rememberContinuingReceipt} from ${JSON.stringify(library)};
    const [mode,root,id]=process.argv.slice(1);
    const originalLink=fs.linkSync;
    const originalSync=fs.fsyncSync;
    let syncedDirectories=0;
    fs.fsyncSync=function(fd){
      const result=originalSync.call(fs,fd);
      if(fs.fstatSync(fd).isDirectory())syncedDirectories++;
      return result;
    };
    if(mode==='crash'){
      fs.linkSync=function(...args){
        const value=originalLink.apply(fs,args);
        fs.writeSync(1,'linked\\n');
        process.kill(process.pid,'SIGSTOP');
        return value;
      };
    }
    rememberContinuingReceipt(root,id,'inert receipt fixture material');
    console.log(JSON.stringify({saved:true,syncedDirectories}));
  `,mode,root,request],{stdio:['ignore','pipe','pipe']});
  const first=child('crash');
  const exited=once(first,'exit');
  try {
    const [line]=await once(first.stdout,'data');
    assert.equal(line.toString().trim(),'linked');
    first.kill('SIGKILL');
    const [,signal]=await exited;
    assert.equal(signal,'SIGKILL');
    const same=child('retry');
    let stdout='';
    same.stdout.on('data',part=>stdout+=part);
    const [exit]=await once(same,'close');
    assert.equal(exit,0);
    assert.deepEqual(JSON.parse(stdout),{saved:true,syncedDirectories:1});
    const receiptFile=ownerReceiptFile(root,request);
    assert.equal(JSON.parse(await readFile(receiptFile,'utf8')).request_id,request);
    const original=await readFile(receiptFile);
    const {rememberContinuingReceipt}=await import('../src/mcp-stdio.mjs');
    assert.throws(()=>rememberContinuingReceipt(root,request,'other inert fixture'),/different owner receipt/);
    assert.deepEqual(await readFile(receiptFile),original);
  } finally {
    if(first.exitCode===null&&first.signalCode===null)first.kill('SIGKILL');
    await rm(root,{recursive:true,force:true});
  }
});
