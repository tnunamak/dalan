import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {claudeFiles} from './generate-claude.mjs';
const root=import.meta.dirname;
test('Claude consumes the shared type and exact generated package',()=>{
  const c=JSON.parse(readFileSync(join(root,'shared','contract.json')));
  const files=claudeFiles();
  assert.deepEqual(readdirSync(join(root,'claude','agents')),['dalan.md']);
  for(const [path,bytes] of Object.entries(files))assert.equal(readFileSync(join(root,'claude',path),'utf8'),bytes);
  assert.equal(JSON.parse(files['.claude-plugin/plugin.json']).name,c.type);
  assert.deepEqual(JSON.parse(files['.mcp.json']).mcpServers,{dalan:{type:'stdio',command:'dalan',args:['mcp']}});
  const agent=files['agents/dalan.md'];
  const yaml=agent.split('---')[1];
  assert.match(yaml,/model: haiku/);
  assert.match(yaml,/background: true/);
  const tools=yaml.match(/^tools: (.*)$/m)[1].split(', ');
  assert.deepEqual(tools,c.tools.map(x=>'mcp__plugin_dalan_dalan__'+x));
  assert.doesNotMatch(yaml,/mcpServers|hooks|permissionMode/);
  assert.match(agent,/never repeat locally/i);
  assert.match(agent,/exact decoded report.result/);
  assert.match(agent,/prior_request_id/);
});
test('a bounded wait does not imply cancellation or fallback',()=>{
  const a=claudeFiles({waitSeconds:17})['agents/dalan.md'];
  assert.match(a,/no greater than 17 seconds/);
  assert.match(a,/timeout is not cancellation/);
  for(const n of [0,301,1.5,NaN])assert.throws(()=>claudeFiles({waitSeconds:n}),/1\.\.300/);
});

test('opt-in Haiku hold changes only wait wording and the Dalan MCP timeout',()=>{
  const regular=claudeFiles(),long=claudeFiles({longHold:true}),agent='agents/dalan.md';
  assert.equal(long[agent].split('---')[1],regular[agent].split('---')[1]);
  assert.match(long[agent],/one dalan_wait.*timeout_seconds: 1800/);
  assert.match(long[agent],/SendMessage/);
  assert.match(long[agent],/exact decoded report.result/);
  assert.match(regular[agent],/slices no greater than 120 seconds/);
  const config=JSON.parse(long['.mcp.json']);
  assert.equal(config.mcpServers.dalan.timeout,1831000);
  delete config.mcpServers.dalan.timeout;
  assert.deepEqual(config,JSON.parse(regular['.mcp.json']));
  assert.throws(()=>claudeFiles({longHold:true,waitSeconds:300}),/cannot be combined/);
  assert.throws(()=>claudeFiles({waitSeconds:1800}),/1..300/);
});
