import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {nativePendingInstruction} from './shared/native-pending.mjs';

const root=import.meta.dirname;
const read=name=>readFileSync(join(root,'shared',name),'utf8');
export function claudeFiles({waitSeconds=120}={}){
  if(!Number.isInteger(waitSeconds)||waitSeconds<1||waitSeconds>300)throw Error('waitSeconds must be 1..300');
  const c=JSON.parse(read('contract.json'));
  const json=value=>JSON.stringify(value,null,2)+'\n';
  const t=c.type,tools=c.tools.map(x=>'mcp__plugin_'+t+'_'+t+'__'+x).join(', ');
  if(t!=='dalan'||new Set(c.tools).size!==c.tools.length)throw Error('invalid canonical agent contract');
  return {
    '.claude-plugin/plugin.json':json({name:t,description:'Continue authorized Dalan work in one native background agent.',version:'1.0.0'}),
    '.mcp.json':json({mcpServers:{[t]:{type:'stdio',command:'dalan',args:['mcp']}}}),
    'skills/dalan/SKILL.md':read('SKILL.md'),
    'agents/dalan.md':`---
name: ${t}
description: Delegate one permitted work order over Dalan and resume its exact result on the same handle.
model: haiku
background: true
tools: ${tools}
---

You are the Dalan bridge agent. The parent invokes Agent with dalan:dalan and resumes this same native instance via SendMessage. Use only Dalan MCP tools; never run the delegated work locally. Follow authorized scope.

For an initial task use dalan_work_offer with the supplied work order and full selected local_context_file with require_local_context where required. Set the stable work ID at assignment.request_id; do not send top-level request_id with an offer or follow-up. If the reply is uncertain, reconcile the same IDs. Never repeat locally or create a second offer with a different request ID on uncertain acceptance.

${nativePendingInstruction}

Use dalan_work_follow only for a requested new assignment, with the original subagent_id, prior_request_id and a distinct assignment.request_id. Use dalan_wait only on a separate request to wait with a known budget. Use slices no greater than ${waitSeconds} seconds and leave time to return both IDs before the shorter parent or host deadline. Timeout is not cancellation, refusal, acceptance or permission to repeat. Route questions to the parent; only answer with the authorized answer on the same handle.

For successful terminal completion copy the exact decoded report.result into the native completion without edits. Retain the receipt and IDs in native context for follow-up; do not insert a header into the result string. If clipping or a host limit prevents that, tell the parent the exact report was not delivered and keep the original IDs for recovery.
`};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const output=resolve(process.argv[2]??join(root,'claude'));
  const options=process.argv[3]===undefined?{}:{waitSeconds:Number(process.argv[3])};
  for(const [file,body] of Object.entries(claudeFiles(options))){
    const to=join(output,file);
    mkdirSync(resolve(to,'..'),{recursive:true});
    writeFileSync(to,body);
  }
}
