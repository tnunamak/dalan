import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {unlink,writeFile} from 'node:fs/promises';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {adminSocketPath} from '../src/admin-socket.mjs';
import {defaultPath,ownerReceiptFile} from '../src/paths.mjs';
import {adminRequest} from '../src/admin-http-client.mjs';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';
import {ownerToken} from '../src/owner-capability.mjs';
import {fixtureEnv} from '../src/test-support/fixture-env.mjs';
import {harness} from './fault-cancel-finish-e2e.mjs';

const repo=resolve(new URL('..',import.meta.url).pathname);
export const assignment=request_id=>({request_id,schema_version:1,brief:'Inert qualification fixture only.',
  expected_output:'One exact result.',inputs:[],execution_scope:'read-only'});

export function verifyDisposableJourney({original,follow,firstReceipt,followReceipt,recovered,recoveredFollow}) {
  assert.match(original.subagent_id,/^sg_/);
  assert.equal(follow.subagent_id,original.subagent_id);
  assert.notEqual(follow.request_id,original.request_id);
  assert.equal(recovered.report.receipt_id,firstReceipt);
  assert.equal(recoveredFollow.report.receipt_id,followReceipt);
  assert.notEqual(firstReceipt,followReceipt);
  assert.ok(firstReceipt&&followReceipt);
}

// Installs no callers, uses no credentials and starts no model. A probe entry
// chooses the native transport; the default uses Dalan's real local MCP stdio.
export async function withDisposableNativeBridge(caller, exercise) {
  if(typeof caller!=='string'||!/^[a-z0-9][a-z0-9-]{0,47}$/.test(caller))throw Error('unknown installed caller selector');
  const h=await harness('native-probe',{legacyHome:true,isolatedServiceHome:true,cleanEnvironment:true});
  const socket=adminSocketPath(defaultPath(h.home,'.local/share/dot-bridge'));
  const ownerSecret=randomBytes(32).toString('hex');
  const ownerSecretFile=defaultPath(h.home,'.config/dot-bridge/acp-secret');
  const env=fixtureEnv(h.home,{DALAN_HOME:h.home,DOT_ACP_SOCKET:socket,DOT_ACP_SECRET_FILE:ownerSecretFile});
  const foreignSecretFile=join(h.home,'foreign-fixture-owner');
  const open=new Set();
  let passed=false;
  async function client(socketPath=socket,{foreign=false}={}) {
    // The only negative target is a non-existent socket inside this same fixture.
    if(socketPath!==socket&&socketPath!==join(h.home,'wrong.sock'))throw Error('fixture endpoint not allowed');
    const c=new Client({name:'dalan-owner-qualification',version:'0'});
    open.add(c);
    try{
      await c.connect(new StdioClientTransport({command:process.execPath,args:[join(repo,'bin/dalan.mjs'),'mcp'],
        cwd:h.home,env:{...env,DOT_ACP_SOCKET:socketPath,...(foreign?{DOT_ACP_SECRET_FILE:foreignSecretFile}:{})},stderr:'pipe'}),{timeout:5000});
      return {call:(name,args)=>c.callTool({name,arguments:args},undefined,{timeout:12000})};
    }catch(error){await c.close().catch(()=>{});open.delete(c);throw error;}
  }
  const complete=async(request_id,result)=>{
    const claim=await h.tool('claim',{request_id,claimant:'synthetic-qualification'});
    assert.ok(claim.claim_id,'fixture job was not claimable');
    const finished=await h.tool('finish',{request_id,claim_id:claim.claim_id,outcome:'completed',summary:'Fixture done',result});
    assert.ok(finished.receipt_id,'fixture produced no original receipt');
    return finished.receipt_id;
  };
  // Lose the response to one exact inert submit on this fixture socket, or interrupt before it reaches the bridge.
  // No local receipt is synthesized by this transport seam.
  const offerDroppingReply=async (args,{admit=true}={})=>{
    let attempted=false,accepted=null;
    const requesterWork=createRequesterWorkRoute({
      credential:handle=>ownerToken(ownerSecret,'ordinary-stdio-work:'+handle),
      homeCredential:id=>ownerToken(ownerSecret,id),
      call:async(route,options)=>{
        if(route!=='/submit') return adminRequest(socket,route,options);
        assert.equal(options.payload.assignment.request_id,args.assignment.request_id);
        attempted=true;
        if(admit) {
          accepted=await adminRequest(socket,route,options);
          assert.equal(accepted.request_id,args.assignment.request_id);
        }
        throw Object.assign(new Error('fixture interrupted the submit response'),{kind:'transport'});
      },
    });
    const response=await handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'dalan_work_offer',arguments:args}},{requesterWork});
    assert.ok(attempted,'the requester must attempt the exact submission');
    assert.equal(Boolean(accepted),admit,'only the admitted variant is sent to the bridge');
    return response.result;
  };
  const discardRequesterReceipt=id=>unlink(ownerReceiptFile(defaultPath(h.home,'.local/share/dot-bridge/receipts'),id));
  const admittedCount=id=>h.inspect(s=>s.db.prepare("SELECT count(*) AS count FROM lifecycle_events WHERE request_id=? AND type='queued'").get(id).count);
  try{
    await writeFile(ownerSecretFile,ownerSecret+'\n',{mode:0o600,flag:'wx'});
    await writeFile(foreignSecretFile,randomBytes(32).toString('hex')+'\n',{mode:0o600,flag:'wx'});
    if(caller==='fixture-owner-cancel') {
      // This disposable owner explicitly permits the two concurrent inert text jobs.
      const limits=defaultPath(h.home,'.config/dot-bridge/limits.json');
      await writeFile(limits,JSON.stringify({requester_allowance:{max_live:2}}),{mode:0o600,flag:'wx'});
    }
    await h.start();
    // Assert the actual owned admin socket is serving, not a loopback echo.
    assert.equal((await h.admin('/status')).status,200);
    const result=await exercise({caller,home:h.home,env,client,complete,offerDroppingReply,discardRequesterReceipt,admittedCount,jobStatus:id=>h.inspect(s=>s.get(id).status),hasJob:id=>h.inspect(s=>s.hasAssignment(id)),
      wrongSocket:join(h.home,'wrong.sock')});
    passed=true;
    return result;
  }finally{
    await Promise.allSettled([...open].map(c=>c.close()));
    if(passed)h.beginPassedTeardown();
    await h.close();
  }
}

export async function runStdioFixture(caller='fixture-stdio') {
  return withDisposableNativeBridge(caller,async fixture=>{
    const one=assignment('fixture_'+randomUUID()), two=assignment('fixture_'+randomUUID());
    const bad=await fixture.client(fixture.wrongSocket);
    const refused=await bad.call('dalan_work_offer',{assignment:one});
    assert.equal(refused.isError,true);
    assert.equal(fixture.hasJob(one.request_id),false);
    const owner=await fixture.client();
    const request=async(name,args)=>{
      const reply=await owner.call(name,args);
      assert.notEqual(reply.isError,true,name+' was refused');
      return reply.structuredContent;
    };
    const original=await request('dalan_work_offer',{assignment:one});
    assert.equal(original.request_id,one.request_id);
    const exact='original fixture ☕\r\n', next='linked fixture ☕\r\n';
    const firstReceipt=await fixture.complete(one.request_id,exact);
    const recovered=await request('dalan_work_recover',{subagent_id:original.subagent_id,request_id:one.request_id});
    const follow=await request('dalan_work_follow',{subagent_id:original.subagent_id,prior_request_id:one.request_id,assignment:two});
    const followReceipt=await fixture.complete(two.request_id,next);
    const recoveredFollow=await request('dalan_work_recover',{subagent_id:original.subagent_id,request_id:two.request_id});
    verifyDisposableJourney({original,follow,firstReceipt,followReceipt,recovered,recoveredFollow});
    assert.equal(recovered.report.result,exact);
    assert.equal(recoveredFollow.report.result,next);
    return {caller,transport:'dalan-stdio-fixture',exact_original:true,linked_follow:true,qualified_installed_caller:false,home:fixture.home};
  });
}
