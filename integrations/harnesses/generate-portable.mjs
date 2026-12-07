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
    mcpServers:{dalan:{command:'dalan',args:['mcp'],disabled:false}},
    // Kiro tool selectors: @<server>/<tool> selects one MCP tool.
    tools:c.tools.map(tool=>'@dalan/'+tool),
    includeMcpJson:false,
    includePowers:false,
  },null,2)+'\n';
  return {'goose/dalan.yaml':goose,'kiro/agents/dalan.json':kiro};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const output=resolve(process.argv[2]??root);
  for(const [file,body] of Object.entries(portableFiles())){
    const to=join(output,file);
    mkdirSync(resolve(to,'..'),{recursive:true});
    writeFileSync(to,body);
  }
}
