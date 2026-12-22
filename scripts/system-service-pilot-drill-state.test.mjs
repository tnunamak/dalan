import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DRILLS, addResult, compareBootReceipts, refusal, summarize } from './system-service-pilot-drill-state.mjs';

test('boot proof requires a new boot and matching exact evidence', () => {
  const hash='a'.repeat(64);
  const before={boot_id:'00000000-0000-0000-0000-000000000001',entry:'dalan-restricted',
    intent_token:'move1',kernel_release:'6.1.0-fixture',build_id:'1234567890abcdef',
    kernel_sha256:hash,initrd_sha256:hash};
  const after={...before,boot_id:'00000000-0000-0000-0000-000000000002'};
  assert.equal(compareBootReceipts(before,before),false);
  assert.equal(compareBootReceipts(before,after),true);
  assert.equal(compareBootReceipts(before,{...after,initrd_sha256:'b'.repeat(64)}),false);
  assert.equal(compareBootReceipts(before,{...after,intent_token:'move2'}),false);
  assert.throws(() => compareBootReceipts(before,{...after,build_id:'unavailable'}),/malformed/);
  assert.throws(() => compareBootReceipts(before,{...after,entry:'desktop'}),/malformed/);
});

test('refuses unmarked, wrong, unsupported or already-installed machines', () => {
  const id='a'.repeat(32);
  const f={isRoot:true,isVirtualMachine:true,isContainer:false,realDalanFound:false,
    machineName:'fixture-vm',machineId:id,markerTrusted:true,marker:{version:1,machineId:id,machineName:'fixture-vm'}};
  assert.equal(refusal(f),null);
  for (const x of [{isRoot:false},{isVirtualMachine:false},{isContainer:true},{realDalanFound:true},
    {realDalanFound:undefined},{marker:undefined},{markerTrusted:false},{machineId:'b'.repeat(32)}])
    assert.ok(refusal({...f,...x}));
  assert.ok(refusal({...f,stage:'setup',typedName:'wrong'}));
  assert.equal(refusal({...f,stage:'setup',typedName:'fixture-vm',marker:undefined}),null);
});

test('a resumed journal cannot pass while any drill failed, skipped or did not run', () => {
  const row={id:DRILLS[0].id,outcome:'passed',seen:'observed',evidence:['receipt.json']};
  let saved=JSON.parse(JSON.stringify(addResult([],row)));
  assert.equal(summarize(saved).passed,false);
  assert.throws(() => addResult(saved,row),/already/);
  assert.throws(() => addResult([], {...row,evidence:['..']}),/evidence/);
  for (const d of DRILLS.slice(1)) saved=addResult(saved,{...row,id:d.id});
  assert.equal(summarize(saved).passed,true);
  for (const outcome of ['failed','skipped']) assert.equal(summarize([{...saved[0],outcome},...saved.slice(1)]).passed,false);
});

test('operator entry and guest fixture parse without running privileged actions', () => {
  for (const name of ['system-service-pilot-drill.mjs','system-service-pilot-drill-guest.mjs']) {
    const script = fileURLToPath(new URL(name,import.meta.url));
    const parsed = spawnSync(process.execPath,['--check',script],{encoding:'utf8',timeout:5000});
    assert.equal(parsed.status,0,parsed.stderr || name);
  }
});
