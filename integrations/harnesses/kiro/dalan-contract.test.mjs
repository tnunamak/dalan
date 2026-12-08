import assert from 'node:assert/strict';
import {test} from 'node:test';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

const TOOLS=['dalan_work_offer','dalan_work_recover','dalan_work_follow','dalan_work_questions','dalan_work_answer','dalan_wait','dalan_jobs','dalan_cancel'];
function sharedContract(){
  const p=join(import.meta.dirname,'..','shared','contract.json');
  if(existsSync(p)){const c=JSON.parse(readFileSync(p,'utf8'));assert.equal(c.type,'dalan');assert.deepEqual(c.tools,TOOLS);}
}
// Fake journey fixture: loadable package vs supported runtime path.
function fakeJourney(){
  const offer={request_id:'req-1',subagent_id:'sub-1'};
  const terminal={report:{receipt_id:'rcpt-1',result:'exact result\nunchanged'}};
  const follow={subagent_id:offer.subagent_id,prior_request_id:offer.request_id,assignment:{request_id:'req-2'}};
  assert.equal(terminal.report.result,'exact result\nunchanged');
  assert.notEqual(follow.assignment.request_id,follow.prior_request_id);
}

test('kiro agent is the dalan type with only its Dalan MCP server',()=>{
  sharedContract(); fakeJourney();
  const a=JSON.parse(readFileSync(join(import.meta.dirname,'agents','dalan.json'),'utf8'));
  assert.equal(a.name,'dalan');
  assert.deepEqual(Object.keys(a.mcpServers),['dalan']);
  assert.equal(a.mcpServers.dalan.command,'dalan'); assert.deepEqual(a.mcpServers.dalan.args,['mcp']);
  assert.equal(a.includeMcpJson,false); assert.equal(a.hooks,undefined);
  assert.match(a.prompt,/dalan_work_follow/); assert.match(a.prompt,/prior_request_id/);
  assert.doesNotMatch(a.prompt,/integrations\/harnesses\/shared/);
  assert.deepEqual(a.tools,TOOLS.map(tool=>'@dalan/'+tool));
});
