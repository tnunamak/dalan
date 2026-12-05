import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import register from './dalan.mjs';
const get = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const contract = JSON.parse(get('../shared/contract.json'));
test('Pi registers one Dalan tool and delegates only the canonical actions, without changing result', async () => {
  const entries = [];
  register({registerTool:entry=>entries.push(entry)});
  assert.deepEqual(entries.map(x=>x.name), [contract.type]);
  const entry = entries[0];
  const exact = {content:[{type:'text',text:'  result héλ\n\n'}],structuredContent:{report:{receipt_id:'receipt'}}};
  const signal = new AbortController().signal;
  let calls=0;
  const ctx = {tools:contract.tools.map(name=>({name:'mcp__dalan__'+name})),executeTool(name,input,options){
    assert.equal(name,'mcp__dalan__dalan_work_follow'); assert.equal(options.signal,signal);
    assert.deepEqual(input,{subagent_id:'first',prior_request_id:'original',assignment:{request_id:'next'}});
    calls++; return exact;
  }};
  assert.equal(await entry.execute('',{action:'dalan_work_follow',input:{subagent_id:'first',prior_request_id:'original',assignment:{request_id:'next'}}},signal,null,ctx),exact);
  assert.equal((await entry.execute('',{action:'bash',input:{}},signal,null,ctx)).isError,true);
  assert.equal((await entry.execute('',{action:'dalan_work_offer',input:{}},signal,null,{...ctx,tools:[]})).isError,true);
  assert.equal(calls,1);
  assert.deepEqual(entry.parameters.properties.action.enum,contract.tools);
});
test('OpenCode profile fits the documented native local MCP and default-deny child configuration',()=>{
  const config = JSON.parse(get('../opencode/mcp.example.json'));
  assert.deepEqual(Object.keys(config.mcp),[contract.type]);
  assert.equal(config.mcp.dalan.type,'local');
  assert.deepEqual(config.mcp.dalan.command,['dalan','mcp']);
  assert.equal(config.mcp.dalan.codemode,false);
  const profile=get('../opencode/dalan.md').split('---')[1];
  assert.match(profile,/^mode: subagent$/m);
  assert.match(profile,/^  "\*": deny$/m);
  const names=Array.from(profile.matchAll(/^  dalan_(\w+): (ask|allow)$/gm),m=>m[1]);
  assert.deepEqual(names.toSorted(),contract.tools.toSorted());
  assert.match(profile,/dalan_dalan_work_offer: ask/);
});
