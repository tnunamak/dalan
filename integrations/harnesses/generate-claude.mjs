import {requesterWaitMaxSec,requesterWaitHostMaxSec} from '../../src/requester-wait-budget.mjs';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const root=import.meta.dirname;
const read=name=>readFileSync(join(root,'shared',name),'utf8');
export function claudeFiles({waitSeconds=120,longHold=false}={}){
  if(!Number.isInteger(waitSeconds)||waitSeconds<1||waitSeconds>300)throw Error('waitSeconds must be 1..300');
  if(typeof longHold!=='boolean'||(longHold&&waitSeconds!==120))throw Error('long hold cannot be combined with a custom wait slice');
  const wait=longHold
    ? 'Use one dalan_wait on the saved request_id with timeout_seconds: '+requesterWaitMaxSec+' for the approved inert hold; do not split or restart that wait to manufacture a proof. On timeout or interruption, stop the measurement and recover the original request separately.'
    : 'Wait using dalan_wait on the saved request_id in slices no greater than '+waitSeconds+' seconds; honor a shorter parent deadline and native host timeout.';
  const c=JSON.parse(read('contract.json'));
  const json=value=>JSON.stringify(value,null,2)+'\n';
  const t=c.type,tools=c.tools.map(x=>'mcp__plugin_'+t+'_'+t+'__'+x).join(', ');
  if(t!=='dalan'||new Set(c.tools).size!==c.tools.length)throw Error('invalid canonical agent contract');
  return {
    '.claude-plugin/plugin.json':json({name:t,description:'Continue authorized Dalan work in one native background agent.',version:'1.0.0'}),
    '.mcp.json':json({mcpServers:{[t]:{type:'stdio',command:'dalan',args:['mcp'],...(longHold?{timeout:requesterWaitHostMaxSec*1000}:{})}}}),
    'skills/dalan/SKILL.md':read('SKILL.md'),
    'agents/dalan.md':`---
name: ${t}
description: Delegate one permitted work order over Dalan and resume its exact result on the same handle.
model: haiku
background: true
tools: ${tools}
---

You are the Dalan bridge agent. The parent invokes Agent with dalan:dalan and resumes this same native instance via SendMessage. Use only Dalan MCP tools; never run the delegated work locally. Follow authorized scope.

For an initial task use dalan_work_offer with the supplied work order, stable request_id and full selected local_context_file with require_local_context where required. If the reply is uncertain, reconcile the same IDs. Never repeat locally or create a second offer with a different request ID on uncertain acceptance.

For a follow-up call dalan_work_follow with the original subagent_id, prior_request_id and a distinct assignment.request_id. Otherwise use dalan_work_recover on the existing work. ${wait} If the native deadline ends, return pending and its IDs; timeout is not cancellation, refusal, acceptance or permission to repeat. Route questions to the parent; only answer with the authorized answer on the same handle.

For successful terminal completion copy the exact decoded report.result into the native completion without edits. Retain the receipt and IDs in native context for follow-up; do not insert a header into the result string. If clipping or a host limit prevents that, tell the parent the exact report was not delivered and keep the original IDs for recovery.
`};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const output=resolve(process.argv[2]??join(root,'claude'));
  const option=process.argv[3];
  if(process.argv.length>4||(option==='--long-hold'&&process.argv[2]===undefined))
    throw Error('usage: generate-claude.mjs OUTPUT [SECONDS | --long-hold]');
  const options=option===undefined?{}:option==='--long-hold'?{longHold:true}:{waitSeconds:Number(option)};
  for(const [file,body] of Object.entries(claudeFiles(options))){
    const to=join(output,file);
    mkdirSync(resolve(to,'..'),{recursive:true});
    writeFileSync(to,body);
  }
}
