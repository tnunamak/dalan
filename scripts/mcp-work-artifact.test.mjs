import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';

const handle='sg_'+'h'.repeat(43), work='fixture_artifact_job', art='art_fixture_sealed';
const bytes=Buffer.from('B7-PARITY-1545\n'),sha256=createHash('sha256').update(bytes).digest('hex');
const command={jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'dalan_work_artifact',
  arguments:{subagent_id:handle,request_id:work,artifact_id:art}}};
function fixture({wrongHandle=false,foreign=false,mismatch=false,wrongHeader=false,wrongSize=false,missing=false,large=false}={}){
  const calls=[];
  const run=createRequesterWorkRoute({credential:value=>value===handle?'fixture-authority':'no authority',call:async(route,options)=>{
    calls.push({route,options});
    assert.equal(options.token,'fixture-authority');
    if(foreign)throw Object.assign(new Error('private foreign diagnostic'),{owner_access_unavailable:true});
    if(route==='/get?id='+work+'&peek=1')return {request_id:work,subagent_id:wrongHandle?'sg_'+'f'.repeat(43):handle,
      status:'claimed',artifacts:missing?[]:[{id:art,size:large?2**30:wrongSize?14:15,sha256}]};
    assert.equal(route,'/artifact?id='+art);
    assert.equal(options.responseType,'artifact');
    assert.ok(options.maxResponseBytes<=1024*1024);
    return {bytes:mismatch?Buffer.from('B7-PARITY-xxxx\n'):bytes,sha256:wrongHeader?'0'.repeat(64):sha256};
  }});
  return {calls,dispatch:()=>handleFrame(command,{requesterWork:run})};
}
test('MCP requester advertises exact work artifact and returns original sealed bytes before finish',async()=>{
  const tools=await handleFrame({jsonrpc:'2.0',id:6,method:'tools/list'});
  const entry=tools.result.tools.find(tool=>tool.name==='dalan_work_artifact');
  assert.deepEqual(entry.inputSchema.required,['subagent_id','request_id','artifact_id']);
  assert.equal(entry.annotations.readOnlyHint,true);
  const f=fixture(),r=(await f.dispatch()).result;
  assert.equal(r.isError,undefined);
  assert.deepEqual(r.structuredContent,{subagent_id:handle,request_id:work,artifact_id:art,sha256,size:15});
  const v=r.content[0];
  assert.equal(v.type,'resource');
  assert.equal(v.resource.mimeType,'application/octet-stream');
  assert.deepEqual(Buffer.from(v.resource.blob,'base64'),bytes);
  assert.equal(f.calls.length,2);
});
test('wrong work, foreign owner, unlisted or oversized artifact return no bytes and do not download',async()=>{
  for(const gate of ['wrongHandle','foreign','missing','large']){
    const f=fixture({[gate]:true}),r=(await f.dispatch()).result;
    assert.equal(r.isError,true,gate);
    assert.equal(r.structuredContent.code,'work_artifact_unavailable');
    assert.ok(!JSON.stringify(r).includes('private foreign diagnostic'));
    assert.ok(!r.content.some(x=>x.type==='resource'));
    assert.equal(f.calls.length,1,gate);
  }
});
test('incorrect digest, missing hash agreement or wrong byte size returns no bytes',async()=>{
  for(const mode of ['mismatch','wrongHeader','wrongSize']){
    const f=fixture({[mode]:true}),r=(await f.dispatch()).result;
    assert.equal(r.isError,true,mode);
    assert.ok(!r.content.some(x=>x.type==='resource'));
    assert.equal(f.calls.length,2,mode);
  }
});
