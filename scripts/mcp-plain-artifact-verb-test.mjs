import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {createRequesterWorkRoute,handleFrame,TOOLS} from '../src/mcp-stdio.mjs';

const work='fixture_plain_job', art='art_fixture_plain';
const bytes=Buffer.from('V2-25-PLAIN-ARTIFACT\n'),sha256=createHash('sha256').update(bytes).digest('hex');
const ownerToken='fixture-home-authority';
function fixture({listed=[art],large=false}={}){
  const calls=[];
  const run=createRequesterWorkRoute({credential(){throw new Error('plain verb must not use a subagent credential');},
    homeCredential:id=>{assert.equal(id,work);return ownerToken;},
    call:async(route,options)=>{
      calls.push({route,options});
      assert.equal(options.token,ownerToken);
      if(route==='/get?id='+work+'&peek=1')return {request_id:work,status:'finished',
        artifacts:listed.map(id=>({id,size:large?512*1024+1:bytes.length,sha256}))};
      assert.equal(route,'/artifact?id='+art);
      assert.equal(options.maxResponseBytes,512*1024);
      return {bytes,sha256};
    }});
  return {calls,call:(artifact_id=art)=>handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'dalan_artifact',arguments:{request_id:work,artifact_id}}},{requesterWork:run})};
}
test('plain catalog advertises dalan_artifact with request_id and artifact_id',async()=>{
  const tool=TOOLS.find(t=>t.name==='dalan_artifact');
  assert.deepEqual(tool.inputSchema.required,['request_id','artifact_id']);
  assert.equal(tool.annotations.readOnlyHint,true);
  const list=(await handleFrame({jsonrpc:'2.0',id:2,method:'tools/list'})).result.tools;
  assert.ok(list.some(t=>t.name==='dalan_artifact'));
});
test('owner fetches a listed artifact: exact bytes and matching sha256',async()=>{
  const f=fixture(),r=(await f.call()).result;
  assert.equal(r.isError,undefined);
  assert.deepEqual(r.structuredContent,{request_id:work,artifact_id:art,sha256,size:bytes.length});
  assert.deepEqual(Buffer.from(r.content[0].resource.blob,'base64'),bytes);
  assert.equal(createHash('sha256').update(Buffer.from(r.content[0].resource.blob,'base64')).digest('hex'),r.structuredContent.sha256);
});
test('an artifact id that is not listed is refused and no bytes are fetched',async()=>{
  const f=fixture({listed:['art_fixture_other']}),r=(await f.call()).result;
  assert.equal(r.isError,true);
  assert.equal(r.structuredContent.code,'work_artifact_unavailable');
  assert.ok(!r.content.some(x=>x.type==='resource'));
  assert.deepEqual(f.calls.map(x=>x.route),['/get?id='+work+'&peek=1']);
});
test('an oversize artifact returns work_artifact_inline_limit with the file-fetch next step',async()=>{
  const f=fixture({large:true}),r=(await f.call()).result;
  assert.equal(r.isError,true);
  assert.equal(r.structuredContent.code,'work_artifact_inline_limit');
  assert.equal(r.structuredContent.inline_limit_bytes,512*1024);
  assert.match(r.structuredContent.next_step,/dalan artifact ARTIFACT_ID --output NEW_FILE/);
  assert.ok(!r.content.some(x=>x.type==='resource'));
  assert.deepEqual(f.calls.map(x=>x.route),['/get?id='+work+'&peek=1']);
});
