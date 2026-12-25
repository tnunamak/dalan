import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');

test('a broad Cursor MCP catalog can be packaged only as explicitly unqualified parent use',()=>{
  const doc=read('./README.md'), profile=read('./.cursor/agents/dalan.md');
  const local=JSON.parse(read('./.cursor/mcp.json')).mcpServers.dalan;
  assert.deepEqual(local,{command:'dalan',args:['mcp'],env:{DALAN_TOOLS:'full'}});
  assert.match(doc,/Six-tool isolation is unqualified/);
  assert.match(doc,/Do not\s+install this package in a context that requires six-tool isolation/);
  assert.match(doc,/approved parent Cursor MCP/);
  assert.match(profile,/^readonly: true$/m);
  assert.match(profile,/not an authorized MCP executor/);
  assert.doesNotMatch(profile,/^tools:|^permission:|native dalan subagent or select/m);
});
