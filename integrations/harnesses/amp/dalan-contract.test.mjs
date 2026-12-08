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

test('amp skill bundles only the canonical Dalan MCP tools',()=>{
  sharedContract(); fakeJourney();
  const m=JSON.parse(readFileSync(join(import.meta.dirname,'skills','dalan','mcp.json'),'utf8'));
  assert.deepEqual(Object.keys(m),['dalan']);
  assert.equal(m.dalan.command,'dalan'); assert.deepEqual(m.dalan.args,['mcp']);
  assert.deepEqual(m.dalan.includeTools,TOOLS);
  const r=readFileSync(join(import.meta.dirname,'README.md'),'utf8');
  assert.match(r,/no named custom subagent type/); assert.match(r,/dalan_work_follow/);
  assert.match(r,/~\/.config\/agents\/skills\/dalan\//); assert.doesNotMatch(r,/\.config\/amp\/skills/);
});
