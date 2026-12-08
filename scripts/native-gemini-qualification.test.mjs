import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
const read=path=>readFileSync(new URL('../integrations/harnesses/'+path,import.meta.url),'utf8');
const contract=JSON.parse(read('shared/contract.json'));

test('Gemini remote agent: package configuration and original receipt protocol, not installed qualification',()=>{
  assert.deepEqual(contract.terminal,['report.receipt_id','report.result']);
  assert.deepEqual(contract.follow,['subagent_id','prior_request_id','assignment.request_id']);
  const agent=read('gemini/dalan.md');
  assert.match(agent,/^kind: remote$/m);
  assert.match(agent,/https:\/\/dalan\.example\.invalid\/a2a\/agent-card/);
  assert.match(agent,/^  token: \$DALAN_A2A_REQUESTER_BEARER$/m);
});
