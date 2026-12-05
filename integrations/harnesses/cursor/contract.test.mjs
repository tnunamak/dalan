import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');

test('Cursor uses the projected MCP catalog; child inheritance is still unqualified',()=>{
  const doc=read('./README.md'), profile=read('./.cursor/agents/dalan.md');
  const local=JSON.parse(read('./.cursor/mcp.json')).mcpServers.dalan;
  assert.deepEqual(local,{command:'dalan',args:['mcp','--catalog','continuing']});
  assert.match(doc,/Six-tool isolation is unqualified/);
  assert.match(doc,/server-side projection, not proof that a Cursor child/);
  assert.match(doc,/approved parent Cursor MCP/);
  assert.match(profile,/^readonly: true$/m);
  assert.match(profile,/not an authorized MCP executor/);
  assert.doesNotMatch(profile,/^tools:|^permission:|native dalan subagent or select/m);
});

test('the shipped Cursor process args enforce the same canonical discovery and call boundary',()=>{
  const args=JSON.parse(read('./.cursor/mcp.json')).mcpServers.dalan.args;
  const allowed=JSON.parse(read('../shared/contract.json')).tools;
  const entry=new URL('../../../bin/dalan.mjs',import.meta.url).pathname;
  const meta={'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientInfo':{name:'fixture',version:'1'},'io.modelcontextprotocol/clientCapabilities':{extensions:{'io.modelcontextprotocol/tasks':{}}}};
  const m=(id,method,params)=>({jsonrpc:'2.0',id,method,params});
  const requests=[m(1,'initialize',{protocolVersion:'2025-11-25'}),m(2,'tools/list',{}),
    m(3,'tools/call',{name:'dalan_submit',arguments:{}}),m(4,'server/discover',{_meta:meta}),
    m(5,'tools/list',{_meta:meta}),m(6,'tools/call',{name:'dalan_delegate',_meta:meta,arguments:{}}),
    m(7,'tasks/get',{_meta:meta,taskId:'fixture-task'}),m(8,'tools/call',{name:'dalan_work_offer',arguments:{}})];
  const exec=mode=>{
    const result=spawnSync(process.execPath,[entry,...mode],{encoding:'utf8',input:requests.map(x=>JSON.stringify(x)).join('\n')+'\n',
      timeout:5000,env:{DALAN_NO_FOLLOW:'1'}});
    assert.equal(result.status,0,result.stderr||String(result.error));
    return new Map(result.stdout.trim().split('\n').map(l=>{const p=JSON.parse(l);return [p.id,p];}));
  };
  const restricted=exec(args);
  for(const i of [2,5])assert.deepEqual(restricted.get(i).result.tools.map(t=>t.name),allowed);
  assert(!restricted.get(4).result.capabilities.extensions?.['io.modelcontextprotocol/tasks']);
  for(const i of [3,6])assert.equal(restricted.get(i).error.message,'tool not in the continuing catalog');
  assert.equal(restricted.get(7).error.code,-32601);
  assert.equal(restricted.get(8).result.isError,true); // allowed dispatch reached empty-argument validation
  const ordinary=exec(['mcp']);
  assert(ordinary.get(2).result.tools.some(t=>t.name==='dalan_submit'));
  assert(ordinary.get(5).result.tools.some(t=>t.name==='dalan_delegate'));
  assert(ordinary.get(4).result.capabilities.extensions?.['io.modelcontextprotocol/tasks']);
});
