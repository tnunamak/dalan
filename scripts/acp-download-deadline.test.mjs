import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {sendThroughDownload} from '../src/first-download.mjs';
import {sentByHeader} from '../src/consumer.mjs';
import {test} from 'node:test';

test('ACP download retries stay on one request and cannot outlive the admission window',async()=>{
  const source=await readFile(new URL('../bin/dot-acp-agent.mjs',import.meta.url),'utf8');
  const code=source.slice(source.indexOf('async function acquire('),source.indexOf('async function resultText('));
  for (const mode of ['complete','unknown','expire','expire-submit','cancel','lost','cancel-submit']) {
    let elapsed=0,previews=0,submits=0;
    const start=Date.now(), bodies=[],notices=[],ctl={abort:new AbortController(),observations:[]};
    class Clock extends Date {static now(){return start+elapsed;}}
    const firstDownload=n=>Object.assign(new Error('download'),{http_status:503,request_certainty:'declined',code:'send_not_stored',repository_download:{bytes:n*1000,files_have:n,files_total:30}});
    const acquire=runInNewContext(code+'\nacquire',{
      Date:Clock,AbortSignal,explicitReadIntent:()=>null,sha256:()=> 'fixture',MAX_ATTEMPTS:2,attemptId:x=>x,
      readRow:async()=>null,WORKER:'dot',CONFIGURED_WORKER:'dot',IN_FLIGHT_CAP:5,bridgeRefusal:()=>null,
      VALID_MS:['expire','expire-submit'].includes(mode)?6500:60_000,prepareAssignmentWithContext:async()=>({assignment:{inputs:[],execution_scope:'read-only'}}),
      tokenFor:()=> 'inert',SUBMIT_DEADLINE_MS:1_000,currentTurn:()=>true,publishPending(){},
      sentByHeader:()=>sentByHeader(mode==='unknown'?{}:{T3CODE_THREAD_ID:'fixture-thread-123'}),
      sendThroughDownload:(send,opts)=>sendThroughDownload(send,{...opts,now:()=>elapsed}),abortable:promise=>promise,
      delay:async ms=>{
        elapsed+=ms;
        if(mode==='cancel'||mode==='cancel-submit'&&submits>0)ctl.abort.abort();
        if(ctl.abort.signal.aborted||['expire','expire-submit'].includes(mode)&&elapsed>=6500)
          throw Object.assign(new Error('The operation was aborted'),{name:'AbortError'});
      },
      call:async(route,_rid,opts)=>{
        if(route==='/status')return {default_worker:'dot'};
        if(route==='/submit-preview'){
          previews++;if(!['lost','cancel-submit','expire-submit'].includes(mode)&&previews<=10)throw firstDownload(previews);return {verdict:'admissible'};
        }
        if(route==='/submit'){
          submits++;bodies.push(JSON.stringify(opts.payload));assert.deepEqual(opts.headers,sentByHeader(mode==='unknown'?{}:{T3CODE_THREAD_ID:'fixture-thread-123'}));
          if(mode==='lost'&&submits===2)throw Object.assign(new Error('reply lost'),{kind:'transport',request_certainty:'unconfirmed'});
          if(mode==='lost'&&submits===3)throw Object.assign(new Error('declined'),{verdict:'reject',request_certainty:'declined'});
          if(submits<=10)throw firstDownload(submits);
          return {status:'queued',execution:'none'};
        }
        assert.fail(route);
      },
      withReadScope:x=>x,withExpectedWait:()=> '',attachedAdmission:r=>({status:r.status}),
      Refusal:class extends Error{},transient:e=>e.kind==='transport'||e.http_status>=500,SUBMIT_RETRIES:2,
      nativeSelectionDisposition:()=>null,unconfirmedSubmit:()=>Object.assign(new Error('unconfirmed'),{request_certainty:'unconfirmed'}),
      requesterErrorFields:()=>({code:'fixture'}),
    });
    const result=acquire({}, {root:true,requestRoot:'req_fixture',brief:'fixture',priority:'normal'},ctl,async(_type,text)=>{notices.push(text);});
    if(mode==='complete'||mode==='unknown'){
      assert.equal((await result).admission.status,'queued');assert.equal(previews,11);assert.equal(submits,11);
      assert.equal(new Set(bodies).size,1);assert.ok(notices.length<=2);
    } else if(mode==='lost'){
      await assert.rejects(result,{request_certainty:'unconfirmed'});assert.equal(submits,3);
      assert.equal(new Set(bodies).size,1);assert.equal(ctl.pending.rid,'req_fixture');
    } else if(mode==='expire-submit'){
      await assert.rejects(result,/The admission window ended/);assert.equal(submits,4);
      assert.equal(new Set(bodies).size,1);
    } else if(mode==='cancel-submit'){
      await assert.rejects(result);assert.equal(submits,1);
    } else {
      await assert.rejects(result,mode==='expire'?/The admission window ended/:{name:'AbortError'});assert.equal(submits,0);
      assert.ok(previews<=4);
    }
  }
});
