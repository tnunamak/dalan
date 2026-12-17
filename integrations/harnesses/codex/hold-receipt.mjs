import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {requesterWaitMaxSec,requesterWaitChildMarginSec,requesterWaitHostMaxSec} from '../../../src/requester-wait-budget.mjs';

const exactly=(rows,event)=>{
  const matches=rows.filter(row=>row.event===event);
  if(matches.length!==1)throw Error('expected one '+event);
  return matches[0];
};
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const ms=x=>Number.isSafeInteger(x)&&x>=0;

// Operator export from one elapsed clock, not host transcript or job output.
export function codexHoldReceipt(ndjson){
  const rows=ndjson.split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
  if(!rows.length||rows.some(x=>!x||typeof x.event!=='string'))throw Error('invalid trace rows');
  const launch=exactly(rows,'native_launch');
  if(launch.tool!=='spawn_agent'||launch.agent_type!=='dalan'||!id(launch.parent_id)||!id(launch.child_id)||
     launch.parent_id===launch.child_id||!id(launch.clock_id))throw Error('separate native parent/child and clock required');
  const child=launch.child_id,parent=launch.parent_id,clock=launch.clock_id;
  const offer=exactly(rows,'offer_receipt'), begin=exactly(rows,'mcp_wait_started'), end=exactly(rows,'mcp_wait_ended');
  const terminal=exactly(rows,'native_terminal');
  for(const row of [offer,begin,end,terminal]){
    if(row.clock_id!==clock||!ms(row.at_ms))throw Error('one monotonic clock required');
    if(row.request_id!==offer.request_id)throw Error('original job mismatch');
  }
  if([offer,begin,end].some(x=>x.actor_id!==child)||terminal.actor_id!==parent||terminal.child_id!==child||
     !id(offer.request_id)||!id(offer.subagent_id)||!id(begin.call_id)||end.call_id!==begin.call_id||
     begin.tool!=='dalan_wait'||begin.timeout_seconds!==requesterWaitMaxSec||
     begin.child_budget_seconds!==requesterWaitMaxSec+requesterWaitChildMarginSec||
     begin.host_budget_seconds!==requesterWaitHostMaxSec||!(offer.at_ms<=begin.at_ms&&begin.at_ms<=end.at_ms&&end.at_ms<=terminal.at_ms))
    throw Error('native wait receipt mismatch');
  const elapsed=end.at_ms-begin.at_ms;
  let disposition='ambiguous';
  if(terminal.status==='deadline'&&end.observation==='host_deadline')disposition='host_deadline';
  if(terminal.status==='interrupted'&&end.observation==='interrupted')disposition='interrupted';
  if(terminal.status==='returned_pending'&&end.observation==='bridge_timeout'&&end.job_state==='queued')
    disposition=elapsed<requesterWaitMaxSec*1000?'short_hold':
      elapsed<=begin.child_budget_seconds*1000?'qualified_queued_hold':'ambiguous';
  const usage=actor=>{
    const evidence=rows.filter(x=>x.actor_id===actor&&x.event==='usage_total');
    const record=evidence.length===1?evidence[0]:null;
    return record&&id(record.source)&&ms(record.total_tokens)?{tokens:record.total_tokens,source:record.source}:null;
  };
  const coverage=rows.filter(x=>x.event==='turn_coverage'&&x.actor_id===child);
  const turns=coverage.length===1&&coverage[0].complete===true&&coverage[0].clock_id===clock
    ?new Set(rows.filter(x=>x.event==='model_turn_started'&&x.actor_id===child&&x.clock_id===clock&&
      id(x.turn_id)&&ms(x.at_ms)&&x.at_ms>=begin.at_ms&&x.at_ms<=end.at_ms).map(x=>x.turn_id)).size:null;
  return {qualified:disposition==='qualified_queued_hold',disposition,parent_id:parent,child_id:child,
    request_id:offer.request_id,subagent_id:offer.subagent_id,elapsed_ms:elapsed,wrapper_turns:turns,
    usage:{parent:usage(parent),child:usage(child)},job_completion_observed:false};
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    if(!process.argv[2]||process.argv.length!==3)throw Error('usage: hold-receipt.mjs SANITIZED_CAPTURE.ndjson');
    const receipt=codexHoldReceipt(readFileSync(process.argv[2],'utf8')); console.log(JSON.stringify(receipt));
    process.exitCode=receipt.qualified?0:2;
  }catch(error){console.error(error instanceof SyntaxError?'invalid trace JSON':error.message);process.exitCode=1;}
}
