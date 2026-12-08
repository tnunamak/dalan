import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
const read=path=>readFileSync(new URL('../integrations/harnesses/'+path,import.meta.url),'utf8');
const contract=JSON.parse(read('shared/contract.json'));

test('Pi native extension: package configuration and original receipt protocol, not installed qualification',()=>{
  assert.deepEqual(contract.terminal,['report.receipt_id','report.result']);
  assert.deepEqual(contract.follow,['subagent_id','prior_request_id','assignment.request_id']);
  const extension=read('pi/dalan.mjs');
  assert.match(extension,/pi\.registerTool\(/);
  assert.match(extension,/return ctx\.executeTool\(target\(action\), input, \{signal\}\)/);
  assert.match(extension,/mcp__dalan__/);
});
