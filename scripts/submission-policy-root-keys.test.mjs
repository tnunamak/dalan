import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sensitivePolicyPaths, validateSubmissionAsync } from '../src/submission-policy.mjs';
import { sensitiveMasks } from '../src/workspace.mjs';

const diagnostic='invalid submission policy: unknown top-level key; allowed keys are version, sensitive_paths, exceptions, sandbox_source_exemptions';
test('owner policy rejects unknown root keys before check setup or the admission sink',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-policy-root-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  t.mock.method(os,'homedir',()=>home);
  const prior=process.env.DALAN_HOME;
  process.env.DALAN_HOME=home;
  t.after(()=>{if(prior===undefined)delete process.env.DALAN_HOME;else process.env.DALAN_HOME=prior;});
  const dir=path.join(home,'.config','dot-bridge');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=path.join(dir,'submission-policy.json');
  const write=doc=>fs.writeFileSync(file,JSON.stringify(doc),{mode:0o600});
  const job={schema_version:1,request_id:'fixture-policy-no-repo',brief:'Read an inert fixture',inputs:[],expected_output:'one note',execution_scope:'read-only'};
  const admitted=[];
  const attempt=async()=>admitted.push(await validateSubmissionAsync(job));
  await attempt();
  assert.equal(admitted.length,1,'no policy retains the existing default');
  write({version:1,sensitive_paths:['ordinary-fixture'],exceptions:[],sandbox_source_exemptions:[]});
  assert.deepEqual(sensitivePolicyPaths(),{paths:['ordinary-fixture'],sourceExemptions:[],error:null});
  await attempt();
  assert.equal(admitted.length,2,'known fields keep normal admission');
  write({version:1,unexpected_option:'an inert fixture value'});
  await assert.rejects(attempt(),{code:'DOT_BRIDGE_INFRASTRUCTURE',message:diagnostic});
  assert.equal(admitted.length,2,'no downstream submission sink was called');
  assert.deepEqual(sensitivePolicyPaths(),{paths:[],sourceExemptions:[],error:diagnostic});
  assert.throws(()=>sensitiveMasks(home,'fixture/repo',home),
    {message:'sensitive_policy_unavailable: restore a valid mode-0600 submission policy'});
});
