import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {guardedHostLaunch,runHostBudget} from './host-budget.mjs';
import {checkSkipReason,workspaceAuthorityError,ownerVerificationAuthority} from './workspace.mjs';

test('internal workspace closure has a typed code and preserves the public detail',()=>{
  const error=workspaceAuthorityError('claim_superseded','fixture claim expired');
  assert.equal(error.code,'claim_superseded');
  assert.deepEqual(JSON.parse(error.message),{error:'claim_superseded',message:'fixture claim expired'});
  assert.equal(checkSkipReason(error),'claim_superseded');
  assert.equal(checkSkipReason(new Error('fixture setup unavailable')),'fixture setup unavailable');
});

test('native launch does not occur after authority ends during preparation',async()=>{
  let current=true, launches=0, resume;
  const prepared=new Promise(resolve=>{resume=resolve;});
  const assertCurrent=()=>{
    if(!current) throw workspaceAuthorityError('assignment_cancelled','fixture cancelled');
  };
  const run=(async()=>{
    assertCurrent();
    await prepared;
    return guardedHostLaunch(assertCurrent,()=>++launches);
  })();
  current=false;
  resume();
  await assert.rejects(run,{code:'assignment_cancelled'});
  assert.equal(launches,0);
  current=true;
  assert.equal(guardedHostLaunch(assertCurrent,()=>++launches),1);
});

for(const [field,code] of Object.entries({stillOpen:'verification_no_longer_open',stillPermitted:'check_not_allowlisted',
  candidateMatches:'candidate_changed',definitionMatches:'verification_definition_changed'})) {
  test(`owner prep and launch refuse stale ${field}`,async()=>{
    const current={stillOpen:true,stillPermitted:true,candidateMatches:true,definitionMatches:true};
    const live=Object.fromEntries(Object.keys(current).map(key=>[key,()=>current[key]]));
    const authority=ownerVerificationAuthority(live);
    let launches=0;
    // Exercise the callback names consumed by both real workspace phase paths.
    const stages=[authority.assertCurrentAuthority,authority.beforeLaunch];
    for(const stage of stages) {
      current[field]=true;
      assert.equal(authority.cancelled(),false);
      await Promise.resolve();
      current[field]=false;
      assert.equal(authority.cancelled(),field!=='definitionMatches');
      assert.throws(()=>guardedHostLaunch(stage,()=>++launches),{code});
    }
    assert.equal(launches,0);
  });
}

test('registered host budget checks authority before requesting a native process',{skip:process.platform!=='linux'},async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-host-authority-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let requested=0;
  const realpath=fs.realpathSync;
  const runtimePrefix=path.resolve(path.dirname(process.execPath),'..');
  // The portable runner can mount Node at /runtime/node, whose install prefix
  // is /. Supply a disposable npm-free installation for this seam-only test.
  let lookupResolved=false;
  const toolPath=t.mock.method(fs,'realpathSync',function(file,...args){
    if(!lookupResolved&&file===runtimePrefix){lookupResolved=true;return dir;}
    return realpath.call(fs,file,...args);
  });
  const mock=t.mock.method(childProcess,'spawn',()=>{requested++;throw new Error('fixture does not start a process');});
  syncBuiltinESMExports();
  try {
    const refusal=workspaceAuthorityError('candidate_changed','fixture candidate no longer current');
    await assert.rejects(runHostBudget({dir,enabled:true,
      budgets:{cpu_ms:3000,wall_ms:8000,memory_bytes:192*1024*1024,processes:32,disk_write_bytes:8*1024*1024,output_bytes:16384},
      phases:[{name:'check',argv:['/runtime/node','--version']}],
      beforeLaunch:()=>{throw refusal;}}),error=>error===refusal&&!error.hostInvoked);
    assert.equal(requested,0);
  } finally { mock.mock.restore(); toolPath.mock.restore(); syncBuiltinESMExports(); }
});
