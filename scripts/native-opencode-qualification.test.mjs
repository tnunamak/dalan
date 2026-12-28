import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
const read=path=>readFileSync(new URL('../integrations/harnesses/'+path,import.meta.url),'utf8');
const contract=JSON.parse(read('shared/contract.json'));

test('OpenCode custom agent: package configuration and original receipt protocol, not installed qualification',()=>{
  assert.deepEqual(contract.terminal,['report.receipt_id','report.result']);
  assert.deepEqual(contract.follow,['subagent_id','prior_request_id','assignment.request_id']);
  const mcp=JSON.parse(read('opencode/mcp.example.json')).mcp.servers; // OpenCode v2.5 shape: mcp.servers.<name>
  assert.deepEqual(Object.keys(mcp),['dalan']);
  assert.deepEqual(mcp.dalan.command,['dalan','mcp','--client','opencode']);
  assert.equal(mcp.dalan.type,'local');
  assert.match(read('opencode/dalan.md'),/mode: subagent/);
});
