import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {callTool,createRequesterWorkRoute,handleFrame,RESULT_CAP_BYTES} from '../src/mcp-stdio.mjs';

const handle='sg_'+'h'.repeat(43), work='fixture_artifact_job', art='art_fixture_sealed';
const bytes=Buffer.from('B7-PARITY-1545\n'),sha256=createHash('sha256').update(bytes).digest('hex');
const command={jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'dalan_work_artifact',
  arguments:{subagent_id:handle,request_id:work,artifact_id:art}}};
function fixture({wrongWork=false,wrongHandle=false,foreign=false,mismatch=false,wrongHeader=false,wrongSize=false,missing=false,large=false,badDigest=false,legacyOwner=false}={}){
  const calls=[];
  const alternateOwnerAccess=()=> 'fixture-home-authority';
  const run=createRequesterWorkRoute({credential:value=>value===handle?'fixture-authority':'no authority',
    ...(legacyOwner?{homeCredential(){return alternateOwnerAccess();}}:{}),call:async(route,options)=>{
    calls.push({route,options});
    if(foreign||legacyOwner&&options.token==='fixture-authority')
      throw Object.assign(new Error('private foreign diagnostic'),{owner_access_unavailable:true});
    assert.equal(options.token,legacyOwner?'fixture-home-authority':'fixture-authority');
    if(route==='/get?id='+work+'&peek=1')return {request_id:wrongWork?'other_fixture_artifact_job':work,
      ...(legacyOwner?{}:{subagent_id:wrongHandle?'sg_'+'f'.repeat(43):handle}),status:'claimed',
      artifacts:missing?[]:[{id:art,size:large?512*1024+1:wrongSize?14:15,sha256:badDigest?'fixture-not-a-digest':sha256}]};
    assert.equal(route,'/artifact?id='+art);
    assert.equal(options.responseType,'artifact');
    assert.equal(options.maxResponseBytes,512*1024);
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
test('foreign, wrong work or handle, unlisted and invalid metadata have one opaque error',async()=>{
  let opaque;
  for(const flags of [{wrongWork:true},{wrongHandle:true},{foreign:true},{missing:true},{large:true,badDigest:true}]){
    const f=fixture(flags),r=(await f.dispatch()).result;
    assert.equal(r.isError,true);
    assert.equal(r.structuredContent.code,'work_artifact_unavailable');
    if(opaque)assert.deepEqual(r,opaque);else opaque=r;
    assert.ok(!/private foreign diagnostic|fixture_artifact_job|art_fixture_sealed|next_step/.test(JSON.stringify(r)));
    assert.ok(!r.content.some(x=>x.type==='resource'));
    assert.deepEqual(f.calls.map(x=>x.route),['/get?id='+work+'&peek=1']);
  }
});
test('known bound oversize returns conditional owner CLI guidance without fetching bytes',async()=>{
  const f=fixture({large:true}),r=(await f.dispatch()).result;
  assert.equal(r.isError,true);
  assert.equal(r.structuredContent.code,'work_artifact_inline_limit');
  assert.equal(r.structuredContent.request_id,work);
  assert.equal(r.structuredContent.artifact_id,art);
  assert.equal(r.structuredContent.size,512*1024+1);
  assert.equal(r.structuredContent.inline_limit_bytes,512*1024);
  assert.match(r.structuredContent.next_step,/original saved owner receipt in the same bridge home/);
  assert.match(r.structuredContent.next_step,/dalan get REQUEST_ID --peek --json/);
  assert.match(r.structuredContent.next_step,/if the artifact is still listed/i);
  assert.match(r.structuredContent.next_step,/dalan artifact ARTIFACT_ID --output NEW_FILE/);
  assert.ok(!Object.hasOwn(r.structuredContent,'path'));
  assert.ok(!Object.hasOwn(r.structuredContent,'sha256'));
  assert.ok(!r.content.some(item=>item.type==='resource'));
  assert.deepEqual(f.calls.map(x=>x.route),['/get?id='+work+'&peek=1']);
});
test('legacy work-bound owner reads keep small-byte behavior without receiving oversize guidance',async()=>{
  const small=fixture({legacyOwner:true}),smallReply=(await small.dispatch()).result;
  assert.equal(smallReply.isError,undefined);
  assert.deepEqual(Buffer.from(smallReply.content[0].resource.blob,'base64'),bytes);
  assert.deepEqual(small.calls.map(x=>x.route),['/get?id='+work+'&peek=1','/get?id='+work+'&peek=1','/artifact?id='+art]);

  const large=fixture({legacyOwner:true,large:true}),largeReply=(await large.dispatch()).result;
  const opaque=(await fixture({missing:true}).dispatch()).result;
  assert.deepEqual(largeReply,opaque,'no size or guidance without an exact returned handle');
  assert.deepEqual(large.calls.map(x=>x.route),['/get?id='+work+'&peek=1','/get?id='+work+'&peek=1']);
});
test('incorrect digest, missing hash agreement or wrong byte size returns no bytes',async()=>{
  for(const mode of ['mismatch','wrongHeader','wrongSize']){
    const f=fixture({[mode]:true}),r=(await f.dispatch()).result;
    assert.equal(r.isError,true,mode);
    assert.ok(!r.content.some(x=>x.type==='resource'));
    assert.equal(f.calls.length,2,mode);
  }
});

test('a capped inbox keeps a working continuation and marks nothing read',async()=>{
  const original=childProcess.spawn, calls=[];
  const row=i=>({request_id:'fixture-'+i,group:'finished_unread',summary:'音'.repeat(140)});
  const rows=Array.from({length:180},(_,i)=>row(i));
  const window={scope:'all',total:rows.length,items:rows,
    older_unread_continuation:{checked:false,next:'dalan inbox --all --since all'},
    unknown:Array.from({length:60},(_,i)=>'fixture-metadata-'+i+'音'.repeat(140))};
  let payload=window, exitCode=1;
  childProcess.spawn=(_node,argv)=>{
    calls.push(argv.slice(1));
    const child=new EventEmitter();
    child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin=new EventEmitter();
    child.stdin.end=()=>queueMicrotask(()=>{
      child.stdout.emit('data',JSON.stringify(payload));
      child.emit('close',exitCode,null);
    });
    return child;
  };
  syncBuiltinESMExports();
  try {
    assert.ok(Buffer.byteLength(JSON.stringify(window))>RESULT_CAP_BYTES);
    const large=await callTool('dalan_inbox',{since:'7d'});
    const value=large.structuredContent;
    assert.ok(value?.older_unread_continuation,'the only way to find old items is kept');
    assert.equal(value.older_unread_continuation.checked,false);
    assert.equal(value.older_unread_continuation.next,'dalan inbox --all --since all');
    assert.equal(value.inbox_truncated,true);
    assert.ok(value.items.length>0&&value.items.length<rows.length);
    assert.equal(value.omitted_items,rows.length-value.items.length);
    assert.deepEqual(value.items.map(x=>x.request_id),rows.slice(0,value.items.length).map(x=>x.request_id));
    assert.equal(Object.hasOwn(value,'unknown'),false);
    assert.ok(Buffer.byteLength(large.content[0].text)<=RESULT_CAP_BYTES);
    assert.deepEqual(JSON.parse(large.content[0].text),value);
    payload={...window,items:[{...row(0),summary:'音'.repeat(14000)}],total:1};
    const empty=(await callTool('dalan_inbox',{since:'7d'})).structuredContent;
    assert.equal(empty.older_unread_continuation.checked,false);
    assert.deepEqual(empty.items,[]);
    assert.equal(empty.omitted_items,1);
    exitCode=0;
    payload={scope:'all',total:1,items:[row(1)],older_unread_continuation:window.older_unread_continuation};
    assert.deepEqual((await callTool('dalan_inbox',{since:'7d'})).structuredContent,payload);
    payload={scope:'all',total:1,items:[row(1)]};
    assert.deepEqual((await callTool('dalan_inbox',{since:'all'})).structuredContent,payload);
    payload={scope:'all',total:rows.length,items:rows};
    assert.ok(Buffer.byteLength(JSON.stringify(payload))>RESULT_CAP_BYTES);
    const allTime=await callTool('dalan_inbox',{since:'all'}), allValue=allTime.structuredContent;
    assert.equal(allValue.scope,'all');
    assert.equal(allValue.total,rows.length);
    assert.equal(allValue.inbox_truncated,true);
    assert.ok(allValue.items.length>0&&allValue.items.length<rows.length);
    assert.equal(allValue.omitted_items,rows.length-allValue.items.length);
    assert.deepEqual(allValue.items.map(x=>x.request_id),rows.slice(0,allValue.items.length).map(x=>x.request_id));
    assert.equal(allValue.inbox_continuation.next,'dalan inbox --all --since all --json');
    assert.match(allValue.inbox_continuation.note,/Nothing was marked read/);
    assert.equal(Object.hasOwn(allValue,'older_unread_continuation'),false);
    assert.ok(Buffer.byteLength(allTime.content[0].text)<=RESULT_CAP_BYTES);
    assert.deepEqual(JSON.parse(allTime.content[0].text),allValue);
    assert.deepEqual(calls,[
      ['inbox','--all','--since','7d','--json'],['inbox','--all','--since','7d','--json'],
      ['inbox','--all','--since','7d','--json'],['inbox','--all','--since','all','--json'],
      ['inbox','--all','--since','all','--json'],
    ]);
  } finally {childProcess.spawn=original;syncBuiltinESMExports();}
});
