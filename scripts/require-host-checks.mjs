// Legacy journeys have no explicit host budgets. With the default-off setting,
// verify refusal and skip; host-budgets-test.mjs exercises the contained backend.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hostCheckRefusal } from '../src/host-execution-policy.mjs';

const reason=hostCheckRefusal({});
if(reason) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-host-refusal-'));
  const env={DALAN_HOST_CHECKS:'0',HOME:home,USERPROFILE:home,DALAN_HOME:home,XDG_CONFIG_HOME:path.join(home,'.config')};
  const prior=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  try {
    Object.assign(process.env,env);
    const { Workspace }=await import('../src/workspace.mjs');
    const receiver={store:{get:()=>({assignment:{}}),assignmentMetadata:()=>({assignment:{}})},runAdmittedCheck:(...args)=>Workspace.prototype.runAdmittedCheck.apply(receiver,args)};
    for(const network of [false,true]) {
      await assert.rejects(Workspace.prototype.runConfined.call(receiver,'fixture','/unused',['/must-not-run'],{network}),/resource_limits_unavailable/);
    }
  } finally {
    for(const [key,value] of Object.entries(prior)) {
      if(value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
    fs.rmSync(home,{recursive:true,force:true});
  }
  console.log(`SKIP host executor journey: ${process.argv[1]} (${reason})`);
  process.exit(77);
}
