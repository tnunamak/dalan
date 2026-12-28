import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Goose recipes and Kiro agents are installed alone (a recipe file on
// GOOSE_RECIPE_PATH, an agent JSON in ~/.kiro/agents), so neither may point
// at the repo-local shared skill. Generate both definitions with the exact
// canonical skill embedded and the concrete Dalan tool names selected, so an
// installed definition is self-contained in any project.
const root=import.meta.dirname;
const read=name=>readFileSync(join(root,'shared',name),'utf8');

// Static host profiles. Each host keeps exactly one dalan profile; this generator is
// the only writer of these files.
const copilotAgent=c=>`---
name: dalan
description: Delegate an approved job to Dalan and recover the original report and same-handle follow-up.
tools: [${c.tools.map(tool=>JSON.stringify("dalan/"+tool)).join(", ")}]
---

Follow the shared Dalan skill included with this package. Select the native dalan profile in the authorized local Copilot CLI. Use only the intended Dalan server. Return original report.result and retain the request_id and subagent_id. If the host doesn't return a verified resumable native handle, preserve the same Dalan handle for ordinary MCP follow-up rather than claiming native continuation. Unconfirmed work is never a reason to execute locally or re-offer a new job.
`;
const cursorAgent=`---
name: dalan
description: Read-only help with the Dalan handoff. Running or recovering the job requires the separately authorized parent MCP surface.
model: inherit
readonly: true
---

Follow the shared Dalan skill when explaining which authorized parent action
is needed. This profile is not an authorized MCP executor. Do not offer or
follow up through shell, switch transports, or treat missing tool inheritance
as permission. Preserve request_id and subagent_id. The approved parent can
recover the exact report.result and receipt from the original handle. Do not
claim that this profile resumed, submitted, or received a job.
`;
const factoryDroid=`---
name: dalan
description: Route an approved assignment to the owner-configured Dalan bridge and recover its original result.
model: inherit
tools: mcp
mcpServers: ["dalan"]
---

Follow the shared Dalan skill included with this package. The parent uses native Task with subagent_type dalan and keeps the returned session ID for Task.resume. Preserve that ID and the saved Dalan subagent_id/request_id; the host session does not replace Dalan identity. Pass the full authorized brief or explicit approved relative selection, make no local substitute on uncertainty, and preserve the exact terminal report.result; do not summarize it. If native resume is unavailable, report pending with the same Dalan IDs. Use only the authorized Dalan server.
`;
const geminiAgent=`---
kind: remote
name: dalan
description: Offer scoped work through the approved Dalan bridge and recover its original result.
agent_card_url: https://dalan.example.invalid/a2a/agent-card
auth:
  type: http
  scheme: Bearer
  token: $DALAN_A2A_REQUESTER_BEARER
---
Use only the owner-configured Dalan destination. Preserve the A2A task ID,
context ID and receipt. Do not submit a replacement while acceptance is
uncertain. A follow-up is a new message ID on the same context, not another
independent assignment. Do not treat cancellation as proof of physical stop.
`;
const opencodeAgent=`---
description: Offer authorized work through Dalan and recover or continue on its original handles.
mode: subagent
permission:
  "*": deny
  skill:
    "*": deny
    dalan: allow
  dalan_dalan_work_offer: ask
  dalan_dalan_work_recover: allow
  dalan_dalan_work_follow: ask
  dalan_dalan_work_questions: allow
  dalan_dalan_work_answer: ask
  dalan_dalan_wait: allow
  dalan_dalan_jobs: allow
  dalan_dalan_cancel: allow
---
Load the canonical dalan skill before calling any Dalan tools. If it is not
installed, stop. Only use the configured Dalan MCP server. Keep this native
OpenCode child session ID and both Dalan IDs. Recover through the original
Dalan handles after reconnect, even if the host cannot resume the old child.
Do not summarize, reconstruct, or claim a terminal result if the host cannot
return it unchanged; provide the original handles and receipt so the parent
can retrieve the exact result from the tool.
`;

export function portableFiles(){
  const c=JSON.parse(read('contract.json'));
  const skill=read('SKILL.md');
  if(c.type!=='dalan'||new Set(c.tools).size!==c.tools.length)throw Error('invalid canonical agent contract');
  const description='Delegate one permitted work order over the owner-configured Dalan MCP server and return its exact result.';
  const binding=[
    'You are the Dalan bridge agent (canonical type: dalan). Use only the dalan',
    'MCP tools ('+c.tools.join(', ')+'); never run the delegated work locally',
    'and never switch destination, account, or transport. The canonical shared',
    'Dalan skill is embedded verbatim below; it is the whole contract for offer,',
    'recovery, questions, follow-up, and exact-result handling.',
    'Selection forwarding is mandatory: when the work order explicitly requires',
    'a local brief selection, pass its exact relative local_context_file and',
    'require_local_context: true unchanged to dalan_work_offer. If that required',
    'selection is missing or unavailable, create no offer at all: do not call',
    'dalan_work_offer, and report the missing selection instead.',
  ].join('\n');
  const gooseTail=[
    'Goose subagents are temporary: there is no resume of this same instance.',
    'Continuation is a new dalan recipe run carrying the saved subagent_id,',
    'prior_request_id, and a distinct assignment.request_id via dalan_work_follow.',
    'A wait timeout is not cancellation and not permission to repeat locally.',
  ].join('\n');
  const kiroTail=[
    'Continuation: same Kiro session, or a new dalan agent session carrying the',
    'saved subagent_id, prior_request_id, and a distinct assignment.request_id',
    'via dalan_work_follow. A wait timeout is not cancellation and not',
    'permission to repeat locally.',
  ].join('\n');
  const indent=text=>text.replace(/\n$/,'').split('\n').map(line=>line?'  '+line:'').join('\n');
  const goose=[
    'id: dalan',
    'version: 1.0.0',
    'title: "Dalan"',
    'description: '+JSON.stringify(description),
    'instructions: |',
    indent(binding+'\n\n'+skill.replace(/\n$/,'')+'\n\n'+gooseTail),
    'extensions:',
    '  - type: stdio',
    '    name: dalan',
    '    cmd: dalan',
    '    args:',
    '      - mcp',
    '    envs:',
    '      DALAN_TOOLS: full',
    '    timeout: 300',
    '    bundled: false',
    '    available_tools:',
    ...c.tools.map(tool=>'      - '+tool),
    'parameters:',
    '  - key: work_order',
    '    input_type: string',
    '    requirement: required',
    '    description: "The whole authorized assignment, unchanged, with its stable assignment.request_id and any explicitly required local_context_file selection."',
    'prompt: |',
    '  Delegate this work order through Dalan, unchanged: {{work_order}}',
    '',
  ].join('\n');
  const kiro=JSON.stringify({
    name:'dalan',
    description,
    prompt:binding+'\n\n'+skill.replace(/\n$/,'')+'\n\n'+kiroTail,
    mcpServers:{dalan:{command:'dalan',args:['mcp'],env:{DALAN_TOOLS:'full'},disabled:false}},
    // Kiro tool selectors: @<server>/<tool> selects one MCP tool.
    tools:c.tools.map(tool=>'@dalan/'+tool),
    includeMcpJson:false,
    includePowers:false,
  },null,2)+'\n';
  const json=value=>JSON.stringify(value,null,2)+'\n';
  // The packaged agents call tools that the short list hides.
  const stdio={command:'dalan',args:['mcp'],env:{DALAN_TOOLS:'full'}};
  return {'goose/dalan.yaml':goose,'kiro/agents/dalan.json':kiro,
    'amp/skills/dalan/mcp.json':json({dalan:{...stdio,includeTools:c.tools}}),
    'copilot/config/mcp-config.json':json({mcpServers:{dalan:{...stdio,type:'local',tools:c.tools}}}),
    'copilot/.github/agents/dalan.agent.md':copilotAgent(c),
    'cursor/.cursor/mcp.json':json({mcpServers:{dalan:stdio}}),
    'cursor/.cursor/agents/dalan.md':cursorAgent,
    'factory/.factory/mcp.json':json({mcpServers:{dalan:{...stdio,type:'stdio',enabledTools:c.tools}}}),
    'factory/.factory/droids/dalan.md':factoryDroid,
    'gemini/dalan.md':geminiAgent,
    'opencode/dalan.md':opencodeAgent,
    'opencode/mcp.example.json':json({$schema:'https://opencode.ai/config.json',mcp:{servers:{dalan:{type:'local',command:['dalan','mcp','--client','opencode'],environment:{DALAN_TOOLS:'full'},enabled:true,codemode:false,timeout:305000}}}})};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const output=resolve(process.argv[2]??root);
  for(const [file,body] of Object.entries(portableFiles())){
    const to=join(output,file);
    mkdirSync(resolve(to,'..'),{recursive:true});
    writeFileSync(to,body);
  }
}
