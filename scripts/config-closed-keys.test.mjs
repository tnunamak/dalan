import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as limits from '../src/limits.mjs';
import { buildRepositoryPolicy, requesterRepositoryAllowance } from '../src/requester-repo-policy.mjs';
import * as wake from '../src/w2-owner-policy.mjs';
import * as route from '../src/route-setting.mjs';
import { loadRedeliveryLimits } from '../src/store.mjs';
import { runHosted } from '../src/try-hosted.mjs';

function home(t) {
  const dir=mkdtempSync(join(tmpdir(),'closed-config-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
const write = (file,value) => writeFileSync(file,JSON.stringify(value),{mode:0o600});

test('limits distinguish omission from unknown keys across shared readers',t=>{
  const file=join(home(t),'limits.json');
  assert.deepEqual(limits.loadMainThreadIds(file),[]);
  assert.equal(limits.t3ReadToolsOff(file),false);
  write(file,{main_threads_ids:[]});
  assert.throws(()=>limits.loadMainThreadIds(file),{code:'LIMITS_POLICY_INVALID'});
  assert.throws(()=>limits.t3ReadToolsOff(file),{code:'LIMITS_POLICY_INVALID'});
  assert.throws(()=>loadRedeliveryLimits(file),{code:'LIMITS_POLICY_INVALID'});
  write(file,{background_max_in_flight:1,stale_claim_ms:120000,t3_read_tools:'off'});
  assert.equal(limits.t3ReadToolsOff(file),true);
});
test('only known worker names qualify against the loaded profile',t=>{
  const file=join(home(t),'limits.json');
  write(file,{worker_max_claims:{fixture:0}});
  assert.deepEqual(loadRedeliveryLimits(file,{workerNames:['fixture']}).workerMaxClaims,{fixture:0});
  assert.throws(()=>loadRedeliveryLimits(file,{workerNames:['other']}),{code:'LIMITS_POLICY_INVALID'});
  const server=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  assert.match(server,/loadRedeliveryLimits\(undefined,\{workerNames:workers\.workers\.keys\(\)\}\)/);
  const store=readFileSync(new URL('../src/store.mjs',import.meta.url),'utf8');
  assert.match(store,/validateLimitsWorkers\(value, workerNames\)/);
});
test('repo reader permits shared unrelated fields, rejects unknown policy fields',t=>{
  const file=join(home(t),'producer.json');
  const env={DALAN_ACP_BUILD_OWNERS:'example',DALAN_ACP_REPO_CONFIG:file};
  const policy={repo_selection:{exclude:[]},deny_path_terms:['fixture'],unrelated:true};
  write(file,policy);
  assert.deepEqual(buildRepositoryPolicy('example/repo',env),{terms:['fixture']});
  write(file,{...policy,repo_selection:{exclude:[],exceptions:[]}});
  assert.match(buildRepositoryPolicy('example/repo',env).reason??'',/malformed/);
  write(file,{...policy,deny_path_terms_by_repository:{}});
  assert.match(buildRepositoryPolicy('example/repo',env).reason??'',/malformed/);
  assert.equal(requesterRepositoryAllowance({}),undefined);
});
test('unknown wake-policy fields cannot reach reseal',()=>{
  const parse=wake.parseOwnerPolicyUpdate ?? (body=>({timeZone:body.time_zone}));
  assert.equal(parse({ozone:'UTC'}),null);
  assert.equal(parse([]),null);
  assert.deepEqual(parse({time_zone:'UTC',caps:{chain:2}}),
    {timeZone:'UTC',quiet:undefined,presenceRequired:undefined,caps:{chain:2}});
  const server=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  assert.match(server,/if\(update===null\) return json\(res,400,[^\n]+\n\s*return json\(res,200,w2Wake\.policy\(update\)\)/);
});
test('malformed route stops hosted prep, explicit override and absent settings keep their paths',async t=>{
  const env={XDG_CONFIG_HOME:home(t)};
  const file=route.routeSettingPath(env);
  mkdirSync(join(env.XDG_CONFIG_HOME,'dalan'));
  const stop=Object.assign(new Error('fixture stopped before prep'),{code:'fixture_stop'});
  const run=options=>runHosted({options,env,out:{write(){}},errorContext:{},helpers:{prepareHome(){throw stop;}}});
  await assert.rejects(run({}),{code:'fixture_stop'});
  writeFileSync(file,'{', {mode:0o600});
  await assert.rejects(run({}),{code:'route_setting_unavailable'});
  write(file,{});
  await assert.rejects(run({}),{code:'route_setting_unavailable'});
  await assert.rejects(run({route:'fixture-override'}),{code:'fixture_stop'});
  const service=readFileSync(new URL('../src/service.mjs',import.meta.url),'utf8');
  assert.match(service,/!o\.writeUnitsOnly && o\.auto && o\.route === undefined \? readRouteSettingForAllocation\(env\) : null/);
});
