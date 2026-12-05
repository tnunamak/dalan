import {requesterWaitMaxSec,requesterWaitHostMarginSec,requesterWaitHostMaxSec} from '../../../src/requester-wait-budget.mjs';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const here=import.meta.dirname;
export function codexFiles({toolTimeoutSec=335,sharedDir=join(here,'..','shared'),model}={}){
  if(!Number.isInteger(toolTimeoutSec)||toolTimeoutSec<32||toolTimeoutSec>requesterWaitHostMaxSec)throw Error('toolTimeoutSec must be 32..'+requesterWaitHostMaxSec);
  if(model!==undefined&&(typeof model!=='string'||!/^[-a-zA-Z0-9][-.a-zA-Z0-9_]{0,95}$/.test(model)))throw Error('model must be one supported local Codex model identifier');
  const c=JSON.parse(readFileSync(join(sharedDir,'contract.json'),'utf8'));
  const skill=readFileSync(join(sharedDir,'SKILL.md'),'utf8');
  if(c.type!=='dalan'||c.version!==1||c.native.codex.start!=='spawn_agent'||c.native.codex.continue!=='followup_task')throw Error('unsupported Dalan shared contract');
  if(c.tools.some(x=>!/^dalan_[a-z_]+$/.test(x))||new Set(c.tools).size!==c.tools.length
    ||!c.tools.includes('dalan_work_offer')||!c.tools.includes('dalan_work_recover')||!c.tools.includes('dalan_work_follow'))throw Error('invalid tools');
  const json=x=>JSON.stringify(x,null,2)+'\n';
  const budget=Math.min(toolTimeoutSec<=335?300:requesterWaitMaxSec,toolTimeoutSec-requesterWaitHostMarginSec);
  const server={command:'dalan',args:['mcp'],tool_timeout_sec:toolTimeoutSec,enabled_tools:c.tools};
  const settings=`[mcp_servers.dalan]
command = "dalan"
args = ["mcp"]
tool_timeout_sec = ${toolTimeoutSec}
enabled_tools = ${JSON.stringify(c.tools)}
`;
  return {
    '.codex-plugin/plugin.json':json({name:'dalan',version:'1.0.0',description:'Run authorized background work and continue the original result with one Dalan agent.',skills:'./skills/',mcpServers:'./.mcp.json'}),
    '.mcp.json':json({mcpServers:{dalan:server}}),
    '.codex/agents/dalan.toml':`name = "dalan"
description = "Offer approved Dalan work, retain its handle, and recover and continue the original result."
sandbox_mode = "read-only"
${model===undefined?'':'model = '+JSON.stringify(model)+'\nmodel_reasoning_effort = "medium"\n'}developer_instructions = """
Use only the authorized Dalan MCP route for the delegated task. Do not perform the delegated work locally, call another server, or spawn more agents. The parent uses native spawn_agent of type dalan and follows up on the same live native agent with followup_task.

Pass the entire authorized assignment and the owner-selected relative local_context_file with require_local_context when required. Save the original request_id and subagent_id. Use dalan_work_offer once; on uncertainty recover or retry the same keyed offer exactly, never local repeat or a new job.

Use dalan_work_recover with the original handle and request. For a new follow-up assignment call dalan_work_follow with the same subagent_id, original prior_request_id, and a distinct stable new request ID. Report questions to the parent, not as completion. Wait in bounded dalan_wait slices of at most ${budget} seconds and honor the parent deadline. Tool or host wait expiry means pending; never infer cancellation or safe failover.

Provide the exact decoded report.result as native final output with no rewriting; retain its receipt and IDs in native context. If the report is missing or clipped, keep the IDs and report that exact output is unverified rather than inventing it.
"""
`,
    'config/dalan.mcp.toml':settings,
    'skills/dalan/SKILL.md':skill,
  };
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const out=process.argv[2];
  if(!out||process.argv.length>5)throw Error('usage: node generate.mjs OUTPUT_DIRECTORY [SECONDS] [MODEL]');
  for(const [part,data] of Object.entries(codexFiles({toolTimeoutSec:process.argv[3]===undefined?335:Number(process.argv[3]),model:process.argv[4]}))){
    const file=join(resolve(out),part);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,data);
  }
}
