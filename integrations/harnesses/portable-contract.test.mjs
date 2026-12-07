import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {portableFiles} from './generate-portable.mjs';

const root=import.meta.dirname;
const skill=readFileSync(join(root,'shared','SKILL.md'),'utf8').replace(/\n$/,'');
const contract=JSON.parse(readFileSync(join(root,'shared','contract.json'),'utf8'));

// Install the generated definitions alone, then read them back from a
// different, empty project: no repo-local shared/ sibling may be needed.
function installed(){
  const home=mkdtempSync(join(tmpdir(),'dalan-installed-'));
  const project=mkdtempSync(join(tmpdir(),'dalan-empty-project-'));
  for(const [file,body] of Object.entries(portableFiles())){
    const to=join(home,file);
    mkdirSync(join(to,'..'),{recursive:true});
    writeFileSync(to,body);
    // The checked-in definitions are exactly the generated ones.
    assert.equal(readFileSync(join(root,file),'utf8'),body);
  }
  return {
    project,
    goose:readFileSync(join(home,'goose','dalan.yaml'),'utf8'),
    kiro:JSON.parse(readFileSync(join(home,'kiro','agents','dalan.json'),'utf8')),
  };
}
function gooseInstructions(yaml){
  const block=yaml.split('instructions: |\n')[1].split('\nextensions:')[0];
  return block.split('\n').map(line=>line.replace(/^  /,'')).join('\n');
}
// Fake Dalan MCP endpoint plus the selection rule the installed prompt must
// state; the journey only runs when the installed text carries that rule.
function delegate(definitionText,workOrder,offers){
  assert.match(definitionText,/pass its exact relative local_context_file and\s+require_local_context: true unchanged to dalan_work_offer/);
  assert.match(definitionText,/create no offer at all/);
  if(workOrder.require_local_context&&!workOrder.local_context_file)return 'missing required selection';
  offers.push({tool:'dalan_work_offer',...workOrder});
  return 'offered';
}

test('installed goose/kiro definitions embed the exact shared skill and one dalan profile',()=>{
  const {goose,kiro}=installed();
  for(const text of [gooseInstructions(goose),kiro.prompt]){
    assert.ok(text.includes(skill),'exact canonical shared skill embedded');
    assert.doesNotMatch(text,/integrations\/harnesses\/shared/);
    for(const tool of contract.tools)assert.match(text,new RegExp(tool));
  }
  assert.equal((goose.match(/^ {4}name: dalan$/gm)||[]).length,1);
  const available=goose.split('available_tools:\n')[1].split('parameters:')[0]
    .trim().split('\n').map(line=>line.trim().replace(/^- /,''));
  assert.deepEqual(available,contract.tools);
  assert.deepEqual(Object.keys(kiro.mcpServers),['dalan']);
  assert.deepEqual(kiro.tools,contract.tools.map(tool=>'@dalan/'+tool));
  assert.equal(kiro.includeMcpJson,false);
});

test('explicit required selection passes unchanged; missing required selection creates no offer',()=>{
  const {goose,kiro}=installed();
  for(const text of [gooseInstructions(goose),kiro.prompt]){
    const offers=[];
    const workOrder={request_id:'req-1',assignment:'do it',local_context_file:'briefs/task.md',require_local_context:true};
    assert.equal(delegate(text,workOrder,offers),'offered');
    assert.deepEqual(offers,[{tool:'dalan_work_offer',...workOrder}]);
    assert.equal(delegate(text,{request_id:'req-2',assignment:'do it',require_local_context:true},offers),'missing required selection');
    assert.equal(offers.length,1,'no offer created for the missing required selection');
  }
});
