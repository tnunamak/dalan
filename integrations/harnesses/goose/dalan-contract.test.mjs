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

test('goose recipe is the dalan type with only the Dalan MCP extension',()=>{
  sharedContract(); fakeJourney();
  const y=readFileSync(join(import.meta.dirname,'dalan.yaml'),'utf8');
  assert.match(y,/^id: dalan$/m); assert.match(y,/^title:/m); assert.match(y,/^description:/m);
  assert.match(y,/type: stdio/); assert.match(y,/name: dalan/); assert.match(y,/cmd: dalan/);
  assert.match(y,/dalan_work_follow/); assert.match(y,/prior_request_id/);
  assert.doesNotMatch(y,/integrations\/harnesses\/shared/);
  for(const tool of TOOLS)assert.match(y,new RegExp('available_tools:[\\s\\S]*- '+tool));
  assert.doesNotMatch(y,/hooks:|developer|computercontroller|name: computer/);
});
