import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
const read=path=>readFileSync(new URL('../integrations/harnesses/'+path,import.meta.url),'utf8');
const contract=JSON.parse(read('shared/contract.json'));

test('Copilot custom agent: package configuration and original receipt protocol, not installed qualification',()=>{
  assert.deepEqual(contract.terminal,['report.receipt_id','report.result']);
  assert.deepEqual(contract.follow,['subagent_id','prior_request_id','assignment.request_id']);
  const mcp=JSON.parse(read('copilot/config/mcp-config.json')).mcpServers;
  assert.deepEqual(Object.keys(mcp),['dalan']);
  assert.deepEqual([mcp.dalan.command,...mcp.dalan.args],['dalan','mcp']);
  assert.deepEqual(mcp.dalan.tools,contract.tools);
  assert.match(read('copilot/.github/agents/dalan.agent.md'),/^name: dalan$/m);
});
