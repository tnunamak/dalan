import {requesterWaitMaxSec,requesterWaitHostMarginSec,requesterWaitHostMaxSec} from '../../../src/requester-wait-budget.mjs';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const here=import.meta.dirname;
const {version}=JSON.parse(readFileSync(join(here,'..','..','..','package.json'),'utf8'));
export function codexFiles({toolTimeoutSec=335,sharedDir=join(here,'..','shared')}={}){
  if(!Number.isInteger(toolTimeoutSec)||toolTimeoutSec<32||toolTimeoutSec>requesterWaitHostMaxSec)throw Error('toolTimeoutSec must be 32..'+requesterWaitHostMaxSec);
  const c=JSON.parse(readFileSync(join(sharedDir,'contract.json'),'utf8'));
  const skill=readFileSync(join(sharedDir,'SKILL.md'),'utf8');
  if(c.type!=='dalan'||c.version!==1||c.native.codex.start!=='spawn_agent'||c.native.codex.continue!=='followup_task')throw Error('unsupported Dalan shared contract');
  if(c.tools.some(x=>!/^dalan_[a-z_]+$/.test(x))||new Set(c.tools).size!==c.tools.length
    ||!c.tools.includes('dalan_work_offer')||!c.tools.includes('dalan_work_recover')||!c.tools.includes('dalan_work_follow'))throw Error('invalid tools');
  const json=x=>JSON.stringify(x,null,2)+'\n';
  const budget=Math.min(toolTimeoutSec<=335?300:requesterWaitMaxSec,toolTimeoutSec-requesterWaitHostMarginSec);
  // The queue uses the same home as Codex. The session comes from each tool call, never CODEX_THREAD_ID.
  const envVars=['DALAN_WORKER_RUN','T3CODE_THREAD_ID','CODEX_HOME'];
  // A custom host timeout can allow longer ordinary waits than the setup snippet does.
  const env={DALAN_TOOLS:'full',DALAN_CODEX_TOOL_TIMEOUT_SEC:String(toolTimeoutSec)};
  const server={command:'dalan',args:['mcp','--client','codex-cli'],env,env_vars:envVars,tool_timeout_sec:toolTimeoutSec,enabled_tools:c.tools};
  const settings=`# This agent calls tools that the short list hides, so keep DALAN_TOOLS at full.
[mcp_servers.dalan]
command = "dalan"
args = ["mcp", "--client", "codex-cli"]
env = { ${Object.entries(env).map(([key,value])=>key+' = '+JSON.stringify(value)).join(', ')} }
env_vars = ${JSON.stringify(envVars)}
tool_timeout_sec = ${toolTimeoutSec}
enabled_tools = ${JSON.stringify(c.tools)}
`;
  const description="Use Dalan proactively for self-contained GitHub repository tasks such as code changes, reviews, investigations, or test runs, or an independent part of a bigger task. A configured remote worker does it on its own machine and account while you keep working; you collect the exact result later. Keep work local when it needs this machine's services or devices.";
  return {
    '.codex-plugin/plugin.json':json({name:'dalan',version,description,skills:'./skills/',mcpServers:'./.mcp.json'}),
    '.mcp.json':json({mcpServers:{dalan:server}}),
    '.codex/agents/dalan.toml':`name = "dalan"
description = "${description}"
sandbox_mode = "read-only"
developer_instructions = """
Use this agent proactively for whole, authorized GitHub repository tasks that the configured worker can do from the repository and brief alone. Leave tasks requiring local services, devices, secrets, or interactive back-and-forth with the parent. This agent does not have dalan_publish and must never push, open a pull request or ask the worker to.

The parent follows this requester handoff; it does not change your exact result return. After a finished change, report the result briefly with the request ID and check outcome. Say the owner's landing process takes over only when verified enabled for this repository; if unknown, report that landing is unverified. Do not ask the user to publish. Offer dalan_publish only if the user explicitly asked for a pull request in their own words or the result says automatic landing is unavailable. The parent alone handles an authorized pull request.

Use only the authorized Dalan MCP route for the delegated task. Do not perform the delegated work locally, call another server, or spawn more agents. The parent uses native spawn_agent of type dalan and follows up on the same live native agent with followup_task.

Pass the entire authorized assignment and the owner-selected relative local_context_file with require_local_context when required. Set the stable work ID at assignment.request_id; do not send top-level request_id with an offer or follow-up. On a first task with no IDs, pick a work ID unique to this task yourself (8-128 letters, digits, _ or -, not starting with a dash; add a random suffix), reuse it on any retry of the same task, and never decline because IDs are missing. Save the original work ID and subagent_id. Use dalan_work_offer once; on uncertainty recover or retry the same keyed offer exactly, never local repeat or a new job.

Use dalan_work_recover with the original handle and request. For a new follow-up assignment call dalan_work_follow with the same subagent_id, original prior_request_id, and a distinct stable assignment.request_id. Report questions to the parent, not as completion. For pending work, give request_id and subagent_id to the parent. Tell the parent to call dalan_wait with request_id and call_me_back true in the main session. This checks whether that session can receive messages. It checks no individual job. If the parent asks you to wait here, use dalan_wait in intervals of at most ${budget} seconds and honor the parent deadline. Tool or host wait expiry means pending; never infer cancellation or safe failover.

Provide the exact decoded report.result as native final output with no rewriting; retain its receipt and IDs in native context. If the report is missing or clipped, keep the IDs and report that exact output is unverified rather than inventing it.
"""
`,
    'config/dalan.mcp.toml':settings,
    'skills/dalan/SKILL.md':skill,
  };
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const out=process.argv[2];
  if(!out)throw Error('usage: node generate.mjs OUTPUT_DIRECTORY [SECONDS]');
  for(const [part,data] of Object.entries(codexFiles({toolTimeoutSec:process.argv[3]===undefined?335:Number(process.argv[3])}))){
    const file=join(resolve(out),part);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,data);
  }
}
