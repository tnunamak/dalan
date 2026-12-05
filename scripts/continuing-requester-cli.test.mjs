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

import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { harness } from './fault-cancel-finish-e2e.mjs';
import { defaultPath } from '../src/paths.mjs';
import { ownerToken } from '../src/owner-capability.mjs';
import { decodeRequesterLocalContext } from '../src/requester-local-context.mjs';

test('selected local text through actual stdio and owner socket survives replay and follow-up', { timeout: 55_000 }, async()=>{
  const h=await harness('continuing-text',{legacyHome:true,isolatedServiceHome:true});
  const root=join(h.home,'context');
  const privateRoot=join(h.home,'outside');
  const ownerFile=join(h.home,'owner-fixture');
  const env={PATH:process.env.PATH,HOME:h.home,DALAN_HOME:h.home,
    DOT_ACP_SECRET_FILE:ownerFile,DALAN_REQUESTER_CONTEXT_ROOT:root};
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
    assert.equal((await rpc('dalan_work_offer',selected)).structuredContent.duplicate,true);
    h.inspect(s=>{
      const claim=s.claim(first,'fixture runner');
      s.finish(first,claim.claim_id,'completed','Initial result','Fixture result.');
    });
    const recovered=await rpc('dalan_work_recover',{subagent_id:handle,request_id:first});
    assert.equal(recovered.structuredContent.report.result,'Fixture result.');
    assert.ok(!JSON.stringify(recovered).includes(localCredential));
    const nextOptions={...selected,subagent_id:handle,prior_request_id:first,assignment:{...options.assignment,request_id:follow}};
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
    assert.deepEqual(h.inspect(s=>s.subagentHistory(handle,localCredential).work.map(row=>row.request_id)),[first,follow]);
  } finally { await h.close(); }
});
