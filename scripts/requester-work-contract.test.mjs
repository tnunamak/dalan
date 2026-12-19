import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {handleFrame,createRequesterWorkRoute,advertisedToolNames} from '../src/mcp-stdio.mjs';
import {WORK_CONTRACT_VERSION as version} from '../src/contract-versions.mjs';

test('CLI advertises the current work contract and refuses an explicit newer version before routing',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'requester-contract-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const run=(...args)=>spawnSync(process.execPath,['bin/dalan.mjs',...args],{
    encoding:'utf8',env:{...process.env,HOME:home,DALAN_HOME:home},timeout:4000
  });
  const normal=run('--version','--json');
  assert.equal(normal.status,0,normal.stderr);
  assert.equal(JSON.parse(normal.stdout).work_contract_version,version);
  const current=run('--work-contract-version',String(version),'--version','--json');
  assert.deepEqual(JSON.parse(current.stdout),JSON.parse(normal.stdout));
  const future=run('--work-contract-version',String(version+1),'offer','--json');
  assert.equal(future.status,1);
  const refused=JSON.parse(future.stderr);
  assert.equal(refused.code,'work_contract_version_unsupported');
  assert.equal(refused.work_contract_version,version);
  assert.equal(refused.sent_version,version+1);
  assert.equal(refused.request_certainty,'not_sent');
  assert.deepEqual(fs.readdirSync(home),[]);
});

test('MCP advertises the work contract and refuses newer parent requests before invoking their route',async()=>{
  const frame=(method,params)=>({jsonrpc:'2.0',id:1,method,params});
  const init=await handleFrame(frame('initialize',{protocolVersion:'2025-11-25'}));
  assert.equal(init.result._meta['dalan/workContractVersion'],version);
  const list=await handleFrame(frame('tools/list'));
  const work=list.result.tools.filter(item=>item.name.startsWith('dalan_work_'));
  assert.ok(work.length>0);
  for(const tool of work) {
    assert.equal(tool.inputSchema.properties.contract_version.default,version);
    const result=(await handleFrame(frame('tools/call',{name:tool.name,arguments:{contract_version:version+1}}),{
      requesterWork:()=>assert.fail('an incompatible caller reached the requester route')
    })).result;
    assert.equal(result.isError,true);
    assert.equal(result.structuredContent.code,'work_contract_version_unsupported');
    assert.equal(result.structuredContent.work_contract_version,version);
    assert.equal(result.structuredContent.sent_version,version+1);
    assert.equal(result.structuredContent.request_certainty,'not_sent');
  }
  const local=createRequesterWorkRoute({call:()=>assert.fail('incompatible route touched transport'),
    credential:()=>assert.fail('incompatible route touched credentials')});
  const direct=await local('dalan_work_use',{contract_version:version+1});
  assert.equal(direct.structuredContent.code,'work_contract_version_unsupported');
  const kept={request_id:'request_1'};
  const replies=await Promise.all([{}, {contract_version:version}].map(p=>handleFrame(frame('tools/call',{
    name:'dalan_work_recover',arguments:{request_id:'request_1',...p}
  }),{requesterWork:(_name,args)=>{
    assert.deepEqual(args,kept);
    return {content:[{type:'text',text:'older reply retained'}],structuredContent:{legacy_reply:'retained'}};
  }})));
  assert.deepEqual(replies[0].result,replies[1].result);
  const harness=JSON.parse(fs.readFileSync('integrations/harnesses/shared/contract.json','utf8'));
  assert.ok(advertisedToolNames().includes('dalan_work_use'));
  assert.equal(harness.tools.includes('dalan_work_use'),false);
});
