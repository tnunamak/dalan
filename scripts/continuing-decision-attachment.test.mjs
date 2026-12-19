import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {test} from 'node:test';
import {isRequesterResultChecking} from '../src/requester-result-view.mjs';
import {
  attemptId, explicitReadIntent, nativeContinuingHandle, parseNativeFollow, parsePrompt, Refusal, sha256, withoutNote,
} from '../src/acp-bridge.mjs';

const src=readFileSync(new URL('../bin/dot-acp-agent.mjs',import.meta.url),'utf8');
const slice=(a,b)=>{const start=src.indexOf(a),end=src.indexOf(b,start+1);assert.ok(start>=0&&end>start);return src.slice(start,end);};
const code=slice('async function flushPatchObservations(', '\n// ---------------------------------------------------------------- the turn')+
  slice('function assertNativeBinding(', '\nasync function resultText(')+
  slice('function currentTurn(', '\nfunction storedRepositoryContext(')+slice('function storedRepositoryContext(', '\nasync function heartbeat(');

const id='dec_fixture_attachment', otherHandle=nativeContinuingHandle('another-session');
const brief='Check the pinned example.';
const prompt=`[dot-decision:${id}]\n${brief}`;
function rig({handle,owner=true,worker='dot',status='queued',override={}}={}){
  let calls=0;
  const row={request_id:id,target_worker:worker,status,execution:'none',...handle&&{subagent_id:handle},
    assignment:{brief,acp_brief_hash:sha256(brief),inputs:[{github_repo:'example/fixture',base_sha:'a'.repeat(40)}]},...override};
  const ctl={abort:new AbortController(),pending:null,observations:[],promptRequestId:'fixture-prompt',generation:1};
  const session={id:'new-session',ctl,generation:1,completed:[]};
  const read=async requested=>{assert.equal(requested,id);if(!owner)throw new Refusal('another owner');return row;};
  const waitLoop=async (_s,c)=>({text:c.pending.rid});
  const f=runInNewContext(code+'\n({acquire,runTurn})',{
    WORKER:'dot', MAX_ATTEMPTS:1, CONTINUE_PROMPT:'Continue', isContinuation:text=>text.trim().replace(/\s+/g,' ')==='Continue', Refusal, Date, parsePrompt, parseNativeFollow,
    nativeContinuingHandle, sha256, withoutNote, explicitReadIntent, attemptId, withReadScope:x=>x,
    readRow:read,readRowOrThrow:read,saveSession:()=>{},waitLoop,
    call:async route=>{calls++;assert.equal(route,'/status');return {default_worker:'dot',owner_features:{continuing_subagents:1}};},
  });
  return {row,ctl,session,f,calls:()=>calls};
}
const run=(r,text=prompt)=>r.f.runTurn(r.session,r.ctl,text,async()=>{});
test('authenticated explicit decision can attach legacy or foreign bound work without joining its continuation',async()=>{
  for(const handle of [undefined,otherHandle]){
    const r=rig({handle,status:handle?'finished':'queued'});
    assert.equal((await run(r)).text,id);
    assert.equal(r.ctl.pending.decisionAttachment.handle,handle??null);
    assert.equal(r.ctl.pending.continuing,undefined);
    assert.equal(r.session.continuing,undefined);
    assert.equal(r.calls(),1,'no write or replacement request');
    r.ctl.pending=JSON.parse(JSON.stringify(r.ctl.pending));
    assert.equal((await run(r,'Continue')).text,id,'reload verifies original membership');
    r.row.assignment.inputs[0].base_sha='b'.repeat(40);
    await assert.rejects(run(r,'Continue'),/original decision attachment/);
  }
});
test('keeps owner, worker, brief, predecessor, and local native attempt fences',async()=>{
  await assert.rejects(run(rig({owner:false,handle:otherHandle})),/another owner/);
  await assert.rejects(run(rig({worker:'another',handle:otherHandle})),/different continuation/);
  await assert.rejects(run(rig({handle:otherHandle}),prompt+' changed'),/different brief/);
  await assert.rejects(run(rig({handle:otherHandle,override:{follows:{request_id:'dec_other'}}})),/different continuation/);
  const r=rig({handle:otherHandle});await run(r);
  await assert.rejects(run(r,`Follow-up ${id}\nNew work`),/does not own/);
  await assert.rejects(run(r,`Correct ${id}\nNew text`),/cannot correct/);
  const local=rig({handle:otherHandle});
  local.ctl.pending={rid:id,continuing:{id:nativeContinuingHandle(local.session.id),root_rid:id},notes:[]};
  await assert.rejects(run(local,'Continue'),/original native continuation binding/);
});

test('stopping an observed foreign attachment leaves the original worker running',async()=>{
  const r=rig({handle:otherHandle});await run(r);
  const start=src.indexOf('async function cancelPending(');
  const end=src.indexOf('\n}',start);
  const cancel=runInNewContext(src.slice(start,end+2)+'\ncancelPending',{});
  await cancel(r.session,r.ctl);
  assert.equal(r.ctl.pending.cancel_requested,undefined);
  assert.equal(r.calls(),1);
});

test('observing a completed build cannot publish it',async()=>{
  const resultText=runInNewContext(slice('async function resultText(', '// ---------------------------------------------------------------- patch observations')+'\nresultText',{
    withoutNote, isBuild:()=>true, workerRunEvidenceLines:()=>['worker-reported check'],
    isRequesterResultChecking, decideHint:request=>`decide ${request}`,
    adminArtifact:()=>assert.fail('observer fetched publication bytes'),
    materializeBuildResult:()=>assert.fail('observer published the original build'),
  });
  const text=await resultText({request_id:id,assignment:{brief},report:{
    outcome:'completed',result:'Original result',workspace_evidence:{patch_artifact:{artifact_id:'fixture',size:1}},
  }},{},true);
  assert.match(text,/Original result\n\nworker-reported check/);
  assert.match(text,new RegExp(`decide ${id}`));
});
